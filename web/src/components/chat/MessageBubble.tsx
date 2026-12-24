import { useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  GitBranch,
  MessageSquareQuote,
  Pin,
  Presentation,
  RotateCcw,
  Scissors,
  Sparkles,
  Square,
  Star,
  Zap,
} from "lucide-react";
import type { AgentConfig, Artifact, Message } from "../../../../server/types";
import { copyText } from "../../api/client";
import { AgentBrandIcon, CaptainAvatar } from "../PowerPopover";
import { MarkdownView } from "./MarkdownView";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(ms?: number | null): string | null {
  if (!ms || ms <= 0) return null;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ArtifactFileIcon({ name, size = 15 }: { name: string; size?: number }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext))
    return <FileImage size={size} style={{ color: "#8B5CF6" }} />;
  if (["pptx", "ppt"].includes(ext)) return <Presentation size={size} style={{ color: "#EA580C" }} />;
  if (["xlsx", "xls", "csv", "tsv"].includes(ext)) return <FileSpreadsheet size={size} style={{ color: "#059669" }} />;
  if (["ts", "tsx", "js", "mjs", "py", "ps1", "cmd", "json", "yaml", "yml", "html", "css"].includes(ext))
    return <FileCode2 size={size} style={{ color: "#2F6BFF" }} />;
  return <FileText size={size} style={{ color: "#2F6BFF" }} />;
}

export function MessageBubble({
  message,
  quotedMessage,
  artifacts,
  agents,
  isHall,
  onQuote,
  onPeerReview,
  onRetry,
  onHandoff,
  onRememberRule,
  onSaveTodo,
  onSplitFromHere,
  onBranchFromHere,
  onStop,
  onPreviewArtifact,
}: {
  message: Message;
  quotedMessage?: Message;
  artifacts: Artifact[];
  agents: AgentConfig[];
  isHall: boolean;
  onQuote: (msg: Message) => void;
  onPeerReview: (msg: Message) => void;
  onRetry: (msg: Message) => void;
  onHandoff: (msg: Message, targetAgentId: "doubao" | "workbuddy") => void;
  onRememberRule: (msg: Message) => void;
  onSaveTodo: (msg: Message) => void;
  onSplitFromHere: (msg: Message) => void;
  onBranchFromHere: (msg: Message) => void;
  onStop: (msgId: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
}) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const agentName = (id?: string | null) => agents.find((a) => a.id === id)?.name ?? id ?? "AI";

  // System divider (e.g. hall archive line)
  if (message.role === "system") {
    return (
      <div className="my-2 flex items-center justify-center gap-3 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
        <span className="h-px flex-1" style={{ background: "var(--hub-border)" }} />
        <span className="rounded-full px-3 py-0.5" style={{ background: "var(--hub-surface-soft)" }}>
          {message.content}
        </span>
        <span className="h-px flex-1" style={{ background: "var(--hub-border)" }} />
      </div>
    );
  }

  // Right-aligned user bubble
  if (message.role === "user") {
    return (
      <div className="group flex w-full flex-col items-end">
        {message.isInterject && (
          <span
            className="mb-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
            style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
          >
            ⚡ 实时插话
          </span>
        )}
        <div
          className="w-fit max-w-[82%] rounded-[18px] rounded-br-[6px] px-4 py-2.5 text-[14px] leading-relaxed text-white shadow-sm md:max-w-[72%]"
          style={{ background: "var(--hub-accent)" }}
        >
          {quotedMessage && (
            <div className="mb-2 rounded-lg bg-white/15 px-2.5 py-1.5 text-xs text-white/90">
              <div className="font-medium opacity-80">
                回复 {quotedMessage.role === "user" ? "我" : agentName(quotedMessage.agentId)}：
              </div>
              <div className="line-clamp-2">{quotedMessage.content}</div>
            </div>
          )}
          {artifacts.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {artifacts.map((art) =>
                art.mime.startsWith("image/") ? (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => onPreviewArtifact(art)}
                    className="overflow-hidden rounded-xl border border-white/25 bg-black/15 transition-opacity hover:opacity-90"
                    title={`点击查看大图：${art.name}`}
                  >
                    <img
                      src={`/api/artifacts/${encodeURIComponent(art.id)}/content`}
                      alt={art.name}
                      className="max-h-44 max-w-[220px] object-cover"
                    />
                  </button>
                ) : (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => onPreviewArtifact(art)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/18 px-2.5 py-1 text-xs text-white hover:bg-white/25"
                  >
                    <ArtifactFileIcon name={art.name} size={13} />
                    <span className="max-w-[160px] truncate">{art.name}</span>
                  </button>
                )
              )}
            </div>
          )}
          {message.content && <div className="whitespace-pre-wrap break-words">{message.content}</div>}
        </div>
        <div className="mt-1 flex items-center gap-3 opacity-0 transition-opacity group-hover:opacity-100">
          {message.content && (
            <button
              type="button"
              onClick={() => onSaveTodo(message)}
              className="inline-flex items-center gap-1 text-[11px] hover:underline"
              style={{ color: "var(--hub-text-muted)" }}
              title="把这句话一键记进任务账本，停滞时自动提醒"
            >
              <Pin size={11} />
              记待办
            </button>
          )}
          {isHall && (
            <button
              type="button"
              onClick={() => onSplitFromHere(message)}
              className="inline-flex items-center gap-1 text-[11px] hover:underline"
              style={{ color: "var(--hub-text-muted)" }}
            >
              <Scissors size={11} />
              从这里拆为独立话题
            </button>
          )}
        </div>
      </div>
    );
  }

  // Left-aligned AI bubble (avatar OUTSIDE the bubble!)
  const isRunning = message.status === "running" || message.status === "queued";
  const isConclude = message.moderatorMeta?.part === "conclude";
  const isCaptainTurn =
    message.moderatorMeta?.part === "open" ||
    message.moderatorMeta?.part === "facilitate" ||
    message.moderatorMeta?.part === "conclude";
  const dur = formatDuration(message.durationMs);
  const name = agentName(message.agentId);

  const handleCopy = async () => {
    if (await copyText(message.content)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="group flex w-full items-start gap-2.5 md:gap-3">
      <div className="mt-0.5 shrink-0">
        {isCaptainTurn ? (
          <CaptainAvatar size={34} backingAgentId={message.agentId ?? undefined} />
        ) : message.agentId ? (
          <AgentBrandIcon id={message.agentId} size={32} />
        ) : null}
      </div>

      <div className="min-w-0 max-w-[86%] flex-1 md:max-w-[78%]">
        {/* Header row above bubble */}
        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-[13px] font-semibold" style={{ color: "var(--hub-text)" }}>
            {isCaptainTurn ? `主理人 · ${name}` : name}
          </span>
          {message.capability && (
            <span
              className="rounded-md px-1.5 py-0.5 text-[10px] font-medium"
              style={
                message.capability === "work_chat"
                  ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                  : { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
              }
            >
              {message.capability === "work_chat" ? "Work+Chat" : "纯 Chat"}
            </span>
          )}
          {message.isProactive && (
            <span
              className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold"
              style={{ background: "rgba(245, 158, 11, 0.16)", color: "#B45309" }}
            >
              ✨ 主动思考提醒
            </span>
          )}
          {message.moderatorMeta && (
            <span
              className="rounded-md px-1.5 py-0.5 text-[10px] font-medium"
              style={
                isConclude
                  ? { background: "var(--hub-accent)", color: "#fff" }
                  : { background: "var(--hub-surface-hover)", color: "var(--hub-text-secondary)" }
              }
            >
              {isConclude
                ? "👑 会后总结"
                : message.moderatorMeta.part === "open"
                  ? "👑 主理人开场"
                  : message.moderatorMeta.part === "facilitate"
                    ? `👑 主理人牵引 · 第${message.moderatorMeta.round}轮`
                    : `第${message.moderatorMeta.round}轮发言`}
            </span>
          )}
          {message.model && <span style={{ color: "var(--hub-text-muted)" }}>{message.model}</span>}
          {dur && <span style={{ color: "var(--hub-text-muted)" }}>· {dur}</span>}
          {message.status === "queued" && (
            <span style={{ color: "var(--hub-warn)" }}>· 排队等待工作目录…</span>
          )}
          {message.status === "running" && (
            <span className="inline-flex items-center gap-1" style={{ color: "var(--hub-accent)" }}>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              思考与回复中…
            </span>
          )}
          {message.status === "stopped" && <span style={{ color: "var(--hub-warn)" }}>· 已中断</span>}
          {message.usage?.outputTokens && (
            <span className="tabular-nums" style={{ color: "var(--hub-text-muted)" }}>
              · {message.usage.outputTokens} tok
            </span>
          )}
        </div>

        {/* Adaptive white card bubble */}
        <div
          className="w-fit max-w-full rounded-[18px] rounded-tl-[6px] px-4 py-3"
          style={{
            background: message.isProactive ? "rgba(255, 251, 235, 0.9)" : "var(--hub-surface)",
            boxShadow: "var(--hub-shadow-card)",
            ...(isConclude ? { borderLeft: "3px solid var(--hub-accent)" } : {}),
            ...(message.isProactive ? { borderLeft: "3px solid #D97706" } : {}),
          }}
        >
          {/* Quoted snippet */}
          {quotedMessage && (
            <div
              className="mb-2.5 rounded-lg border-l-2 px-2.5 py-1.5 text-xs"
              style={{
                borderColor: "var(--hub-accent)",
                background: "var(--hub-surface-soft)",
                color: "var(--hub-text-secondary)",
              }}
            >
              <span className="font-medium">
                回复 {quotedMessage.role === "user" ? "用户" : agentName(quotedMessage.agentId)}：
              </span>
              <span className="line-clamp-2">{quotedMessage.content}</span>
            </div>
          )}

          {/* Collapsible thinking process */}
          {message.thinking && (
            <div className="mb-2">
              <button
                type="button"
                onClick={() => setThinkingOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}
              >
                {thinkingOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                思考过程
              </button>
              {thinkingOpen && (
                <div
                  className="mt-1.5 whitespace-pre-wrap rounded-xl border p-2.5 text-xs leading-relaxed"
                  style={{
                    borderColor: "var(--hub-border-subtle)",
                    background: "var(--hub-surface-soft)",
                    color: "var(--hub-text-secondary)",
                  }}
                >
                  {message.thinking}
                </div>
              )}
            </div>
          )}

          {/* Main Markdown body */}
          {message.content ? (
            <MarkdownView content={message.content} />
          ) : isRunning ? (
            <div className="flex items-center gap-2 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              <span className="inline-flex gap-1">
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-current" />
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-current [animation-delay:120ms]" />
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-current [animation-delay:240ms]" />
              </span>
              {message.steps.length > 0 ? message.steps[message.steps.length - 1].text : "等待首字输出…"}
            </div>
          ) : null}

          {/* Tool steps summary */}
          {message.steps.length > 0 && !isRunning && (
            <details className="mt-2 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              <summary className="cursor-pointer select-none hover:underline">
                执行轨迹（{message.steps.length} 步）
              </summary>
              <ul className="mt-1 space-y-0.5 pl-3">
                {message.steps.map((s, i) => (
                  <li key={`${s.at}-${i}`}>• {s.text}</li>
                ))}
              </ul>
            </details>
          )}

          {/* Error message */}
          {message.errorText && message.status === "error" && (
            <div
              className="mt-2 rounded-lg px-2.5 py-1.5 text-xs"
              style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
            >
              执行出错：{message.errorText}
            </div>
          )}

          {/* Inline artifact cards */}
          {artifacts.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {artifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  onClick={() => onPreviewArtifact(art)}
                  className="flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-all hover:border-[var(--hub-accent)] hover:bg-[var(--hub-surface-soft)]"
                  style={{ borderColor: "var(--hub-border)", background: "var(--hub-bg)" }}
                >
                  <ArtifactFileIcon name={art.name} />
                  <div className="min-w-0">
                    <div className="max-w-[200px] truncate font-medium" style={{ color: "var(--hub-text)" }}>
                      {art.name}
                    </div>
                    <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                      {formatBytes(art.size)} · 在右侧预览 →
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Subtle action row below bubble */}
        <div className="mt-1 flex flex-wrap items-center gap-3 px-1 text-[11px] opacity-80 transition-opacity group-hover:opacity-100">
          {isRunning ? (
            <button
              type="button"
              onClick={() => onStop(message.id)}
              className="inline-flex items-center gap-1 font-medium hover:underline"
              style={{ color: "var(--hub-danger)" }}
            >
              <Square size={10} fill="currentColor" />
              停止生成
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => onRetry(message)}
                className="inline-flex items-center gap-1 hover:text-[var(--hub-accent)]"
                style={{ color: message.status === "error" || message.status === "stopped" ? "var(--hub-accent)" : "var(--hub-text-muted)" }}
                title="仅重试这一位 AI 的本轮回复（不打扰其他人）"
              >
                <RotateCcw size={11} />
                重试
              </button>
              <button
                type="button"
                onClick={() => onQuote(message)}
                className="inline-flex items-center gap-1 hover:text-[var(--hub-text)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <MessageSquareQuote size={11} />
                引用
              </button>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 hover:text-[var(--hub-text)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                {copied ? <Check size={11} style={{ color: "var(--hub-emerald)" }} /> : <Copy size={11} />}
                {copied ? "已复制" : "复制"}
              </button>
              {message.content && (
                <button
                  type="button"
                  onClick={() => onHandoff(message, message.agentId === "doubao" ? "workbuddy" : "doubao")}
                  className="inline-flex items-center gap-1 hover:text-[var(--hub-accent)]"
                  style={{ color: "var(--hub-text-muted)" }}
                  title="采纳这条方案并直接交给豆包/WorkBuddy 落地执行"
                >
                  <Zap size={11} />
                  交给干将
                </button>
              )}
              {message.content && (
                <button
                  type="button"
                  onClick={() => onSaveTodo(message)}
                  className="inline-flex items-center gap-1 hover:text-amber-600"
                  style={{ color: "var(--hub-text-muted)" }}
                  title="把这条内容一键记进任务账本，后续自动跟进提醒"
                >
                  <Pin size={11} />
                  记待办
                </button>
              )}
              {message.content && (
                <button
                  type="button"
                  onClick={() => onRememberRule(message)}
                  className="inline-flex items-center gap-1 hover:text-amber-600"
                  style={{ color: "var(--hub-text-muted)" }}
                  title="记为全局偏好/规矩（以后所有话题自动记住）"
                >
                  <Star size={11} />
                  记为规矩
                </button>
              )}
              <button
                type="button"
                onClick={() => onPeerReview(message)}
                className="inline-flex items-center gap-1 hover:text-[var(--hub-text)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <Sparkles size={11} />
                互评
              </button>
              <button
                type="button"
                onClick={() => onBranchFromHere(message)}
                className="inline-flex items-center gap-1 hover:text-[var(--hub-text)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <GitBranch size={11} />
                开新枝
              </button>
              {isHall && (
                <button
                  type="button"
                  onClick={() => onSplitFromHere(message)}
                  className="inline-flex items-center gap-1 hover:text-[var(--hub-text)]"
                  style={{ color: "var(--hub-text-muted)" }}
                >
                  <Scissors size={11} />
                  转为独立话题
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
