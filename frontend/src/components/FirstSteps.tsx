import { useRef, useState } from "react";
import { tr } from "../i18n";
import { AgentAvatar } from "./Agent";
import Icon from "./Icon";
import "./FirstSteps.css";

export function DemoButton() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [stage, setStage] = useState(0);
  const [limited, setLimited] = useState(false);
  const results = [
    ["metrics", tr("数据分析"), tr("200 次试用中有 12 次上传失败，成功率为 94%。")],
    ["verify", tr("质量复核"), tr("12 次失败都发生在弱网切换时。成功率未达到 99% 的上线目标。")],
    ["plan", tr("产品协调"), limited ? tr("仅向试点组开放，修复断点续传后再复测。") : tr("暂停发布，先复现弱网问题，再做 200 次回归。")],
  ];
  const open = () => { setStage(0); setLimited(false); dialog.current?.showModal(); };
  const close = () => dialog.current?.close();
  return <>
    <button type="button" className="btn" onClick={open}>{tr("体验多人协作")}</button>
    <dialog className="trial" ref={dialog} aria-label={tr("体验多人协作")} onKeyDown={e => e.stopPropagation()}>
      <header><span>{tr("示例项目 · 不连接真实 Bot")}</span>
        <button className="icon-btn" type="button" aria-label={tr("退出示例")} onClick={close}><Icon name="close" size={16}/></button>
      </header>
      <h2>{tr("本周可以发布新版吗？")}</h2>
      <p>{tr("请分析试用数据，核对上线标准，给我发布建议。")}</p>
      <div className="trial-list">{results.map(([id, role, answer], i) => <div key={id}>
        <AgentAvatar seed={id} size={28} />
        <div><strong>{role}</strong><p>{stage > 0 && (i < 2 || stage > 1) ? answer : i === 2 ? tr("负责分工与汇总") : tr("独立核查试用报告")}</p></div>
      </div>)}</div>
      <div aria-live="polite" className="trial-result">
        {stage === 0 ? tr("这次演示只使用虚构数据，退出即清空。")
          : stage === 1 ? tr("协调者想确认，是否允许小范围试点？")
          : stage === 2 ? tr("两项核查已交付，汇总建议等你确认。") : tr("已确认示例成果。接入自己的智能体后，即可在会话中使用 @ 发起协作。")}
      </div>
      <footer>
        {stage === 0 && <button className="btn primary" onClick={() => setStage(1)}>{tr("模拟分工")}</button>}
        {stage === 1 && <><button className="btn primary" onClick={() => { setLimited(true); setStage(2); }}>{tr("允许试点")}</button>
          <button className="btn" onClick={() => { setLimited(false); setStage(2); }}>{tr("必须达标")}</button></>}
        {stage === 2 && <><button className="btn primary" onClick={() => setStage(3)}>{tr("确认示例成果")}</button>
          <button className="btn" onClick={() => setStage(1)}>{tr("修改回答")}</button></>}
        {stage === 3 && <button className="btn primary" onClick={close}>{tr("退出示例")}</button>}
      </footer>
    </dialog>
  </>;
}

export function FirstSteps({ onSpace }: { onSpace?: () => void }) {
  return <div className="first-steps">
    <DemoButton />
    <a className="btn" href="#/settings/tokens?preset=executor">{tr("接入我的智能体")}</a>
    {onSpace && <button type="button" className="btn" onClick={onSpace}>{tr("创建共享空间")}</button>}
  </div>;
}
