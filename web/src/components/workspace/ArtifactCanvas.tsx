import { useEffect, useMemo, useState } from "react";
import hljs from "highlight.js/lib/common";
import { AlertTriangle, Check, Code2, Copy, Download, ExternalLink, Eye, FileText, Image as ImageIcon, Loader2 } from "lucide-react";
import type { Artifact, OfficePreviewResult } from "../../../../server/types";
import { api, copyText } from "../../api/client";
import { MarkdownView } from "../chat/MarkdownView";

function getExt(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

function isImage(name: string): boolean {
  return ["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(getExt(name));
}
function isAudio(name: string): boolean {
  return ["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "webm"].includes(getExt(name));
}
function isVideo(name: string): boolean {
  return ["mp4", "mov"].includes(getExt(name));
}
function isMarkdown(name: string): boolean {
  return ["md", "markdown"].includes(getExt(name));
}
function isHtml(name: string): boolean {
  return ["html", "htm"].includes(getExt(name));
}
function isPdf(name: string): boolean {
  return getExt(name) === "pdf";
}
function isCsv(name: string): boolean {
  return ["csv", "tsv"].includes(getExt(name));
}
function isModernOffice(name: string): boolean {
  return ["docx", "pptx", "xlsx"].includes(getExt(name));
}
function isLegacyOffice(name: string): boolean {
  return ["doc", "ppt", "xls"].includes(getExt(name));
}

function parseCsvRows(text: string, sep: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(0, 200)
    .map((line) => line.split(sep));
}

const MAX_INLINE_TEXT_BYTES = 512 * 1024;

export function ArtifactCanvas({
  artifact,
  directLoopback,
  onToast,
}: {
  artifact: Artifact;
  directLoopback: boolean;
  onToast: (msg: string) => void;
}) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [officePreview, setOfficePreview] = useState<OfficePreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState(false);
  const [copied, setCopied] = useState(false);

  const url = `/api/artifacts/${encodeURIComponent(artifact.id)}/content`;
  const downloadUrl = `${url}?download=1`;
  const modernOffice = isModernOffice(artifact.name);
  const legacyOffice = isLegacyOffice(artifact.name);
  const binaryPreview =
    isImage(artifact.name) ||
    isAudio(artifact.name) ||
    isVideo(artifact.name) ||
    isPdf(artifact.name) ||
    modernOffice ||
    legacyOffice;
  const tooLargeForInline = !binaryPreview && artifact.size > MAX_INLINE_TEXT_BYTES;

  useEffect(() => {
    setSourceMode(false);
    setTextContent(null);
    setOfficePreview(null);
    setError(null);

    let cancelled = false;

    if (modernOffice) {
      setLoading(true);
      api
        .getArtifactPreview(artifact.id)
        .then((res) => {
          if (!cancelled) setOfficePreview(res);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : "解析 Office 预览失败");
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (binaryPreview || tooLargeForInline) return;

    setLoading(true);
    fetch(url, { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`加载失败 (${res.status})`);
        return res.text();
      })
      .then((txt) => {
        if (!cancelled) setTextContent(txt);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "读取文件失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [artifact.id, binaryPreview, modernOffice, tooLargeForInline, url]);

  const copyPayload = officePreview ? officePreview.markdown : textContent;

  const handleCopy = async () => {
    if (!copyPayload) return;
    if (await copyText(copyPayload)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  const handleOpenHost = async () => {
    try {
      await api.openArtifactOnHost(artifact.id);
      onToast(`已在电脑默认程序中打开 ${artifact.name}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "打开失败");
    }
  };

  const highlightedHtml = useMemo(() => {
    if (textContent === null) return "";
    if (textContent.length > 120_000) {
      return textContent.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
    }
    return hljs.highlightAuto(textContent).value;
  }, [textContent]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Artifact action bar */}
      <div
        className="flex items-center justify-between gap-2 border-b px-3 py-2 text-xs"
        style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
      >
        <span
          className="min-w-0 truncate font-mono text-[11px]"
          style={{ color: "var(--hub-text-secondary)" }}
          title={artifact.path}
        >
          {artifact.name}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {(isMarkdown(artifact.name) || isHtml(artifact.name)) && (
            <button
              type="button"
              onClick={() => setSourceMode((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            >
              {sourceMode ? <Eye size={12} /> : <Code2 size={12} />}
              {sourceMode ? "预览" : "源码"}
            </button>
          )}
          {copyPayload !== null && (
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            >
              {copied ? <Check size={12} style={{ color: "var(--hub-emerald)" }} /> : <Copy size={12} />}
              {copied ? "已复制" : "复制"}
            </button>
          )}
          {directLoopback && (
            <button
              type="button"
              onClick={() => void handleOpenHost()}
              className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            >
              <ExternalLink size={12} />
              本机打开
            </button>
          )}
          <a
            href={downloadUrl}
            download={artifact.name}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-white"
            style={{ background: "var(--hub-accent)" }}
          >
            <Download size={12} />
            下载
          </a>
        </div>
      </div>

      {/* Preview body */}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {loading && (
          <div className="flex items-center justify-center gap-2 py-12 text-xs" style={{ color: "var(--hub-text-muted)" }}>
            <Loader2 size={14} className="animate-spin" />
            {modernOffice ? "正在解析文档内容与内嵌图片…" : "加载文件内容中…"}
          </div>
        )}

        {error && !modernOffice && (
          <div className="rounded-xl p-3 text-xs" style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}>
            {error}
          </div>
        )}

        {isImage(artifact.name) && (
          <div className="flex h-full items-center justify-center">
            <img src={url} alt={artifact.name} className="max-h-full max-w-full rounded-xl object-contain shadow-sm" />
          </div>
        )}

        {isAudio(artifact.name) && (
          <div
            className="my-10 flex flex-col items-center rounded-2xl border p-6 text-center"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
          >
            <div className="text-sm font-semibold">🎵 {artifact.name}</div>
            <p className="mt-1 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              支持拖动进度条与倍速播放
            </p>
            <audio src={url} controls className="mt-4 w-full max-w-md" />
          </div>
        )}

        {isVideo(artifact.name) && (
          <div className="flex h-full items-center justify-center">
            <video src={url} controls className="max-h-full max-w-full rounded-xl shadow-sm" />
          </div>
        )}

        {isPdf(artifact.name) && (
          <iframe
            src={url}
            title={artifact.name}
            className="h-full min-h-[480px] w-full rounded-xl border"
            style={{ borderColor: "var(--hub-border)" }}
          />
        )}

        {/* Modern Office (.docx / .pptx / .xlsx) Online Structured Preview */}
        {modernOffice && !loading && officePreview && (
          <div className="space-y-3">
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11px]"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase"
                  style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
                >
                  <FileText size={11} />
                  {officePreview.kind}
                </span>
                <span style={{ color: "var(--hub-text-secondary)" }}>本地零额度结构化预览</span>
                {officePreview.mediaCount > 0 && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                  >
                    <ImageIcon size={10} />
                    含 {officePreview.mediaCount} 张内嵌图片（点图可放大）
                  </span>
                )}
              </div>
              {officePreview.truncated && (
                <span className="text-[10.5px]" style={{ color: "var(--hub-warn)" }}>
                  内容较长已按 120k 字截断
                </span>
              )}
            </div>

            {officePreview.warning && (
              <div
                className="flex items-center gap-2 rounded-xl border px-3 py-2 text-[11px]"
                style={{ borderColor: "var(--hub-warn-soft)", background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
              >
                <AlertTriangle size={13} className="shrink-0" />
                <span>{officePreview.warning}</span>
              </div>
            )}

            {officePreview.markdown.trim() ? (
              <div
                className="rounded-2xl border p-4"
                style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface)" }}
              >
                <MarkdownView content={officePreview.markdown} />
              </div>
            ) : (
              <div className="py-10 text-center text-xs" style={{ color: "var(--hub-text-muted)" }}>
                未提取到可显示的文档正文，请下载或在本机打开查看。
              </div>
            )}
          </div>
        )}

        {/* Fallback for legacy binary Office (.doc/.ppt/.xls) or failed modern preview */}
        {(legacyOffice || (modernOffice && !loading && error)) && (
          <div
            className="my-10 flex flex-col items-center rounded-2xl border p-6 text-center"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
          >
            <div className="text-sm font-semibold">{artifact.name}</div>
            <p className="mt-1.5 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              {error
                ? `在线预览解析失败（${error}），可下载或在本机默认软件打开。`
                : "旧版二进制 Office 格式（.doc/.ppt/.xls）暂不支持在线渲染，支持下载或在本机一键打开。"}
            </p>
            <div className="mt-4 flex items-center gap-2">
              {directLoopback && (
                <button
                  type="button"
                  onClick={() => void handleOpenHost()}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium text-white"
                  style={{ background: "var(--hub-accent)" }}
                >
                  <ExternalLink size={13} />
                  在电脑默认软件打开
                </button>
              )}
              <a
                href={downloadUrl}
                download={artifact.name}
                className="inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-medium"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
              >
                <Download size={13} />
                下载到本地
              </a>
            </div>
          </div>
        )}

        {textContent !== null && isMarkdown(artifact.name) && !sourceMode && <MarkdownView content={textContent} />}

        {textContent !== null && isHtml(artifact.name) && !sourceMode && (
          <iframe
            srcDoc={textContent}
            sandbox="allow-scripts"
            title={artifact.name}
            className="h-full min-h-[480px] w-full rounded-xl border bg-white"
            style={{ borderColor: "var(--hub-border)" }}
          />
        )}

        {textContent !== null &&
          isCsv(artifact.name) &&
          !sourceMode &&
          (() => {
            const rows = parseCsvRows(textContent, getExt(artifact.name) === "tsv" ? "\t" : ",");
            const [head, ...body] = rows;
            if (!head) return null;
            return (
              <div className="overflow-auto rounded-xl border" style={{ borderColor: "var(--hub-border)" }}>
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr style={{ background: "var(--hub-surface-soft)" }}>
                      {head.map((c, i) => (
                        <th key={i} className="border-b px-2.5 py-2 font-semibold" style={{ borderColor: "var(--hub-border)" }}>
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {body.map((r, ri) => (
                      <tr key={ri} className="border-b last:border-b-0" style={{ borderColor: "var(--hub-border-subtle)" }}>
                        {head.map((_, ci) => (
                          <td key={ci} className="px-2.5 py-1.5">
                            {r[ci] ?? ""}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })()}

        {tooLargeForInline && (
          <div
            className="my-10 flex flex-col items-center rounded-2xl border p-6 text-center"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
          >
            <div className="text-sm font-semibold">{artifact.name}</div>
            <p className="mt-1.5 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              文件超过 512 KB，为防止浏览器卡顿已关闭内联预览，请直接下载或在本机打开。
            </p>
          </div>
        )}

        {textContent !== null &&
          (sourceMode || (!isMarkdown(artifact.name) && !isHtml(artifact.name) && !isCsv(artifact.name))) && (
            <pre
              className="overflow-x-auto rounded-xl border p-3.5 font-mono text-xs leading-5"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-code-bg)" }}
            >
              <code dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
            </pre>
          )}
      </div>
    </div>
  );
}
