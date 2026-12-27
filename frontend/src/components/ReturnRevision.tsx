import { useRef } from "react";
import { api, ApiError, getActiveSpaceId, receiptUnknown, uploadFile } from "../api";
import { formatBytes, uuid } from "../format";
import { tr } from "../i18n";
import { officeCopyKey } from "../localFileCache";
import { revisionRecovery } from "../revisionRecovery";
import { getStorageUserId } from "../storageScope";
import { confirmDialog, notify } from "./Dialog";
import Icon from "./Icon";

interface Props {
  conversationId: string;
  title?: string;
  base: string;
  name: string;
  version: number;
  older: boolean;
  onReturned: (id: string) => void;
}

export default function ReturnRevision({ conversationId, title, base, name, version, older, onReturned }: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const user = getStorageUserId();
  const spaceId = getActiveSpaceId();

  async function submit(file: File) {
    const recovery = revisionRecovery(conversationId, base, file);
    let messageId = uuid();
    let staged: string | undefined;
    const checkScope = () => {
      if (user == null || user !== getStorageUserId() || spaceId !== getActiveSpaceId()) {
        throw new Error(tr("账号或空间已切换，请重新打开文件。"));
      }
    };
    let progress: HTMLProgressElement | null = null;
    const success = await confirmDialog({
      title: tr("交回修订版"),
      body: <div className="return-revision">
        <strong>{file.name}</strong> · {formatBytes(file.size)}
        <p>{tr("以《{name}》第 {version} 版为底稿，发回「{title}」。", {
          name, version, title: title || tr("原会话"),
        })}</p>
        {older && <p>{tr("已有更新版本。本次修改会单独保留。")}</p>}
        <span className="muted small">{tr("会话中有权查看的人和智能体都能读取新文件。")}</span>
        <progress ref={node => { progress = node; }} hidden max={file.size || 1} aria-label={tr("正在交回…")} />
      </div>,
      confirmLabel: tr("发送修订版"),
      busyLabel: tr("正在交回…"),
      action: async () => {
        checkScope();
        if (!staged) {
          const pending = await recovery.find();
          checkScope();
          if (pending) {
            messageId = pending.messageId;
            staged = pending.attachmentId;
          }
        }
        if (!staged) {
          const upload = uploadFile(conversationId, file, loaded => {
            if (progress) {
              progress.hidden = false;
              progress.value = loaded;
            }
          });
          const attachment = await upload.promise;
          checkScope();
          staged = attachment.id;
          // Persist before dispatch: a reload can interrupt even the first response.
          recovery.save(messageId, staged, attachment.sha256);
        }
        try {
          const receipt = await api<{attachment_id: string; revises_attachment_id: string}>(
            "POST", `/api/conversations/${conversationId}/revisions`,
            { attachment_id: staged, revises_attachment_id: base, client_message_id: messageId }, { spaceId },
          );
          if (receipt?.attachment_id !== staged || receipt.revises_attachment_id !== base) {
            throw new Error(tr("未确认修订关系，请重试。"));
          }
          recovery.clear(messageId);
        } catch (error) {
          if (error instanceof ApiError && !receiptUnknown(error) && error.status !== 429) {
            recovery.clear(messageId);
          }
          throw error;
        }
      },
    });
    if (success && staged && user === getStorageUserId() && spaceId === getActiveSpaceId()) {
      notify(tr("已交回修订版"), "info");
      if (picker.current) onReturned(staged);
    }
  }

  return <>
    <input hidden type="file" ref={picker}
      onChange={event => {
        const input = event.currentTarget;
        delete input.dataset.cvReturn;
        const file = input.files?.[0];
        input.value = "";
        if (file) void submit(file);
      }} />
    <button className="viewer-row" type="button" onClick={() => {
      const input = picker.current;
      if (!input) return;
      input.dataset.cvReturn = officeCopyKey(base);
      input.oncancel = () => { delete input.dataset.cvReturn; };
      input.click();
    }}><Icon name="reply" size={17} /> {tr("交回修订版")}</button>
  </>;
}
