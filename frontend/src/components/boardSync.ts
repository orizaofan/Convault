import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import type { AppState, ExcalidrawImperativeAPI, SocketId, Collaborator } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement as Shape } from "@excalidraw/excalidraw/element/types";
import { csrf, url } from "../api";
import { uuid } from "../format";
import { tr } from "../i18n";
import { outline, Previews } from "./boardPreview";

type Value = Shape | null;
type Change = { id: string; base: string | null; value: Value };
type Op = { id: string; changes: Change[] };
type Row = { id: string; rev: string; seq: number; value: Value };
type Entry = { revisions: string[]; before: Value[]; after: Change[] };
type Receipt = { id: string; seq: number | null };
type Frame =
  | {type:"ready"; changes: Row[]; writable: boolean; peer: string}
  | {type:"access"; writable: boolean}
  | {type:"people"; people: Record<string, string>}
  | {type:"preview"; peer: string; point: [number,number]; path: [number,number][]; down: boolean}
  | {type:"changes"; changes: Row[]; peer: string}
  | {type:"ack"; changes: Row[]; receipts: Receipt[]}
  | {type:"invalid"};
export type BoardStatus = {
  connected: boolean; loaded: boolean; denied: boolean; writable: boolean; localError: boolean;
  staleSelection: boolean; pending: number; people: string[]; canUndo: boolean; canRedo: boolean; conflicts: number; empty: boolean;
};
export const initialStatus: BoardStatus = {
  connected:false, loaded:false, denied:false, writable:false, localError:false, pending:0,
  staleSelection:false, people:[], canUndo:false, canRedo:false, conflicts:0, empty:true,
};
const types = new Set(["rectangle","diamond","ellipse","line","arrow","text","freedraw"]);
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
function read<T>(key: string): T | null {
  try { return JSON.parse(sessionStorage.getItem(key) || "null"); } catch { return null; }
}
type View = Pick<AppState,"scrollX"|"scrollY"|"zoom">;
export const readView = (key: string) => read<View>(key + ".view");

// Keep confirmed state separate from pending local operations and the possibly
// half-finished gesture on the canvas. Excalidraw mutates its own object instances.
export class BoardSync {
  private socket?: WebSocket;
  private stopped = false;
  private loaded = false;
  private connected = false;
  private writable = false;
  private denied = false;
  private localError = false;
  private dirty = false;
  private lastSeq = 0;
  private sent = 0;
  private sentAt = 0;
  private retry = 0;
  private timer = 0;
  private flushTimer = 0;
  private heartbeat = 0;
  private lastPreview = -Infinity;
  private lastOutline = -Infinity;
  private lastReceived = 0;
  private self = "";
  private peers: Record<string,string> = {};
  private cursors = new Map<SocketId,Collaborator>();
  private sharing?: Record<string,string>;
  private confirmed = new Map<string,Row>();
  private shown = new Map<string,{rev:string; value:Value}>();
  private pending: Op[] = [];
  private conflicts: Op[] = [];
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  private previous = "";
  private painting = false;
  private deferred = false;
  private fitFirst = false;
  private path: string;
  constructor(private api: ExcalidrawImperativeAPI, private key: string, cid: string,
              private user: number, private update: (s: BoardStatus) => void, private previews: Previews) {
    const endpoint = new URL(url(`/api/conversations/` + cid + "/board/live"), location.href);
    endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    this.path = endpoint.href;
    const saved = read<{pending:Op[]; conflicts:Op[]}>(key);
    this.pending = saved?.pending || [];
    this.conflicts = saved?.conflicts || [];
    this.fitFirst = !readView(key) && !this.pending.length;
    this.connect();
    window.addEventListener("offline", this.offline);
    window.addEventListener("online", this.wake);
    window.addEventListener("pagehide", this.save);
    window.addEventListener("beforeunload", this.warn);
    document.addEventListener("visibilitychange", this.visibility);
    this.heartbeat = window.setInterval(this.check, 5000);
  }

  private status() {
    const s: BoardStatus = {
      staleSelection:!!this.sharing && Object.entries(this.sharing).some(([id,rev])=>this.confirmed.get(id)?.rev !== rev),
      connected:this.connected, loaded:this.loaded, denied:this.denied, writable:this.writable,
      people:Object.values(this.peers), pending:this.pending.length + Number(this.dirty),
      localError:this.localError, canUndo:!!this.undoStack.length, canRedo:!!this.redoStack.length,
      conflicts:this.conflicts.length, empty:!this.api.getSceneElements().length,
    };
    const fingerprint = JSON.stringify(s);
    if (!this.stopped && fingerprint !== this.previous) {
      this.previous = fingerprint;
      this.update(s);
    }
  }

  private persist() {
    try {
      if (this.pending.length || this.conflicts.length) {
        sessionStorage.setItem(this.key, JSON.stringify({pending:this.pending, conflicts:this.conflicts}));
      } else sessionStorage.removeItem(this.key);
      this.localError = false;
    } catch { this.localError = !!(this.pending.length || this.conflicts.length); }
  }

  private save = () => {
    if (!this.loaded || this.denied) return;
    this.collect();
    const {scrollX,scrollY,zoom} = this.api.getAppState();
    try { sessionStorage.setItem(this.key + ".view", JSON.stringify({scrollX,scrollY,zoom})); } catch { /* optional */ }
  };
  private warn = (event: BeforeUnloadEvent) => {
    this.save();
    if (this.pending.length || this.localError) { event.preventDefault(); event.returnValue = ""; }
  };
  private visibility = () => { if (document.hidden) this.save(); else this.wake(); };
  private offline = () => {
    clearTimeout(this.timer);
    this.socket?.close();
  };
  private check = () => {
    // Presence and cursor frames can still arrive when a commit receipt was lost.
    // Reconnect and replay the same operation IDs, keeping pending edits on disk.
    const now = Date.now();
    if (this.socket && (now - this.lastReceived > 22000 || (this.sent && now - this.sentAt > 22000))) {
      this.socket.close();
    }
  };
  private wake = () => {
    this.check();
    if (!this.socket || this.socket.readyState === WebSocket.CLOSED) this.connect();
  };
  destroy() {
    this.save();
    this.stopped = true;
    this.previews.destroy();
    this.socket?.close();
    clearInterval(this.heartbeat);
    clearTimeout(this.timer);
    clearTimeout(this.flushTimer);
    window.removeEventListener("offline", this.offline);
    window.removeEventListener("online", this.wake);
    window.removeEventListener("pagehide", this.save);
    window.removeEventListener("beforeunload", this.warn);
    document.removeEventListener("visibilitychange", this.visibility);
  }

  private connect() {
    if (this.stopped || this.denied || !navigator.onLine) return;
    clearTimeout(this.timer);
    const socket = this.socket = new WebSocket(this.path);
    this.lastReceived = Date.now();
    socket.onopen = () => socket.send(JSON.stringify({csrf:csrf(), user:this.user, after:this.lastSeq}));
    socket.onmessage = e => {
      if (this.stopped || socket !== this.socket) return;
      this.lastReceived = Date.now();
      this.receive(JSON.parse(e.data));
    };
    socket.onclose = e => {
      if (this.stopped || socket !== this.socket) return;
      this.connected = false;
      this.sent = 0;
      this.peers = {};
      this.cursors.clear();
      this.previews.destroy();
      if (e.code === 4403) {
        this.denied = true;
        this.writable = false;
        this.api.resetScene();
        this.confirmed.clear();
        this.shown.clear();
        this.undoStack = [];
        this.redoStack = [];
        this.conflicts = [];
        this.pending = [];
        this.persist();
      } else {
        if (this.loaded) this.renderCursors();
        this.timer = window.setTimeout(() => this.connect(), Math.min(10000, 600 * 2 ** this.retry++) + Math.random()*350);
      }
      this.status();
    };
  }

  private receive(frame: Frame) {
    // Capture a just-finished gesture against the revision the user actually saw.
    if (this.flushTimer && !this.busy() && ["changes","ready","ack","invalid"].includes(frame.type)) {
      clearTimeout(this.flushTimer);
      this.flushTimer = 0;
      this.collect();
    }
    switch (frame.type) {
      case "preview":
        this.previews.show(frame.peer,frame.path,this.api);
        this.cursors.set(frame.peer as SocketId, {
          username:this.peers[frame.peer], pointer:{x:frame.point[0],y:frame.point[1],tool:"pointer"},
          button:frame.down ? "down" : "up",
        });
        this.renderCursors();
        return;
      case "people":
        this.peers = frame.people;
        for (const id of this.cursors.keys()) if (!this.peers[id]) this.cursors.delete(id);
        this.renderCursors();
        break;
      case "access":
        if (!frame.writable && this.writable) {
          this.collect();
          this.sent = 0;
          this.conflicts.push(...this.pending.splice(0));
          this.persist();
          this.undoStack = [];
          this.redoStack = [];
          this.paint();
        }
        this.writable = frame.writable;
        break;
      case "invalid":
        this.conflicts.push(...this.pending.splice(0,this.sent));
        this.sent = 0;
        this.persist();
        this.paint();
        break;
      case "ready":
        this.connected = true;
        this.self = frame.peer;
        this.retry = this.sent = 0;
        this.writable = frame.writable;
        if (!this.writable && this.pending.length) {
          this.conflicts.push(...this.pending.splice(0));
          this.persist();
        }
        this.apply(frame.changes);
        this.loaded = true;
        this.paint();
        break;
      case "changes":
        this.previews.clear(frame.peer);
        this.apply(frame.changes);
        this.paint();
        break;
      case "ack": {
        const ids = new Set(frame.receipts.map(r => r.id));
        if (!this.sent || frame.receipts.length !== this.sent ||
            this.pending.slice(0, this.sent).some(op => !ids.has(op.id))) {
          this.socket?.close();
          return;
        }
        this.apply(frame.changes);
        const rejected = new Set(frame.receipts.filter(r=>r.seq === null).map(r=>r.id));
        const completed = this.pending.splice(0, this.sent);
        this.sent = 0;
        if (rejected.size) {
          this.conflicts.push(...completed.filter(op=>rejected.has(op.id)));
          this.undoStack = this.undoStack.filter(e=>!e.revisions.some(id=>rejected.has(id)));
          this.redoStack = [];
          this.paint();
        }
        this.persist();
        break;
      }
    }
    this.status();
    this.send();
  }

  private apply(rows: Row[]) {
    for (const row of rows) {
      if ((this.confirmed.get(row.id)?.seq ?? 0) < row.seq) this.confirmed.set(row.id,row);
      this.lastSeq = Math.max(this.lastSeq,row.seq);
    }
  }

  private send() {
    if (this.sent || !this.connected || !this.writable || !this.pending.length || this.socket?.readyState !== WebSocket.OPEN) return;
    const ops = [];
    let bytes = 0;
    for (const op of this.pending) {
      const size = JSON.stringify(op).length;
      if (ops.length && (ops.length >= 16 || bytes+size > 900000)) break;
      if (size > 1800000) {
        this.conflicts.push(this.pending.shift()!);
        this.persist();
        this.paint();
        this.status();
        queueMicrotask(()=>this.send());
        return;
      }
      bytes += size;
      ops.push(op);
    }
    this.sentAt = Date.now();
    this.sent = ops.length;
    this.socket.send(JSON.stringify({type:"commit",ops}));
  }

  private renderCursors() {
    this.api.updateScene({collaborators:new Map(this.cursors), captureUpdate:CaptureUpdateAction.NEVER});
  }
  preview(x: number, y: number, down: boolean) {
    if (!this.connected || !this.self || !this.writable || this.socket?.readyState !== WebSocket.OPEN ||
        this.socket.bufferedAmount > 32768) return;
    // A hover immediately before drawing must not consume the first outline.
    const now = performance.now();
    if (now - this.lastOutline < 40 || (!down && now - this.lastPreview < 40)) return;
    const path = down ? outline(this.api) : [];
    if (!path.length && now - this.lastPreview < 40) return;
    this.lastPreview = now;
    if (path.length) this.lastOutline = now;
    this.socket.send(JSON.stringify({type:"preview",point:[x,y],down,path}));
  }

  private busy() {
    const a = this.api.getAppState();
    return a.cursorButton === "down" || !!a.editingTextElement || !!a.newElement || !!a.multiElement;
  }

  private paint() {
    if (this.loaded && (this.busy() || this.dirty)) {
      this.deferred = true;
      return;
    }
    this.deferred = false;
    const next = new Map<string,{rev:string; value:Value}>(this.confirmed);
    for (const op of this.pending) {
      for (const c of op.changes) {
        if ((next.get(c.id)?.rev ?? null) === c.base) next.set(c.id,{rev:op.id, value:c.value});
      }
    }
    this.shown = next;
    const elements: Shape[] = [];
    for (const {value} of next.values()) if (value) elements.push(copy(value));
    elements.sort((a,b)=>a.index === b.index ? (a.id < b.id ? -1 : 1) : a.index < b.index ? -1 : 1);
    this.painting = true;
    try {
      this.api.updateScene({elements,captureUpdate:CaptureUpdateAction.NEVER});
      // Concurrent inserts can share a layer index. Excalidraw repairs these
      // locally, changing the nonce. The repair is not a user edit or undo step.
      for (const shape of this.api.getSceneElements()) {
        const row = next.get(shape.id);
        if (row?.value && row.value.versionNonce !== shape.versionNonce) {
          next.set(shape.id,{rev:row.rev,value:copy(shape)});
        }
      }
    } finally { this.painting = false; }
    if (this.fitFirst && elements.length) {
      this.fitFirst = false;
      requestAnimationFrame(()=>{
        if (!this.stopped && !this.busy() && this.api.getSceneElements().length) {
          this.api.scrollToContent(this.api.getSceneElements(),{fitToContent:true});
        }
      });
    }
  }

  changed = () => {
    if (!this.loaded || !this.writable || this.painting || this.denied || this.stopped) return;
    if (this.busy()) {
      if (!this.dirty && (this.api.getAppState().newElement || this.api.getAppState().editingTextElement)) {
        this.dirty = true;
        this.status();
      }
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = window.setTimeout(()=>{
      this.flushTimer = 0;
      if (!this.busy()) this.collect();
    },35);
  };

  private collect() {
    if (!this.loaded || !this.writable || this.denied) return;
    const changes: Change[] = [];
    const seen = new Set<string>();
    let unsupported = false;
    for (const shape of this.api.getSceneElements()) {
      if (!types.has(shape.type)) { unsupported = true; continue; }
      const old = this.shown.get(shape.id);
      seen.add(shape.id);
      if (old?.value && old.value.versionNonce === shape.versionNonce) continue;
      const value = copy({...shape, link:null, customData:undefined});
      changes.push({id:shape.id,base:old?.rev ?? null,value});
    }
    for (const [id,entry] of this.shown) {
      if (entry.value && !seen.has(id)) changes.push({id,base:entry.rev,value:null});
    }
    const changed = this.dirty;
    this.dirty = false;
    if (changes.length) {
      this.fitFirst = false;
      const before = changes.map(c=>this.shown.get(c.id)?.value ?? null);
      const op = this.enqueue(changes);
      this.undoStack.push({revisions:changes.map(()=>op),before,after:changes});
      if (this.undoStack.length > 80) this.undoStack.shift();
      this.redoStack = [];
    }
    if (unsupported) this.api.setToast({message:tr("暂不支持这种内容，请先发到对话。")});
    if (unsupported || this.deferred) this.paint();
    if (changed || changes.length || unsupported) this.status();
  }

  private enqueue(changes: Change[]) {
    const id = uuid();
    for (const change of changes) this.shown.set(change.id,{rev:id,value:change.value});
    this.pending.push({id,changes});
    this.persist();
    this.send();
    return id;
  }

  capture() {
    if (!this.loaded || !this.writable || this.busy() || this.stopped || this.denied) return;
    this.collect();
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN || this.pending.length ||
        this.conflicts.length || this.dirty || !navigator.onLine) return;
    const selected = this.api.getAppState().selectedElementIds;
    const elements = this.api.getSceneElements().filter(e => selected[e.id] ||
      (e.type === "text" && e.containerId && selected[e.containerId]));
    if (!elements.length) return;
    if (elements.length > 256) throw new Error(tr("请缩小选区，最多分享 256 个图形。"));
    const revisions: Record<string,string> = Object.create(null);
    for (const e of elements) {
      const row = this.confirmed.get(e.id);
      if (!row?.value || row.rev !== this.shown.get(e.id)?.rev) return;
      revisions[e.id] = row.rev;
    }
    // Freeze the server-confirmed versions in the current stacking order, never a live gesture.
    const frozen = elements.map(e => copy(this.confirmed.get(e.id)!.value!));
    this.sharing = revisions;
    this.status();
    return {elements:frozen, version:this.lastSeq, revisions};
  }

  endCapture() {
    this.sharing = undefined;
    this.status();
  }

  history(redo: boolean) {
    if (!this.writable || this.busy()) return;
    this.collect();
    const from = redo ? this.redoStack : this.undoStack;
    const to = redo ? this.undoStack : this.redoStack;
    const entry = from.pop();
    if (!entry) return;
    if (entry.after.some((c,i)=>this.shown.get(c.id)?.rev !== entry.revisions[i])) {
      this.api.setToast({message:tr("图形已被其他人修改，已保留最新版本。")});
    } else {
      const changes = entry.after.map((c,i)=>({id:c.id,base:entry.revisions[i],value:redo ? c.value : entry.before[i]}));
      const op = this.enqueue(changes);
      to.push({...entry,revisions:changes.map(()=>op)});
      // An inverse operation creates a fresh revision even when it restores the
      // previous geometry. Only advance an earlier entry for the same local value.
      for (const change of changes) {
        for (let i = from.length-1; i >= 0; i--) {
          const other = from[i];
          const index = other.after.findIndex(c=>c.id===change.id);
          if (index < 0) continue;
          const expected = redo ? other.before[index] : other.after[index].value;
          if (expected?.versionNonce === change.value?.versionNonce) other.revisions[index] = op;
          break;
        }
      }
      this.paint();
    }
    this.status();
  }

  recover() {
    const blob = new Blob([JSON.stringify({type:"excalidraw",version:2,elements:
      this.conflicts.flatMap(op=>op.changes.flatMap(c=>c.value ? [c.value] : []))})],{type:"application/json"});
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "board-local.excalidraw";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  }
  dismiss() {
    this.conflicts = [];
    this.persist();
    this.status();
  }
}
