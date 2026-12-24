import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RouteVisible } from "../layout";
import { BASE } from "../api";
import { tr } from "../i18n";
import { buildSandboxedHtmlDoc } from "../tabular";
import { confirmDialog } from "./Dialog";

const denyFeatures = [
  "camera", "microphone", "geolocation", "display-capture", "clipboard-read", "clipboard-write",
  "payment", "fullscreen", "usb", "serial", "hid", "autoplay", "publickey-credentials-get",
].map(feature => feature + " 'none'").join("; ");

function RunningPage({ name, srcDoc }: { name: string; srcDoc: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  // The opaque origin alone does not identify this particular launch.
  const [launch] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join(""));
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const timer = window.setTimeout(() => { cleanup(); setFailed(true); }, 10000);
    function ready(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== "null" ||
          event.data !== "convault-html-ready-v2:" + launch || event.ports.length !== 1) return;
      cleanup();
      event.ports[0].postMessage(srcDoc);
      event.ports[0].close();
    }
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener("message", ready);
    }
    window.addEventListener("message", ready);
    return cleanup;
  }, [srcDoc, launch]);

  if (failed) return <p className="text-preview-note" role="alert">{tr("沙盒加载失败，请重新运行或查看原文。")}</p>;
  return <iframe className="sandbox-frame" title={name} ref={frame} sandbox="allow-scripts"
    allow={denyFeatures} referrerPolicy="no-referrer" src={BASE + "/html-sandbox.html#" + launch} />;
}

export default function HtmlPreview({ text, name, complete }: { text: string; name: string; complete: boolean }) {
  const visible = useContext(RouteVisible);
  const [approved, setApproved] = useState<string | null>(null);
  const running = visible && complete && approved === text;
  useLayoutEffect(() => {
    if (!running) setApproved(null);
  }, [running, visible, complete, text]);
  const [generation, setGeneration] = useState(0);
  const srcDoc = useMemo(() => buildSandboxedHtmlDoc(text, running), [text, running]);

  if (!visible) return null;

  async function start() {
    if (await confirmDialog({
      title: tr("运行这个 HTML 文件？"),
      body: tr("仅运行你信任的单文件页面。脚本会在隔离框内运行，外部资源受限。请勿输入密码或敏感资料。关闭后进度不保留。"),
      confirmLabel: tr("运行"),
    })) setApproved(text);
  }

  return <div className="sandbox-wrap">
    <div className="sandbox-controls">
      <span className="muted small">{running ? tr("沙盒运行中") :
        complete ? tr("静态预览 · 脚本已停用") : tr("文件不完整或解码异常，仅静态预览")}</span>
      {running ? <>
        <button className="btn small" onClick={() => setGeneration(n => n + 1)}>{tr("重新运行")}</button>
        <button className="btn small" onClick={() => setApproved(null)}>{tr("停止")}</button>
      </> : complete && <button className="btn small" onClick={start}>{tr("沙盒运行")}</button>}
    </div>
    {running ? <RunningPage key={generation} name={name} srcDoc={srcDoc} /> :
      <iframe className="sandbox-frame" title={name} sandbox="" allow={denyFeatures} referrerPolicy="no-referrer" srcDoc={srcDoc} />}
  </div>;
}
