import { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FolderCode,
  Lock,
  Mic,
  RotateCcw,
  Search,
  Square,
} from "lucide-react";
import type { AgentConfig, Artifact, OrchestrationRun, OrchestrationSubtask } from "../../../../server/types";
import { AgentBrandIcon, CaptainAvatar } from "../PowerPopover";
import { ArtifactFileIcon } from "./MessageBubble";

const STEPS = [
  { key: "decomposing", label: "拆解分工" },
  { key: "executing", label: "并发执行" },
  { key: "reviewing", label: "交叉复核" },
  { key: "concluded", label: "定稿收口" },
] as const;

function stepIndex(phase: OrchestrationRun["phase"]): number {
  if (phase === "decomposing" || phase === "awaiting_approval") return 0;
  if (phase === "executing") return 1;
  if (phase === "reviewing") return 2;
  if (phase === "concluded") return 3;
  return 1;
}

function formatDuration(ms?: number | null): string | null {
  if (!ms || ms <= 0) return null;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function OrchestrationCard({
  run,
  agents,
  artifacts,
  onApprove,
  onRework,
  onStop,
  onPreviewArtifact,
  onPickSuggestion,
  onOpenReview,
}: {
  run: OrchestrationRun;
  agents: AgentConfig[];
  artifacts: Artifact[];
  onApprove: (orchId: string) => void;
  onRework: (orchId: string, subtaskId: string, note?: string) => void;
  onStop: (orchId: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
  onPickSuggestion?: (prompt: string) => void;
  onOpenReview?: (worktreeId?: string) => void;
}) {
  const [expandedAll, setExpandedAll] = useState(true);
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [reworkDraftFor, setReworkDraftFor] = useState<string | null>(null);
  const [reworkNote, setReworkNote] = useState("");

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  // Compact smart-routing pill card when Captain auto-routed to pure-Chat discussion!
  if (run.intent === "discuss") {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-3 text-xs"
        style={{
          borderColor: "var(--hub-border)",
          background: "var(--hub-surface)",
          boxShadow: "var(--hub-shadow-card)",
        }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 rounded-full py-0.5 pr-2.5 pl-1 text-[11px] font-medium"
            style={{ background: "rgba(245, 158, 11, 0.14)", color: "#B45309" }}
          >
            <CaptainAvatar size={18} />
            主理人：{agentName(run.facilitatorId)}
            {run.facilitatorModel ? ` · ${run.facilitatorModel}` : ""}
          </span>
          <span className="font-medium" style={{ color: "var(--hub-accent)" }}>
            已识别为探讨/辩论议题 → 自动切入纯 Chat 多轮自主讨论
          </span>
        </div>
        {run.verdict?.summary && (
          <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
            {run.verdict.summary}
          </span>
        )}
      </div>
    );
  }
  const activeStep = stepIndex(run.phase);
  const doneCount = run.subtasks.filter((s) => s.status === "done").length;
  const lockedCount = run.verdict?.lockedItems.length ?? run.subtasks.filter((s) => s.locked).length;
  const reworkCount = run.verdict?.reworkItems.length ?? run.subtasks.filter((s) => s.conflictPaths.length > 0 || s.status === "error").length;
  const isActive = run.phase === "decomposing" || run.phase === "executing" || run.phase === "reviewing";

  const isSubtaskOpen = (id: string) => (collapsedIds[id] === undefined ? expandedAll : !collapsedIds[id]);
  const toggleSubtask = (id: string) =>
    setCollapsedIds((prev) => ({ ...prev, [id]: isSubtaskOpen(id) }));

  const roleMeta = (st: OrchestrationSubtask) => {
    if (st.role === "critic") {
      return {
        label: `复核 Critic · ${st.capability === "work_chat" ? "Work+Chat" : "纯 Chat"}`,
        bg: "var(--hub-emerald-soft)",
        color: "var(--hub-emerald)",
      };
    }
    if (st.role === "thinker") {
      return {
        label: `智囊 · ${st.capability === "work_chat" ? "Work+Chat" : "纯 Chat"}`,
        bg: "var(--hub-surface-hover)",
        color: "var(--hub-text-secondary)",
      };
    }
    return {
      label: `执行 · ${st.capability === "work_chat" ? "Work+Chat" : "纯 Chat"}`,
      bg: "var(--hub-accent-soft)",
      color: "var(--hub-accent)",
    };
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
      {/* Header + Captain badge + 4-step progress stepper */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3"
        style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold">
            <Mic size={14} style={{ color: "var(--hub-accent)" }} />
            主理人分工并发 · 第 {run.round} 轮
          </span>
          <span
            className="inline-flex items-center gap-1.5 rounded-full py-0.5 pr-2.5 pl-1 text-[11px] font-medium"
            style={{ background: "rgba(245, 158, 11, 0.14)", color: "#B45309" }}
          >
            <CaptainAvatar size={18} />
            主理人：{agentName(run.facilitatorId)}
            {run.facilitatorModel ? ` · ${run.facilitatorModel}` : ""}
          </span>
        </div>

        {/* 4-step horizontal stepper */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {STEPS.map((step, idx) => {
            const done = run.phase === "concluded" || idx < activeStep;
            const current = run.phase !== "concluded" && run.phase !== "stopped" && idx === activeStep;
            const label =
              step.key === "executing" && run.subtasks.length > 0
                ? `${step.label} (${doneCount}/${run.subtasks.length})`
                : step.label;
            return (
              <div key={step.key} className="inline-flex items-center gap-1">
                {idx > 0 && <span style={{ color: "var(--hub-border)" }}>→</span>}
                <span
                  className="inline-flex items-center gap-1 font-medium"
                  style={{
                    color: done
                      ? "var(--hub-emerald)"
                      : current
                        ? "var(--hub-accent)"
                        : "var(--hub-text-muted)",
                  }}
                >
                  {done ? (
                    <Check size={11} />
                  ) : current ? (
                    <span className="h-2 w-2 animate-pulse rounded-full bg-current" />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full border border-current" />
                  )}
                  {label}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Subtask rows */}
      <div className="space-y-2.5 p-3.5">
        {run.phase === "error" && (
          <div
            className="flex items-center gap-2 rounded-xl px-3 py-2.5 text-xs font-medium"
            style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
          >
            <AlertTriangle size={14} className="shrink-0" />
            <span>主理人研判出错：{run.errorText || "请重试或切换主理人模型"}</span>
          </div>
        )}

        {run.subtasks.length === 0 && run.phase === "decomposing" && (
          <div className="flex items-center gap-2 rounded-xl px-3 py-3 text-xs" style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}>
            <span className="h-2 w-2 animate-pulse rounded-full" style={{ background: "var(--hub-accent)" }} />
            主理人 {agentName(run.facilitatorId)} 正在拆解任务与划定文件所有权边界…
          </div>
        )}

        {run.subtasks.map((st) => {
          const open = isSubtaskOpen(st.id);
          const rm = roleMeta(st);
          const stArts = artifacts.filter((a) => st.artifactIds.includes(a.id));
          const dur = formatDuration(st.durationMs);

          return (
            <div
              key={st.id}
              className="rounded-xl border transition-colors"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-bg)" }}
            >
              {/* Subtask Header */}
              <div
                onClick={() => toggleSubtask(st.id)}
                className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2.5"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <AgentBrandIcon id={st.agentId} size={24} />
                  <span className="text-[13px] font-semibold">{agentName(st.agentId)}</span>
                  <span className="rounded-md px-1.5 py-0.5 text-[10px] font-medium" style={{ background: rm.bg, color: rm.color }}>
                    {rm.label}
                  </span>
                  {st.worktreeBranch && (
                    <span
                      title={`独立 Git 沙箱分支：${st.worktreeBranch}`}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium"
                      style={{ background: "rgba(16, 185, 129, 0.12)", color: "#047857" }}
                    >
                      🌿 {st.worktreeBranch}
                    </span>
                  )}
                  <span
                    className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]"
                    style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}
                  >
                    {st.ownedPaths.length > 0 ? (
                      <>
                        <FolderCode size={11} style={{ color: "var(--hub-accent)" }} />
                        {st.ownedPaths.join(", ")}
                      </>
                    ) : (
                      <>
                        <Search size={11} style={{ color: "var(--hub-text-muted)" }} />
                        {st.title}
                      </>
                    )}
                  </span>
                  {st.locked && (
                    <span className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}>
                      <Lock size={9} /> 已锁定不动
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2 text-[11px]">
                  {st.status === "done" && (
                    <span className="inline-flex items-center gap-1 font-medium" style={{ color: "var(--hub-emerald)" }}>
                      <Check size={12} /> 已交卷{dur ? ` · ${dur}` : ""}
                    </span>
                  )}
                  {st.status === "running" && (
                    <span className="inline-flex items-center gap-1 font-medium" style={{ color: "var(--hub-accent)" }}>
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" /> 执行中…
                    </span>
                  )}
                  {st.status === "pending" && (
                    <span style={{ color: "var(--hub-text-muted)" }}>
                      {run.phase === "awaiting_approval" ? "待你批准开工" : "准备启动"}
                    </span>
                  )}
                  {st.status === "error" && <span style={{ color: "var(--hub-danger)" }}>执行失败</span>}
                  {st.status === "stopped" && <span style={{ color: "var(--hub-warn)" }}>已停止</span>}
                  {open ? <ChevronUp size={14} style={{ color: "var(--hub-text-muted)" }} /> : <ChevronDown size={14} style={{ color: "var(--hub-text-muted)" }} />}
                </div>
              </div>

              {/* Subtask Expanded Body */}
              {open && (
                <div className="space-y-2 border-t px-3.5 py-2.5 text-xs" style={{ borderColor: "var(--hub-border-subtle)" }}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
                      <strong>分工要求：</strong>
                      {st.instructions}
                    </div>
                    {(st.status === "done" || st.status === "error" || st.status === "stopped") && !isActive && (
                      <button
                        type="button"
                        onClick={() => {
                          setReworkDraftFor((cur) => (cur === st.id ? null : st.id));
                          setReworkNote("");
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}
                      >
                        <RotateCcw size={11} />
                        仅重做此项
                      </button>
                    )}
                  </div>

                  {/* Granular single-card rework note box */}
                  {reworkDraftFor === st.id && (
                    <div className="flex gap-1.5 pt-1">
                      <input
                        autoFocus
                        value={reworkNote}
                        onChange={(e) => setReworkNote(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            onRework(run.id, st.id, reworkNote);
                            setReworkDraftFor(null);
                          }
                        }}
                        placeholder="补充返工要求（可留空直接重跑本项，其他已通过项保持锁定）..."
                        className="flex-1 rounded-lg border px-2.5 py-1.5 text-xs outline-none"
                        style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          onRework(run.id, st.id, reworkNote);
                          setReworkDraftFor(null);
                        }}
                        className="rounded-lg px-3 py-1.5 text-xs font-medium text-white"
                        style={{ background: "var(--hub-accent)" }}
                      >
                        立即重做
                      </button>
                    </div>
                  )}

                  {/* Project Verify Gate deterministic badge */}
                  {st.verifyGate && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px]"
                      style={
                        st.verifyGate.ok
                          ? { borderColor: "rgba(16, 185, 129, 0.35)", background: "rgba(16, 185, 129, 0.08)", color: "#047857" }
                          : { borderColor: "rgba(239, 68, 68, 0.35)", background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }
                      }
                    >
                      <span className="inline-flex flex-wrap items-center gap-1.5 font-medium">
                        <span>🛡️ 项目自动验证门禁</span>
                        <code className="rounded bg-black/5 px-1.5 py-0.5 font-mono text-[10.5px]">
                          {st.verifyGate.command}
                        </code>
                        <span>·</span>
                        <span className="font-semibold">
                          {st.verifyGate.ok
                            ? `✅ PASS (${st.verifyGate.durationMs}ms)`
                            : `❌ FAIL (exit ${st.verifyGate.exitCode ?? "?"} · ${st.verifyGate.durationMs}ms)`}
                        </span>
                      </span>
                    </div>
                  )}

                  {/* Conflict warning */}
                  {st.conflictPaths.length > 0 && (
                    <div
                      className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium"
                      style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
                    >
                      <AlertTriangle size={12} />
                      越界改动冲突：该成员修改了他人名下的文件 ({st.conflictPaths.join(", ")})
                    </div>
                  )}

                  {/* Artifact chips */}
                  {stArts.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {stArts.map((art) => (
                        <button
                          key={art.id}
                          type="button"
                          onClick={() => onPreviewArtifact(art)}
                          className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium hover:border-[var(--hub-accent)]"
                          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
                        >
                          <ArtifactFileIcon name={art.name} size={13} />
                          <span>{art.name}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Result summary (sanitize any legacy leaked `<tool_calls:...>` XML) */}
                  {st.summary && (
                    <p className="leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
                      {st.summary
                        .replace(/<tool_calls:[^>]*>[\s\S]*?<\/tool_calls:[^>]*>/gi, "")
                        .replace(/<tool_calls:[^>]*>[\s\S]*$/gi, "")
                        .replace(/<tool_call:[^>]*>[\s\S]*?<\/tool_call:[^>]*>/gi, "")
                        .replace(/<\/?(?:tool_calls|tool_call|arg_key|arg_value):[^>]*>/gi, "")
                        .trim() || "（已完成只读审阅）"}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Captain Verdict Banner */}
        {run.verdict && (
          <div
            className="rounded-xl border px-3.5 py-2.5 text-xs"
            style={{ borderColor: "var(--hub-accent-soft)", background: "var(--hub-accent-soft)" }}
          >
            <div className="font-semibold" style={{ color: "var(--hub-accent)" }}>
              主理人验收结论：{run.verdict.summary}
            </div>
            {run.verdict.reworkItems.length > 0 && (
              <div className="mt-1 space-y-0.5 text-[11px]" style={{ color: "var(--hub-warn)" }}>
                {run.verdict.reworkItems.map((rw, idx) => (
                  <div key={idx}>• 建议返工：{rw.reason}</div>
                ))}
              </div>
            )}
            {run.phase === "concluded" && run.verdict.nextSuggestions && run.verdict.nextSuggestions.length > 0 && onPickSuggestion && (
              <div className="mt-2.5 flex flex-wrap gap-1.5 border-t pt-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
                {run.verdict.nextSuggestions.map((sug, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => onPickSuggestion(sug.prompt)}
                    title={sug.prompt}
                    className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors hover:brightness-95"
                    style={{
                      borderColor: "var(--hub-accent)",
                      background: "var(--hub-surface)",
                      color: "var(--hub-accent)",
                    }}
                  >
                    <span>✨</span>
                    <span>{sug.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer Verdict Strip & Controls */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-xs"
        style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
      >
        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          <span className="inline-flex items-center gap-1 font-medium" style={{ color: "var(--hub-emerald)" }}>
            <CheckCircle2 size={13} />
            已通过锁定：{lockedCount} 项
          </span>
          <span className="inline-flex items-center gap-1" style={{ color: reworkCount > 0 ? "var(--hub-warn)" : "var(--hub-text-muted)" }}>
            待返工/复核：{reworkCount} 项
          </span>
        </div>

        <div className="flex items-center gap-2">
          {run.subtasks.some((s) => Boolean(s.worktreeId)) && onOpenReview && (
            <button
              type="button"
              onClick={() => onOpenReview(run.subtasks.find((s) => Boolean(s.worktreeId))?.worktreeId ?? undefined)}
              className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors hover:brightness-95"
              style={{
                borderColor: "rgba(16, 185, 129, 0.45)",
                background: "rgba(16, 185, 129, 0.1)",
                color: "#047857",
              }}
            >
              🌿 审查 Diff / 合并
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              const next = !expandedAll;
              setExpandedAll(next);
              setCollapsedIds({});
            }}
            className="rounded-lg border px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}
          >
            {expandedAll ? "收起详情" : "展开全部详情"}
          </button>

          {run.phase === "awaiting_approval" && (
            <button
              type="button"
              onClick={() => onApprove(run.id)}
              className="inline-flex items-center gap-1 rounded-lg px-3 py-1 text-[11px] font-medium text-white shadow-sm"
              style={{ background: "var(--hub-accent)" }}
            >
              批准并发开工
              <ArrowRight size={12} />
            </button>
          )}

          {isActive && (
            <button
              type="button"
              onClick={() => onStop(run.id)}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium"
              style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
            >
              <Square size={10} fill="currentColor" />
              停止
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
