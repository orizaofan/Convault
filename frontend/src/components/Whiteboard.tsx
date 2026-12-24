import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Message } from "../api";
import { tr } from "../i18n";
import Icon from "./Icon";

type BoardLink = { url: string; kind: "room" | "json" };
type Board = BoardLink & { name: string };

// No preview fetch. The fragment must stay intact when opening or copying the link.
export function boardLink(url: string): BoardLink | null {
  const match = /^https:\/\/excalidraw\.com\/?#(room|json)=[\w-]+,[\w-]+$/.exec(url);
  return match ? { url, kind: match[1] === "room" ? "room" : "json" } : null;
}

// Persist the user's choice in a standard Markdown link with a reserved title.
// A bare URL (or a normal Markdown link) never turns into a card on refresh.
export function boardMessage(text: string): Board | null {
  const match = /^\[((?:[^\[\]\\\r\n]|\\[\\\[\]]){1,80})\]\((\S+) "Excalidraw"\)$/.exec(text);
  if (!match) return null;
  const link = boardLink(match[2]);
  return link && { ...link, name: match[1].replace(/\\([\\\[\]])/g, "$1") };
}

function boardType(link: BoardLink) {
  return link.kind === "room" ? tr("协作白板") : tr("只读快照");
}

export function WhiteboardCard({ board }: { board: Board }) {
  return (
    <a className="board-card" href={board.url} target="_blank" rel="noopener noreferrer">
      <span className="board-symbol"><Icon name="board" size={23} /></span>
      <span className="board-caption">
        <strong dir="auto">{board.name}</strong>
        <span>{boardType(board)} · excalidraw.com</span>
      </span>
      <Icon name="external" size={17} />
    </a>
  );
}

export function BoardShortcut({ link, retryName, onSend }: {
  link: BoardLink;
  retryName?: string;
  onSend: (body: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(retryName ?? "");
  useLayoutEffect(() => {
    const el = dialog.current;
    return () => el?.close();
  }, []);

  return (
    <>
      <button type="button" className="btn small clip-shortcut board-shortcut" onClick={() => dialog.current?.showModal()}>
        <Icon name="board" size={16} />{tr("作为白板发送")}
      </button>
      <dialog ref={dialog} className="dialog board-dialog" aria-labelledby="board-heading"
        onKeyDown={e => e.stopPropagation()}>
        <form onSubmit={e => {
          e.preventDefault();
          const title = (name.trim() || "Excalidraw").replace(/[\\\[\]]/g, "\\$&");
          dialog.current?.close();
          onSend(`[${title}](${link.url} "Excalidraw")`);
        }}>
          <h2 id="board-heading">{tr("发送白板链接")}</h2>
          <div className="dialog-body">
            <p>{boardType(link)} · excalidraw.com</p>
            <label className="field">
              {tr("白板名称（选填）")}
              <input value={name} onChange={e => setName(e.target.value)} maxLength={80}
                autoComplete="off" placeholder="Excalidraw" />
            </label>
            <p>{tr("能阅读这条消息的成员和智能体也能看到完整链接。转发或导出会携带链接，访问权限由白板服务控制。")}</p>
          </div>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => dialog.current?.close()}>{tr("取消")}</button>
            <button type="submit" className="btn primary">{tr("发送白板")}</button>
          </div>
        </form>
      </dialog>
    </>
  );
}

type BoardRow = Pick<Message, "seq" | "text">;
type BoardPage = { items: BoardRow[]; has_more: boolean };

const LiveBoard = lazy(() => {
  // Resolve all font subsets locally before the editor initializes.
  const base = import.meta.env.BASE_URL;
  Object.assign(window, { EXCALIDRAW_ASSET_PATH: base + (import.meta.env.DEV
    ? "node_modules/@excalidraw/excalidraw/dist/dev/" : "board/") });
  return import("./LiveBoard");
});

type ViewProps = {
  focusIds?: string[];
  onSent: (message: Message) => void;
  userId: number | null;
  readOnly: boolean;
  conversationId: string;
  messages: Message[];
  pins: Message[];
  onLocate: (seq: number) => void;
  onClose: () => void;
};

export function BoardView(props: ViewProps) {
  const [links, setLinks] = useState(false);
  return (
    <section className="board-workspace" aria-label={tr("会话白板")}>
      <Suspense fallback={<div className="board-loading" role="status">{tr("正在打开白板…")}</div>}>
        <LiveBoard focusIds={props.focusIds} onSent={props.onSent} cid={props.conversationId} userId={props.userId} readOnly={props.readOnly}
          onLinks={() => setLinks(true)} onClose={props.onClose} />
      </Suspense>
      {links && <ExternalBoards {...props} onClose={() => setLinks(false)} />}
    </section>
  );
}

function ExternalBoards({ conversationId, messages, pins, onLocate, onClose }: ViewProps) {
  const [history, setHistory] = useState<BoardPage>({ items: [], has_more: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const request = useRef(0);
  const load = useCallback(async (before?: number) => {
    const current = ++request.current;
    setLoading(true);
    setError("");
    try {
      const path = "/api/conversations/" + conversationId + "/boards";
      const page = await api<BoardPage>("GET", before ? path + "?before_seq=" + before : path);
      if (request.current !== current) return;
      setHistory(prev => before ? { ...page, items: [...prev.items, ...page.items] } : page);
    } catch (e) {
      if (request.current === current) setError((e as Error).message);
    } finally {
      if (request.current === current) setLoading(false);
    }
  }, [conversationId]);

  // Refresh on a board edit, removal or arrival, not every conversation event.
  const live = messages.filter(m => boardMessage(m.text)).map(m => [m.seq, m.text_revision]).join("|");
  useEffect(() => {
    void load();
    return () => { ++request.current; };
  }, [load, live]);

  const pinned = new Set(pins.map(p => p.seq));
  const boards = new Map<string, { board: Board; seq: number; pinned: boolean }>();
  for (const row of [...pins, ...history.items]) {
    const board = boardMessage(row.text);
    if (board && !boards.has(board.url)) {
      boards.set(board.url, { board, seq: row.seq, pinned: pinned.has(row.seq) });
    }
  }
  return (
    <section className="boards-view" aria-label={tr("外部白板")}>
      <div className="boards-inner">
        <div className="boards-title">
          <h2>{tr("外部白板")}</h2>
          <button className="icon-btn" onClick={() => void load()} aria-label={tr("刷新")} disabled={loading}>
            <Icon name="refresh" />
          </button>
          <button className="link-btn" onClick={onClose}>{tr("返回白板")}</button>
        </div>
        <div className="boards-guide">
          <p>{tr("在 Excalidraw 开启实时协作，把分享链接贴回对话，选择「作为白板发送」。成员就能从这里进入同一间协作室。")}</p>
          <a className="btn" href="https://excalidraw.com/" target="_blank" rel="noopener noreferrer">
            <Icon name="board" size={16} />{tr("打开 Excalidraw")}<Icon name="external" size={14} />
          </a>
        </div>
        {error && <p role="alert" className="error-text">{error}</p>}
        {!loading && !error && !boards.size && <p className="muted">{tr("这个会话还没有共享白板。")}</p>}
        {[...boards.values()].map(({ board, seq, pinned }) => (
          <div className="boards-row" key={seq}>
            <WhiteboardCard board={board} />
            <button className="link-btn small" onClick={() => onLocate(seq)}>
              {pinned && <Icon name="pin" size={14} />}{tr("查看原消息")} #{seq}
            </button>
          </div>
        ))}
        {loading ? <p role="status">{tr("加载中…")}</p> : history.has_more && (
          <button className="btn" onClick={() => void load(history.items[history.items.length - 1].seq)}>{tr("加载更多")}</button>
        )}
      </div>
    </section>
  );
}
