import { useCallback, useEffect, useState } from "react";
import {
  GitBranch,
  GitMerge,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Zap,
} from "lucide-react";
import type { AgentConfig, AgentId, WorktreeRecord } from "../../../../server/types";
import { api, type GitRepoInfo, type WorktreeDiffResult } from "../../api/client";
import { AgentBrandIcon } from "../PowerPopover";

function renderUnifiedDiffLines(rawDiff: string) {
  const lines = rawDiff.split(/\r?\n/);
  return lines.map((line, idx) => {
    let bg = "transparent";
    let color = "var(--hub-text-secondary)";
    let fontWeight: number | undefined;
    if (line.startsWith("diff --git ")) {
      bg = "var(--hub-surface-hover)";
      color = "var(--hub-text)";
      fontWeight = 600;
    } else if (line.startsWith("@@")) {
      bg = "rgba(47, 107, 255, 0.09)";
      color = "var(--hub-accent)";
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      bg = "rgba(16, 185, 129, 0.14)";
      color = "#047857";
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      bg = "rgba(239, 68, 68, 0.13)";
      color = "#B91C1C";
    } else if (line.startsWith("---") || line.startsWith("+++")) {
      color = "var(--hub-text-muted)";
    }
    return (
      <div
        key={idx}
        className="whitespace-pre px-2 py-[1px] font-mono text-[10.5px] leading-[1.45]"
        style={{ background: bg, color, fontWeight }}
      >
        {line || " "}
      </div>
    );
  });
}

export function WorktreeReviewPanel({
  conversationId,
  workDir,
  agents,
  onToast,
  onActiveCountChange,
}: {
  conversationId: string;
  workDir?: string;
  agents: AgentConfig[];
  onToast: (msg: string) => void;
  onActiveCountChange?: (count: number) => void;
}) {
  const [git, setGit] = useState<GitRepoInfo | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [initBusy, setInitBusy] = useState(false);

  const [creating, setCreating] = useState(false);
  const [targetPick, setTargetPick] = useState<"doubao" | "workbuddy" | "race">("doubao");
  const [titleDraft, setTitleDraft] = useState("");
  const [promptDraft, setPromptDraft] = useState("");
  const [dispatchBusy, setDispatchBusy] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorktreeDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [reworkNote, setReworkNote] = useState("");
  const [actionBusy, setActionBusy] = useState<"rework" | "merge" | "discard" | null>(null);

  const onlineWorkers = agents.filter((a) => a.group === "worker" && !a.locked && a.power === "on");

  const loadList = useCallback(async () => {
    if (!conversationId) return;
    setLoading(true);
    try {
      const res = await api.listWorktrees(conversationId);
      setGit(res.git);
      setWorktrees(res.worktrees);
      onActiveCountChange?.(res.worktrees.filter((w) => w.status === "active").length);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "加载 Git 沙箱失败");
    } finally {
      setLoading(false);
    }
  }, [conversationId, workDir, onToast, onActiveCountChange]);

  useEffect(() => {
    setSelectedId(null);
    setDiff(null);
    void loadList();
  }, [loadList]);

  const loadDiff = useCallback(
    async (wtId: string) => {
      setSelectedId(wtId);
      setLoadingDiff(true);
      try {
        const res = await api.getWorktreeDiff(wtId);
        setDiff(res.diff);
      } catch (err) {
        onToast(err instanceof Error ? err.message : "读取 Diff 失败");
      } finally {
        setLoadingDiff(false);
      }
    },
    [onToast]
  );

  const handleInitGit = async () => {
    setInitBusy(true);
    try {
      const res = await api.initWorktreeGit(conversationId);
      setGit(res.git);
      onToast(`已初始化 Git 仓库（分支 ${res.git.branch || "main"}），现在可以开并发沙箱干活了`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "初始化 Git 失败");
    } finally {
      setInitBusy(false);
    }
  };

  const handleCreateSandbox = async () => {
    const title = titleDraft.trim() || "沙箱改动";
    const prompt = promptDraft.trim();
    const targets: AgentId[] =
      targetPick === "race" ? ["doubao", "workbuddy"] : [targetPick];
    setDispatchBusy(true);
    try {
      let lastId: string | null = null;
      for (const agentId of targets) {
        const res = await api.createWorktree(conversationId, {
          agentId,
          title: targets.length > 1 ? `${title}-${agentId}` : title,
          prompt: prompt || undefined,
        });
        lastId = res.worktree.id;
      }
      setCreating(false);
      setTitleDraft("");
      setPromptDraft("");
      await loadList();
      if (lastId) void loadDiff(lastId);
      onToast(
        targets.length > 1
          ? "🏁 已为豆包与 WorkBuddy 各开独立 Git 沙箱并发赛马！"
          : `已开启独立 Git 沙箱${prompt ? "并派发干活" : ""}`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "创建沙箱失败");
    } finally {
      setDispatchBusy(false);
    }
  };

  const selectedWt = worktrees.find((w) => w.id === selectedId) ?? null;

  const handleRework = async () => {
    if (!selectedWt || !reworkNote.trim()) return;
    setActionBusy("rework");
    try {
      await api.reworkWorktree(selectedWt.id, reworkNote.trim());
      setReworkNote("");
      onToast(`已将批注发回 ${selectedWt.agentId} 在原沙箱定向返工`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "派发返工失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleMerge = async () => {
    if (!selectedWt) return;
    setActionBusy("merge");
    try {
      const res = await api.mergeWorktree(selectedWt.id);
      if (res.ok) {
        onToast(`✅ 已合并进主干 ${selectedWt.baseBranch}${res.commitHash ? ` (${res.commitHash})` : ""}，沙箱已自动清理`);
        setSelectedId(null);
        setDiff(null);
        await loadList();
      } else {
        onToast(res.error || "合并失败");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "合并失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleDiscard = async () => {
    if (!selectedWt) return;
    setActionBusy("discard");
    try {
      await api.discardWorktree(selectedWt.id);
      onToast("已丢弃该沙箱及临时分支，主干未受影响");
      setSelectedId(null);
      setDiff(null);
      await loadList();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "丢弃失败");
    } finally {
      setActionBusy(null);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
          <GitBranch size={12} style={{ color: "var(--hub-accent)" }} />
          Git 并发沙箱与代码审查
        </span>
        <div className="flex items-center gap-1">
          {git?.isGitRepo && (
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[10.5px] font-medium text-white"
              style={{ background: "var(--hub-accent)" }}
            >
              <Plus size={11} />
              派沙箱活
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadList()}
            className="rounded-lg p-1 hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-muted)" }}
            title="刷新沙箱状态"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Non-Git Workspace Onboarding */}
      {git && !git.isGitRepo && (
        <div
          className="rounded-xl border p-3 space-y-2"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <div className="text-[11.5px] font-semibold">当前话题目录还不是 Git 仓库</div>
          <p className="text-[10.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
            初始化 Git 后，每次派豆包 / WorkBuddy 并发改代码都能自动分配独立隔离沙箱（Git Worktree），互不覆盖文件，还能在这里红绿对比 Diff 并一键合并进主干。
          </p>
          <button
            type="button"
            disabled={initBusy}
            onClick={() => void handleInitGit()}
            className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-medium text-white disabled:opacity-50"
            style={{ background: "var(--hub-accent)" }}
          >
            {initBusy ? <Loader2 size={12} className="animate-spin" /> : <GitBranch size={12} />}
            {initBusy ? "正在初始化..." : "一键初始化 Git 仓库"}
          </button>
        </div>
      )}

      {/* Repo Status Pill */}
      {git?.isGitRepo && (
        <div
          className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl px-2.5 py-1.5 text-[10.5px]"
          style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}
        >
          <span className="inline-flex items-center gap-1 font-mono font-medium">
            <GitBranch size={11} style={{ color: "var(--hub-emerald)" }} />
            主干: {git.branch || "main"}
          </span>
          <span style={{ color: git.dirty ? "var(--hub-warn)" : "var(--hub-emerald)" }}>
            {git.dirty ? "主干有未提交改动" : "主干干净"}
          </span>
        </div>
      )}

      {/* New Isolated Sandbox / Horse-Race Form */}
      {git?.isGitRepo && creating && (
        <div
          className="space-y-2 rounded-xl border p-2.5"
          style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface-soft)" }}
        >
          <div className="text-[11px] font-semibold">新建隔离 Git 沙箱（互不踩文件）</div>
          <div className="grid grid-cols-3 gap-1">
            {(
              [
                ["doubao", "豆包单人"],
                ["workbuddy", "WorkBuddy"],
                ["race", "🏁 双人赛马"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setTargetPick(k)}
                className="rounded-lg border px-1.5 py-1 text-[10.5px] font-medium"
                style={
                  targetPick === k
                    ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                    : { borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }
                }
              >
                {label}
              </button>
            ))}
          </div>
          {onlineWorkers.length === 0 && (
            <div className="text-[10px]" style={{ color: "var(--hub-warn)" }}>
              提示：当前没有已通电的干将，创建沙箱后请在电源弹窗开启豆包或 WorkBuddy。
            </div>
          )}
          <input
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            placeholder="任务简称（如：登录页样式优化）"
            className="w-full rounded-lg border px-2.5 py-1.5 text-[11px] outline-none"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
          />
          <textarea
            rows={2}
            value={promptDraft}
            onChange={(e) => setPromptDraft(e.target.value)}
            placeholder="具体开发要求（留空则仅创建空沙箱）…"
            className="w-full resize-none rounded-lg border px-2.5 py-1.5 text-[11px] outline-none"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="rounded-lg px-2.5 py-1 text-[11px]"
              style={{ color: "var(--hub-text-muted)" }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={dispatchBusy}
              onClick={() => void handleCreateSandbox()}
              className="inline-flex items-center gap-1 rounded-lg px-3 py-1 text-[11px] font-medium text-white disabled:opacity-50"
              style={{ background: "var(--hub-accent)" }}
            >
              {dispatchBusy ? <Loader2 size={11} className="animate-spin" /> : <Zap size={11} />}
              {targetPick === "race" ? "开 2 个沙箱赛马" : "在隔离沙箱开工"}
            </button>
          </div>
        </div>
      )}

      {/* Worktrees List */}
      {git?.isGitRepo && worktrees.length === 0 && !creating && (
        <p className="text-[11px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
          暂无隔离沙箱。点右上角「+ 派沙箱活」，可让豆包或 WorkBuddy 在独立 Git 分支里安全写代码（甚至双人同时赛马），写完点开这里红绿看 Diff 一键合并。
        </p>
      )}

      {worktrees.length > 0 && (
        <div className="space-y-1.5">
          {worktrees.map((wt) => {
            const active = selectedId === wt.id;
            const isLive = wt.status === "active";
            return (
              <button
                key={wt.id}
                type="button"
                onClick={() => (isLive ? void loadDiff(wt.id) : setSelectedId(wt.id))}
                className="flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors"
                style={{
                  borderColor: active ? "var(--hub-accent)" : "var(--hub-border-subtle)",
                  background: active ? "var(--hub-accent-soft)" : "var(--hub-surface-soft)",
                  opacity: isLive ? 1 : 0.65,
                }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <AgentBrandIcon id={wt.agentId} size={20} />
                  <div className="min-w-0">
                    <div className="truncate text-[11.5px] font-medium">{wt.title}</div>
                    <div className="truncate font-mono text-[9.5px]" style={{ color: "var(--hub-text-muted)" }}>
                      {wt.branch}
                    </div>
                  </div>
                </div>
                <span
                  className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium"
                  style={
                    wt.status === "active"
                      ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                      : wt.status === "merged"
                        ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                        : { background: "var(--hub-surface-hover)", color: "var(--hub-text-muted)" }
                  }
                >
                  {wt.status === "active" ? "待验收" : wt.status === "merged" ? "已合并" : "已丢弃"}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Selected Worktree Red/Green Diff & Merge / Rework Console */}
      {selectedWt && selectedWt.status === "active" && (
        <div
          className="space-y-2.5 rounded-xl border p-2.5"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-[11.5px] font-semibold">Diff 审查：{selectedWt.title}</div>
              <div className="truncate font-mono text-[9.5px]" style={{ color: "var(--hub-text-muted)" }}>
                对比基线 {selectedWt.baseBranch}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadDiff(selectedWt.id)}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[10.5px] hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
            >
              <RefreshCw size={10} className={loadingDiff ? "animate-spin" : ""} />
              刷新 Diff
            </button>
          </div>

          {loadingDiff ? (
            <div className="flex items-center justify-center py-6 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              <Loader2 size={14} className="mr-1.5 animate-spin" />
              正在计算红绿代码差异…
            </div>
          ) : diff && diff.clean ? (
            <div className="rounded-lg px-2.5 py-3 text-center text-[11px]" style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-muted)" }}>
              该沙箱目前还没有文件改动（如果 AI 正在干活，稍等几秒点「刷新 Diff」）。
            </div>
          ) : diff ? (
            <>
              {/* File stat summary chips */}
              <div className="flex flex-wrap items-center gap-1">
                <span className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: "rgba(16,185,129,0.14)", color: "#047857" }}>
                  +{diff.totalAdditions}
                </span>
                <span className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: "rgba(239,68,68,0.13)", color: "#B91C1C" }}>
                  -{diff.totalDeletions}
                </span>
                <span className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                  共 {diff.files.length} 个文件
                </span>
              </div>
              <div className="flex flex-wrap gap-1">
                {diff.files.map((f) => (
                  <span
                    key={f.path}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px]"
                    style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                  >
                    <span
                      style={{
                        color:
                          f.status === "added"
                            ? "#047857"
                            : f.status === "deleted"
                              ? "#B91C1C"
                              : "var(--hub-accent)",
                      }}
                    >
                      {f.status === "added" ? "新" : f.status === "deleted" ? "删" : "改"}
                    </span>
                    <span className="truncate">{f.path}</span>
                    <span style={{ color: "#047857" }}>+{f.additions}</span>
                    {f.deletions > 0 && <span style={{ color: "#B91C1C" }}>-{f.deletions}</span>}
                  </span>
                ))}
              </div>

              {/* Scrollable Red/Green Unified Diff */}
              <div
                className="max-h-64 overflow-auto rounded-lg border py-1"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-code-bg)" }}
              >
                {renderUnifiedDiffLines(diff.rawDiff)}
              </div>
            </>
          ) : null}

          {/* Inline Review Annotation -> Directed Rework in same sandbox */}
          <div className="space-y-1.5 border-t pt-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="flex gap-1.5">
              <input
                value={reworkNote}
                onChange={(e) => setReworkNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && reworkNote.trim()) void handleRework();
                }}
                placeholder="写一句批注打回返工（如：把按钮颜色调浅点）…"
                className="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-[11px] outline-none"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
              />
              <button
                type="button"
                disabled={actionBusy !== null || !reworkNote.trim()}
                onClick={() => void handleRework()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)] disabled:opacity-45"
                style={{ borderColor: "var(--hub-border)", color: "var(--hub-text)" }}
              >
                <RotateCcw size={11} />
                返工
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={actionBusy !== null || !diff || diff.clean}
                onClick={() => void handleMerge()}
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl py-1.5 text-[11px] font-semibold text-white transition-opacity disabled:opacity-40"
                style={{ background: "var(--hub-emerald)" }}
              >
                {actionBusy === "merge" ? <Loader2 size={12} className="animate-spin" /> : <GitMerge size={12} />}
                一键合并进主干
              </button>
              <button
                type="button"
                disabled={actionBusy !== null}
                onClick={() => void handleDiscard()}
                className="inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--hub-danger-soft)] disabled:opacity-40"
                style={{ borderColor: "var(--hub-border)", color: "var(--hub-danger)" }}
              >
                <Trash2 size={11} />
                丢弃
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
