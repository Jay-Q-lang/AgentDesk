import { useEffect, useRef, useState } from "react";
import {
  ExternalLink,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Pause,
  Play,
  Presentation,
  X,
} from "lucide-react";
import type { Artifact, UploadedParseMeta } from "../../../../server/types";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "webm"]);
const VIDEO_EXTS = new Set(["mp4", "mov"]);

export function getFileExt(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

export function isImageArtifact(art: Pick<Artifact, "name" | "mime">): boolean {
  return art.mime.startsWith("image/") || IMAGE_EXTS.has(getFileExt(art.name));
}

export function isAudioArtifact(art: Pick<Artifact, "name" | "mime">): boolean {
  return art.mime.startsWith("audio/") || AUDIO_EXTS.has(getFileExt(art.name));
}

export function isVideoArtifact(art: Pick<Artifact, "name" | "mime">): boolean {
  return art.mime.startsWith("video/") || VIDEO_EXTS.has(getFileExt(art.name));
}

export function CompactFileIcon({ name, size = 14 }: { name: string; size?: number }) {
  const ext = getFileExt(name);
  if (IMAGE_EXTS.has(ext)) return <FileImage size={size} style={{ color: "#8B5CF6" }} />;
  if (AUDIO_EXTS.has(ext)) return <FileAudio size={size} style={{ color: "#10B981" }} />;
  if (VIDEO_EXTS.has(ext)) return <FileVideo size={size} style={{ color: "#EC4899" }} />;
  if (["pptx", "ppt"].includes(ext)) return <Presentation size={size} style={{ color: "#EA580C" }} />;
  if (["xlsx", "xls", "csv", "tsv"].includes(ext)) return <FileSpreadsheet size={size} style={{ color: "#059669" }} />;
  if (["ts", "tsx", "js", "mjs", "py", "ps1", "cmd", "json", "yaml", "yml", "html", "css"].includes(ext))
    return <FileCode2 size={size} style={{ color: "#2F6BFF" }} />;
  return <FileText size={size} style={{ color: "#2F6BFF" }} />;
}

function formatShortSize(n: number): string {
  if (!n || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatParsedChars(chars: number): string {
  if (chars >= 1000) return `${(chars / 1000).toFixed(1)}k 字`;
  return `${chars} 字`;
}

export function AttachmentChip({
  artifact,
  parseMeta,
  variant = "composer",
  onPreview,
  onRemove,
}: {
  artifact: Artifact;
  parseMeta?: UploadedParseMeta;
  variant?: "composer" | "user-bubble";
  onPreview: (art: Artifact) => void;
  onRemove?: (id: string) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const img = isImageArtifact(artifact);
  const audio = isAudioArtifact(artifact);
  const url = `/api/artifacts/${encodeURIComponent(artifact.id)}/content`;
  const isBubble = variant === "user-bubble";

  useEffect(() => {
    if (!audioOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setAudioOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [audioOpen]);

  const handleMainClick = () => {
    if (audio) {
      setAudioOpen((v) => !v);
    } else {
      onPreview(artifact);
    }
  };

  return (
    <div
      ref={rootRef}
      className="relative inline-flex"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div
        className={`inline-flex max-w-[260px] items-center gap-1.5 rounded-xl border px-2 py-1 text-[11px] transition-all ${
          isBubble
            ? "border-white/25 bg-white/18 text-white hover:bg-white/28"
            : "hover:border-[var(--hub-accent)]"
        }`}
        style={
          isBubble
            ? undefined
            : {
                borderColor: audioOpen ? "var(--hub-accent)" : "var(--hub-border)",
                background: "var(--hub-surface)",
                color: "var(--hub-text)",
              }
        }
      >
        <button
          type="button"
          onClick={handleMainClick}
          className="flex min-w-0 items-center gap-1.5 text-left"
          title={
            img
              ? `悬停预览 · 点击查看原图：${artifact.name}`
              : audio
                ? `点击播放音频：${artifact.name}`
                : parseMeta?.warning
                  ? `${artifact.name}（${parseMeta.warning}）`
                  : `点击预览文件：${artifact.name}`
          }
        >
          {img ? (
            <img
              src={url}
              alt={artifact.name}
              className="h-4 w-4 shrink-0 rounded object-cover ring-1 ring-black/10"
            />
          ) : audio ? (
            <span
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full"
              style={
                isBubble
                  ? { background: "rgba(255,255,255,0.28)", color: "#fff" }
                  : { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
              }
            >
              {audioOpen ? <Pause size={9} fill="currentColor" /> : <Play size={9} fill="currentColor" />}
            </span>
          ) : (
            <CompactFileIcon name={artifact.name} size={13} />
          )}
          <span className="truncate font-medium">{artifact.name}</span>
          {!isBubble && parseMeta?.parsed && parseMeta.chars > 0 && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-medium"
              style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
              title="已本地零额度解析正文，干将和国外外脑均可直接阅读"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
              已解析 {formatParsedChars(parseMeta.chars)}
            </span>
          )}
        </button>

        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(artifact.id);
            }}
            className="ml-0.5 shrink-0 rounded p-0.5 hover:bg-black/10"
            style={{ color: isBubble ? "rgba(255,255,255,0.85)" : "var(--hub-text-muted)" }}
            title="移除附件"
          >
            <X size={11} />
          </button>
        )}
      </div>

      {/* Hover Image Preview Card */}
      {img && hovered && (
        <div
          className={`pointer-events-none absolute bottom-full z-50 mb-2 overflow-hidden rounded-2xl border p-1.5 ${
            isBubble ? "right-0" : "left-0"
          }`}
          style={{
            borderColor: "var(--hub-border)",
            background: "var(--hub-surface)",
            boxShadow: "var(--hub-shadow-popover)",
            width: "max-content",
            maxWidth: "272px",
          }}
        >
          <img
            src={url}
            alt={artifact.name}
            className="max-h-[200px] max-w-[256px] rounded-xl object-contain"
          />
          <div
            className="mt-1 flex items-center justify-between gap-2 px-1 text-[10px]"
            style={{ color: "var(--hub-text-muted)" }}
          >
            <span className="truncate">{artifact.name}</span>
            <span className="shrink-0">点击打开</span>
          </div>
        </div>
      )}

      {/* Compact Inline Audio Player Popover */}
      {audio && audioOpen && (
        <div
          className={`absolute bottom-full z-50 mb-2 w-72 rounded-2xl border p-2.5 text-xs ${
            isBubble ? "right-0" : "left-0"
          }`}
          style={{
            borderColor: "var(--hub-border)",
            background: "var(--hub-surface)",
            color: "var(--hub-text)",
            boxShadow: "var(--hub-shadow-popover)",
          }}
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="truncate font-medium" style={{ color: "var(--hub-text)" }}>
              🎵 {artifact.name}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setAudioOpen(false);
                  onPreview(artifact);
                }}
                className="rounded p-1 hover:bg-[var(--hub-surface-hover)]"
                style={{ color: "var(--hub-text-muted)" }}
                title="在右侧栏打开"
              >
                <ExternalLink size={11} />
              </button>
              <button
                type="button"
                onClick={() => setAudioOpen(false)}
                className="rounded p-1 hover:bg-[var(--hub-surface-hover)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <X size={11} />
              </button>
            </div>
          </div>
          <audio src={url} controls autoPlay className="h-8 w-full" />
          {artifact.size > 0 && (
            <div className="mt-1 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
              {formatShortSize(artifact.size)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
