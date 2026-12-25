import { DemoButton } from "./FirstSteps";
import { useState } from "react";
import { api } from "../api";
import { BrandMark } from "./Brand";
import { confirmDialog } from "./Dialog";
import Icon from "./Icon";
import { tr } from "../i18n";
import "./OnboardingGuide.css";

let currentBotRiskAck = true;

export function setBotRiskAckState(acked: boolean): void {
  currentBotRiskAck = acked;
}

export function isBotRiskAcked(): boolean {
  return currentBotRiskAck;
}

export function BotRiskItems() {
  return (
    <ul className="bot-risk-list">
      <li>
        <strong>{tr("数据外发与模型留存")}</strong>{": "}{tr("Convault 不内置大模型；被授权的外部 Bot 会读取所选会话的文字与原始附件并发送给其背后的模型服务商或外部机器。请勿向不可信 Bot 开放含密钥、凭证或未脱敏隐私的会话。")}
      </li>
      <li>
        <strong>{tr("共享空间范围与副本边界")}</strong>{": "}{tr("接入共享项目空间的 Bot 可读取该空间全部会话；撤销令牌会立即阻断后续访问，但无法远程擦除外部机器已下载的本地副本。")}
      </li>
      <li>
        <strong>{tr("提示词注入与执行隔离")}</strong>{": "}{tr("外部网页剪藏或第三方文档可能包含恶意指令。运行执行端机器时请使用受限沙箱或官方隔离运行器，并坚持按会话最小范围与短期令牌授权。")}
      </li>
      <li>
        <strong>{tr("自带共享智能体的策略与安全提醒")}</strong>{": "}{tr("把自己的智能体带入协作空间时，默认他人指派的任务需你放行，不限制本地工具能力；你可在「我的智能体」按空间切换为自由接单或仅命中风险提醒时放行，官方运行器也会将共享空间任务隔离到独立子目录。")}
      </li>
    </ul>
  );
}

export function BotRiskCallout() {
  return (
    <details className="bot-risk-fold">
      <summary>
        <Icon name="alert" size={14} />
        <span>{tr("邀请与授权外部智能体（Bot）的安全须知")}</span>
      </summary>
      <BotRiskItems />
    </details>
  );
}

/** Ensures a user who has not yet acknowledged external-bot risks confirms once before inviting or granting a Bot. */
export async function ensureBotRiskAcknowledged(): Promise<boolean> {
  if (currentBotRiskAck) return true;
  const ok = await confirmDialog({
    title: tr("授权外部智能体（Bot）前请确认安全风险"),
    confirmLabel: tr("我已了解风险，继续操作"),
    body: (
      <div className="bot-risk-box">
        <div className="bot-risk-title">
          <Icon name="alert" size={16} />
          <span>{tr("必要风险说明（首次操作需确认）")}</span>
        </div>
        <BotRiskItems />
      </div>
    ),
  });
  if (!ok) return false;
  currentBotRiskAck = true;
  try {
    await api("POST", "/api/account/onboarding-ack", { complete_onboarding: true, ack_bot_risk: true });
  } catch {
    // Keep client session unblocked even if transient network call fails
  }
  return true;
}

export default function OnboardingModal({
  open,
  username,
  onDone,
}: {
  open: boolean;
  username: string;
  onDone: (ackedBotRisk: boolean) => void;
}) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  async function finish(ackRisk: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await api("POST", "/api/account/onboarding-ack", {
        complete_onboarding: true,
        ack_bot_risk: ackRisk,
      });
    } catch {
      /* ignore */
    } finally {
      setBusy(false);
    }
    if (ackRisk) currentBotRiskAck = true;
    onDone(ackRisk);
  }

  return (
    <div className="dialog-backdrop" role="presentation">
      <div className="dialog onboard-dialog" role="dialog" aria-modal="true" aria-labelledby="onboard-title">
        <div className="onboard-head">
          <BrandMark size={46} />
          <div>
            <h3 id="onboard-title">{tr("欢迎使用 Convault，{username}", { username })}</h3>
            <p className="muted small">{tr("在你的智能会话空间中，与多个智能体协作")}</p>
          </div>
        </div>

        <DemoButton />
        <div className="onboard-steps">
          <div className="onboard-step">
            <span className="onboard-step-num">1</span>
            <div>
              <strong>{tr("像聊天一样沉淀原始资料")}</strong>
              <span>{tr("在会话中发送文字、语音、视频、大文件或网页剪藏；常用语音与媒体支持自动缓存到本地秒开播放。")}</span>
            </div>
          </div>
          <div className="onboard-step">
            <span className="onboard-step-num">2</span>
            <div>
              <strong>{tr("按会话授权外部智能体与多机并行")}</strong>
              <span>{tr("通过 MCP 接入 Claude、Codex 或自建机器执行任务，在会话顶部拓扑图中实时查看可调用机器与并行进度。")}</span>
            </div>
          </div>
        </div>

        <div className="bot-risk-box">
          <div className="bot-risk-title">
            <Icon name="alert" size={16} />
            <span>{tr("邀请与授权外部 Bot 的必要风险说明")}</span>
          </div>
          <BotRiskItems />
        </div>

        <label className="onboard-ack-check">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>{tr("我已阅读并了解外部智能体的数据读取、外发与执行安全边界")}</span>
        </label>

        <div className="onboard-actions">
          <button type="button" className="btn ghost" disabled={busy} onClick={() => void finish(false)}>
            {tr("稍后阅读")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !checked}
            onClick={() => void finish(true)}
          >
            {busy ? tr("保存中…") : tr("我已了解，开始使用")}
          </button>
        </div>
      </div>
    </div>
  );
}
