import { api } from "../api";
import { localized, tk, tr } from "../i18n";
import { confirmDialog } from "./Dialog";

export interface Provider {
  provider: string;
  configured: boolean;
  enabled: boolean;
  error?: string | null;
  capabilities?: { download_methods: string[] };
}

// Keep historical copies manageable even for destinations no longer offered.
export function offered(p: Provider) {
  return (p.provider === "local" || p.provider === "s3") && (p.enabled || p.configured);
}

export function destination(name: string) {
  if (name === "local") return tr("服务器本地目录");
  if (name === "s3") return tr("S3 兼容存储");
  return name;
}

export const STAGE_STATE: Record<string, string> = localized({
  pending: tk("等待上传"), uploading: tk("上传中"), active: tk("可用"), deleting: tk("删除中"), deleted: tk("已删除"),
});

export function deleteCopy(id: string, reload: () => void) {
  confirmDialog({
    title: tr("立即删除该临时副本？"),
    body: <p>{tr("删除后，已获取的下载链接将失效。原始资料和导出包不受影响。")}</p>,
    danger: true,
    confirmLabel: tr("删除副本"),
    busyLabel: tr("删除中…"),
    action: async () => {
      try {
        await api("DELETE", `/api/staging/${id}`);
      } catch (e) {
        throw new Error(tr("删除失败：{message}", { message: (e as Error).message }));
      }
      reload();
    },
  });
}
