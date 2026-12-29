import { useEffect, useRef, useState } from "react";
import {
  BookPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  MessageSquareQuote,
  MoreHorizontal,
  RotateCcw,
  Square,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import type { AgentConfig, Artifact, DomesticAgentId, Message } from "../../../../server/types";
import { copyText } from "../../api/client";
import { AgentBrandIcon } from "../PowerPopover";
import { AttachmentChip, CompactFileIcon } from "./AttachmentChip";
import { MarkdownView } from "./MarkdownView";

const FOREIGN_BRAIN_IDS = new Set(["claude", "chatgpt", "gemini", "grok"]);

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
  return <CompactFileIcon name={name} size={size} />;
}

export function MessageBubble({
  message,
  quotedMessage,
  artifacts,
  agents,
  primaryWorkerId,
  bridgeDisconnected,
  onQuote,
  onRetry,
  onHandoff,
  onRememberRule,
  onFixVerifyGate,
  onStop,
  onPreviewArtifact,
}: {
  message: Message;
  quotedMessage?: Message;
  artifacts: Artifact[];
  agents: AgentConfig[];
  primaryWorkerId: DomesticAgentId;
  bridgeDisconnected?: boolean;
  onQuote: (msg: Message) => void;
  onRetry: (msg: Message) => void;
  onHandoff: (msg: Message, targetAgentId: DomesticAgentId) => void;
  onRememberRule: (msg: Message) => void;
  onFixVerifyGate: (msg: Message) => void;
  onStop: (msgId: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
}) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [gateLogOpen, setGateLogOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [moreOpen]);

  const agentName = (id?: string | null) => agents.find((a) => a.id === id)?.name ?? id ?? "AI";
  const primaryWorkerName = agentName(primaryWorkerId);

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
            ⚡ 插话微调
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
            <div className={`${message.content ? "mb-2" : ""} flex flex-wrap gap-1.5`}>
              {artifacts.map((art) => (
                <AttachmentChip
                  key={art.id}
                  artifact={art}
                  variant="user-bubble"
                  onPreview={onPreviewArtifact}
                />
              ))}
            </div>
          )}
          {message.content && <div className="whitespace-pre-wrap break-words">{message.content}</div>}
        </div>
      </div>
    );
  }

  // Left-aligned AI bubble
  const isRunning = message.status === "running" || message.status === "queued";
  const isForeignBrain = Boolean(message.agentId && FOREIGN_BRAIN_IDS.has(message.agentId));
  const dur = formatDuration(message.durationMs);
  const name = agentName(message.agentId);
  const gate = message.verifyGate ?? null;

  const handleCopy = async () => {
    if (await copyText(message.content)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="group flex w-full items-start gap-2.5 md:gap-3">
      <div className="mt-0.5 shrink-0">
        {message.agentId ? <AgentBrandIcon id={message.agentId} size={32} /> : null}
      </div>

      <div className="min-w-0 max-w-[88%] flex-1 md:max-w-[80%]">
        {/* Header row */}
        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-[13px] font-semibold" style={{ color: "var(--hub-text)" }}>
            {name}
          </span>
          {isForeignBrain ? (
            <span
              className="rounded-md px-1.5 py-0.5 text-[10px] font-medium"
              style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
            >
              外脑 · 只读顾问
            </span>
          ) : message.capability ? (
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
          ) : null}
          {message.model && <span style={{ color: "var(--hub-text-muted)" }}>{message.model}</span>}
          {dur && <span style={{ color: "var(--hub-text-muted)" }}>· {dur}</span>}
          {message.status === "queued" && (
            <span style={{ color: "var(--hub-warn)" }}>· 排队等待工作目录…</span>
          )}
          {message.status === "running" && (
            <span className="inline-flex items-center gap-1" style={{ color: "var(--hub-accent)" }}>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              {isForeignBrain && bridgeDisconnected
                ? "扩展桥重连中，正尝试同步网页回复…"
                : "执行与回复中…"}
            </span>
          )}
          {message.status === "stopped" && <span style={{ color: "var(--hub-warn)" }}>· 已中断</span>}
          {message.usage?.outputTokens && (
            <span className="tabular-nums" style={{ color: "var(--hub-text-muted)" }}>
              · {message.usage.outputTokens} tok
            </span>
          )}
        </div>

        {/* Main Card Bubble */}
        <div
          className="w-fit max-w-full rounded-[18px] rounded-tl-[6px] px-4 py-3"
          style={{
            background: "var(--hub-surface)",
            boxShadow: "var(--hub-shadow-card)",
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

          {/* Main Markdown body (with WorkBuddy `<tool_calls:...>` display sanitizer) */}
          {message.content ? (
            <MarkdownView
              content={
                message.content
                  .replace(/<tool_calls:[^>]*>[\s\S]*?<\/tool_calls:[^>]*>/gi, "")
                  .replace(/<tool_calls:[^>]*>[\s\S]*$/gi, "")
                  .replace(/<tool_call:[^>]*>[\s\S]*?<\/tool_call:[^>]*>/gi, "")
                  .replace(/<\/?(?:tool_calls|tool_call|arg_key|arg_value):[^>]*>/gi, "")
                  .trim() || "（已完成处理）"
              }
            />
          ) : isRunning ? (
            <div className="flex items-center gap-2 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              <span className="inline-flex gap-1">
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-current" />
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-current [animation-delay:120ms]" />
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-current [animation-delay:240ms]" />
              </span>
              {isForeignBrain && bridgeDisconnected
                ? "扩展桥重连中，正尝试同步网页回复…"
                : message.steps.length > 0
                  ? message.steps[message.steps.length - 1].text
                  : "等待首字输出…"}
            </div>
          ) : null}

          {/* Collapsible execution steps */}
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

          {/* Error text */}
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

          {/* Compact Auto Verify Gate Badge */}
          {gate && (
            <div
              className="mt-3 rounded-xl border px-3 py-2 text-xs"
              style={
                gate.passed
                  ? {
                      borderColor: "rgba(16, 185, 129, 0.35)",
                      background: "var(--hub-emerald-soft)",
                    }
                  : {
                      borderColor: "rgba(217, 45, 32, 0.35)",
                      background: "var(--hub-danger-soft)",
                    }
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setGateLogOpen((v) => !v)}
                  className="inline-flex min-w-0 items-center gap-1.5 text-left font-medium"
                  style={{ color: gate.passed ? "var(--hub-emerald)" : "var(--hub-danger)" }}
                >
                  {gate.passed ? (
                    <CheckCircle2 size={14} className="shrink-0" />
                  ) : (
                    <XCircle size={14} className="shrink-0" />
                  )}
                  <span>{gate.passed ? "门禁通过" : `门禁失败 (exit ${gate.exitCode ?? "?"})`}</span>
                  <span className="truncate font-mono text-[11px] opacity-85">
                    · {gate.command} ({formatDuration(gate.durationMs) ?? `${gate.durationMs}ms`})
                  </span>
                  {gateLogOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>

                {!gate.passed && (
                  <button
                    type="button"
                    onClick={() => onFixVerifyGate(message)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
                    style={{ background: "var(--hub-danger)" }}
                  >
                    <Wrench size={11} />
                    让它修好
                  </button>
                )}
              </div>

              {gateLogOpen && (
                <pre
                  className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border p-2 font-mono text-[10.5px] leading-relaxed"
                  style={{
                    borderColor: "var(--hub-border)",
                    background: "var(--hub-code-bg)",
                    color: "var(--hub-text-secondary)",
                  }}
                >
                  {gate.output.trim() || "（无输出）"}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* Minimalist Action Row: 2-3 visible buttons + `···` menu */}
        <div className="mt-1.5 flex flex-wrap items-center gap-2.5 px-1 text-[11px]">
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
              {isForeignBrain && message.content && (
                <button
                  type="button"
                  onClick={() => onHandoff(message, primaryWorkerId)}
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
                  style={{ background: "var(--hub-accent)" }}
                  title={`把 ${name} 的方案直接交给 ${primaryWorkerName} 落地执行`}
                >
                  <Zap size={11} />
                  交给 {primaryWorkerName} 落地
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 opacity-75 transition-opacity hover:opacity-100"
                style={{ color: "var(--hub-text-muted)" }}
              >
                {copied ? <Check size={11} style={{ color: "var(--hub-emerald)" }} /> : <Copy size={11} />}
                {copied ? "已复制" : "复制"}
              </button>

              <button
                type="button"
                onClick={() => onRetry(message)}
                className="inline-flex items-center gap-1 opacity-75 transition-opacity hover:opacity-100"
                style={{
                  color:
                    message.status === "error" || message.status === "stopped"
                      ? "var(--hub-accent)"
                      : "var(--hub-text-muted)",
                }}
              >
                <RotateCcw size={11} />
                重试
              </button>

              {/* Compact `···` Overflow Menu (引用 / 记为项目规则) */}
              <div ref={moreRef} className="relative">
                <button
                  type="button"
                  onClick={() => setMoreOpen((v) => !v)}
                  aria-label="更多操作"
                  className="inline-flex items-center rounded-md p-1 opacity-70 transition-opacity hover:bg-[var(--hub-surface-hover)] hover:opacity-100"
                  style={{ color: "var(--hub-text-muted)" }}
                >
                  <MoreHorizontal size={13} />
                </button>

                {moreOpen && (
                  <div
                    className="absolute left-0 bottom-full z-30 mb-1 w-36 rounded-xl border p-1 text-xs"
                    style={{
                      borderColor: "var(--hub-border)",
                      background: "var(--hub-surface)",
                      boxShadow: "var(--hub-shadow-popover)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        onQuote(message);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--hub-surface-hover)]"
                      style={{ color: "var(--hub-text)" }}
                    >
                      <MessageSquareQuote size={12} />
                      引用回复
                    </button>
                    {message.content && (
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          onRememberRule(message);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--hub-surface-hover)]"
                        style={{ color: "var(--hub-text)" }}
                      >
                        <BookPlus size={12} />
                        记为项目规则
                      </button>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
