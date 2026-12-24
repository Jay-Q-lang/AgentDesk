import { useState } from "react";
import {
  Check,
  Clock,
  Compass,
  Play,
  Plus,
  RefreshCw,
  ScanSearch,
  Sun,
  X,
} from "lucide-react";
import type { AgentConfig, BriefingSnapshot, LedgerTask } from "../../../../server/types";

function isSnoozed(task: LedgerTask): boolean {
  if (!task.snoozedUntil) return false;
  const ms = Date.parse(task.snoozedUntil);
  return Number.isFinite(ms) && ms > Date.now();
}

function stalledHours(task: LedgerTask): number {
  const touched = Date.parse(task.lastTouchedAt || task.updatedAt || task.createdAt);
  if (!Number.isFinite(touched)) return 0;
  return Math.max(0, Math.floor((Date.now() - touched) / 3600_000));
}

function isStalledTask(task: LedgerTask): boolean {
  if (task.status === "done" || isSnoozed(task)) return false;
  if (task.status === "stuck") return true;
  return stalledHours(task) >= Math.max(1, task.staleAfterHours || 18);
}

export function BriefingCard({
  briefing,
  tasks,
  agents,
  onResume,
  onSnooze,
  onComplete,
  onAddQuick,
  onExtract,
  onClarify,
  onRefresh,
  onReopen,
  onDismiss,
}: {
  briefing: BriefingSnapshot | null;
  tasks: LedgerTask[];
  agents: AgentConfig[];
  onResume: (task: LedgerTask) => Promise<void>;
  onSnooze: (task: LedgerTask) => Promise<void>;
  onComplete: (task: LedgerTask) => Promise<void>;
  onAddQuick: (title: string) => Promise<void>;
  onExtract: () => Promise<void>;
  onClarify: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onReopen: () => Promise<void>;
  onDismiss: () => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clarifying, setClarifying] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");

  if (!briefing) return null;

  const activeOpen = tasks.filter((t) => t.status !== "done" && !isSnoozed(t));
  const stalled = activeOpen.filter(isStalledTask);
  const snoozedCount = tasks.filter((t) => t.status !== "done" && isSnoozed(t)).length;

  if (briefing.dismissedAt) {
    return (
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => void onReopen()}
          className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors hover:border-[#D97706] hover:text-[#B45309]"
          style={{
            borderColor: "var(--hub-border)",
            background: "var(--hub-surface)",
            color: "var(--hub-text-muted)",
          }}
        >
          <Sun size={11} style={{ color: "#D97706" }} />
          <span>
            展开今日早报
            {stalled.length > 0
              ? `（${stalled.length} 项停滞）`
              : activeOpen.length > 0
                ? `（${activeOpen.length} 项待办）`
                : ""}
          </span>
        </button>
      </div>
    );
  }

  // Sort: stalled/stuck first, then doing, then todo
  const prioritized = [...activeOpen]
    .sort((a, b) => Number(isStalledTask(b)) - Number(isStalledTask(a)))
    .slice(0, 4);

  const assigneeLabel = (assignee?: string | null) => {
    if (!assignee) return null;
    if (assignee === "user") return "我";
    return agents.find((a) => a.id === assignee)?.name ?? assignee;
  };

  const reasonLabel =
    briefing.reason === "wake"
      ? "唤醒补跑早报"
      : briefing.reason === "boot"
        ? "开机续接早报"
        : "今日任务早报";

  const handleQuickAdd = async () => {
    const clean = draft.trim();
    if (!clean) return;
    setBusyId("add");
    try {
      await onAddQuick(clean);
      setDraft("");
      setAdding(false);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="rounded-2xl border p-3.5 text-xs transition-all"
      style={{
        borderColor: stalled.length > 0 ? "rgba(217, 119, 6, 0.42)" : "var(--hub-border)",
        background:
          stalled.length > 0
            ? "linear-gradient(135deg, rgba(255, 251, 235, 0.92), var(--hub-surface))"
            : "var(--hub-surface)",
        boxShadow: "var(--hub-shadow-card)",
      }}
    >
      {/* Top header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 font-semibold text-[13px]"
            style={{ color: "#B45309" }}
          >
            <Sun size={15} />
            {reasonLabel}
          </span>
          {stalled.length > 0 && (
            <span
              className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
              style={{ background: "rgba(245, 158, 11, 0.18)", color: "#B45309" }}
            >
              {stalled.length} 项停滞待重启
            </span>
          )}
          <span
            className="rounded-full px-2 py-0.5 text-[10px]"
            style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}
          >
            待办 {activeOpen.length}
            {snoozedCount > 0 ? ` · 已推迟 ${snoozedCount}` : ""}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              void onRefresh().finally(() => setRefreshing(false));
            }}
            title="刷新早报摘要"
            className="rounded-lg p-1 transition-colors hover:bg-black/5"
            style={{ color: "var(--hub-text-muted)" }}
          >
            <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
          </button>
          <button
            type="button"
            onClick={() => void onDismiss()}
            title="暂时收起早报（下次唤醒或点刷新会再出现）"
            className="rounded-lg p-1 transition-colors hover:bg-black/5"
            style={{ color: "var(--hub-text-muted)" }}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Partner summary */}
      <p className="mt-1.5 leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
        {briefing.summary}
      </p>

      {/* Top actionable tasks */}
      {prioritized.length > 0 && (
        <div className="mt-2.5 space-y-1.5">
          {prioritized.map((t) => {
            const st = isStalledTask(t);
            const hrs = stalledHours(t);
            const who = assigneeLabel(t.assignee);
            const rowBusy = busyId === t.id;
            return (
              <div
                key={t.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-2.5 py-2"
                style={{
                  borderColor: st ? "rgba(217,119,6,0.3)" : "var(--hub-border-subtle)",
                  background: "var(--hub-surface)",
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        background:
                          t.status === "stuck" || st
                            ? "#D97706"
                            : t.status === "doing"
                              ? "var(--hub-accent)"
                              : "var(--hub-emerald)",
                      }}
                    />
                    <span className="truncate font-medium" style={{ color: "var(--hub-text)" }}>
                      {t.title}
                    </span>
                    {st && (
                      <span
                        className="rounded px-1.5 py-0.2 text-[10px] font-medium"
                        style={{ background: "rgba(245,158,11,0.16)", color: "#B45309" }}
                      >
                        {t.status === "stuck" ? "已卡住" : hrs >= 24 ? `停滞 ${Math.floor(hrs / 24)} 天` : `停滞 ${hrs}h`}
                      </span>
                    )}
                    {who && (
                      <span
                        className="rounded px-1.5 py-0.2 text-[10px]"
                        style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-muted)" }}
                      >
                        {who}
                      </span>
                    )}
                  </div>
                  {(t.nextAction || t.blocker) && (
                    <div className="mt-0.5 truncate pl-3.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      {t.blocker ? `卡点：${t.blocker}` : `下一步：${t.nextAction}`}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={rowBusy}
                    onClick={() => {
                      setBusyId(t.id);
                      void onResume(t).finally(() => setBusyId(null));
                    }}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                    style={{ background: "var(--hub-accent)" }}
                    title="把这条任务连同上下文发进群聊，让 AI 立刻接着干"
                  >
                    <Play size={10} fill="currentColor" />
                    继续
                  </button>
                  <button
                    type="button"
                    disabled={rowBusy}
                    onClick={() => {
                      setBusyId(t.id);
                      void onSnooze(t).finally(() => setBusyId(null));
                    }}
                    className="inline-flex items-center gap-0.5 rounded-lg border px-1.5 py-1 text-[10.5px] hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
                    style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
                    title="推迟 24 小时，明天再提醒"
                  >
                    <Clock size={10} />
                    明天
                  </button>
                  <button
                    type="button"
                    disabled={rowBusy}
                    onClick={() => {
                      setBusyId(t.id);
                      void onComplete(t).finally(() => setBusyId(null));
                    }}
                    className="inline-flex items-center rounded-lg border p-1 hover:border-[var(--hub-emerald)] hover:text-[var(--hub-emerald)] disabled:opacity-50"
                    style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}
                    title="标记已完成"
                  >
                    <Check size={11} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Quick inline add */}
      {adding && (
        <div className="mt-2.5 flex items-center gap-1.5">
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleQuickAdd();
              if (e.key === "Escape") setAdding(false);
            }}
            placeholder="输入想让 AI 长期盯着跟进的任务（如：测高音降调三版效果）…"
            className="flex-1 rounded-xl border px-3 py-1.5 text-xs outline-none"
            style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
          />
          <button
            type="button"
            disabled={busyId === "add" || !draft.trim()}
            onClick={() => void handleQuickAdd()}
            className="rounded-xl px-3 py-1.5 text-[11px] font-medium text-white disabled:opacity-45"
            style={{ background: "var(--hub-accent)" }}
          >
            记入账本
          </button>
        </div>
      )}

      {/* Bottom anti-blank action bar */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={clarifying}
          onClick={() => {
            setClarifying(true);
            void onClarify().finally(() => setClarifying(false));
          }}
          className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold transition-all hover:opacity-90 disabled:opacity-50"
          style={{ background: "rgba(245, 158, 11, 0.16)", color: "#B45309" }}
          title="不知道今天先做啥？让主理人结合账本与聊天给你出 3 个具体起步选项"
        >
          <Compass size={13} className={clarifying ? "animate-spin" : ""} />
          {clarifying ? "正在帮你梳理重点…" : "有点懵？帮我理清今天重点"}
        </button>

        <button
          type="button"
          disabled={extracting}
          onClick={() => {
            setExtracting(true);
            void onExtract().finally(() => setExtracting(false));
          }}
          className="inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)", background: "var(--hub-surface)" }}
          title="让国内主理人扫一眼最近聊天，自动把没收尾的事抓进任务账本"
        >
          <ScanSearch size={12} className={extracting ? "animate-pulse" : ""} />
          {extracting ? "提炼中…" : "从聊天抓待办"}
        </button>

        <button
          type="button"
          onClick={() => setAdding((v) => !v)}
          className="inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)", background: "var(--hub-surface)" }}
        >
          <Plus size={12} />
          记一条
        </button>
      </div>
    </div>
  );
}
