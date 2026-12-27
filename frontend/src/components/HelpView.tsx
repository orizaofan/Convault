import { useEffect, useMemo, useRef, useState } from "react";
import { HELP_TOPIC_ORDER, type HelpConfig, type HelpTopicId } from "../help/types";
import { tr } from "../i18n";
import HelpArticle, { useHelpDocs } from "./HelpArticle";
import Icon from "./Icon";
import { spaceHash } from "../api";
import { usePhone } from "../layout";

export default function HelpView({
  topic,
  config,
  section,
  backHash,
}: {
  topic: string;
  config: HelpConfig;
  section?: string;
  backHash: string;
}) {
  const docs = useHelpDocs();
  const [query, setQuery] = useState("");
  const phone = usePhone();
  const [topicsOpen, setTopicsOpen] = useState(false);
  const listing = topicsOpen || !!query.trim();
  const contentRef = useRef<HTMLDivElement>(null);
  const activeLink = useRef<HTMLAnchorElement>(null);

  const activeId: HelpTopicId = HELP_TOPIC_ORDER.includes(topic as HelpTopicId)
    ? (topic as HelpTopicId)
    : "getting-started";
  const activeDoc = docs[activeId];

  useEffect(() => {
    if (!section && contentRef.current) contentRef.current.scrollTop = 0;
  }, [activeId, section]);

  const filteredTopics = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return HELP_TOPIC_ORDER;
    return HELP_TOPIC_ORDER.filter((id) => {
      const d = docs[id];
      if (d.title.toLowerCase().includes(q) || d.subtitle.toLowerCase().includes(q)) return true;
      if (d.keywords.some((k) => k.toLowerCase().includes(q))) return true;
      return d.sections.some(
        (s) =>
          s.heading.toLowerCase().includes(q) ||
          s.blocks.some((b) => {
            if (b.kind === "p" || b.kind === "callout") return b.text.toLowerCase().includes(q);
            if (b.kind === "ul" || b.kind === "ol") return b.items.some((it) => it.toLowerCase().includes(q));
            if (b.kind === "code") return b.code.toLowerCase().includes(q);
            if (b.kind === "table") return b.rows.some((r) => r.some((c) => c.toLowerCase().includes(q)));
            return false;
          }),
      );
    });
  }, [docs, query]);

  useEffect(() => {
    const link = activeLink.current;
    const nav = link?.parentElement;
    if (!link || !nav) return;
    const reveal = () => link.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(nav);
    return () => resize.disconnect();
  }, [activeId, filteredTopics, docs]);

  const returnTo = backHash && !backHash.startsWith("#/help") ? backHash : "#/";

  return (
    <div className="help-view">
      <div className="help-body">
        <header className="conv-header">
          <div className="title-wrap">
            <h2>
              <span>{tr("帮助文档")}</span>
            </h2>
          </div>
          <div className="header-actions">
            <a className="btn small help-back" href={returnTo}>
              <Icon name="back" size={16} />{tr("返回")}
            </a>
          </div>
        </header>
        <nav className="help-nav" aria-label={tr("帮助目录")}>
          <div className="input-icon help-nav-search">
            <Icon name="search" size={14} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr("筛选文档…")}
              aria-label={tr("筛选文档…")}
            />
          </div>
          {/* Phones keep the topics folded under the current one instead of in a sideways strip. */}
          <button type="button" className="help-nav-toggle" aria-expanded={listing} onClick={() => setTopicsOpen((v) => !v)}>
            <span>{activeDoc.title}</span>
            <Icon name="chevronDown" size={16} />
          </button>
          <div className="help-nav-list" data-open={listing || undefined}>
            {filteredTopics.map((id) => {
              const d = docs[id];
              return (
                <a
                  key={id}
                  ref={activeId === id ? activeLink : undefined}
                  href={spaceHash(`#/help/${id}`)}
                  onClick={() => {
                    if (!phone) return;
                    setTopicsOpen(false);
                    setQuery("");
                  }}
                  aria-current={activeId === id ? "page" : undefined}
                  className={`help-nav-item ${activeId === id ? "active" : ""}`}
                >
                  <span className={`settings-tab-icon ${d.color}`}>
                    <Icon name={d.icon} size={14} />
                  </span>
                  <span>{d.title}</span>
                </a>
              );
            })}
            {filteredTopics.length === 0 && (
              <div className="list-empty">{tr("没有匹配的帮助专题")}</div>
            )}
          </div>
        </nav>
        <div className="help-content" ref={contentRef}>
          <HelpArticle config={config} doc={activeDoc} anchor={section} />
        </div>
      </div>
    </div>
  );
}
