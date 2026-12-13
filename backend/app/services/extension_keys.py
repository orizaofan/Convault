"""Owner-managed lease extension keys (`cvx_...`) for bots shared in external collaboration groups.

Design principles:
- Bot owners mint extension keys scoped either to one external collaboration group (`space_id`) or
  across any external group their bot participates in (`space_id=None`), supporting day / week / month units.
- Any writable member of the group can redeem a valid key to extend the bot's group-wide `expires_at`
  (stacking on remaining time if still active, or starting from `now` if previously expired).
- Owners can revoke keys at any time: revoking invalidates unused redemptions immediately, and with
  `reclaim_duration=True` deterministically replays remaining non-revoked redemptions to claw back
  the revoked key's added time (and fences any in-flight lease if the bot becomes expired).
"""

from __future__ import annotations

from datetime import datetime, timedelta
import re
from typing import Any

from sqlalchemy import case, func, select, text, tuple_
from sqlalchemy.orm import Session

from .. import clock
from ..db import control_session, space_schema_for, validate_tenant_schema
from ..models import (
    Agent,
    AgentCredential,
    AgentExtensionKey,
    AgentExtensionRedemption,
    ProjectAgent,
    Space,
    SpaceMember,
    User,
)
from ..security import AGENT_EXT_KEY_PREFIX, random_token, sha256_hex
from ..security.permissions import PermissionDenied
from .agent_access import eligible_participation, participation_expired
from .conversations import Invalid, NotFound, iso
from .organizations import source_token

DURATION_UNIT_SECONDS: dict[str, int] = {
    "day": 86400,
    "week": 7 * 86400,
    "month": 30 * 86400,
}
MAX_EXTENSION_DAYS_PER_KEY = 365
MAX_ACTIVE_KEYS_PER_AGENT = 50
EXT_KEY_RE = re.compile(r"^cvx_[A-Za-z0-9_\-]{20,}$")


def compute_duration_seconds(unit: str, value: int) -> int:
    clean_unit = (unit or "").strip().lower()
    if clean_unit not in DURATION_UNIT_SECONDS:
        raise Invalid("延长单位仅支持按天(day)、按周(week)或按月(month) / unit must be day, week, or month")
    if type(value) is not int or value < 1:
        raise Invalid("延长数量须为正整数 / duration_value must be >= 1")
    sec = DURATION_UNIT_SECONDS[clean_unit] * value
    if sec > MAX_EXTENSION_DAYS_PER_KEY * 86400:
        raise Invalid(f"单次延长上限为 {MAX_EXTENSION_DAYS_PER_KEY} 天 / single extension cannot exceed 365 days")
    return sec


def sync_project_token_expiry(
    db: Session,
    space_id: int,
    project_token_id: str,
    expires_at: datetime | None,
) -> None:
    """Keep the data-plane shadow `ApiToken.expires_at` synchronized with `ProjectAgent.expires_at`,
    and immediately fence active leases if the bot's sharing window is now expired."""
    sp = db.get(Space, space_id)
    if sp is None or sp.status not in ("active", "archived"):
        return
    sc = validate_tenant_schema(sp.tenant_schema or space_schema_for(space_id))
    # Serialize with work writers and detect a natural lapse even if no request
    # arrived between the old deadline and the renewal.
    previous = db.scalar(
        text(f"SELECT expires_at FROM {sc}.api_tokens WHERE id = :tid FOR UPDATE"),
        {"tid": project_token_id},
    )
    db.execute(
        text(f"UPDATE {sc}.api_tokens SET expires_at = :exp WHERE id = :tid"),
        {"exp": expires_at, "tid": project_token_id},
    )
    now = clock.now()
    if (expires_at is not None and expires_at <= now) or (previous is not None and previous <= now):
        # Keep expired attempts available to the normal takeover/handoff path.
        # Even already-stalled and legacy unfenced attempts must require a fresh claim.
        db.execute(
            text(
                f"UPDATE {sc}.work_runs SET lease_expires_at = LEAST(lease_expires_at, :now), "
                "lease_fenced = true, lease_token_hash = NULL, lease_token_box = NULL "
                "WHERE executor_token_id = :tid AND status = 'active'"
            ),
            {"now": now, "tid": project_token_id},
        )


def recompute_project_agent_expiry(db: Session, grant: ProjectAgent) -> datetime | None:
    """Deterministically replay non-revoked redemptions on top of `grant.base_expires_at`."""
    reds = list(
        db.scalars(
            select(AgentExtensionRedemption)
            .where(
                AgentExtensionRedemption.project_agent_id == grant.id,
                AgentExtensionRedemption.revoked_at.is_(None),
            )
            .order_by(AgentExtensionRedemption.redeemed_at.asc(), AgentExtensionRedemption.id.asc())
        )
    )
    if grant.base_expires_at is None and not reds:
        return None
    cursor = grant.base_expires_at
    for r in reds:
        anchor = max(cursor, r.redeemed_at) if cursor is not None else r.redeemed_at
        cursor = anchor + timedelta(seconds=int(r.added_seconds))
    return cursor


def _key_state(k: AgentExtensionKey, now: datetime) -> str:
    if k.revoked_at is not None:
        return "revoked"
    if k.key_expires_at is not None and k.key_expires_at <= now:
        return "expired"
    if k.use_count >= k.max_uses:
        return "used"
    return "open"


def _key_dict(
    k: AgentExtensionKey,
    *,
    now: datetime,
    space_names: dict[int, str],
    redemptions: list[dict[str, Any]],
) -> dict[str, Any]:
    active_redemptions = sum(1 for r in redemptions if not r["revoked"])
    return {
        "id": k.id,
        "agent_id": k.agent_id,
        "space_id": k.space_id,
        "space_name": space_names.get(k.space_id) if k.space_id is not None else None,
        "key_prefix": k.key_prefix,
        "duration_unit": k.duration_unit,
        "duration_value": k.duration_value,
        "duration_seconds": int(k.duration_seconds),
        "max_uses": k.max_uses,
        "use_count": k.use_count,
        "uses_left": max(0, k.max_uses - k.use_count),
        "state": _key_state(k, now),
        "note": k.note or "",
        "key_expires_at": iso(k.key_expires_at),
        "created_at": iso(k.created_at),
        "revoked_at": iso(k.revoked_at),
        "reclaimed_at": iso(k.reclaimed_at),
        "active_redemption_count": active_redemptions,
        "redemptions": redemptions,
    }


def create_extension_key(
    owner_user_id: int,
    agent_id: str,
    *,
    duration_unit: str = "week",
    duration_value: int = 1,
    max_uses: int = 1,
    space_id: int | None = None,
    key_valid_days: int | None = 90,
    note: str = "",
) -> dict[str, Any]:
    sec = compute_duration_seconds(duration_unit, duration_value)
    clean_unit = duration_unit.strip().lower()
    if max_uses < 1 or max_uses > 100:
        raise Invalid("可用次数须在 1–100 次之间 / max_uses must be 1..100")
    if key_valid_days is not None and (key_valid_days < 1 or key_valid_days > 365):
        raise Invalid("Key 兑换有效期须在 1–365 天之间 / key_valid_days must be 1..365")
    clean_note = (note or "").strip()[:200] or None

    with control_session() as db:
        agent = db.get(Agent, agent_id, with_for_update=True)
        if agent is None or agent.owner_user_id != owner_user_id:
            raise NotFound("智能体不存在 / agent not found")
        cred = db.get(AgentCredential, agent_id)
        if cred is None or source_token(db, cred) is None:
            raise Invalid("智能体原连接已失效，请先恢复或更换连接 / agent connection unavailable")

        space_names: dict[int, str] = {}
        if space_id is not None:
            sp = db.get(Space, space_id, with_for_update=True)
            mem = db.get(SpaceMember, (space_id, owner_user_id))
            if sp is None or sp.status != "active" or mem is None or mem.role == "viewer":
                raise NotFound("目标协作组不存在或无权限 / target group unavailable")
            grant = db.scalar(select(ProjectAgent).where(
                ProjectAgent.agent_id == agent_id, ProjectAgent.space_id == space_id,
            ))
            if sp.archived_at or not eligible_participation(db, grant) or grant.expires_at is None:
                raise Invalid("只能为已加入空间的限时共享智能体生成续期 Key / timed participation required")
            space_names[space_id] = sp.name

        now = clock.now()
        open_cnt = int(
            db.scalar(
                select(func.count())
                .select_from(AgentExtensionKey)
                .where(
                    AgentExtensionKey.agent_id == agent_id,
                    AgentExtensionKey.revoked_at.is_(None),
                    AgentExtensionKey.use_count < AgentExtensionKey.max_uses,
                    (AgentExtensionKey.key_expires_at.is_(None)) | (AgentExtensionKey.key_expires_at > now),
                )
            )
            or 0
        )
        if open_cnt >= MAX_ACTIVE_KEYS_PER_AGENT:
            raise Invalid(f"该智能体的未用续期 Key 已达上限（{MAX_ACTIVE_KEYS_PER_AGENT} 个），请先撤销旧 Key / too many active keys")

        raw = random_token(AGENT_EXT_KEY_PREFIX)
        row = AgentExtensionKey(
            owner_user_id=owner_user_id,
            agent_id=agent_id,
            space_id=space_id,
            key_hash=sha256_hex(raw),
            key_prefix=raw[:12],
            duration_unit=clean_unit,
            duration_value=duration_value,
            duration_seconds=sec,
            max_uses=max_uses,
            use_count=0,
            note=clean_note,
            key_expires_at=(now + timedelta(days=key_valid_days)) if key_valid_days else None,
            created_at=now,
        )
        db.add(row)
        db.flush()
        return {
            "key": _key_dict(row, now=now, space_names=space_names, redemptions=[]),
            "secret": raw,
        }


def list_extension_keys(
    owner_user_id: int,
    agent_id: str,
    *,
    space_id: int | None = None,
    cursor: str | None = None,
    key_id: str | None = None,
) -> dict[str, Any]:
    with control_session() as db:
        agent = db.get(Agent, agent_id)
        if agent is None or agent.owner_user_id != owner_user_id:
            raise NotFound("智能体不存在 / agent not found")
        stmt = select(AgentExtensionKey).where(AgentExtensionKey.agent_id == agent_id)
        if space_id is not None:
            stmt = stmt.where((AgentExtensionKey.space_id.is_(None)) | (AgentExtensionKey.space_id == space_id))
        # Active and reclaimable entries stay ahead of closed history. Include
        # the sort bucket in the cursor so a later expiry cannot move the anchor.
        now = clock.now()
        k = AgentExtensionKey
        r = AgentExtensionRedemption
        open_key = (k.revoked_at.is_(None) & (k.use_count < k.max_uses)
                    & (k.key_expires_at.is_(None) | (k.key_expires_at > now)))
        reclaimable = select(r.id).where(r.key_id == k.id, r.revoked_at.is_(None)).exists()
        priority = case((open_key | reclaimable, 1), else_=0)
        if key_id is not None:
            stmt = stmt.where(k.id == key_id)
        if cursor:
            bucket, _, anchor_id = cursor.partition(":")
            anchor = db.scalar(stmt.where(k.id == anchor_id)) if bucket in ("0", "1") else None
            if not anchor:
                raise Invalid("记录已变化，请刷新后重试 / invalid page cursor")
            stmt = stmt.where(tuple_(priority, k.created_at, k.id) <
                              tuple_(int(bucket), anchor.created_at, anchor.id))
        rows = db.execute(stmt.add_columns(priority).order_by(
            priority.desc(), k.created_at.desc(), k.id.desc()).limit(101)).all()
        keys = [row[0] for row in rows[:100]]
        next_cursor = f"{rows[99][1]}:{keys[-1].id}" if len(rows) > 100 else None
        if not keys:
            return {"items": [], "next_cursor": None}

        key_ids = [k.id for k in keys]
        reds = list(
            db.execute(
                select(AgentExtensionRedemption, User.username, Space.name)
                .outerjoin(User, User.id == AgentExtensionRedemption.redeemed_by_user_id)
                .outerjoin(Space, Space.id == AgentExtensionRedemption.space_id)
                .where(AgentExtensionRedemption.key_id.in_(key_ids))
                .order_by(AgentExtensionRedemption.redeemed_at.desc())
            ).all()
        )
        sids = {k.space_id for k in keys if k.space_id is not None} | {r.space_id for r, _, _ in reds}
        space_names = (
            dict(db.execute(select(Space.id, Space.name).where(Space.id.in_(sids))).all()) if sids else {}
        )
        reds_by_key: dict[str, list[dict[str, Any]]] = {kid: [] for kid in key_ids}
        private_ids = set(db.scalars(select(Space.id).where(
            Space.id.in_(sids), Space.kind == "external_room")))
        for sid in private_ids:
            space_names.pop(sid, None)
        for r, uname, sname in reds:
            reds_by_key[r.key_id].append(
                {
                    "id": r.id,
                    "space_id": r.space_id,
                    "space_name": f"#{r.space_id}" if r.space_id in private_ids else sname or space_names.get(r.space_id) or f"#{r.space_id}",
                    "redeemed_by": None if r.space_id in private_ids else uname or (f"user #{r.redeemed_by_user_id}" if r.redeemed_by_user_id else None),
                    "added_seconds": int(r.added_seconds),
                    "new_expires_at": iso(r.new_expires_at),
                    "redeemed_at": iso(r.redeemed_at),
                    "revoked": r.revoked_at is not None,
                    "revoked_at": iso(r.revoked_at),
                }
            )
        return {
            "next_cursor": next_cursor,
            "items": [
                _key_dict(k, now=now, space_names=space_names, redemptions=reds_by_key.get(k.id, []))
                for k in keys
            ]
        }


def revoke_extension_key(
    owner_user_id: int,
    agent_id: str,
    key_id: str,
    *,
    reclaim_duration: bool = True,
    expected_use_count: int | None = None,
) -> dict[str, Any]:
    with control_session() as db:
        agent = db.get(Agent, agent_id, with_for_update=True)
        if agent is None or agent.owner_user_id != owner_user_id:
            raise NotFound("智能体不存在 / agent not found")
        k = db.scalar(
            select(AgentExtensionKey)
            .where(AgentExtensionKey.id == key_id, AgentExtensionKey.agent_id == agent_id)
            .with_for_update()
        )
        if k is None:
            raise NotFound("续期 Key 不存在 / extension key not found")

        now = clock.now()
        if expected_use_count is not None and k.use_count != expected_use_count:
            raise Invalid("兑换记录已变化，请核对后重试 / redemptions changed, review and retry")
        if k.revoked_at is None:
            k.revoked_at = now

        affected_spaces: list[dict[str, Any]] = []
        if reclaim_duration:
            if k.reclaimed_at is None:
                k.reclaimed_at = now
            active_reds = list(
                db.scalars(
                    select(AgentExtensionRedemption)
                    .where(
                        AgentExtensionRedemption.key_id == k.id,
                        AgentExtensionRedemption.revoked_at.is_(None),
                    )
                    .with_for_update()
                )
            )
            pa_ids = sorted({r.project_agent_id for r in active_reds})
            for r in active_reds:
                r.revoked_at = now
            db.flush()
            for pa_id in pa_ids:
                g = db.get(ProjectAgent, pa_id, with_for_update=True)
                if g is None:
                    continue
                g.expires_at = recompute_project_agent_expiry(db, g)
                sync_project_token_expiry(db, g.space_id, g.project_token_id, g.expires_at)
                affected_spaces.append(
                    {
                        "space_id": g.space_id,
                        "expires_at": iso(g.expires_at),
                        "expired": participation_expired(g, now),
                    }
                )
        db.flush()

    updated_list = list_extension_keys(owner_user_id, agent_id, key_id=key_id)
    key_out = next((item for item in updated_list["items"] if item["id"] == key_id), None)
    return {"ok": True, "key": key_out, "affected_spaces": affected_spaces}


def redeem_extension_key(actor_user_id: int, space_id: int, raw_key: str, *,
                         expected_agent_id: str | None = None,
                         request_id: str | None = None) -> dict[str, Any]:
    clean_raw = (raw_key or "").strip()
    if not EXT_KEY_RE.fullmatch(clean_raw):
        raise Invalid("续期 Key 格式无效（应以 cvx_ 开头）/ invalid extension key format")

    with control_session() as db:
        # Discover only the identity, then use the same Agent-first order as
        # join and revoke. Re-read the Key under lock after any wait.
        digest = sha256_hex(clean_raw)
        agent_id = db.scalar(select(AgentExtensionKey.agent_id).where(AgentExtensionKey.key_hash == digest))
        agent = db.get(Agent, agent_id, with_for_update=True) if agent_id else None
        sp = db.get(Space, space_id, with_for_update=True)
        mem = db.get(SpaceMember, (space_id, actor_user_id))
        if sp is None or sp.status != "active" or mem is None:
            raise NotFound("空间不存在 / space not found")
        if mem.role == "viewer":
            raise PermissionDenied("只读成员不能兑换续期 Key / writable membership required")
        if sp.archived_at is not None:
            raise Invalid("当前协作组已归档，请先恢复 / restore archived group first")
        if agent is None:
            raise Invalid("续期 Key 无效或不存在 / invalid extension key")

        k = db.scalar(
            select(AgentExtensionKey)
            .where(AgentExtensionKey.key_hash == digest, AgentExtensionKey.agent_id == agent.id)
            .with_for_update()
        )
        now = clock.now()
        if k is None:
            raise Invalid("续期 Key 无效或不存在 / invalid extension key")
        if expected_agent_id is not None and expected_agent_id != k.agent_id:
            raise Invalid("此 Key 属于另一个智能体，请核对后重试 / key belongs to another agent")
        # The Agent and Key locks serialize concurrent submissions. A receipt
        # belongs to one member, workspace and Key. Never store the raw Key.
        receipt_id = None
        if request_id:
            receipt_id = "axr_" + sha256_hex(f"{actor_user_id}:{space_id}:{k.id}:{request_id}")[:32]
            prior = db.get(AgentExtensionRedemption, receipt_id)
            if prior is not None:
                if prior.revoked_at is not None:
                    raise Invalid("本次兑换的时长已扣回 / redemption already reclaimed")
                return {
                    "ok": True, "replayed": True, "agent_id": agent.id, "agent_name": agent.name,
                    "duration_unit": k.duration_unit, "duration_value": k.duration_value,
                    "previous_expires_at": iso(prior.previous_expires_at), "expires_at": iso(prior.new_expires_at),
                    "was_expired": bool(prior.previous_expires_at and prior.previous_expires_at <= prior.redeemed_at),
                }
        if k.revoked_at is not None:
            raise Invalid("该续期 Key 已被持有者撤销 / extension key has been revoked")
        if k.key_expires_at is not None and k.key_expires_at <= now:
            raise Invalid("该续期 Key 已过兑换有效期 / extension key has expired")
        if k.use_count >= k.max_uses:
            raise Invalid("该续期 Key 可用次数已用完 / extension key has no remaining uses")
        if k.space_id is not None and k.space_id != space_id:
            raise Invalid("该续期 Key 仅限在指定的外部协作组内使用 / key is scoped to another group")

        cred = db.get(AgentCredential, k.agent_id)
        if cred is None or source_token(db, cred) is None:
            raise Invalid("该智能体的持有者原连接当前不可用 / bot owner connection unavailable")

        g = db.scalar(
            select(ProjectAgent)
            .where(ProjectAgent.space_id == space_id, ProjectAgent.agent_id == k.agent_id)
            .with_for_update()
        )
        if g is None or g.revoked_at is not None or not eligible_participation(db, g):
            raise Invalid("该智能体当前未加入本协作组 / bot is not shared in this group")
        if g.base_expires_at is None and g.expires_at is None:
            raise Invalid("该智能体在本空间已是长期有效，无需兑换续期 Key / bot already has unlimited sharing here")

        was_expired = participation_expired(g, now)
        prev_exp = g.expires_at
        anchor = prev_exp if (prev_exp is not None and prev_exp > now) else now
        tentative_new = anchor + timedelta(seconds=int(k.duration_seconds))

        red = AgentExtensionRedemption(
            id=receipt_id,
            key_id=k.id,
            project_agent_id=g.id,
            space_id=space_id,
            agent_id=agent.id,
            redeemed_by_user_id=actor_user_id,
            added_seconds=int(k.duration_seconds),
            previous_expires_at=prev_exp,
            new_expires_at=tentative_new,
            redeemed_at=now,
        )
        db.add(red)
        k.use_count += 1
        db.flush()

        g.expires_at = recompute_project_agent_expiry(db, g)
        if g.expires_at is not None:
            red.new_expires_at = g.expires_at
        sync_project_token_expiry(db, space_id, g.project_token_id, g.expires_at)
        db.flush()

        return {
            "ok": True,
            "agent_id": agent.id,
            "agent_name": agent.name,
            "duration_unit": k.duration_unit,
            "duration_value": k.duration_value,
            "previous_expires_at": iso(prev_exp),
            "expires_at": iso(g.expires_at),
            "was_expired": was_expired,
        }
