import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  GitBranch,
  GitMerge,
  Loader2,
  MessageSquarePlus,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import type { AgentConfig, AgentId, Project, WorktreeRecord } from "../../../../server/types";
import {
  api,
  type GitRepoInfo,
  type ShellCommandResult,
  type WorktreeDiffResult,
} from "../../api/client";
import { AgentBrandIcon } from "../PowerPopover";

interface ParsedDiffLine {
  idx: number;
  raw: string;
  file: string;
  lineNum: number | null;
  kind: "header" | "hunk" | "add" | "del" | "meta" | "ctx";
}

interface InlineDiffComment {
  id: string;
  lineIdx: number;
  file: string;
  lineNum: number | null;
  code: string;
  comment: string;
}

function parseUnifiedDiff(rawDiff: string): ParsedDiffLine[] {
  const lines = rawDiff.split(/\r?\n/);
  const out: ParsedDiffLine[] = [];
  let curFile = "";
  let newLine = 0;
  let oldLine = 0;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      curFile = m ? m[2] : line.slice(11);
      out.push({ idx, raw: line, file: curFile, lineNum: null, kind: "header" });
    } else if (line.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = m ? Number(m[1]) : 1;
      newLine = m ? Number(m[2]) : 1;
      out.push({ idx, raw: line, file: curFile, lineNum: null, kind: "hunk" });
    } else if (line.startsWith("+++") || line.startsWith("---")) {
      out.push({ idx, raw: line, file: curFile, lineNum: null, kind: "meta" });
    } else if (line.startsWith("+")) {
      out.push({ idx, raw: line, file: curFile, lineNum: newLine, kind: "add" });
      newLine += 1;
    } else if (line.startsWith("-")) {
      out.push({ idx, raw: line, file: curFile, lineNum: oldLine, kind: "del" });
      oldLine += 1;
    } else {
      out.push({ idx, raw: line, file: curFile, lineNum: newLine || null, kind: "ctx" });
      if (newLine > 0) newLine += 1;
      if (oldLine > 0) oldLine += 1;
    }
  }
  return out;
}

export function WorktreeReviewPanel({
  conversationId,
  workDir,
  project,
  directLoopback,
  agents,
  refreshTick,
  autoSelectSeq,
  autoSelectWorktreeId,
  onRefreshProjects,
  onToast,
  onActiveCountChange,
}: {
  conversationId: string;
  workDir?: string;
  project?: Project | null;
  directLoopback?: boolean;
  agents: AgentConfig[];
  refreshTick?: number;
  autoSelectSeq?: number;
  autoSelectWorktreeId?: string;
  onRefreshProjects?: () => void;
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

  // Orca-style inline diff comments + Verify Gate state
  const [inlineComments, setInlineComments] = useState<InlineDiffComment[]>([]);
  const [draftLineIdx, setDraftLineIdx] = useState<number | null>(null);
  const [draftLineText, setDraftLineText] = useState("");
  const [verifyCmd, setVerifyCmd] = useState(project?.verifyCommand ?? "");
  const [savingVerify, setSavingVerify] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<ShellCommandResult | null>(null);

  useEffect(() => {
    setVerifyCmd(project?.verifyCommand ?? "");
  }, [project?.id, project?.verifyCommand]);

  const parsedDiffLines = useMemo(() => (diff?.rawDiff ? parseUnifiedDiff(diff.rawDiff) : []), [diff?.rawDiff]);

  const onlineWorkers = agents.filter((a) => a.group === "worker" && !a.locked && a.power === "on");

  const loadDiff = useCallback(
    async (wtId: string) => {
      setSelectedId(wtId);
      setInlineComments([]);
      setDraftLineIdx(null);
      setVerifyResult(null);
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

  const loadList = useCallback(
    async (opts?: { autoSelectFirstActive?: boolean; preferredWorktreeId?: string }) => {
      if (!conversationId) return;
      setLoading(true);
      try {
        const res = await api.listWorktrees(conversationId);
        setGit(res.git);
        setWorktrees(res.worktrees);
        const actives = res.worktrees.filter((w) => w.status === "active");
        onActiveCountChange?.(actives.length);
        if (opts?.autoSelectFirstActive && actives.length > 0) {
          const target =
            (opts.preferredWorktreeId ? actives.find((w) => w.id === opts.preferredWorktreeId) : null) ??
            actives[0];
          void loadDiff(target.id);
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : "加载 Git 沙箱失败");
      } finally {
        setLoading(false);
      }
    },
    [conversationId, workDir, onToast, onActiveCountChange, loadDiff]
  );

  useEffect(() => {
    setSelectedId(null);
    setDiff(null);
    void loadList({
      autoSelectFirstActive: Boolean(autoSelectSeq && autoSelectSeq > 0),
      preferredWorktreeId: autoSelectWorktreeId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, workDir]);

  useEffect(() => {
    if (!refreshTick) return;
    void loadList();
  }, [refreshTick, loadList]);

  useEffect(() => {
    if (!autoSelectSeq) return;
    void loadList({ autoSelectFirstActive: true, preferredWorktreeId: autoSelectWorktreeId });
  }, [autoSelectSeq, autoSelectWorktreeId, loadList]);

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

  const handleSaveVerifyGate = async () => {
    if (!project || savingVerify) return;
    setSavingVerify(true);
    try {
      await api.updateProject(project.id, { verifyCommand: verifyCmd.trim() || null });
      onRefreshProjects?.();
      onToast(verifyCmd.trim() ? `已保存项目验证门禁：${verifyCmd.trim()}` : "已清空项目验证门禁");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存验证门禁失败");
    } finally {
      setSavingVerify(false);
    }
  };

  const handleVerifySandbox = async () => {
    if (!selectedWt || verifying) return;
    const cmd = verifyCmd.trim();
    if (!cmd) {
      onToast("请先输入验证命令（如 npm test 或 pytest）");
      return;
    }
    setVerifying(true);
    try {
      const res = await api.verifyWorktree(selectedWt.id, cmd);
      setVerifyResult(res.result);
      onToast(res.result.ok ? `✅ 沙箱验证通过 (${res.result.durationMs}ms)` : `❌ 沙箱验证失败 (exit ${res.result.exitCode})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "沙箱验证执行失败");
    } finally {
      setVerifying(false);
    }
  };

  const handleAddInlineComment = (line: ParsedDiffLine) => {
    const text = draftLineText.trim();
    if (!text) return;
    setInlineComments((prev) => [
      ...prev,
      {
        id: `${line.idx}-${Date.now()}`,
        lineIdx: line.idx,
        file: line.file || "diff",
        lineNum: line.lineNum,
        code: line.raw.slice(0, 120),
        comment: text,
      },
    ]);
    setDraftLineIdx(null);
    setDraftLineText("");
  };

  const handleRework = async (extraPayload?: string) => {
    if (!selectedWt) return;
    const sections: string[] = [];
    if (inlineComments.length > 0) {
      sections.push(
        "【行内代码批注（请逐条精准修改）】\n" +
          inlineComments
            .map(
              (c, idx) =>
                `${idx + 1}. ${c.file}${c.lineNum ? `:${c.lineNum}` : ""}\n   代码: \`${c.code.trim()}\`\n   批注: ${c.comment}`
            )
            .join("\n")
      );
    }
    if (reworkNote.trim()) {
      sections.push(`【整体修改意见】${reworkNote.trim()}`);
    }
    if (extraPayload?.trim()) {
      sections.push(extraPayload.trim());
    }
    const payload = sections.join("\n\n").trim();
    if (!payload) return;
    setActionBusy("rework");
    try {
      await api.reworkWorktree(selectedWt.id, payload);
      setReworkNote("");
      setInlineComments([]);
      onToast(`已将 ${inlineComments.length > 0 ? `${inlineComments.length} 条行内批注` : "批注"} 发回 ${selectedWt.agentId} 原沙箱精准返工`);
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
    <div className="min-w-0 max-w-full space-y-3 overflow-x-hidden">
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

      {/* Always-visible Project Automatic Verify Gate Config (before or after sandboxes exist!) */}
      {directLoopback && project && (
        <div
          className="space-y-1.5 rounded-xl border p-2.5"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold" style={{ color: "var(--hub-text)" }}>
              🛡️ 项目自动验证门禁
            </span>
            <span
              className="rounded-full px-1.5 py-0.5 text-[9.5px] font-medium"
              style={
                project.verifyCommand
                  ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                  : { background: "var(--hub-surface)", color: "var(--hub-text-muted)" }
              }
            >
              {project.verifyCommand ? "已启用" : "未设置"}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              value={verifyCmd}
              onChange={(e) => setVerifyCmd(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSaveVerifyGate();
              }}
              placeholder="如 node test_calc.js / npm test"
              className="min-w-0 flex-1 rounded-lg border px-2 py-1 font-mono text-[10.5px] outline-none"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            />
            <button
              type="button"
              disabled={savingVerify}
              onClick={() => void handleSaveVerifyGate()}
              title="保存为本项目自动验证门禁（主理人验收与双人赛马会自动执行）"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[10.5px] font-medium text-white disabled:opacity-50"
              style={{ background: "var(--hub-accent)" }}
            >
              {savingVerify ? <Loader2 size={10} className="animate-spin" /> : <Save size={10} />}
              保存
            </button>
          </div>
          <div className="text-[10px] leading-snug" style={{ color: "var(--hub-text-muted)" }}>
            主理人验收与双人赛马会自动在沙箱运行此命令，未通过则自动打回返工。
          </div>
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
          className="min-w-0 max-w-full space-y-2.5 overflow-hidden rounded-xl border p-2.5"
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

              {/* Scrollable Red/Green Unified Diff with Orca-style Inline Line Comments */}
              <div className="flex items-center justify-between text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                <span>💡 点击任意红绿代码行可添加行内批注</span>
                {inlineComments.length > 0 && (
                  <span className="font-semibold" style={{ color: "var(--hub-accent)" }}>
                    已批注 {inlineComments.length} 处
                  </span>
                )}
              </div>
              <div
                className="max-h-72 w-full max-w-full overflow-x-auto overflow-y-auto rounded-lg border py-1"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-code-bg)" }}
              >
                <div className="min-w-full w-max">
                {parsedDiffLines.map((line) => {
                  let bg = "transparent";
                  let color = "var(--hub-text-secondary)";
                  let fontWeight: number | undefined;
                  if (line.kind === "header") {
                    bg = "var(--hub-surface-hover)";
                    color = "var(--hub-text)";
                    fontWeight = 600;
                  } else if (line.kind === "hunk") {
                    bg = "rgba(47, 107, 255, 0.09)";
                    color = "var(--hub-accent)";
                  } else if (line.kind === "add") {
                    bg = "rgba(16, 185, 129, 0.14)";
                    color = "#047857";
                  } else if (line.kind === "del") {
                    bg = "rgba(239, 68, 68, 0.13)";
                    color = "#B91C1C";
                  } else if (line.kind === "meta") {
                    color = "var(--hub-text-muted)";
                  }
                  const canComment = line.kind === "add" || line.kind === "del" || line.kind === "ctx";
                  const lineComments = inlineComments.filter((c) => c.lineIdx === line.idx);
                  const isDrafting = draftLineIdx === line.idx;
                  return (
                    <div key={line.idx}>
                      <div
                        onClick={() => {
                          if (!canComment) return;
                          setDraftLineIdx(isDrafting ? null : line.idx);
                          setDraftLineText("");
                        }}
                        className={`group flex items-start gap-1.5 whitespace-pre px-2 py-[1px] font-mono text-[10.5px] leading-[1.45] ${canComment ? "cursor-pointer hover:brightness-95" : ""}`}
                        style={{ background: bg, color, fontWeight }}
                        title={canComment ? `点击给 ${line.file}:${line.lineNum ?? "?"} 添加行内批注` : undefined}
                      >
                        <span className="w-6 shrink-0 select-none text-right opacity-50">
                          {line.lineNum ?? ""}
                        </span>
                        <span className="flex-1">{line.raw || " "}</span>
                        {canComment && (
                          <span className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100" style={{ color: "var(--hub-accent)" }}>
                            <MessageSquarePlus size={11} />
                          </span>
                        )}
                      </div>

                      {lineComments.map((c) => (
                        <div
                          key={c.id}
                          className="sticky left-2 mx-2 my-1 flex max-w-[235px] items-start justify-between gap-2 whitespace-normal break-words rounded-lg border px-2 py-1 text-[10.5px]"
                          style={{
                            borderColor: "var(--hub-accent)",
                            background: "var(--hub-accent-soft)",
                            color: "var(--hub-text)",
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <span className="mr-1 font-mono text-[9.5px] font-semibold" style={{ color: "var(--hub-accent)" }}>
                              {c.file}:{c.lineNum ?? "?"}
                            </span>
                            <span>{c.comment}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setInlineComments((prev) => prev.filter((x) => x.id !== c.id))}
                            className="shrink-0 rounded p-0.5 hover:bg-black/10"
                            style={{ color: "var(--hub-text-muted)" }}
                          >
                            <X size={10} />
                          </button>
                        </div>
                      ))}

                      {isDrafting && (
                        <div
                          className="sticky left-2 mx-2 my-1 flex max-w-[235px] gap-1.5 rounded-lg border p-1.5"
                          style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
                        >
                          <input
                            autoFocus
                            value={draftLineText}
                            onChange={(e) => setDraftLineText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && draftLineText.trim()) handleAddInlineComment(line);
                              if (e.key === "Escape") setDraftLineIdx(null);
                            }}
                            placeholder={`给 ${line.file}:${line.lineNum ?? "?"} 写行内批注…`}
                            className="min-w-0 flex-1 rounded border px-2 py-0.5 text-[11px] outline-none"
                            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                          />
                          <button
                            type="button"
                            disabled={!draftLineText.trim()}
                            onClick={() => handleAddInlineComment(line)}
                            className="rounded px-2 py-0.5 text-[10.5px] font-medium text-white disabled:opacity-40"
                            style={{ background: "var(--hub-accent)" }}
                          >
                            添加
                          </button>
                          <button
                            type="button"
                            onClick={() => setDraftLineIdx(null)}
                            className="rounded px-1.5 py-0.5 text-[10.5px]"
                            style={{ color: "var(--hub-text-muted)" }}
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
                </div>
              </div>

              {/* Verify Gate Bar (Run real test/build inside this sandbox!) */}
              {directLoopback && (
                <div className="space-y-1.5 rounded-lg border p-2" style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={verifyCmd}
                      onChange={(e) => setVerifyCmd(e.target.value)}
                      placeholder="验证门禁命令（如 npm test / pytest）…"
                      className="min-w-0 flex-1 rounded-md border px-2 py-1 font-mono text-[10.5px] outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
                    />
                    {project && (
                      <button
                        type="button"
                        disabled={savingVerify}
                        onClick={() => void handleSaveVerifyGate()}
                        title="保存为本项目自动验证门禁（主理人每次验收都会自动跑）"
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[10.5px] hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
                      >
                        <Save size={10} />
                        存门禁
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={verifying || !verifyCmd.trim()}
                      onClick={() => void handleVerifySandbox()}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[10.5px] font-medium text-white disabled:opacity-45"
                      style={{ background: "var(--hub-accent)" }}
                    >
                      {verifying ? <Loader2 size={10} className="animate-spin" /> : <Play size={10} fill="currentColor" />}
                      沙箱实测
                    </button>
                  </div>
                  {verifyResult && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[10.5px]">
                        <span className="inline-flex items-center gap-1 font-semibold" style={{ color: verifyResult.ok ? "#047857" : "var(--hub-danger)" }}>
                          <CheckCircle2 size={11} />
                          {verifyResult.ok ? `PASS (exit 0 · ${verifyResult.durationMs}ms)` : `FAIL (exit ${verifyResult.exitCode} · ${verifyResult.durationMs}ms)`}
                        </span>
                        {!verifyResult.ok && (
                          <button
                            type="button"
                            disabled={actionBusy !== null}
                            onClick={() =>
                              void handleRework(
                                `【沙箱验证命令失败】运行 \`${verifyResult.command}\` 返回 exit ${verifyResult.exitCode}，请直接修复并确保通过：\n\`\`\`\n${[verifyResult.stdout.trim(), verifyResult.stderr.trim()].filter(Boolean).join("\n").slice(-2000)}\n\`\`\``
                              )
                            }
                            className="rounded-full px-2 py-0.5 text-[10px] font-medium text-white"
                            style={{ background: "var(--hub-danger)" }}
                          >
                            🔧 把报错打回本沙箱修
                          </button>
                        )}
                      </div>
                      <pre
                        className="max-h-28 overflow-auto whitespace-pre-wrap rounded border p-1.5 font-mono text-[9.5px]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-code-bg)", color: "var(--hub-text-secondary)" }}
                      >
                        {[verifyResult.stdout.trim(), verifyResult.stderr.trim()].filter(Boolean).join("\n") || "（无输出）"}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : null}

          {/* Inline Review Annotation -> Directed Rework in same sandbox */}
          <div className="space-y-1.5 border-t pt-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="flex gap-1.5">
              <input
                value={reworkNote}
                onChange={(e) => setReworkNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (reworkNote.trim() || inlineComments.length > 0)) void handleRework();
                }}
                placeholder={
                  inlineComments.length > 0
                    ? `已有 ${inlineComments.length} 条行内批注，可补充总意见或直接点返工…`
                    : "写一句批注打回返工（或点击上方 Diff 代码行逐行批注）…"
                }
                className="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-[11px] outline-none"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
              />
              <button
                type="button"
                disabled={actionBusy !== null || (!reworkNote.trim() && inlineComments.length === 0)}
                onClick={() => void handleRework()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)] disabled:opacity-45"
                style={{
                  borderColor: inlineComments.length > 0 ? "var(--hub-accent)" : "var(--hub-border)",
                  color: inlineComments.length > 0 ? "var(--hub-accent)" : "var(--hub-text)",
                }}
              >
                <RotateCcw size={11} />
                {inlineComments.length > 0 ? `按 ${inlineComments.length} 条批注返工` : "返工"}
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
