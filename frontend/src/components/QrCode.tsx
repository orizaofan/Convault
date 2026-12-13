import { ChangeEvent, ClipboardEvent, FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { api, spaceHash } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { navigate } from "../layout";
import { triggerAnchorDownload } from "../localFileCache";
import {
  createQrBarcodeDetector,
  decodeQrFromImageFile,
  encodeQrMatrix,
  parseConvaultQrTarget,
  qrMatrixToSvgPath,
  renderQrCardPngBlob,
  workspaceEntryLink,
} from "../qr";
import { notify } from "./Dialog";
import Icon from "./Icon";
import "./QrCode.css";

export function QrCodeCard({
  value,
  title,
  subtitle,
  size = 156,
  compact = false,
}: {
  value: string;
  title?: string;
  subtitle?: string;
  size?: number;
  compact?: boolean;
}) {
  const [zoomOpen, setZoomOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const encoded = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(value);
      const { viewSize, path } = qrMatrixToSvgPath(matrix, 4);
      return { matrix, viewSize, path, error: "" };
    } catch (e) {
      return { matrix: null, viewSize: 0, path: "", error: (e as Error).message };
    }
  }, [value]);

  async function savePng() {
    if (!encoded.matrix || saving) return;
    setSaving(true);
    try {
      const blob = await renderQrCardPngBlob({
        matrix: encoded.matrix,
        title,
        subtitle,
      });
      const objUrl = URL.createObjectURL(blob);
      const safeName = (title || "convault-qr").replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-").slice(0, 40);
      triggerAnchorDownload(objUrl, `${safeName}.png`);
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(value);
      notify(tr("已复制链接"), "info");
    } catch {
      notify(tr("没能复制：浏览器不允许访问剪贴板。可以选中文字后手动复制。"));
    }
  }

  if (encoded.error || !encoded.matrix) {
    return null;
  }

  // Fractional cell widths make WebKit round adjacent module edges unevenly.
  const pixels = (target: number) => encoded.viewSize * Math.max(1, Math.round(target / encoded.viewSize));

  return (
    <>
      <div className={`qr-card${compact ? " compact" : ""}`} data-testid="qr-code-card">
        <div className="qr-svg-box">
          <svg
            width={pixels(size)}
            height={pixels(size)}
            viewBox={`0 0 ${encoded.viewSize} ${encoded.viewSize}`}
            shapeRendering="crispEdges"
            role="img"
            aria-label={title ? tr("{title} 二维码", { title }) : tr("二维码")}
          >
            <rect width={encoded.viewSize} height={encoded.viewSize} fill="#ffffff" />
            <path d={encoded.path} fill="#111111" />
          </svg>
        </div>
        <div className="qr-card-body">
          {title && <div className="qr-card-title">{title}</div>}
          {subtitle && <div className="qr-card-sub">{subtitle}</div>}
          <div className="qr-card-actions">
            <button type="button" className="btn small" onClick={() => setZoomOpen(true)}>
              <Icon name="expand" size={14} /> {tr("放大展示")}
            </button>
            <button type="button" className="btn small" disabled={saving} onClick={() => void savePng()}>
              <Icon name="download" size={14} /> {tr("保存二维码")}
            </button>
            <button type="button" className="btn small ghost" onClick={() => void copyUrl()}>
              <Icon name="copy" size={14} /> {tr("复制链接")}
            </button>
          </div>
        </div>
      </div>

      {zoomOpen && (
        <div
          className="dialog-backdrop"
          onClick={(e) => e.target === e.currentTarget && setZoomOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setZoomOpen(false);
            }
          }}
        >
          <div className="dialog qr-zoom-dialog" role="dialog" aria-modal="true" aria-label={title || tr("二维码")}>
            <div className="qr-zoom-box">
              <svg
                width={pixels(280)}
                height={pixels(280)}
                viewBox={`0 0 ${encoded.viewSize} ${encoded.viewSize}`}
                shapeRendering="crispEdges"
                role="img"
                aria-label={title || tr("二维码")}
              >
                <rect width={encoded.viewSize} height={encoded.viewSize} fill="#ffffff" />
                <path d={encoded.path} fill="#111111" />
              </svg>
            </div>
            {title && <h3 style={{ margin: "4px 0 0" }}>{title}</h3>}
            {subtitle && <p className="muted small" style={{ margin: 0 }}>{subtitle}</p>}
            <p className="muted small" style={{ margin: 0 }}>
              {tr("使用手机系统相机、微信扫一扫或 Convault「扫码加入」即可快速打开")}
            </p>
            <div className="row" style={{ marginTop: 6 }}>
              <button type="button" className="btn small" disabled={saving} onClick={() => void savePng()}>
                <Icon name="download" size={14} /> {tr("保存二维码图片")}
              </button>
              <button type="button" className="btn primary small" onClick={() => setZoomOpen(false)}>
                {tr("关闭")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** Modal to scan a QR code via camera / screenshot upload, or paste an invite link/token to join Org/Space/Conversation. */
export function QrScannerModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraErr, setCameraErr] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [parseErr, setParseErr] = useState("");
  const detectorSupported = useMemo(() => !!createQrBarcodeDetector(), []);
  const streamRef = useRef<MediaStream | null>(null);

  function stopCamera() {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) t.stop();
      streamRef.current = null;
    }
    setCameraActive(false);
  }

  function handleDecoded(raw: string): boolean {
    const parsed = parseConvaultQrTarget(raw);
    if (!parsed) {
      setParseErr(tr("未识别为有效的组织、空间、会话或分享邀请链接。"));
      return false;
    }
    setParseErr("");
    stopCamera();
    onClose();
    if (parsed.hashRoute) {
      window.location.hash = parsed.hashRoute;
    } else if (parsed.fullPath) {
      window.location.assign(parsed.fullPath);
    }
    return true;
  }

  async function startCamera() {
    setCameraErr("");
    setParseErr("");
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      setCameraErr(tr("当前浏览器或非 HTTPS 环境无法直接调用摄像头，请上传二维码截图或在下方粘贴邀请链接。"));
      return;
    }
    if (!detectorSupported) {
      setCameraErr(tr("当前浏览器内核暂不支持网页实时识别，可使用手机系统相机直接扫码，或粘贴邀请链接。"));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch {
      setCameraErr(tr("未能获取摄像头权限，请允许相机访问或直接选择二维码图片识别。"));
    }
  }

  useEffect(() => {
    if (!open) {
      stopCamera();
      setManualInput("");
      setCameraErr("");
      setParseErr("");
      return;
    }
    if (detectorSupported && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function") {
      void startCamera();
    }
    return () => {
      stopCamera();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || !cameraActive) return;
    const detector = createQrBarcodeDetector();
    if (!detector) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      const v = videoRef.current;
      if (cancelled || !v || v.readyState < 2) return;
      try {
        const hits = await detector.detect(v);
        for (const h of hits) {
          if (h.rawValue && handleDecoded(h.rawValue)) {
            cancelled = true;
            break;
          }
        }
      } catch {
        /* ignore transient frame error */
      }
    }, 240);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cameraActive]);

  async function onPickImage(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setParseErr("");
    if (!detectorSupported) {
      setParseErr(tr("当前浏览器暂不支持解析二维码图片，请使用手机系统相机扫码或直接粘贴邀请链接。"));
      return;
    }
    try {
      const raw = await decodeQrFromImageFile(file);
      if (!raw) {
        setParseErr(tr("未在图片中检测到清晰的二维码，请重试或直接粘贴链接。"));
        return;
      }
      handleDecoded(raw);
    } catch {
      setParseErr(tr("读取图片失败，请重试。"));
    }
  }

  async function onPasteImage(e: ClipboardEvent<HTMLDivElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const blob = item.getAsFile();
        if (blob && detectorSupported) {
          e.preventDefault();
          const raw = await decodeQrFromImageFile(blob);
          if (raw) handleDecoded(raw);
          else setParseErr(tr("剪贴板图片中未识别到二维码。"));
          return;
        }
      }
    }
  }

  function onSubmitManual(e: FormEvent) {
    e.preventDefault();
    if (!manualInput.trim()) return;
    handleDecoded(manualInput.trim());
  }

  if (!open) return null;

  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onPaste={(e) => void onPasteImage(e)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="dialog qr-modal" role="dialog" aria-modal="true" aria-label={tr("扫码或输入链接加入")}>
        <div className="qr-modal-head">
          <h3>{tr("扫码快速加入")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={tr("关闭")}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <p className="muted small" style={{ marginTop: 0 }}>
          {tr("支持扫描组织邀请码、共享项目空间邀请码、会话直达码与分享二维码，也可直接粘贴二维码截图或链接。")}
        </p>

        <div className="qr-camera-stage">
          {cameraActive ? (
            <>
              <video ref={videoRef} muted playsInline autoPlay />
              <div className="qr-camera-reticle" aria-hidden="true" />
            </>
          ) : (
            <div className="qr-camera-placeholder">
              <Icon name="scan" size={32} />
              <span>
                {cameraErr ||
                  (detectorSupported
                    ? tr("点击下方按钮开启摄像头扫码，或上传二维码截图")
                    : tr("可使用手机相机直接扫描对方屏幕上的二维码，或在下方粘贴邀请链接"))}
              </span>
              {detectorSupported && (
                <button type="button" className="btn small" onClick={() => void startCamera()}>
                  {tr("开启摄像头扫码")}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(e) => void onPickImage(e)}
          />
          {detectorSupported && (
            <button type="button" className="btn small" onClick={() => fileInputRef.current?.click()}>
              {tr("从图片识别二维码")}
            </button>
          )}
          {cameraActive && (
            <button type="button" className="btn small ghost" onClick={stopCamera}>
              {tr("暂停相机")}
            </button>
          )}
        </div>

        <form className="qr-scan-paste-form" onSubmit={onSubmitManual}>
          <input
            value={manualInput}
            onChange={(e) => {
              setManualInput(e.target.value);
              setParseErr("");
            }}
            placeholder={tr("或粘贴邀请链接 / 口令（cvo_ / cvp_ / cvr_）")}
            aria-label={tr("邀请链接或口令")}
          />
          <button type="submit" className="btn primary small" disabled={!manualInput.trim()}>
            {tr("立即前往")}
          </button>
        </form>

        {parseErr && (
          <div className="error-text small" role="alert" style={{ marginTop: 8 }}>
            {parseErr}
          </div>
        )}
      </div>
    </div>
  );
}

/** Conversation-level QR modal: 1-scan Space+Conversation invite, mobile handoff direct QR, or read-only public share QR. */
export function ConversationQrModal({
  open,
  onClose,
  conversationId,
  conversationTitle,
  spaceId,
  spaceName,
  canManageSpace,
  isArchived,
  readOnly,
  publicBaseUrl,
}: {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  conversationTitle: string;
  spaceId: number | null;
  spaceName?: string | null;
  canManageSpace: boolean;
  isArchived: boolean;
  readOnly: boolean;
  publicBaseUrl?: string | null;
}) {
  const canInviteToSpaceConv = spaceId != null && canManageSpace && !isArchived;
  const [mode, setMode] = useState<"space-conv" | "direct" | "share">(
    canInviteToSpaceConv ? "space-conv" : "direct",
  );
  const [invRole, setInvRole] = useState<"member" | "viewer">("viewer");
  const [invHours, setInvHours] = useState(168);
  const [invMaxUses, setInvMaxUses] = useState(1);
  const [spaceJoinQr, setSpaceJoinQr] = useState<{ url: string; expiresAt: string } | null>(null);
  const [shareQr, setShareQr] = useState<{ url: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!open) return;
    setMode(canInviteToSpaceConv ? "space-conv" : "direct");
    setErr("");
  }, [open, canInviteToSpaceConv, conversationId]);

  if (!open) return null;

  const base = (publicBaseUrl || window.location.origin).replace(/\/+$/, "");
  const directHash = spaceId != null ? `#/w/${spaceId}/c/${conversationId}` : spaceHash(`#/c/${conversationId}`);
  const directUrl = workspaceEntryLink(`${base}/${directHash}`);

  async function generateSpaceConvQr() {
    if (spaceId == null || busy) return;
    setBusy(true);
    setErr("");
    try {
      const res = await api<{ url: string; invite: { expires_at: string } }>("POST", `/api/spaces/${spaceId}/invites`, {
        role: invRole,
        max_uses: invMaxUses,
        expires_in_hours: invHours,
        note: conversationTitle.slice(0, 120),
      });
      const sep = res.url.includes("?") ? "&" : "?";
      setSpaceJoinQr({
        url: workspaceEntryLink(`${res.url}${sep}conv=${encodeURIComponent(conversationId)}`),
        expiresAt: res.invite.expires_at,
      });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function generatePublicShareQr() {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      const res = await api<{ url: string; expires_at: string }>(
        "POST",
        `/api/conversations/${conversationId}/share-links`,
        { hours: 24, include_files: true, note: null },
      );
      setShareQr({ url: res.url, expiresAt: res.expires_at });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="dialog qr-modal" role="dialog" aria-modal="true" aria-label={tr("会话二维码")}>
        <div className="qr-modal-head">
          <h3>{tr("会话二维码")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={tr("关闭")}>
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="qr-mode-tabs" role="tablist" aria-label={tr("二维码用途")}>
          {canInviteToSpaceConv && (
            <button
              type="button"
              role="tab"
              aria-selected={mode === "space-conv"}
              className={`chip${mode === "space-conv" ? " active" : ""}`}
              onClick={() => {
                setMode("space-conv");
                setErr("");
              }}
            >
              {tr("邀请加入并进入会话")}
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={mode === "direct"}
            className={`chip${mode === "direct" ? " active" : ""}`}
            onClick={() => {
              setMode("direct");
              setErr("");
            }}
          >
            {spaceId != null ? tr("成员直达 / 手机接力") : tr("手机扫码接力")}
          </button>
          {!readOnly && (
            <button
              type="button"
              role="tab"
              aria-selected={mode === "share"}
              className={`chip${mode === "share" ? " active" : ""}`}
              onClick={() => {
                setMode("share");
                setErr("");
              }}
            >
              {tr("对外只读分享码")}
            </button>
          )}
        </div>

        {mode === "space-conv" && canInviteToSpaceConv && (
          <div>
            <p className="muted small" style={{ marginTop: 0 }}>
              {tr("团队成员扫码后可一键加入项目空间「{space}」并直接打开会话「{title}」。", {
                space: spaceName || `#${spaceId}`,
                title: conversationTitle,
              })}
            </p>
            <p className="small">{tr("接受邀请的人可查看此空间全部历史会话和文件。请私下发送邀请。")}</p>
            <div className="qr-inline-form">
              <select
                aria-label={tr("邀请角色")}
                value={invRole}
                onChange={(e) => setInvRole(e.target.value as "member" | "viewer")}
              >
                <option value="member">{tr("成员")}</option>
                <option value="viewer">{tr("只读成员")}</option>
              </select>
              <select
                aria-label={tr("可用人数")}
                value={invMaxUses}
                onChange={(e) => setInvMaxUses(Number(e.target.value))}
              >
                {[1, 3, 5, 7].map((n) => (
                  <option key={n} value={n}>
                    {tr("{n} 人可用", { n })}
                  </option>
                ))}
              </select>
              <select
                aria-label={tr("有效期")}
                value={invHours}
                onChange={(e) => setInvHours(Number(e.target.value))}
              >
                <option value={24}>{tr("24 小时")}</option>
                <option value={168}>{tr("7 天")}</option>
              </select>
              <button type="button" className="btn primary small" disabled={busy} onClick={() => void generateSpaceConvQr()}>
                {busy ? tr("生成中…") : spaceJoinQr ? tr("重新生成二维码") : tr("生成邀请二维码")}
              </button>
            </div>
            {spaceJoinQr && (
              <QrCodeCard
                value={spaceJoinQr.url}
                title={`${spaceName ? `${spaceName} · ` : ""}${conversationTitle}`}
                subtitle={tr("扫码加入空间并直达此会话 · 截止 {t}", { t: formatDateTime(spaceJoinQr.expiresAt) })}
                size={180}
              />
            )}
          </div>
        )}

        {mode === "direct" && (
          <div>
            <p className="muted small" style={{ marginTop: 0 }}>
              {spaceId != null
                ? tr("适合已在该项目空间内的成员扫码直达此会话，或在自己的手机/平板上扫码接力查看与发语音。")
                : tr("在已登录同一账号的手机或平板上扫码，立即打开此会话继续阅读、发语音或拍照上传。")}
            </p>
            <QrCodeCard
              value={directUrl}
              title={conversationTitle}
              subtitle={spaceId != null ? tr("项目空间会话直达二维码") : tr("个人工作区会话接力二维码")}
              size={184}
            />
            {spaceId != null && canManageSpace && (
              <p className="muted small" style={{ marginBottom: 0, marginTop: 10 }}>
                <button
                  type="button"
                  className="link-btn small"
                  onClick={() => {
                    onClose();
                    navigate("#/settings/space");
                  }}
                >
                  {tr("管理空间全部邀请链接 →")}
                </button>
              </p>
            )}
          </div>
        )}

        {mode === "share" && !readOnly && (
          <div>
            <p className="muted small" style={{ marginTop: 0 }}>
              {tr("生成 24 小时有效的免登录只读网页二维码，对方无需注册账号即可在手机上浏览当前会话与附件。")}
            </p>
            {!shareQr ? (
              <button type="button" className="btn primary small" disabled={busy} onClick={() => void generatePublicShareQr()}>
                {busy ? tr("生成中…") : tr("生成 24 小时只读二维码")}
              </button>
            ) : (
              <QrCodeCard
                value={shareQr.url}
                title={conversationTitle}
                subtitle={tr("对外免登录只读分享 · 有效期至 {t}", { t: formatDateTime(shareQr.expiresAt) })}
                size={180}
              />
            )}
          </div>
        )}

        {err && (
          <div className="error-text small" role="alert" style={{ marginTop: 10 }}>
            {err}
          </div>
        )}
      </div>
    </div>
  );
}
