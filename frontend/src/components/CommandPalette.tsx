import { useContinueTasks } from "./ContinueTasks";
import { KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, Conversation, FileItem, getActiveSpaceId, spaceHash, UserRole, WorkSummary } from "../api";
import { prefersFullMotion, Spring, SPRING_PRESETS } from "../spring";
import { formatBytes, listTime } from "../format";
import { AgentAvatar } from "./Agent";
import Icon, { IconName } from "./Icon";
import { ADMIN_ONLY_TABS, SETTINGS_TABS, SPACE_TABS } from "./settingsTabs";
import { PhaseChip } from "./WorkPanel";
import { foldedIncludes } from "../fold";
import { navigate } from "../layout";
import { HELP_TOPIC_ORDER } from "../help/types";
import { useHelpDocs } from "./HelpArticle";
import { tr, tk, localized } from "../i18n";

// 快速跳转 (Ctrl/⌘+K): a combobox over recent tasks, conversations, settings, help and full-text search.
// Only links: listing a task here reads its summary and marks nothing as seen; opening one is the
// same as opening it from the sidebar. Focus stays in the box; arrows move the highlighted option.

interface Item {
  key: string;
  group: string;
  label: string;
  sub?: string;
  icon?: IconName;
  work?: WorkSummary;
  hash: string;
}

// 搜索 before 新建 so Enter on an unmatched keyword runs full-text search rather than creating an accidental conversation.
const GROUPS = localized([tk("任务"), tk("会话"), tk("文件"), tk("设置"), tk("帮助"), tk("搜索"), tk("新建")]);

export default function CommandPalette({
  activeId,
  readOnly = false,
  role = "user",
  spaceRole,
  onClose,
}: {
  activeId: string | null;
  readOnly?: boolean;
  role?: UserRole;
  spaceRole?: string | null;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const tasks = useContinueTasks().sections?.flatMap(s => s.items) ?? [];
  const [searchedTasks, setSearchedTasks] = useState<WorkSummary[]>([]);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [files, setFiles] = useState<FileItem[]>([]);
  const helpDocs = useHelpDocs();
  const input = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  const ySpring = useRef(new Spring(0, SPRING_PRESETS.pill.stiffness, SPRING_PRESETS.pill.damping, SPRING_PRESETS.pill.mass));
  const hSpring = useRef(new Spring(0, SPRING_PRESETS.pill.stiffness, SPRING_PRESETS.pill.damping, SPRING_PRESETS.pill.mass));
  const placed = useRef(false);
  const prevIndex = useRef(-1);
  const raf = useRef(0);
  const composing = useRef(false);
  const navigated = useRef(false);

  // Focus returns to where it was, unless an option was opened (the new view decides then).
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => {
      if (navigated.current) return;
      // A resize can hide the sidebar opener while the palette is open.
      const targets = [
        back,
        document.querySelector<HTMLElement>("main .conv-title-pill"),
        document.querySelector<HTMLElement>("main header .mobile-back, main header a[href='#/']"),
      ];
      for (const target of targets) {
        if (!target || target === document.body || !target.isConnected || !target.getClientRects().length) continue;
        target.focus({ preventScroll: true });
        if (document.activeElement === target) break;
      }
    };
  }, []);

  // Conversations by title on the server, a few at a time; only the latest request's answer is used.
  const query = q.trim();
  useEffect(() => {
    let live = true;
    if (!query) {
      setFiles([]);
      setSearchedTasks([]);
    }
    const t = setTimeout(() => {
      const p = new URLSearchParams({ archived: "exclude", limit: "8" });
      if (query) p.set("q", query);
      api<{ items: Conversation[] }>("GET", `/api/conversations?${p}`)
        .then((r) => live && setConvs(r.items))
        .catch(() => {});
      if (query) {
        api<{ items: FileItem[] }>("GET", `/api/files?${new URLSearchParams({ q: query, limit: "5" })}`)
          .then((r) => live && setFiles(r.items))
          .catch(() => {});
        api<{ items: WorkSummary[] }>("GET", `/api/work-items?${new URLSearchParams({ q: query, limit: "5" })}`)
          .then((r) => live && setSearchedTasks(r.items))
          .catch(() => {});
      }
    }, query ? 150 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  // The same width / Traditional-Simplified folding as the server's search (fold.ts).
  const has = (...s: (string | null | undefined)[]) => !query || s.some((x) => !!x && foldedIncludes(x, query));
  const mergedTasks = [...new Map([...tasks, ...searchedTasks].map((w) => [w.work_item_id, w])).values()];
  const items: Item[] = [
    ...(readOnly ? [] : [query
      ? { key: "new", group: tr("新建"), label: tr("新建会话「{query}」", { query }), icon: "plus" as IconName, hash: spaceHash(`#/new?${new URLSearchParams({ title: query })}`) }
      : { key: "new", group: tr("新建"), label: tr("新建会话"), icon: "plus" as IconName, hash: spaceHash("#/new") }]),
    ...mergedTasks
      .filter((w) => w.status !== "cancelled" && has(w.title, w.executor?.name, w.conversation_title))
      .slice(0, 5)
      .map((w) => ({
        key: `w-${w.work_item_id}`,
        group: tr("任务"),
        label: w.title,
        sub: [w.executor?.name ?? tr("未指定执行者"), w.conversation_title].filter(Boolean).join(" · "),
        work: w,
        hash: spaceHash(`#/c/${w.conversation_id}/w/${w.work_item_id}`),
      })),
    // Filtered here as well, so the previous answer stays useful while the next one loads.
    ...convs.filter((c) => has(c.title)).slice(0, query ? 8 : 5).map((c) => ({
      key: `c-${c.id}`,
      group: tr("会话"),
      label: c.title,
      sub: tr("{message_count} 条消息 · {v}", { message_count: c.message_count, v: listTime(c.last_message_at ?? c.updated_at) }),
      icon: "folder" as IconName,
      hash: spaceHash(`#/c/${c.id}`),
    })),
    ...(has(tr("全部文件"), tr("文件"), "library", "files")
      ? [{
          key: "lib-home",
          group: tr("文件"),
          label: tr("打开全部文件"),
          sub: tr("浏览全部会话中的文件与产出"),
          icon: "folder" as IconName,
          hash: spaceHash("#/library"),
        }]
      : []),
    ...(query
      ? files.slice(0, 5).map((f) => ({
          key: `f-${f.id}`,
          group: tr("文件"),
          label: f.original_name,
          sub: `${formatBytes(f.size_bytes)}${f.conversation_title ? ` · ${f.conversation_title}` : ""}`,
          icon: "paperclip" as IconName,
          hash: spaceHash(`#/c/${f.conversation_id}/m/${f.message_seq}/a/${f.id}`),
        }))
      : []),
    ...SETTINGS_TABS.filter(([k, label]) => {
      const inSpace = getActiveSpaceId() != null;
      const visible = inSpace
        ? SPACE_TABS.has(k) && (spaceRole === "owner" || !["tokens", "steward"].includes(k))
        : k !== "space" && (role === "admin" || !ADMIN_ONLY_TABS.has(k));
      return visible && has(label, k, tr("设置"));
    }).map(([k, label]) => ({
      key: `s-${k}`,
      group: tr("设置"),
      label,
      icon: "settings" as IconName,
      hash: spaceHash(`#/settings/${k}`),
    })),
    ...(query
      ? HELP_TOPIC_ORDER.map((id) => helpDocs[id])
          .filter((d) => has(d.title, d.subtitle, ...d.keywords, tr("帮助文档"), "help"))
          .slice(0, 4)
          .map((d) => ({
            key: `h-${d.id}`,
            group: tr("帮助"),
            label: d.title,
            sub: d.subtitle,
            icon: "book" as IconName,
            hash: spaceHash(`#/help/${d.id}`),
          }))
      : [{ key: "h-home", group: tr("帮助"), label: tr("帮助文档"), icon: "book" as IconName, hash: spaceHash("#/help") }]),
    ...(query
      ? [
          { key: "q-all", group: tr("搜索"), label: tr("在全部会话中搜索「{query}」", { query }), icon: "search" as IconName, hash: spaceHash(`#/search?${new URLSearchParams({ q: query })}`) },
          ...(activeId ? [{ key: "q-here", group: tr("搜索"), label: tr("在当前会话中搜索「{query}」", { query }), icon: "search" as IconName, hash: spaceHash(`#/search?${new URLSearchParams({ q: query, c: activeId })}`) }] : []),
        ]
      : [{ key: "q-open", group: tr("搜索"), label: tr("打开搜索"), icon: "search" as IconName, hash: spaceHash("#/search") }]),
  ].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
  const current = Math.min(sel, items.length - 1);

  useLayoutEffect(() => {
    const container = list.current;
    const pill = highlight.current;
    if (!container || !pill) return;
    const active = container.querySelector<HTMLElement>(`#cmd-opt-${current}`);
    if (!active) {
      pill.style.opacity = "0";
      container.removeAttribute("data-spring-ready");
      placed.current = false;
      prevIndex.current = -1;
      return;
    }
    const previous = prevIndex.current;
    prevIndex.current = current;
    if (previous !== current) active.scrollIntoView({ block: "nearest" });
    let top = 0;
    let node: HTMLElement | null = active;
    while (node && node !== container) {
      top += node.offsetTop;
      node = node.offsetParent as HTMLElement | null;
    }
    const height = active.offsetHeight;
    if (!height) return;
    container.setAttribute("data-spring-ready", "");
    pill.style.opacity = "1";
    const ys = ySpring.current;
    const hs = hSpring.current;
    const animate = prefersFullMotion();
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    const offScreen = ys.value + hs.value <= viewTop || ys.value >= viewBottom;
    const longJump = container.clientHeight > 0 && Math.abs(top - ys.value) >= container.clientHeight * 0.85;
    const wrapped = previous >= 0 && items.length > 2 &&
      ((previous === 0 && current === items.length - 1) ||
        (previous === items.length - 1 && current === 0));
    if (!placed.current || !animate || offScreen || longJump || wrapped) {
      placed.current = true;
      if (raf.current) {
        cancelAnimationFrame(raf.current);
        raf.current = 0;
      }
      ys.snap(top);
      hs.snap(height);
      pill.style.transform = `translate3d(0, ${top}px, 0)`;
      pill.style.height = `${height}px`;
      return;
    }
    ys.set(top);
    hs.set(height);
    if (raf.current) cancelAnimationFrame(raf.current);
    let lastTime = performance.now();
    const tick = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;
      const y = ys.step(dt);
      const h = hs.step(dt);
      pill.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
      pill.style.height = `${Math.max(1, h).toFixed(2)}px`;
      if (ys.atRest() && hs.atRest()) {
        ys.snap(ys.target);
        hs.snap(hs.target);
        pill.style.transform = `translate3d(0, ${ys.target}px, 0)`;
        pill.style.height = `${hs.target}px`;
        raf.current = 0;
      } else {
        raf.current = requestAnimationFrame(tick);
      }
    };
    raf.current = requestAnimationFrame(tick);
    return () => {
      if (raf.current) {
        cancelAnimationFrame(raf.current);
        raf.current = 0;
      }
    };
  }, [current, items.length, query]);

  function open(it: Item) {
    navigated.current = true;
    onClose();
    navigate(it.hash);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    // Enter that commits an IME candidate (Safari reports keyCode 229 after compositionend) stays in the box.
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = items.length;
      if (n) setSel((current + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (items[current]) open(items[current]);
    }
  }

  function onDialogKey(e: KeyboardEvent<HTMLDivElement>) {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Tab") {
      e.preventDefault();
      (document.activeElement === input.current ? close.current : input.current)?.focus();
    }
  }

  return (
    <div className="dialog-backdrop cmd-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmd-palette" role="dialog" aria-modal="true" aria-label={tr("快速跳转")} onKeyDown={onDialogKey}>
        <div className="cmd-head">
          <Icon name="search" size={18} />
          <input
            ref={input}
            className="cmd-input"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmd-list"
            aria-autocomplete="list"
            aria-activedescendant={current >= 0 ? `cmd-opt-${current}` : undefined}
            aria-label={tr("跳转到任务、会话或设置")}
            placeholder={tr("搜索或跳转")}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={() => (composing.current = false)}
            onKeyDown={onKeyDown}
          />
          <button ref={close} type="button" className="icon-btn cmd-close" aria-label={tr("关闭")} onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="cmd-list" id="cmd-list" ref={list} role="listbox" aria-label={tr("跳转目标")}>
          <div ref={highlight} className="cmd-highlight" aria-hidden="true" />
          {GROUPS.map((g) => {
            const inGroup = items.map((it, i) => [it, i] as const).filter(([it]) => it.group === g);
            if (!inGroup.length) return null;
            return (
              <div key={g} role="group" aria-labelledby={`cmd-g-${g}`}>
                <div className="cmd-group-label" id={`cmd-g-${g}`} role="presentation">
                  {g}
                </div>
                {inGroup.map(([it, i]) => (
                  <div
                    key={it.key}
                    id={`cmd-opt-${i}`}
                    role="option"
                    aria-selected={i === current}
                    className={`cmd-item ${i === current ? "active" : ""}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => i !== current && setSel(i)}
                    onClick={() => open(it)}
                  >
                    {it.work ? (
                      it.work.executor ? <AgentAvatar seed={it.work.executor.token_id} size={24} /> : <span className="agent-avatar empty" aria-hidden />
                    ) : (
                      <span className="cmd-item-icon" aria-hidden="true">
                        <Icon name={it.icon ?? "search"} size={16} />
                      </span>
                    )}
                    <span className="cmd-item-body">
                      <span className="cmd-item-title">{it.label}</span>
                      {it.sub && <span className="cmd-item-sub">{it.sub}</span>}
                    </span>
                    {it.work && <PhaseChip w={it.work} readOnly={readOnly} variant="list" />}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
        <div className="cmd-foot muted small" aria-hidden="true">{tr("↑↓ 选择 · Enter 打开 · Esc 关闭")}</div>
      </div>
    </div>
  );
}
