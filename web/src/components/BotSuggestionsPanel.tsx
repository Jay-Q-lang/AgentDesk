import { useMemo, useState } from "react";
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileCode2,
  Inbox,
  Loader2,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { BotSuggestion, BotSuggestionStatus } from "../../../server/types";

export interface BotSuggestionsPanelProps {
  suggestions: BotSuggestion[];
  compact?: boolean;
  busyId?: string | null;
  onAccept: (suggestion: BotSuggestion) => void | Promise<void>;
  onDismiss: (suggestion: BotSuggestion) => void | Promise<void>;
  onDelete?: (id: string) => void | Promise<void>;
  onOpenBots?: () => void;
}

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function BotSuggestionsPanel({
  suggestions,
  compact = false,
  busyId = null,
  onAccept,
  onDismiss,
  onDelete,
  onOpenBots,
}: BotSuggestionsPanelProps) {
  const [filter, setFilter] = useState<BotSuggestionStatus>("open");
  const [expandedAskIds, setExpandedAskIds] = useState<Record<string, boolean>>({});

  const counts = useMemo(() => {
    let open = 0;
    let started = 0;
    let dismissed = 0;
    for (const s of suggestions) {
      if (s.status === "open") open += 1;
      else if (s.status === "started") started += 1;
      else if (s.status === "dismissed") dismissed += 1;
    }
    return { open, started, dismissed };
  }, [suggestions]);

  const visible = useMemo(
    () => suggestions.filter((s) => s.status === filter),
    [suggestions, filter]
  );

  const toggleAsk = (id: string) => {
    setExpandedAskIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const tabs: Array<{ key: BotSuggestionStatus; label: string; count: number }> = [
    { key: "open", label: "待处理", count: counts.open },
    { key: "started", label: "已交办", count: counts.started },
    { key: "dismissed", label: "已忽略", count: counts.dismissed },
  ];

  return (
    <div
      className={`flex flex-col overflow-hidden ${compact ? "max-h-[340px] rounded-xl border text-xs" : "h-full text-[13px]"}`}
      style={{ color: "var(--hub-text)", borderColor: compact ? "var(--hub-border-subtle)" : undefined }}
    >
      {/* Header + Filter Pills */}
      <div
        className={`flex flex-col gap-2 border-b ${compact ? "px-2.5 py-2" : "px-3.5 py-2.5"}`}
        style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg"
              style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
            >
              <Sparkles size={13} />
            </span>
            <div className="min-w-0">
              <div className="truncate font-semibold leading-tight" style={{ color: "var(--hub-text)" }}>
                Bot 建议箱
              </div>
              {!compact && (
                <div className="truncate text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                  常驻巡检发现会沉淀于此，不刷屏聊天窗
                </div>
              )}
            </div>
          </div>

          {onOpenBots && (
            <button
              type="button"
              onClick={onOpenBots}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={{
                borderColor: "var(--hub-border)",
                color: "var(--hub-text-secondary)",
                background: "var(--hub-surface-soft)",
              }}
            >
              <Bot size={12} />
              <span>管理 Bot</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {tabs.map((tab) => {
            const active = filter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors"
                style={
                  active
                    ? {
                        background: "var(--hub-accent)",
                        color: "#ffffff",
                      }
                    : {
                        background: "var(--hub-surface-soft)",
                        color: "var(--hub-text-secondary)",
                      }
                }
              >
                <span>{tab.label}</span>
                <span
                  className="rounded-full px-1.5 py-0.2 text-[10px] font-semibold"
                  style={
                    active
                      ? { background: "rgba(255,255,255,0.22)", color: "#ffffff" }
                      : { background: "var(--hub-border)", color: "var(--hub-text-muted)" }
                  }
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Suggestion Cards List */}
      <div className={`flex-1 overflow-y-auto ${compact ? "p-2 space-y-2" : "p-3 space-y-2.5"}`}>
        {visible.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center rounded-xl border border-dashed px-4 py-8 text-center"
            style={{
              borderColor: "var(--hub-border)",
              background: "var(--hub-surface-soft)",
            }}
          >
            <span
              className="mb-2 inline-flex h-9 w-9 items-center justify-center rounded-full"
              style={{ background: "var(--hub-surface)", color: "var(--hub-text-muted)" }}
            >
              <Inbox size={18} />
            </span>
            <div className="text-xs font-medium" style={{ color: "var(--hub-text-secondary)" }}>
              {filter === "open"
                ? "暂无待处理建议"
                : filter === "started"
                  ? "暂无已交办记录"
                  : "暂无已忽略记录"}
            </div>
            <p className="mt-1 max-w-[240px] text-[11px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
              {filter === "open"
                ? "常驻 Bot 定时巡检或响应事件时，会把可执行的改进项投递到这里，不会刷屏打扰聊天。"
                : filter === "started"
                  ? "点击「让主理人干」后，对应建议会归入这里，避免重复提出。"
                  : "点击「忽略不再提」的建议会记住在这里，Bot 以后绝不再重复提醒。"}
            </p>
            {filter === "open" && onOpenBots && (
              <button
                type="button"
                onClick={onOpenBots}
                className="mt-3 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors"
                style={{
                  background: "var(--hub-accent-soft)",
                  color: "var(--hub-accent)",
                }}
              >
                <Bot size={12} />
                <span>配置常驻 Bot</span>
              </button>
            )}
          </div>
        ) : (
          visible.map((s) => {
            const isBusy = busyId === s.id;
            const askExpanded = Boolean(expandedAskIds[s.id]);
            return (
              <div
                key={s.id}
                className={`rounded-xl border transition-colors ${compact ? "p-2.5" : "p-3"}`}
                style={{
                  background: "var(--hub-surface)",
                  borderColor: "var(--hub-border)",
                  boxShadow: "var(--hub-shadow-card)",
                }}
              >
                {/* Top meta row */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium truncate"
                      style={{
                        background: "var(--hub-surface-soft)",
                        color: "var(--hub-text-secondary)",
                      }}
                    >
                      <span>{s.botEmoji || "🤖"}</span>
                      <span className="truncate">{s.botName}</span>
                    </span>

                    {s.status === "started" && (
                      <span
                        className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          background: "var(--hub-emerald-soft)",
                          color: "var(--hub-emerald)",
                        }}
                      >
                        <CheckCircle2 size={10} />
                        <span>已交办</span>
                      </span>
                    )}
                    {s.status === "dismissed" && (
                      <span
                        className="inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          background: "var(--hub-surface-soft)",
                          color: "var(--hub-text-muted)",
                        }}
                      >
                        已忽略
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <span
                      className="inline-flex items-center gap-0.5 text-[10px]"
                      style={{ color: "var(--hub-text-muted)" }}
                      title={s.updatedAt}
                    >
                      <Clock size={10} />
                      <span>{formatShortTime(s.updatedAt)}</span>
                    </span>
                    {onDelete && s.status !== "open" && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onDelete(s.id)}
                        title="删除记录"
                        className="rounded-md p-1 transition-colors hover:bg-[var(--hub-danger-soft)] hover:text-[var(--hub-danger)] disabled:opacity-50"
                        style={{ color: "var(--hub-text-muted)" }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Title */}
                <div
                  className="mt-1.5 font-semibold leading-snug break-words"
                  style={{ color: "var(--hub-text)" }}
                >
                  {s.title}
                </div>

                {/* Why */}
                <p
                  className="mt-1 text-[12px] leading-relaxed break-words"
                  style={{ color: "var(--hub-text-secondary)" }}
                >
                  {s.why}
                </p>

                {/* Optional Link pill */}
                {s.link && (
                  <div className="mt-1.5">
                    <span
                      className="inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px]"
                      style={{
                        background: "var(--hub-surface-soft)",
                        borderColor: "var(--hub-border-subtle)",
                        color: "var(--hub-text-secondary)",
                      }}
                      title={s.link}
                    >
                      <FileCode2 size={11} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                      <span className="truncate">{s.link}</span>
                    </span>
                  </div>
                )}

                {/* Collapsible Ask preview */}
                <div className="mt-2">
                  <button
                    type="button"
                    onClick={() => toggleAsk(s.id)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium transition-colors hover:opacity-85"
                    style={{ color: "var(--hub-text-muted)" }}
                  >
                    {askExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>{askExpanded ? "收起执行指令" : "查看执行指令"}</span>
                  </button>
                  {askExpanded && (
                    <div
                      className="mt-1.5 whitespace-pre-wrap break-words rounded-lg border p-2 text-[11.5px] leading-relaxed"
                      style={{
                        background: "var(--hub-surface-soft)",
                        borderColor: "var(--hub-border-subtle)",
                        color: "var(--hub-text-secondary)",
                      }}
                    >
                      {s.ask}
                    </div>
                  )}
                </div>

                {/* Dismiss reason if dismissed */}
                {s.status === "dismissed" && s.dismissReason && (
                  <div
                    className="mt-1.5 text-[11px]"
                    style={{ color: "var(--hub-text-muted)" }}
                  >
                    忽略备注：{s.dismissReason}
                  </div>
                )}

                {/* Open Action Buttons */}
                {s.status === "open" && (
                  <div className="mt-2.5 flex items-center gap-2 pt-2 border-t" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onAccept(s)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-semibold text-white transition-opacity hover:opacity-95 disabled:opacity-50"
                      style={{ background: "var(--hub-accent)" }}
                    >
                      {isBusy && <Loader2 size={12} className="animate-spin" />}
                      <span>▶ 让主理人干</span>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onDismiss(s)}
                      className="inline-flex items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors hover:border-[var(--hub-danger)] hover:bg-[var(--hub-danger-soft)] hover:text-[var(--hub-danger)] disabled:opacity-50"
                      style={{
                        borderColor: "var(--hub-border)",
                        background: "var(--hub-surface-soft)",
                        color: "var(--hub-text-secondary)",
                      }}
                    >
                      <span>✕ 忽略不再提</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
