import { useEffect, useState } from "react";
import { api, OfficePreviewData } from "../api";
import { tr } from "../i18n";
import { localOfficeOpenLabel, officeAppForFile, openInLocalOfficeApp } from "../localFileCache";
import { notify } from "./Dialog";

export function OfficeContent({
  data,
  embedded = false,
  hideOpenButton = false,
  attachmentId,
  originalName,
}: {
  data: OfficePreviewData;
  embedded?: boolean;
  hideOpenButton?: boolean;
  attachmentId?: string;
  originalName?: string;
}) {
  const [sheetIdx, setSheetIdx] = useState(0);
  const [copied, setCopied] = useState(false);
  const [opening, setOpening] = useState(false);
  const officeApp = !embedded && !hideOpenButton && attachmentId && originalName ? officeAppForFile(originalName) : null;

  async function launchOffice() {
    if (!attachmentId || !originalName || opening) return;
    setOpening(true);
    try {
      await openInLocalOfficeApp(attachmentId, originalName);
    } catch (e) {
      notify(tr("无法唤起本地应用：{message}", { message: (e as Error).message }));
    } finally {
      setOpening(false);
    }
  }

  useEffect(() => {
    setSheetIdx(0);
    setCopied(false);
  }, [data]);

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore */
    }
  }

  if (data.kind === "pptx") {
    return (
      <div className={`office-body${embedded ? " embedded" : ""}`}>
        <div className="office-banner">
          <span className="muted small">{data.notice}</span>
          {!embedded && (
            <div className="row">
              {officeApp && (
                <button type="button" className="btn small primary" disabled={opening} onClick={() => void launchOffice()}>
                  {localOfficeOpenLabel(officeApp.appName)}
                </button>
              )}
              <button type="button" className="btn small" onClick={() => copyText(data.plain_text)}>
                {copied ? tr("已复制") : tr("复制全文")}
              </button>
            </div>
          )}
        </div>
        <div className="office-scroll">
          <div className="office-slides">
            {data.slides.map((s) => (
              <article key={s.page} className="office-slide-card">
                <header className="office-slide-head">
                  <span className="office-slide-badge">{tr("第 {n} 页", { n: s.page })}</span>
                </header>
                {s.text ? (
                  <div className="office-slide-text">{s.text}</div>
                ) : (
                  <div className="muted small">{tr("本页无提取文本，可能以图片或图形为主")}</div>
                )}
                {s.notes && (
                  <div className="office-slide-notes">
                    <div className="office-notes-label">{tr("演讲者备注")}</div>
                    <div className="office-slide-text">{s.notes}</div>
                  </div>
                )}
              </article>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (data.kind === "xlsx") {
    const sheets = data.sheets;
    const active = sheets[Math.min(sheetIdx, Math.max(0, sheets.length - 1))];
    const maxCols = active ? active.rows.reduce((m, r) => Math.max(m, r.length), 0) : 0;
    const sheetTsv = active ? active.rows.map((r) => r.join("\t")).join("\n") : "";
    return (
      <div className={`office-body${embedded ? " embedded" : ""}`}>
        <div className="office-banner">
          <div className="office-sheet-tabs" role="tablist" aria-label={tr("工作表")}>
            {sheets.map((sh, i) => (
              <button
                key={`${sh.name}-${i}`}
                type="button"
                role="tab"
                aria-selected={i === sheetIdx}
                className={`office-sheet-tab${i === sheetIdx ? " active" : ""}`}
                onClick={() => setSheetIdx(i)}
              >
                {sh.name}
              </button>
            ))}
          </div>
          {!embedded && (
            <div className="row">
              {officeApp && (
                <button type="button" className="btn small primary" disabled={opening} onClick={() => void launchOffice()}>
                  {localOfficeOpenLabel(officeApp.appName)}
                </button>
              )}
              <button type="button" className="btn small" onClick={() => copyText(sheetTsv)}>
                {copied ? tr("已复制") : tr("复制当前表")}
              </button>
            </div>
          )}
        </div>
        {active?.truncated_rows && (
          <div className="archive-trunc-note muted small">
            {tr("工作表行数较多，仅展示前段内容。完整表格请下载原文件查看。")}
          </div>
        )}
        <div className="office-table-wrap">
          {!active || active.rows.length === 0 ? (
            <div className="archive-empty muted small">{tr("当前工作表为空")}</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th className="row-num">#</th>
                  {Array.from({ length: maxCols }, (_, ci) => (
                    <th key={ci}>{active.rows[0]?.[ci] ?? ""}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {active.rows.slice(1).map((row, ri) => (
                  <tr key={ri}>
                    <td className="row-num">{ri + 2}</td>
                    {Array.from({ length: maxCols }, (_, ci) => (
                      <td key={ci}>{row[ci] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`office-body${embedded ? " embedded" : ""}`}>
      <div className="office-banner">
        <span className="muted small">{data.notice}</span>
        {!embedded && (
          <div className="row">
            {officeApp && (
              <button type="button" className="btn small primary" disabled={opening} onClick={() => void launchOffice()}>
                {localOfficeOpenLabel(officeApp.appName)}
              </button>
            )}
            <button type="button" className="btn small" onClick={() => copyText(data.plain_text)}>
              {copied ? tr("已复制") : tr("复制全文")}
            </button>
          </div>
        )}
      </div>
      <div className="office-scroll">
        <div className="office-doc">
          {data.paragraphs.length === 0 ? (
            <p className="muted">{tr("未提取到正文文字，可下载原文件查看。")}</p>
          ) : (
            data.paragraphs.map((p, i) => <p key={i}>{p}</p>)
          )}
        </div>
      </div>
    </div>
  );
}

export default function OfficePreview({
  attachmentId,
  originalName,
  hideOpenButton = false,
}: {
  attachmentId: string;
  originalName: string;
  hideOpenButton?: boolean;
}) {
  const [data, setData] = useState<OfficePreviewData | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError("");
    api<OfficePreviewData>("GET", `/api/attachments/${attachmentId}/office`)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId]);

  return (
    <div className="office-preview" aria-label={tr("文档预览：{name}", { name: originalName })}>
      {error ? (
        <div className="archive-empty error-text">{error}</div>
      ) : !data ? (
        <div className="archive-empty muted">{tr("正在解析文档内容…")}</div>
      ) : (
        <OfficeContent data={data} attachmentId={attachmentId} originalName={originalName} hideOpenButton={hideOpenButton} />
      )}
    </div>
  );
}
