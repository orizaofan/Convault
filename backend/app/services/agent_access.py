"""Live authorization and stateless routing for organization-shared agents.

Project tokens are credential-less principals. A grant never exposes or replaces the
agent's existing credential, and never authorizes access to somebody's personal schema.
"""
from __future__ import annotations

from collections import defaultdict
from contextlib import contextmanager, nullcontext
from datetime import timedelta
from functools import wraps
import re

from sqlalchemy import select, text

from .. import clock
from ..db import (TenantCtx, control_session, get_current_tenant, get_engine, session_scope,
                  space_context, space_activity, tenant_context, validate_tenant_schema)
from ..models import Agent, AgentCredential, ApiToken, OrganizationAgent, OrganizationMember, ProjectAgent, Space, SpaceMember, User
from ..security.permissions import PermissionDenied, SHARED_SPACE_PERMISSIONS
from .organizations import source_token


def effective_permissions(db, tok):
    if tok is None or tok.revoked_at or (tok.expires_at and tok.expires_at <= clock.now()):
        return frozenset()
    ctx = get_current_tenant()
    if tok.token_prefix != "org-agent":
        if ctx and ctx.is_space and tok.legacy_space_scope:
            return frozenset(tok.scopes or ()).intersection(SHARED_SPACE_PERMISSIONS)
        return frozenset(SHARED_SPACE_PERMISSIONS if ctx and ctx.is_space else tok.scopes or ())
    if ctx is None or ctx.space_id is None:
        return frozenset()
    grant = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == ctx.space_id,
                                                ProjectAgent.project_token_id == tok.id))
    if grant is None or grant.revoked_at:
        return frozenset()
    if not active_participation(db, grant):
        return frozenset()
    cred = db.get(AgentCredential, grant.agent_id)
    original = source_token(db, cred) if cred else None
    return frozenset(SHARED_SPACE_PERMISSIONS) if original else frozenset()


def participation_expired(grant, now=None) -> bool:
    if grant is None or grant.expires_at is None:
        return False
    return grant.expires_at <= (now or clock.now())


def eligible_participation(db, grant) -> bool:
    """Checks whether `grant` is an unrevoked participation by a current writable space member
    (ignoring `grant.expires_at`, so expired external-group bots remain visible for Key renewal)."""
    if grant is None or grant.revoked_at:
        return False
    sp = db.get(Space, grant.space_id)
    if sp is None or sp.status != "active":
        return False
    agent = db.get(Agent, grant.agent_id)
    if agent is None:
        return False
    if sp.kind == "external_room":
        from ..models import ExternalMember
        external = db.get(ExternalMember, sp.id)
        if external and grant.project_token_id in external.activations:
            from .external_members import valid_activation
            return valid_activation(db, grant)
    member = db.get(SpaceMember, (sp.id, agent.owner_user_id))
    return direct_participation(db, grant, agent, member)


def direct_participation(db, grant, agent, member):
    """Check the owner and legacy organization binding after space and revocation checks."""
    if grant.joined_by_user_id != agent.owner_user_id or not member or member.role == "viewer":
        return False
    if grant.organization_agent_id is None:
        return True
    # Preserve live revocation semantics for grants made before direct participation.
    shared = db.get(OrganizationAgent, grant.organization_agent_id)
    if shared is None or shared.revoked_at or shared.agent_id != agent.id:
        return False
    return db.get(OrganizationMember, (shared.organization_id, agent.owner_user_id)) is not None


def active_participation(db, grant):
    return eligible_participation(db, grant) and not participation_expired(grant)


def credential_for(db, p, ctx=None):
    ctx = ctx or get_current_tenant()
    if p.kind != "token" or ctx is None:
        return None
    if ctx.space_id is None:
        return db.scalar(select(AgentCredential).where(AgentCredential.owner_user_id == ctx.user_id,
                                                       AgentCredential.token_id == p.token_id))
    return db.scalar(select(AgentCredential).join(ProjectAgent, ProjectAgent.agent_id == AgentCredential.agent_id)
                     .where(ProjectAgent.space_id == ctx.space_id, ProjectAgent.project_token_id == p.token_id))


def bindings(p, ctx=None, *, space_id=None):
    ctx = ctx or get_current_tenant()
    with control_session() as db:
        cred = credential_for(db, p, ctx)
        if cred is None or source_token(db, cred) is None:
            return []
        query = (select(Space, ProjectAgent).join(ProjectAgent, ProjectAgent.space_id == Space.id)
                 .where(ProjectAgent.agent_id == cred.agent_id,
                        ProjectAgent.revoked_at.is_(None), Space.status == "active"))
        if space_id is not None:
            query = query.where(ProjectAgent.space_id == space_id)
        rows = db.execute(query.order_by(Space.id)).all()
        return [{"space_id": sp.id, "schema": sp.tenant_schema, "name": sp.name,
                 "archived": sp.archived_at is not None, "token_id": grant.project_token_id,
                 "agent_id": cred.agent_id} for sp, grant in rows if active_participation(db, grant)]


def project_principal(binding):
    from ..security.auth import token_principal_by_id
    with space_activity(binding["space_id"]) as active:
        if not active:
            return None
        with space_context(binding["space_id"], binding["schema"]), session_scope() as db:
            return token_principal_by_id(db, binding["token_id"])


def touch_project_token(p):
    """Record an actual routed request; discovery alone is not agent activity."""
    with session_scope() as db:
        tok = db.get(ApiToken, p.token_id)
        now = clock.now()
        if (tok is not None and (tok.last_used_at is None or now - tok.last_used_at > timedelta(seconds=60))
                and effective_permissions(db, tok)):
            tok.last_used_at = now


RESOURCE_TABLES = {
    "conversation_id": "conversations", "work_item_id": "work_items", "assignment_id": "steward_assignments", "run_id": "work_runs",
    "attachment_id": "attachments", "export_id": "exports", "upload_id": "upload_sessions",
    "transfer_id": "file_transfers", "message_id": "messages", "proposal_id": "steward_proposals",
    "request_id": "steward_requests",
}


def _contains(ctx, table, value):
    if table == "work_runs" and str(value).startswith("srun_"):
        table = "steward_runs"
    sc = validate_tenant_schema(ctx.schema)
    with (space_activity(ctx.space_id) if ctx.space_id else nullcontext(True)) as active, get_engine().connect() as c:
        if not active:
            return False
        return bool(c.scalar(text(f"SELECT 1 FROM {sc}.{table} WHERE id=:id"), {"id": value}))


def target_for(p, args, source_ctx):
    """Select only from this credential's explicit grants. Object access is checked again by each tool."""
    sid = args.get("space_id")
    if sid is not None and (type(sid) is not int or sid < 1):
        raise PermissionDenied("space_id must be a positive project ID")
    if sid is not None and sid == source_ctx.space_id:
        return source_ctx, p, None
    resource = next(((table, args[key]) for key, table in RESOURCE_TABLES.items()
                     if isinstance(args.get(key), str) and args[key]), None)
    if sid is None and (resource is None or _contains(source_ctx, *resource)):
        return source_ctx, p, None
    projects = bindings(p, source_ctx, space_id=sid)
    if sid is not None:
        if not projects:
            raise PermissionDenied("Project access is unavailable")
    else:
        projects = [b for b in projects if _contains(TenantCtx(None, b["schema"], space_id=b["space_id"]), *resource)]
        if not projects:
            return source_ctx, p, None
        if len(projects) > 1:
            raise PermissionDenied("Specify space_id to disambiguate this resource")
    binding = projects[0]
    principal = project_principal(binding)
    if principal is None:
        raise PermissionDenied("Project access is unavailable")
    return TenantCtx(None, binding["schema"], space_id=binding["space_id"], archived=binding["archived"]), principal, binding


def bearer_project_token(db, raw):
    """Authenticate an unchanged personal credential as its authorized project principal."""
    from ..security import sha256_hex
    from ..tenant import resolve_tenant_for_secret
    target = get_current_tenant()
    if target is None or target.space_id is None:
        return None
    origin = resolve_tenant_for_secret(db, raw)
    if origin is None or origin.user_id is None:
        return None
    sc = validate_tenant_schema(origin.schema)
    tid = db.scalar(text(f"SELECT id FROM {sc}.api_tokens WHERE token_hash=:h"), {"h": sha256_hex(raw)})
    cred = db.scalar(select(AgentCredential).where(AgentCredential.owner_user_id == origin.user_id,
                                                   AgentCredential.token_id == tid)) if tid else None
    if cred is None:
        return None
    gid = db.scalar(select(ProjectAgent.project_token_id)
                    .where(ProjectAgent.space_id == target.space_id, ProjectAgent.agent_id == cred.agent_id))
    tok = db.get(ApiToken, gid) if gid else None
    if not effective_permissions(db, tok):
        return None
    tok.last_used_at = clock.now()
    return tok


HTTP_RESOURCES = {"conversations": "conversation_id", "work-items": "work_item_id", "work-runs": "run_id",
                  "attachments": "attachment_id", "exports": "export_id", "agent-uploads": "upload_id", "upload-sessions": "upload_id", "uploads": "upload_id",
                  "file-transfers": "transfer_id", "messages": "message_id"}


def route_bearer(origin, raw, sid, path):
    from ..security.auth import token_principal
    if origin is None or not raw.startswith("cvt_"):
        return origin
    match = re.match(r"^/api/([^/]+)/([^/]+)(?:/|$)", path)
    key = HTTP_RESOURCES.get(match[1]) if match else None
    if sid is None and key is None:
        return origin
    with tenant_context(origin.user_id, origin.schema, space_id=origin.space_id), session_scope() as db:
        p = token_principal(db, raw)
    if p is None:
        return None
    args = {"space_id": sid} if sid is not None else {key: match[2]}
    try:
        return target_for(p, args, origin)[0]
    except PermissionDenied:
        return None


def identity(p):
    from .agent_identity import identities
    ctx = get_current_tenant()
    with session_scope() as db:
        cred = credential_for(db, p)
        info = identities(db, [p.token_id]).get(p.token_id, {})
        space = db.get(Space, ctx.space_id) if ctx.is_space else None
        return {"identity_id": cred.agent_id if cred else p.token_id,
                "agent_id": cred.agent_id if cred else None, "token_id": p.token_id,
                "name": p.token_name, "owner": info.get("owner"),
                "space_id": ctx.space_id, "space_name": space.name if space else None,
                "workspace": f"space_{ctx.space_id}" if ctx.is_space else "personal",
                "permissions": sorted(p.permissions)}


def recorder_run(db, p, conversation_id, *, upload=False):
    """An unbound Recorder write must not escape a current assignment, including via a project alias.
    Legacy file clients can still address the sole current conversation. Never guess between runs.
    Only use internal IDs for comparison; do not disclose another workspace in a refusal.
    """
    ctx = get_current_tenant()
    cred = credential_for(db, p)
    if cred:
        if not db.scalar(text("SELECT pg_try_advisory_xact_lock_shared(hashtext('convault.agent_claim'), hashtext(:id))"),
                         {"id": cred.agent_id}):
            raise PermissionDenied("Assignment is changing. Check list_my_work before writing.")
        owner = db.get(User, cred.owner_user_id)
        rows = db.execute(select(Space.id, Space.tenant_schema, ProjectAgent.project_token_id, ProjectAgent.retired_token_ids)
                          .join(ProjectAgent, ProjectAgent.space_id == Space.id)
                          .where(ProjectAgent.agent_id == cred.agent_id, ProjectAgent.revoked_at.is_(None),
                                 Space.status == "active")).all()
        pinned = _pin_projects(db, (r[0] for r in rows))
        if any(r[0] not in pinned for r in rows):
            raise PermissionDenied("Workspace is changing. Retry after refreshing the assignment.")
        ids = _agent_tokens(owner.tenant_schema, cred.token_id, cred.retired_token_ids or [], rows)
    else:
        if not db.scalar(text("SELECT pg_try_advisory_xact_lock_shared(hashtext('convault.token_claim'), hashtext(:id))"),
                         {"id": p.token_id}):
            raise PermissionDenied("Assignment is changing. Check list_my_work before writing.")
        ids = {ctx.schema: {p.token_id}}
    selected = None
    for schema, tokens in ids.items():
        sc = validate_tenant_schema(schema)
        runs = db.execute(text(
            f"SELECT r.id, r.executor_token_id, w.conversation_id, r.lease_expires_at "
            f"FROM {sc}.work_runs r JOIN {sc}.work_items w ON w.current_run_id=r.id "
            "WHERE r.executor_token_id=ANY(:ids) AND r.status='active' LIMIT 2"), {"ids": list(tokens)})
        for run in runs:
            if (not upload or selected or sc != ctx.schema or run.executor_token_id != p.token_id
                    or run.conversation_id != conversation_id or run.lease_expires_at <= clock.now()):
                raise PermissionDenied("TASK_SCOPE: use reply_work_item or upload with run_id and lease_token "
                                       "from your claim. Deliver via submit_work_result. Nothing was saved.")
            selected = run.id
    return selected


def workspace_list(p):
    ctx = get_current_tenant()
    projects = []
    for b in bindings(p, ctx):
        principal = project_principal(b)
        if principal:
            projects.append({"space_id": b["space_id"], "name": b["name"], "archived": b["archived"],
                             "agent_id": b["agent_id"], "permissions": sorted(principal.permissions)})
    return {"current_space_id": ctx.space_id, "projects": projects,
            "usage": "Use space_id for project listings. Task and resource IDs route automatically. No new credential is needed."}


def _pin_projects(conn, space_ids):
    """Try lifecycle locks together, then check status with a fresh snapshot after locking."""
    ids = sorted(set(space_ids))
    if not ids:
        return set()
    locked = list(conn.scalars(text(
        "SELECT sid FROM unnest(CAST(:ids AS integer[])) AS spaces(sid) "
        "WHERE pg_try_advisory_xact_lock_shared(hashtext('convault.space_lifecycle'), sid)"
    ), {"ids": ids}))
    return set(conn.scalars(select(Space.id).where(Space.id.in_(locked), Space.status == "active")))


def _batches(rows, size=16):
    # Bound the number of tenant tables PostgreSQL has to plan in any one statement.
    for start in range(0, len(rows), size):
        yield rows[start:start + size]


# Keep every peer for live lease accounting, but only usable credentials can set a host limit.
_HOST_LIMIT = """CASE WHEN t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > :now)
                      THEN s.host_max_concurrent END AS host_max_concurrent"""


def host_peers(db, host, *, standalone_schema=None):
    prefix = f"{validate_tenant_schema(standalone_schema)}." if standalone_schema is not None else ""
    # Shared agents are accounted for separately using their latest status across projects.
    standalone = "AND t.token_prefix <> 'org-agent'" if standalone_schema is not None else ""
    return db.execute(text(f"""
        SELECT s.token_id, {_HOST_LIMIT} FROM {prefix}executor_status s
        JOIN {prefix}api_tokens t ON t.id=s.token_id
        WHERE s.host_id=:host {standalone}
    """), {"host": host, "now": clock.now()}).all()


def _latest_agent_status(conn, source_schema, source_id, pinned_projects):
    """Compare source and project aliases. Preserve source-first ties for equal timestamps."""
    candidates = [(source_schema, source_id), *((schema, tid) for _, schema, tid, _ in pinned_projects)]
    latest = None
    for batch in _batches(candidates):
        queries, params = [], {"now": clock.now()}
        for i, (schema, tid) in enumerate(batch):
            sc = validate_tenant_schema(schema)
            queries.append(f"SELECT {i} AS priority, s.reported_at, s.host_id, s.max_concurrent, {_HOST_LIMIT} "
                           f"FROM {sc}.executor_status s JOIN {sc}.api_tokens t ON t.id=s.token_id "
                           f"WHERE s.token_id=:tid{i}")
            params[f"tid{i}"] = tid
        query = " UNION ALL ".join(queries) + " ORDER BY reported_at DESC NULLS LAST, priority LIMIT 1"
        row = conn.execute(text(query), params).mappings().first()
        if row is not None and (latest is None or row["reported_at"] > latest["reported_at"]):
            latest = row
    return latest


def _live_attempts(conn, ids_by_schema, *, current_schema=None, work_item_id=None, assignment_id=None):
    """Count leases, including retired credentials. Exclude a replay only in the claiming tenant."""
    now = clock.now()
    active = 0
    for batch in _batches(list(ids_by_schema.items())):
        queries, params = [], {"now": now}
        for i, (schema, tokens) in enumerate(batch):
            sc = validate_tenant_schema(schema)
            params[f"ids{i}"] = list(tokens)
            for table, column, excluded in (("work_runs", "work_item_id", work_item_id),
                                            ("steward_runs", "assignment_id", assignment_id)):
                query = (f"SELECT count(*) FROM {sc}.{table} WHERE executor_token_id=ANY(:ids{i}) "
                         "AND status='active' AND lease_expires_at>:now")
                if sc == current_schema and excluded is not None:
                    query += f" AND {column}<>:{column}"
                    params[column] = excluded
                queries.append(query)
        active += sum(conn.scalars(text(" UNION ALL ".join(queries)), params))
    return active


def _agent_tokens(schema, token_id, retired, pinned):
    ids = defaultdict(set)
    ids[schema].update([token_id, *retired])
    for _, sc, tid, old in pinned:
        ids[sc].update([tid, *(old or [])])
    return ids


def claim_host(db, token_id, fallback):
    """Latest reported host across the source credential and active project aliases."""
    ctx = get_current_tenant()
    if not ctx:
        return fallback
    if ctx.is_space:
        source = db.execute(
            select(User.tenant_schema, AgentCredential.token_id, AgentCredential.agent_id)
            .join(AgentCredential, AgentCredential.owner_user_id == User.id)
            .join(ProjectAgent, ProjectAgent.agent_id == AgentCredential.agent_id)
            .where(ProjectAgent.space_id == ctx.space_id, ProjectAgent.project_token_id == token_id, User.status == "active")
        ).first()
    else:
        source = db.execute(
            select(User.tenant_schema, AgentCredential.token_id, AgentCredential.agent_id)
            .join(AgentCredential, AgentCredential.owner_user_id == User.id)
            .where(AgentCredential.owner_user_id == ctx.user_id, AgentCredential.token_id == token_id, User.status == "active")
        ).first()
    if not source:
        return fallback
    rows = db.execute(select(Space.id, Space.tenant_schema, ProjectAgent.project_token_id, ProjectAgent.retired_token_ids)
                      .join(ProjectAgent, ProjectAgent.space_id == Space.id)
                      .where(ProjectAgent.agent_id == source.agent_id, Space.status == "active")).all()
    pinned_ids = _pin_projects(db, (r[0] for r in rows))
    pinned = [r for r in rows if r[0] in pinned_ids]
    latest = _latest_agent_status(db, source.tenant_schema, source.token_id, pinned)
    return (latest["host_id"] if latest and latest["host_id"] else None) or fallback


def _relevant_host_owner_uids(db, ctx) -> set[int]:
    """Scope host concurrency aggregation to the caller's own account and fellow members of any
    shared organization/space — never across unrelated tenants on the instance."""
    uids: set[int] = set()
    org_ids: set[int] = set()
    if ctx.space_id is not None:
        sp = db.get(Space, ctx.space_id)
        if sp is not None:
            if sp.organization_id is not None:
                org_ids.add(sp.organization_id)
            uids.update(db.scalars(select(SpaceMember.user_id).where(SpaceMember.space_id == sp.id)))
            if sp.kind == "external_room":
                # The invited executor's owner is deliberately not a human member.
                # Still account for work on that host in the provider's other rooms.
                for grant in db.scalars(select(ProjectAgent).where(
                        ProjectAgent.space_id == sp.id, ProjectAgent.revoked_at.is_(None))):
                    if active_participation(db, grant):
                        uids.add(grant.joined_by_user_id)
    elif ctx.user_id is not None:
        uids.add(ctx.user_id)
        org_ids.update(db.scalars(select(OrganizationMember.organization_id).where(
            OrganizationMember.user_id == ctx.user_id
        )))
    if org_ids:
        uids.update(db.scalars(select(OrganizationMember.user_id).where(
            OrganizationMember.organization_id.in_(org_ids)
        )))
    return uids


def shared_host_usage(db, host):
    """Count live leases under the caller's host lock, scoped strictly to the caller's owner/org boundary."""
    ctx = get_current_tenant()
    if not ctx:
        return None
    relevant_uids = _relevant_host_owner_uids(db, ctx)
    if not relevant_uids:
        return None
    creds = db.execute(select(AgentCredential.agent_id, User.tenant_schema, AgentCredential.token_id, AgentCredential.retired_token_ids)
                       .join(User, User.id == AgentCredential.owner_user_id)
                       .where(User.status == "active", AgentCredential.owner_user_id.in_(relevant_uids))).all()
    if not creds:
        return None
    all_agents = {a for a, _, _, _ in creds}
    rows = db.execute(select(ProjectAgent.agent_id, Space.id, Space.tenant_schema,
                             ProjectAgent.project_token_id, ProjectAgent.retired_token_ids)
                      .join(Space, Space.id == ProjectAgent.space_id)
                      .where(ProjectAgent.agent_id.in_(all_agents), Space.status == "active")).all()
    pinned_spaces = _pin_projects(db, (r[1] for r in rows))
    by_agent = defaultdict(list)
    for aid, sid, schema, tid, retired in rows:
        if sid in pinned_spaces:
            by_agent[aid].append((sid, schema, tid, retired))

    shared_source_tokens = {
        (validate_tenant_schema(schema), t)
        for _, schema, tid, retired in creds
        for t in [tid, *(retired or [])]
    }
    ids = defaultdict(set)
    limits = []
    matched = False
    for aid, source_schema, source_id, source_retired in creds:
        source_schema = validate_tenant_schema(source_schema)
        agent_projects = by_agent[aid]
        latest = _latest_agent_status(db, source_schema, source_id, agent_projects)
        if latest and latest["host_id"] == host:
            matched = True
            ids[source_schema].update([source_id, *(source_retired or [])])
            if latest["host_max_concurrent"]:
                limits.append(latest["host_max_concurrent"])
            for _, pschema, tid, retired in agent_projects:
                ids[validate_tenant_schema(pschema)].update([tid, *(retired or [])])
    if not matched:
        return None

    # Include standalone personal or project-local executors sharing this host in any involved schema.
    for schema in list(ids):
        for tid, hlimit in host_peers(db, host, standalone_schema=schema):
            if (schema, tid) not in shared_source_tokens:
                ids[schema].add(tid)
                if hlimit:
                    limits.append(hlimit)
    if ctx.schema not in ids:
        return None
    return _live_attempts(db, ids), min(limits, default=1)


@contextmanager
def shared_claim_lock(p, work_item_id=None, assignment_id=None):
    """Serialize claims across the source and every project of the same agent identity."""
    ctx = get_current_tenant()
    with control_session() as db:
        cred = credential_for(db, p, ctx)
        if cred is None:
            shared = False
        else:
            shared = True
        if shared:
            owner = db.get(User, cred.owner_user_id)
            source_schema = validate_tenant_schema(owner.tenant_schema)
            agent_id, source_id = cred.agent_id, cred.token_id
    if not shared:
        yield
        return
    from ..db import get_claim_lock_engine

    with get_claim_lock_engine().begin() as conn:
        conn.execute(text("SELECT pg_advisory_xact_lock(hashtext('convault.agent_claim'), hashtext(:id))"), {"id": agent_id})
        # Re-read credential + bindings after acquiring the identity lock so concurrent rotations or grants are included.
        cred_row = conn.execute(select(AgentCredential.token_id, AgentCredential.retired_token_ids)
                                .where(AgentCredential.agent_id == agent_id)).first()
        current_source_id = cred_row[0] if cred_row else source_id
        source_retired = list(cred_row[1] or []) if cred_row else []
        rows = conn.execute(select(Space.id, Space.tenant_schema, ProjectAgent.project_token_id, ProjectAgent.retired_token_ids)
                            .join(ProjectAgent, ProjectAgent.space_id == Space.id)
                            .where(ProjectAgent.agent_id == agent_id,
                                   Space.status == "active")).all()
        pinned_ids = _pin_projects(conn, (r[0] for r in rows))
        pinned = [r for r in rows if r[0] in pinned_ids]
        st = _latest_agent_status(conn, source_schema, current_source_id, pinned)
        limit = st["max_concurrent"] if st is not None and st["max_concurrent"] is not None else 1
        if st is not None and st["host_max_concurrent"] is not None:
            limit = min(limit, st["host_max_concurrent"])
        ids = _agent_tokens(source_schema, current_source_id, source_retired, pinned)
        active = _live_attempts(conn, ids, current_schema=ctx.schema, work_item_id=work_item_id,
                                assignment_id=assignment_id)
        if active >= limit:
            raise PermissionDenied("This shared agent is busy in another workspace; finish its active task first")
        yield


def shared_agent_busy_problem(p) -> str | None:
    """Read-only cross-workspace capacity check for `list_my_work` so `convault_workspace.py has-work`
    sees when a shared agent is already at capacity in another workspace instead of spin-looping."""
    ctx = get_current_tenant()
    with control_session() as db:
        cred = credential_for(db, p, ctx)
        if cred is None:
            return None
        owner = db.get(User, cred.owner_user_id)
        if owner is None or owner.status != "active":
            return None
        source_schema = validate_tenant_schema(owner.tenant_schema)
        agent_id, current_source_id = cred.agent_id, cred.token_id
        source_retired = list(cred.retired_token_ids or [])
        rows = db.execute(select(Space.id, Space.tenant_schema, ProjectAgent.project_token_id, ProjectAgent.retired_token_ids)
                          .join(ProjectAgent, ProjectAgent.space_id == Space.id)
                          .where(ProjectAgent.agent_id == agent_id, Space.status == "active")).all()
        pinned_ids = _pin_projects(db, (r[0] for r in rows))
        pinned = [r for r in rows if r[0] in pinned_ids]
        st = _latest_agent_status(db, source_schema, current_source_id, pinned)
        limit = st["max_concurrent"] if st is not None and st["max_concurrent"] is not None else 1
        if st is not None and st["host_max_concurrent"] is not None:
            limit = min(limit, st["host_max_concurrent"])
        ids = _agent_tokens(source_schema, current_source_id, source_retired, pinned)
        active = _live_attempts(db, ids)
        if active >= limit:
            return f"this shared agent is already running {active} task(s) across workspaces (limit {limit})"
    return None


def serialize_claim(fn):
    @wraps(fn)
    def guarded(settings, p, *args, **kwargs):
        with shared_claim_lock(p, kwargs.get("work_item_id"), kwargs.get("assignment_id")):
            return fn(settings, p, *args, **kwargs)
    return guarded
