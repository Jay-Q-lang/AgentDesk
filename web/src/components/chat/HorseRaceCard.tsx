import { memo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GitBranch,
  GitMerge,
  Scale,
  Square,
  Terminal,
  Trash2,
  Trophy,
  XCircle,
} from "lucide-react";
import type {
  AgentConfig,
  DomesticAgentId,
  HorseRaceRacer,
  HorseRaceRun,
} from "../../../../server/types";
import { AgentBrandIcon } from "../PowerPopover";

export interface HorseRaceCardProps {
  race: HorseRaceRun;
  agents: AgentConfig[];
  busy?: boolean;
  onMergeWinner: (raceId: string, agentId?: DomesticAgentId) => void | Promise<void>;
  onDiscardAll: (raceId: string) => void | Promise<void>;
  onStop?: (raceId: string) => void;
  onOpenReview?: (worktreeId?: string) => void;
}

function formatDuration(ms?: number | null): string | null {
  if (!ms || ms <= 0) return null;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function phaseMeta(phase: HorseRaceRun["phase"]): {
  label: string;
  active: boolean;
  bg: string;
  color: string;
} {
  switch (phase) {
    case "preparing":
      return {
        label: "开辟隔离沙箱中…",
        active: true,
        bg: "var(--hub-accent-soft)",
        color: "var(--hub-accent)",
      };
    case "racing":
      return {
        label: "双人并发赛马中…",
        active: true,
        bg: "var(--hub-accent-soft)",
        color: "var(--hub-accent)",
      };
    case "verifying":
      return {
        label: "跑自动实测门禁中…",
        active: true,
        bg: "var(--hub-warn-soft)",
        color: "var(--hub-warn)",
      };
    case "judging":
      return {
        label: "裁判打分评审中…",
        active: true,
        bg: "var(--hub-warn-soft)",
        color: "var(--hub-warn)",
      };
    case "concluded":
      return {
        label: "评审完成 · 待你拍板",
        active: false,
        bg: "var(--hub-emerald-soft)",
        color: "var(--hub-emerald)",
      };
    case "merged":
      return {
        label: "已合并赢家",
        active: false,
        bg: "var(--hub-emerald-soft)",
        color: "var(--hub-emerald)",
      };
    case "discarded":
      return {
        label: "已全部丢弃",
        active: false,
        bg: "var(--hub-surface-hover)",
        color: "var(--hub-text-muted)",
      };
    case "error":
      return {
        label: "已中止 / 出错",
        active: false,
        bg: "var(--hub-danger-soft)",
        color: "var(--hub-danger)",
      };
  }
}

function scoreTone(score: number): { bg: string; color: string } {
  if (score >= 80) {
    return { bg: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" };
  }
  if (score >= 60) {
    return { bg: "var(--hub-warn-soft)", color: "var(--hub-warn)" };
  }
  return { bg: "var(--hub-danger-soft)", color: "var(--hub-danger)" };
}

export const HorseRaceCard = memo(function HorseRaceCard({
  race,
  agents,
  busy = false,
  onMergeWinner,
  onDiscardAll,
  onStop,
  onOpenReview,
}: HorseRaceCardProps) {
  const [openVerifyAgents, setOpenVerifyAgents] = useState<Record<string, boolean>>({});

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const pm = phaseMeta(race.phase);
  const isActive = pm.active;
  const winnerId = race.verdict?.winnerAgentId ?? null;

  const toggleVerifyDrawer = (agentId: string) => {
    setOpenVerifyAgents((prev) => ({ ...prev, [agentId]: !prev[agentId] }));
  };

  const renderRacerStatus = (racer: HorseRaceRacer) => {
    const dur = formatDuration(racer.durationMs);
    if (racer.status === "running") {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: "var(--hub-accent)" }}>
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
          编写方案中…
        </span>
      );
    }
    if (racer.status === "pending") {
      return (
        <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
          等待起跑
        </span>
      );
    }
    if (racer.status === "error") {
      return (
        <span className="text-[11px] font-medium" style={{ color: "var(--hub-danger)" }}>
          执行失败{dur ? ` · ${dur}` : ""}
        </span>
      );
    }
    if (racer.status === "stopped") {
      return (
        <span className="text-[11px] font-medium" style={{ color: "var(--hub-warn)" }}>
          已停止{dur ? ` · ${dur}` : ""}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: "var(--hub-emerald)" }}>
        <Check size={11} />
        已交卷{dur ? ` · ${dur}` : ""}
      </span>
    );
  };

  return (
    <div
      className="w-full overflow-hidden rounded-2xl border"
      style={{
        borderColor: "var(--hub-border)",
        background: "var(--hub-surface)",
        boxShadow: "var(--hub-shadow-card)",
      }}
    >
      {/* Header */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3"
        style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold">
            <span aria-hidden="true">🏁</span>
            <span>双人赛马</span>
          </span>
          <span
            title={race.goal}
            className="max-w-[340px] truncate rounded-md border px-2 py-0.5 text-[11px]"
            style={{
              borderColor: "var(--hub-border)",
              background: "var(--hub-surface)",
              color: "var(--hub-text-secondary)",
            }}
          >
            {race.goal}
          </span>
          <span
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
            style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
          >
            <Scale size={11} />
            {race.judgeAgentId
              ? `裁判：${agentName(race.judgeAgentId)}${race.judgeModel ? ` · ${race.judgeModel}` : ""}`
              : "⚖️ 门禁与实测客观判定"}
          </span>
        </div>

        <span
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
          style={{ background: pm.bg, color: pm.color }}
        >
          {pm.active && <span className="h-2 w-2 animate-pulse rounded-full bg-current" />}
          {pm.label}
        </span>
      </div>

      {/* Body */}
      <div className="space-y-3 p-3.5">
        {race.phase === "error" && race.errorText && (
          <div
            className="flex items-center gap-2 rounded-xl px-3 py-2.5 text-xs font-medium"
            style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
          >
            <AlertTriangle size={14} className="shrink-0" />
            <span>{race.errorText}</span>
          </div>
        )}

        {/* Side-by-side 2-column racer comparison grid */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {race.racers.map((racer) => {
            const isRecommendedWinner = winnerId === racer.agentId && race.phase !== "discarded";
            const isMergedWinner = race.phase === "merged" && race.mergedAgentId === racer.agentId;
            const highlightWinner = isRecommendedWinner || isMergedWinner;
            const verifyOpen = Boolean(openVerifyAgents[racer.agentId]);
            const hasScore = typeof racer.score === "number";
            const st = hasScore ? scoreTone(racer.score!) : null;
            const diffStats = racer.diffStats;

            return (
              <div
                key={racer.agentId}
                className="flex flex-col justify-between gap-2.5 rounded-xl border p-3 transition-all"
                style={{
                  borderColor: highlightWinner
                    ? "rgba(16, 185, 129, 0.65)"
                    : "var(--hub-border)",
                  background: "var(--hub-bg)",
                  boxShadow: highlightWinner
                    ? "0 0 0 1px rgba(245, 158, 11, 0.45), 0 4px 14px rgba(16, 185, 129, 0.08)"
                    : undefined,
                }}
              >
                <div className="space-y-2">
                  {/* Racer top row: identity + winner badge + score */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <AgentBrandIcon id={racer.agentId} size={26} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-semibold">
                            {agentName(racer.agentId)}
                          </span>
                          {isMergedWinner ? (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                              style={{
                                background: "var(--hub-emerald-soft)",
                                color: "var(--hub-emerald)",
                              }}
                            >
                              <CheckCircle2 size={10} />
                              已合并主干
                            </span>
                          ) : isRecommendedWinner ? (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                              style={{
                                background: "var(--hub-warn-soft)",
                                color: "var(--hub-warn)",
                              }}
                            >
                              <Trophy size={10} />
                              推荐赢家
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5">{renderRacerStatus(racer)}</div>
                      </div>
                    </div>

                    {hasScore && st && (
                      <span
                        className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold tabular-nums"
                        style={{ background: st.bg, color: st.color }}
                      >
                        {racer.score} 分
                      </span>
                    )}
                  </div>

                  {/* Branch + Diff stats pills */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {racer.branch && (
                      <span
                        title={`独立 Git 沙箱分支：${racer.branch}`}
                        className="inline-flex max-w-full items-center gap-1 truncate rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium"
                        style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                      >
                        <GitBranch size={10} className="shrink-0" />
                        <span className="truncate">🌿 {racer.branch}</span>
                      </span>
                    )}
                    {diffStats && (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          borderColor: "var(--hub-border)",
                          background: "var(--hub-surface)",
                          color: "var(--hub-text-secondary)",
                        }}
                      >
                        <span>{diffStats.filesChanged} 文件</span>
                        <span style={{ color: "var(--hub-emerald)" }}>+{diffStats.additions}</span>
                        <span style={{ color: "var(--hub-danger)" }}>-{diffStats.deletions}</span>
                      </span>
                    )}
                  </div>

                  {/* Verify Gate Badge + Expandable Drawer */}
                  <div>
                    {racer.verifyResult ? (
                      <div
                        className="overflow-hidden rounded-lg border"
                        style={{
                          borderColor: racer.verifyResult.ok
                            ? "rgba(16, 185, 129, 0.35)"
                            : "rgba(239, 68, 68, 0.35)",
                          background: racer.verifyResult.ok
                            ? "var(--hub-emerald-soft)"
                            : "var(--hub-danger-soft)",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => toggleVerifyDrawer(racer.agentId)}
                          className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] font-medium"
                          style={{
                            color: racer.verifyResult.ok
                              ? "var(--hub-emerald)"
                              : "var(--hub-danger)",
                          }}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {racer.verifyResult.ok ? (
                              <>
                                <CheckCircle2 size={12} />
                                <span>✅ 实测通过</span>
                              </>
                            ) : (
                              <>
                                <XCircle size={12} />
                                <span>
                                  ❌ 实测失败 (exit {racer.verifyResult.exitCode}
                                  {racer.verifyResult.timedOut ? " · 超时" : ""})
                                </span>
                              </>
                            )}
                            <span className="opacity-75">
                              · {formatDuration(racer.verifyResult.durationMs) ?? "0ms"}
                            </span>
                          </span>
                          <span className="inline-flex items-center gap-0.5 text-[10px]">
                            <Terminal size={10} />
                            {verifyOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                          </span>
                        </button>
                        {verifyOpen && (
                          <div
                            className="border-t px-2.5 py-2 text-[10.5px]"
                            style={{
                              borderColor: "var(--hub-border-subtle)",
                              background: "var(--hub-surface)",
                              color: "var(--hub-text-secondary)",
                            }}
                          >
                            <div className="mb-1 font-mono text-[10px] opacity-80">
                              $ {racer.verifyResult.command}
                            </div>
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md p-2 font-mono text-[10px]" style={{ background: "var(--hub-bg)" }}>
                              {racer.verifyResult.outputExcerpt || "（命令未产生标准输出）"}
                            </pre>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px]"
                        style={{
                          background: "var(--hub-surface-soft)",
                          color: "var(--hub-text-muted)",
                        }}
                      >
                        <Terminal size={11} />
                        <span>
                          {race.verifyCommand && isActive ? "等待运行实测门禁…" : "未配置实测命令"}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Error / Summary */}
                  {racer.errorText && (
                    <div
                      className="rounded-lg px-2.5 py-1.5 text-[11px]"
                      style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
                    >
                      {racer.errorText}
                    </div>
                  )}

                  {racer.summary && !racer.errorText && (
                    <p
                      className="line-clamp-3 text-[11.5px] leading-relaxed"
                      style={{ color: "var(--hub-text-secondary)" }}
                    >
                      {racer.summary}
                    </p>
                  )}

                  {/* Judge Pros & Cons */}
                  {((racer.pros && racer.pros.length > 0) || (racer.cons && racer.cons.length > 0)) && (
                    <div
                      className="space-y-1 border-t pt-2 text-[11px]"
                      style={{ borderColor: "var(--hub-border-subtle)" }}
                    >
                      {racer.pros?.map((pro, idx) => (
                        <div
                          key={`pro-${idx}`}
                          className="flex items-start gap-1.5"
                          style={{ color: "var(--hub-emerald)" }}
                        >
                          <Check size={12} className="mt-0.5 shrink-0" />
                          <span>{pro}</span>
                        </div>
                      ))}
                      {racer.cons?.map((con, idx) => (
                        <div
                          key={`con-${idx}`}
                          className="flex items-start gap-1.5"
                          style={{ color: "var(--hub-warn)" }}
                        >
                          <span className="mt-0.5 shrink-0 text-[10px] leading-none">●</span>
                          <span>{con}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Per-racer quick actions */}
                {(onOpenReview || race.phase === "concluded") && racer.worktreeId && (
                  <div
                    className="flex flex-wrap items-center justify-end gap-1.5 border-t pt-2"
                    style={{ borderColor: "var(--hub-border-subtle)" }}
                  >
                    {onOpenReview && race.phase !== "discarded" && race.phase !== "merged" && (
                      <button
                        type="button"
                        onClick={() => onOpenReview(racer.worktreeId ?? undefined)}
                        className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                        style={{
                          borderColor: "var(--hub-border)",
                          background: "var(--hub-surface)",
                          color: "var(--hub-text-secondary)",
                        }}
                      >
                        看红绿 Diff
                      </button>
                    )}
                    {race.phase === "concluded" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onMergeWinner(race.id, racer.agentId)}
                        className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors hover:brightness-95 disabled:opacity-50"
                        style={
                          isRecommendedWinner
                            ? {
                                borderColor: "var(--hub-emerald)",
                                background: "var(--hub-emerald-soft)",
                                color: "var(--hub-emerald)",
                              }
                            : {
                                borderColor: "var(--hub-border)",
                                background: "var(--hub-surface)",
                                color: "var(--hub-text)",
                              }
                        }
                      >
                        <GitMerge size={11} />
                        选此版本合并
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Judge Verdict Summary Strip */}
        {race.verdict && (
          <div
            className="rounded-xl border px-3.5 py-2.5 text-xs"
            style={{
              borderColor: "rgba(245, 158, 11, 0.35)",
              background: "var(--hub-warn-soft)",
            }}
          >
            <div className="flex items-center gap-1.5 font-semibold" style={{ color: "var(--hub-warn)" }}>
              <Trophy size={13} />
              <span>裁判结论：{race.verdict.summary}</span>
            </div>
            {race.verdict.reason && race.verdict.reason !== race.verdict.summary && (
              <p
                className="mt-1 text-[11.5px] leading-relaxed"
                style={{ color: "var(--hub-text-secondary)" }}
              >
                {race.verdict.reason}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Action Footer */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-xs"
        style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
      >
        {isActive && (
          <>
            <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              两位干将正在各自独立的 Git Worktree 沙箱并行施工，互不污染主干
            </span>
            {onStop && (
              <button
                type="button"
                onClick={() => onStop(race.id)}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium"
                style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
              >
                <Square size={10} fill="currentColor" />
                停止赛马
              </button>
            )}
          </>
        )}

        {race.phase === "concluded" && (
          <>
            <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              合并后将自动清理并删除败者沙箱分支，主干保持整洁
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => onDiscardAll(race.id)}
                className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
                style={{
                  borderColor: "var(--hub-border)",
                  background: "var(--hub-surface)",
                  color: "var(--hub-text-secondary)",
                }}
              >
                <Trash2 size={11} />
                全部丢弃
              </button>
              <button
                type="button"
                disabled={busy || !winnerId}
                onClick={() => onMergeWinner(race.id, winnerId ?? undefined)}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold text-white shadow-sm transition-opacity hover:opacity-95 disabled:opacity-50"
                style={{ background: "var(--hub-emerald)" }}
              >
                <Trophy size={12} />
                🏆 一键合并赢家并清理败者
              </button>
            </div>
          </>
        )}

        {race.phase === "merged" && (
          <div
            className="flex w-full flex-wrap items-center gap-1.5 text-[11.5px] font-medium"
            style={{ color: "var(--hub-emerald)" }}
          >
            <CheckCircle2 size={14} />
            <span>
              已合并 {race.mergedAgentId ? agentName(race.mergedAgentId) : "赢家"} 方案到主干
              {race.mergedCommitHash ? ` · commit ${race.mergedCommitHash}` : ""}
              ，败者沙箱已自动清理
            </span>
          </div>
        )}

        {race.phase === "discarded" && (
          <div
            className="flex w-full items-center gap-1.5 text-[11.5px]"
            style={{ color: "var(--hub-text-muted)" }}
          >
            <Trash2 size={13} />
            <span>已丢弃本次赛马的全部沙箱分支</span>
          </div>
        )}

        {race.phase === "error" && (
          <>
            <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              可一键清理本次未完成的赛马沙箱
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => onDiscardAll(race.id)}
              className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
              style={{
                borderColor: "var(--hub-border)",
                background: "var(--hub-surface)",
                color: "var(--hub-text-secondary)",
              }}
            >
              <Trash2 size={11} />
              全部丢弃
            </button>
          </>
        )}
      </div>
    </div>
  );
});
