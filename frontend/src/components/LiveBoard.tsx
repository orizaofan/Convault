import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import "./LiveBoard.css";
import { locale, tr } from "../i18n";
import { scopedPrefix } from "../storageScope";
import { isPhone } from "../layout";
import Icon from "./Icon";
import type { Message } from "../api";
import BoardShare, { type Selection } from "./BoardShare";
import { BoardSync, initialStatus, readView } from "./boardSync";
import { Previews } from "./boardPreview";

const options = {
  tools:{image:false},
  canvasActions:{
    changeViewBackgroundColor:false, clearCanvas:false, export:false, loadScene:false,
    saveToActiveFile:false, toggleTheme:false, saveAsImage:false,
  },
} as const;

type Props = {
  focusIds?: string[];
  onSent: (message: Message) => void;
  cid:string; userId:number|null; readOnly:boolean; onLinks:()=>void; onClose:()=>void };

export default function LiveBoard({cid,userId,readOnly,onLinks,onClose,focusIds,onSent}:Props) {
  const [api,setApi] = useState<ExcalidrawImperativeAPI|null>(null);
  const ref = useRef<BoardSync>();
  const overlay = useRef<SVGSVGElement>(null);
  const [s,setStatus] = useState(initialStatus);
  const [selected,setSelected] = useState(false);
  const [selection,setSelection] = useState<Selection>();
  const locked = readOnly || !s.writable;
  const ready = s.connected && !s.pending && !s.conflicts && !s.localError;
  function capture() {
    try {
      const frozen = ref.current?.capture();
      if (frozen) setSelection(frozen);
      else api?.setToast({message:tr("请等待白板同步后再发送。")});
    } catch (error) { api?.setToast({message:(error as Error).message}); }
  }
  useLayoutEffect(()=>{
    if (locked && selection) {
      ref.current?.endCapture();
      setSelection(undefined);
    }
  },[locked,selection]);
  const [roster,setRoster] = useState(false);
  const key = scopedPrefix("convault.board.") + cid;
  const initial = useMemo(()=>({appState:{...readView(key),currentItemRoughness:1}}),[key]);
  useLayoutEffect(()=>{
    if (!api || !userId || !overlay.current) return;
    const sync = new BoardSync(api,key,cid,userId,setStatus,new Previews(overlay.current));
    ref.current = sync;
    return ()=>{sync.destroy(); ref.current=undefined;};
  },[api,key,cid,userId]);
  useLayoutEffect(()=>{
    if (!api || !s.loaded || locked) return;
    if (isPhone()) api.setActiveTool({type:"hand"});
    function undo(e: KeyboardEvent) {
      if (!(e.ctrlKey || e.metaKey) || !["z","y"].includes(e.key.toLowerCase()) ||
          (e.target as HTMLElement)?.closest("input, textarea, [contenteditable=true]")) return;
      e.preventDefault();
      e.stopPropagation();
      ref.current?.history(e.shiftKey || e.key.toLowerCase()==="y");
    }
    window.addEventListener("keydown",undo,true);
    return ()=>window.removeEventListener("keydown",undo,true);
  },[api,s.loaded,locked]);

  useLayoutEffect(()=>{
    if (!api || !s.loaded || !focusIds?.length) return;
    const id = requestAnimationFrame(()=>{
      const ids = new Set(focusIds);
      const all = api.getSceneElements();
      const shapes = all.filter(e=>ids.has(e.id));
      if (shapes.length) api.scrollToContent(shapes,{fitToViewport:true,viewportZoomFactor:0.6,maxZoom:2});
      else if (all.length) api.scrollToContent(all,{fitToContent:true});
      if (shapes.length < ids.size) api.setToast({message:shapes.length
        ? tr("部分图形已删除，已定位到其余图形。") : tr("原选区已删除，正在显示当前白板。")});
    });
    return ()=>cancelAnimationFrame(id);
  },[api,s.loaded,focusIds]);

  const status = s.denied ? tr("无法访问白板") : s.localError ? tr("本机暂存失败，请勿离开") :
    !s.connected ? (s.pending ? tr("离线 · {n} 项未同步",{n:s.pending}) : tr("正在连接白板…")) :
    locked ? tr("只读白板") : s.pending ? tr("正在保存…") : s.conflicts ? tr("有未合并的改动") : tr("已保存");
  const dark = document.documentElement.dataset.theme === "dark" ||
    (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const unsupported = () => api?.setToast({message:tr("暂不支持这种内容，请先发到对话。")});
  return <>
    <div className="drawing-bar">
      <button type="button" className="drawing-presence" onClick={()=>setRoster(!roster)} aria-expanded={roster}
        disabled={!s.people.length} title={s.people.join(" · ")}>
        <span className={s.connected ? "dot live" : "dot"} />{tr("{n} 人在线",{n:s.people.length})}
      </button>
      <span className="drawing-status" role="status">{status}</span>
      <div className="drawing-actions">
        {!locked && <>
          <button className="icon-btn" disabled={!s.canUndo} onClick={()=>ref.current?.history(false)}
            aria-label={tr("撤销我的操作")} title={tr("撤销我的操作")}><Icon name="undoBoard" /></button>
          <button className="icon-btn" disabled={!s.canRedo} onClick={()=>ref.current?.history(true)}
            aria-label={tr("重做我的操作")} title={tr("重做我的操作")}><Icon name="redoBoard" /></button>
        </>}
        <button className="icon-btn" disabled={!s.loaded || s.empty}
          onClick={()=>api?.scrollToContent(api.getSceneElements(),{fitToContent:true,animate:true})}
          title={tr("适应画布")} aria-label={tr("适应画布")}><Icon name="expand" size={16} /></button>
        <button className="icon-btn" onClick={onLinks} aria-label={tr("外部白板")} title={tr("外部白板")}><Icon name="external" size={16} /></button>
        <button className="link-btn small board-back" onClick={onClose}>{tr("返回对话")}</button>
      </div>
      {roster && <div className="drawing-roster">{s.people.map((name,i)=><div key={i}>{name}</div>)}</div>}
    </div>
    {s.conflicts > 0 && <div className="drawing-conflict" role="alert">
      <span>{tr("部分改动未合并，已保留本机副本。")}</span>
      <button className="link-btn" onClick={()=>ref.current?.recover()}>{tr("下载本机副本")}</button>
      <button className="link-btn" onClick={()=>ref.current?.dismiss()}>{tr("丢弃副本")}</button>
    </div>}
    <div className="drawing-stage"
      onDragOverCapture={e=>{e.preventDefault(); e.stopPropagation();}}
      onDropCapture={e=>{e.preventDefault(); e.stopPropagation(); unsupported();}}
      onPasteCapture={e=>{if(e.clipboardData.files.length){e.preventDefault(); e.stopPropagation(); unsupported();}}}>
      {!s.denied && <Excalidraw excalidrawAPI={setApi} initialData={initial} langCode={locale()==="zh" ? "zh-CN":"en"}
        theme={dark ? "dark" : "light"} UIOptions={options} viewModeEnabled={locked} handleKeyboardGlobally={false}
        autoFocus={false} isCollaborating onChange={(_,state)=>{
          ref.current?.changed();
          const visible = !state.editingTextElement && !state.newElement && Object.keys(state.selectedElementIds).length > 0;
          if (visible !== selected) setSelected(visible);
        }}
        onPointerUpdate={({pointer,button})=>ref.current?.preview(pointer.x,pointer.y,button==="down")}
        validateEmbeddable={false}
        onPaste={(_data,e)=>{if(e?.clipboardData?.files.length){unsupported();return false;} return true;}} />}
      {!locked && selected && !selection && <button type="button" className="btn primary share-selection"
        disabled={!ready} onClick={capture}><Icon name="arrowUp" size={16} />{tr("发送选区到对话")}</button>}
      {!locked && selection && <BoardShare cid={cid} selection={selection} ready={ready} stale={s.staleSelection}
        close={()=>{ ref.current?.endCapture(); setSelection(undefined); }} sent={onSent} />}
      <svg className="drawing-previews" ref={overlay} aria-hidden="true" />
      {(!s.loaded || s.denied) && <div className="board-loading">{status}</div>}
      {s.loaded && s.empty && !locked && <div className="drawing-guide">
        <Icon name="board" size={30} />
        <strong>{tr("和会话成员一起画")}</strong>
        <span>{isPhone() ? tr("默认拖动画布，选工具开始画，双指缩放。") : tr("选择上方工具开始，改动将自动保存。")}</span>
      </div>}
    </div>
  </>;
}
