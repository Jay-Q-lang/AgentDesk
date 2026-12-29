import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  FileDiff,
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

const MAIN_TARGET_ID = "__main_working_tree__";
const DIFF_INITIAL_LINES = 400;
const DIFF_PAGE_STEP = 400;
const EMPTY_LINE_COMMENTS: InlineDiffComment[] = [];

const DiffLineRow = memo(function DiffLineRow({
  line,
  comments,
  isDrafting,
  draftText,
  onToggleDraft,
  onChangeDraft,
  onSubmitDraft,
  onCancelDraft,
  onRemoveComment,
}: {
  line: ParsedDiffLine;
  comments: InlineDiffComment[];
  isDrafting: boolean;
  draftText: string;
  onToggleDraft: (idx: number) => void;
  onChangeDraft: (val: string) => void;
  onSubmitDraft: (line: ParsedDiffLine) => void;
  onCancelDraft: () => void;
  onRemoveComment: (id: string) => void;
}) {
  let bg = "transparent";
  let color = "var(--hub-text-secondary)";
  let fontWeight: number | undefined;
  if (line.kind === "header") {
    bg = "var(--hub-surface-hover)";
    color = "var(--hub-text)";
    fontWeight = 600;
  } else if (line.kind === "hunk") {
    bg = "var(--hub-accent-soft)";
    color = "var(--hub-accent)";
  } else if (line.kind === "add") {
    bg = "var(--hub-emerald-soft)";
    color = "var(--hub-emerald)";
  } else if (line.kind === "del") {
    bg = "var(--hub-danger-soft)";
    color = "var(--hub-danger)";
  } else if (line.kind === "meta") {
    color = "var(--hub-text-muted)";
  }
  const canComment = line.kind === "add" || line.kind === "del" || line.kind === "ctx";

  return (
    <div>
      <div
        onClick={() => {
          if (!canComment) return;
          onToggleDraft(line.idx);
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
          <span
            className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
            style={{ color: "var(--hub-accent)" }}
          >
            <MessageSquarePlus size={11} />
          </span>
        )}
      </div>

      {comments.map((c) => (
        <div
          key={c.id}
          className="sticky left-2 mx-2 my-1 flex max-w-[260px] items-start justify-between gap-2 whitespace-normal break-words rounded-lg border px-2 py-1 text-[10.5px]"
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
            onClick={() => onRemoveComment(c.id)}
            className="shrink-0 rounded p-0.5 hover:bg-black/10"
            style={{ color: "var(--hub-text-muted)" }}
          >
            <X size={10} />
          </button>
        </div>
      ))}

      {isDrafting && (
        <div
          className="sticky left-2 mx-2 my-1 flex max-w-[260px] gap-1.5 rounded-lg border p-1.5"
          style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
        >
          <input
            autoFocus
            value={draftText}
            onChange={(e) => onChangeDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && draftText.trim()) onSubmitDraft(line);
              if (e.key === "Escape") onCancelDraft();
            }}
            placeholder={`给 ${line.file}:${line.lineNum ?? "?"} 写行内批注…`}
            className="min-w-0 flex-1 rounded border px-2 py-0.5 text-[11px] outline-none"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
          />
          <button
            type="button"
            disabled={!draftText.trim()}
            onClick={() => onSubmitDraft(line)}
            className="rounded px-2 py-0.5 text-[10.5px] font-medium text-white disabled:opacity-40"
            style={{ background: "var(--hub-accent)" }}
          >
            添加
          </button>
          <button
            type="button"
            onClick={onCancelDraft}
            className="rounded px-1.5 py-0.5 text-[10.5px]"
            style={{ color: "var(--hub-text-muted)" }}
          >
            取消
          </button>
        </div>
      )}
    </div>
  );
});

export function WorktreeReviewPanel({
  conversationId,
  workDir,
  project,
  directLoopback,
  agents,
  primaryWorkerName = "主力干将",
  refreshTick,
  autoSelectSeq,
  autoSelectWorktreeId,
  onRefreshProjects,
  onSendMainRework,
  onToast,
  onActiveCountChange,
}: {
  conversationId: string;
  workDir?: string;
  project?: Project | null;
  directLoopback?: boolean;
  agents: AgentConfig[];
  primaryWorkerName?: string;
  refreshTick?: number;
  autoSelectSeq?: number;
  autoSelectWorktreeId?: string;
  onRefreshProjects?: () => void;
  onSendMainRework?: (prompt: string) => void;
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

  // selectedId is either MAIN_TARGET_ID (main working tree uncommitted diff) or a WorktreeRecord.id
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorktreeDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [reworkNote, setReworkNote] = useState("");
  const [actionBusy, setActionBusy] = useState<"rework" | "merge" | "discard" | null>(null);

  const [inlineComments, setInlineComments] = useState<InlineDiffComment[]>([]);
  const [draftLineIdx, setDraftLineIdx] = useState<number | null>(null);
  const [draftLineText, setDraftLineText] = useState("");
  const [activeFileFilter, setActiveFileFilter] = useState<string | null>(null);
  const [visibleLineLimit, setVisibleLineLimit] = useState(DIFF_INITIAL_LINES);
  const [verifyCmd, setVerifyCmd] = useState(project?.verifyCommand ?? "");
  const [savingVerify, setSavingVerify] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<ShellCommandResult | null>(null);

  useEffect(() => {
    setVerifyCmd(project?.verifyCommand ?? "");
  }, [project?.id, project?.verifyCommand]);

  const parsedDiffLines = useMemo(() => (diff?.rawDiff ? parseUnifiedDiff(diff.rawDiff) : []), [diff?.rawDiff]);
  const filteredDiffLines = useMemo(
    () => (activeFileFilter ? parsedDiffLines.filter((l) => l.file === activeFileFilter) : parsedDiffLines),
    [parsedDiffLines, activeFileFilter]
  );
  const visibleDiffLines = useMemo(
    () =>
      filteredDiffLines.length > visibleLineLimit
        ? filteredDiffLines.slice(0, visibleLineLimit)
        : filteredDiffLines,
    [filteredDiffLines, visibleLineLimit]
  );
  const commentsByLineIdx = useMemo(() => {
    const map = new Map<number, InlineDiffComment[]>();
    for (const c of inlineComments) {
      const list = map.get(c.lineIdx);
      if (list) list.push(c);
      else map.set(c.lineIdx, [c]);
    }
    return map;
  }, [inlineComments]);
  const onlineWorkers = agents.filter((a) => a.group === "worker" && !a.locked && a.power === "on");

  const loadMainDiff = useCallback(async () => {
    if (!conversationId) return;
    setSelectedId(MAIN_TARGET_ID);
    setInlineComments([]);
    setDraftLineIdx(null);
    setActiveFileFilter(null);
    setVisibleLineLimit(DIFF_INITIAL_LINES);
    setVerifyResult(null);
    setLoadingDiff(true);
    try {
      const res = await api.getMainGitDiff(conversationId);
      setDiff({
        clean: res.clean,
        files: res.files,
        totalAdditions: res.totalAdditions,
        totalDeletions: res.totalDeletions,
        rawDiff: res.rawDiff,
        truncated: res.truncated,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "读取当前工作区 Diff 失败");
    } finally {
      setLoadingDiff(false);
    }
  }, [conversationId, onToast]);

  const loadDiff = useCallback(
    async (wtId: string) => {
      setSelectedId(wtId);
      setInlineComments([]);
      setDraftLineIdx(null);
      setActiveFileFilter(null);
      setVisibleLineLimit(DIFF_INITIAL_LINES);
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
    [conversationId, onToast, onActiveCountChange, loadDiff]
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
    if (selectedId === MAIN_TARGET_ID) {
      void loadMainDiff();
    }
  }, [refreshTick, loadList, selectedId, loadMainDiff]);

  useEffect(() => {
    if (!autoSelectSeq) return;
    void loadList({ autoSelectFirstActive: true, preferredWorktreeId: autoSelectWorktreeId });
  }, [autoSelectSeq, autoSelectWorktreeId, loadList]);

  const handleInitGit = async () => {
    setInitBusy(true);
    try {
      const res = await api.initWorktreeGit(conversationId);
      setGit(res.git);
      onToast(`已初始化 Git 仓库（分支 ${res.git.branch || "main"}）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "初始化 Git 失败");
    } finally {
      setInitBusy(false);
    }
  };

  const handleCreateSandbox = async () => {
    const title = titleDraft.trim() || "沙箱改动";
    const prompt = promptDraft.trim();
    const targets: AgentId[] = targetPick === "race" ? ["doubao", "workbuddy"] : [targetPick];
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

  const isMainSelected = selectedId === MAIN_TARGET_ID;
  const selectedWt = !isMainSelected ? worktrees.find((w) => w.id === selectedId) ?? null : null;

  const handleSaveVerifyGate = async () => {
    if (savingVerify) return;
    const trimmed = verifyCmd.trim();
    if (!project) {
      if (!workDir) {
        onToast("当前会话未绑定工作目录");
        return;
      }
      if (!trimmed) {
        onToast("请输入验证命令（如 npm test 或 pytest）");
        return;
      }
      setSavingVerify(true);
      try {
        await api.createProject({ workDir, verifyCommand: trimmed, openConversation: false });
        onRefreshProjects?.();
        onToast(`已为当前目录启用项目自动验证门禁：${trimmed}`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : "保存验证门禁失败");
      } finally {
        setSavingVerify(false);
      }
      return;
    }
    setSavingVerify(true);
    try {
      await api.updateProject(project.id, { verifyCommand: trimmed || null });
      onRefreshProjects?.();
      onToast(trimmed ? `已保存项目验证门禁：${trimmed}` : "已清空项目验证门禁");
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
      onToast(
        res.result.ok
          ? `✅ 沙箱验证通过 (${res.result.durationMs}ms)`
          : `❌ 沙箱验证失败 (exit ${res.result.exitCode})`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "沙箱验证执行失败");
    } finally {
      setVerifying(false);
    }
  };

  const handleToggleDraftLine = useCallback((idx: number) => {
    setDraftLineIdx((cur) => (cur === idx ? null : idx));
    setDraftLineText("");
  }, []);

  const handleCancelDraftLine = useCallback(() => {
    setDraftLineIdx(null);
  }, []);

  const handleRemoveInlineComment = useCallback((id: string) => {
    setInlineComments((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const handleAddInlineComment = useCallback(
    (line: ParsedDiffLine) => {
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
    },
    [draftLineText]
  );

  const buildReworkPayload = (extraPayload?: string) => {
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
    return sections.join("\n\n").trim();
  };

  const handleRework = async (extraPayload?: string) => {
    const payload = buildReworkPayload(extraPayload);
    if (!payload) return;

    if (isMainSelected) {
      if (!onSendMainRework) return;
      onSendMainRework(payload);
      setReworkNote("");
      setInlineComments([]);
      onToast(`已将改动批注发给 ${primaryWorkerName} 直接修改`);
      return;
    }

    if (!selectedWt) return;
    setActionBusy("rework");
    try {
      await api.reworkWorktree(selectedWt.id, payload);
      setReworkNote("");
      setInlineComments([]);
      onToast(
        `已将 ${inlineComments.length > 0 ? `${inlineComments.length} 条行内批注` : "批注"} 发回 ${selectedWt.agentId} 原沙箱精准返工`
      );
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

  const showDiffPanel = isMainSelected || Boolean(selectedWt && selectedWt.status === "active");

  return (
    <div className="min-w-0 max-w-full space-y-3 overflow-x-hidden">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
          <GitBranch size={12} style={{ color: "var(--hub-accent)" }} />
          改动审查与自动验证门禁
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
            onClick={() => {
              void loadList();
              if (isMainSelected) void loadMainDiff();
            }}
            className="rounded-lg p-1 hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-muted)" }}
            title="刷新状态"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {/* Always-visible Project Automatic Verify Gate Config (shown ABOVE Git status / non-Git notice!) */}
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
              project?.verifyCommand
                ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                : { background: "var(--hub-surface)", color: "var(--hub-text-muted)" }
            }
          >
            {project?.verifyCommand ? "已启用" : "未设置"}
          </span>
        </div>
        {directLoopback ? (
          <div className="flex items-center gap-1.5">
            <input
              value={verifyCmd}
              onChange={(e) => setVerifyCmd(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSaveVerifyGate();
              }}
              placeholder="如 node test_calc.js / npm test / pytest"
              className="min-w-0 flex-1 rounded-lg border px-2 py-1 font-mono text-[10.5px] outline-none"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            />
            <button
              type="button"
              disabled={savingVerify || (!project && !verifyCmd.trim())}
              onClick={() => void handleSaveVerifyGate()}
              title="保存为本项目自动验证门禁（干将改文件后与双人赛马自动执行）"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[10.5px] font-medium text-white disabled:opacity-50"
              style={{ background: "var(--hub-accent)" }}
            >
              {savingVerify ? <Loader2 size={10} className="animate-spin" /> : <Save size={10} />}
              保存
            </button>
          </div>
        ) : (
          <div
            className="rounded-lg border px-2 py-1 font-mono text-[10.5px]"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}
          >
            {project?.verifyCommand || "（未配置验证命令，请在电脑端设置）"}
          </div>
        )}
        <div className="text-[10px] leading-snug" style={{ color: "var(--hub-text-muted)" }}>
          {project
            ? "主力干将改完文件后与双人赛马都会自动运行此命令（非 Git 目录同样生效），结果直接亮牌在回复底部。"
            : "输入命令点保存将自动为当前工作目录启用验证门禁（非 Git 目录同样生效）。"}
        </div>
      </div>

      {/* Non-Git Workspace Onboarding */}
      {git && !git.isGitRepo && (
        <div
          className="space-y-2 rounded-xl border p-3"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <div className="text-[11.5px] font-semibold">当前目录暂未初始化 Git 仓库</div>
          <p className="text-[10.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
            初始化 Git 后即可查看工作区红绿 Diff、逐行批注返工，并开启隔离沙箱与双人赛马。
          </p>
          <button
            type="button"
            disabled={initBusy}
            onClick={() => void handleInitGit()}
            className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-medium text-white disabled:opacity-50"
            style={{ background: "var(--hub-accent)" }}
          >
            {initBusy ? <Loader2 size={12} className="animate-spin" /> : <GitBranch size={12} />}
            {initBusy ? "正在初始化..." : "初始化 Git 仓库"}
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
            分支: {git.branch || "main"}
          </span>
          <span style={{ color: git.dirty ? "var(--hub-warn)" : "var(--hub-emerald)" }}>
            {git.dirty ? "有未提交改动" : "工作区干净"}
          </span>
        </div>
      )}

      {/* Main Working Tree Uncommitted Diff Card (for default 1v1 edits!) */}
      {git?.isGitRepo && git.dirty && (
        <button
          type="button"
          onClick={() => void loadMainDiff()}
          className="flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-all hover:border-[var(--hub-accent)]"
          style={{
            borderColor: isMainSelected ? "var(--hub-accent)" : "rgba(220, 104, 3, 0.35)",
            background: isMainSelected ? "var(--hub-accent-soft)" : "var(--hub-warn-soft)",
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <FileDiff size={15} className="shrink-0" style={{ color: isMainSelected ? "var(--hub-accent)" : "var(--hub-warn)" }} />
            <div className="min-w-0">
              <div className="truncate text-[11.5px] font-semibold" style={{ color: "var(--hub-text)" }}>
                📝 当前工作区未提交改动
              </div>
              <div className="truncate text-[10px]" style={{ color: "var(--hub-text-secondary)" }}>
                查看 {git.branch || "HEAD"} 红绿 Diff 并支持逐行批注返工
              </div>
            </div>
          </div>
          <span
            className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
            style={{ background: "var(--hub-surface)", color: "var(--hub-accent)" }}
          >
            {isMainSelected ? "查看中" : "查看 Diff"}
          </span>
        </button>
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

      {/* Isolated Worktrees List */}
      {git?.isGitRepo && worktrees.length === 0 && !creating && !git.dirty && (
        <p className="text-[11px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
          当前工作区与沙箱均无未合并改动。主力干将直接改文件后可在此审查主干 Diff，或点右上角「+ 派沙箱活」开启隔离分支。
        </p>
      )}

      {worktrees.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10.5px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
            隔离沙箱分支 ({worktrees.length})
          </div>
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

      {/* Selected Main Working Tree OR Worktree Red/Green Diff & Inline Comment Console */}
      {showDiffPanel && (
        <div
          className="min-w-0 max-w-full space-y-2.5 overflow-hidden rounded-xl border p-2.5"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-[11.5px] font-semibold">
                {isMainSelected ? "当前工作区 Diff" : `沙箱 Diff：${selectedWt?.title ?? ""}`}
              </div>
              <div className="truncate font-mono text-[9.5px]" style={{ color: "var(--hub-text-muted)" }}>
                {isMainSelected ? `对比基线 HEAD (${git?.branch || "main"})` : `对比基线 ${selectedWt?.baseBranch}`}
              </div>
            </div>
            <button
              type="button"
              onClick={() => (isMainSelected ? void loadMainDiff() : selectedWt && void loadDiff(selectedWt.id))}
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
            <div
              className="rounded-lg px-2.5 py-3 text-center text-[11px]"
              style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-muted)" }}
            >
              目前还没有未提交的文件改动。
            </div>
          ) : diff ? (
            <>
              <div className="flex flex-wrap items-center gap-1">
                <span className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}>
                  +{diff.totalAdditions}
                </span>
                <span className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}>
                  -{diff.totalDeletions}
                </span>
                <span className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                  共 {diff.files.length} 个文件
                </span>
              </div>

              <div className="flex flex-wrap gap-1">
                {activeFileFilter && (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveFileFilter(null);
                      setVisibleLineLimit(DIFF_INITIAL_LINES);
                    }}
                    className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                    style={{
                      borderColor: "var(--hub-accent)",
                      background: "var(--hub-accent-soft)",
                      color: "var(--hub-accent)",
                    }}
                  >
                    全部文件 ({diff.files.length})
                  </button>
                )}
                {diff.files.map((f) => {
                  const picked = activeFileFilter === f.path;
                  return (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => {
                        setActiveFileFilter((cur) => (cur === f.path ? null : f.path));
                        setVisibleLineLimit(DIFF_INITIAL_LINES);
                      }}
                      title={picked ? "点击显示全部文件 Diff" : `只看 ${f.path} 的改动`}
                      className="inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors hover:border-[var(--hub-accent)]"
                      style={{
                        borderColor: picked ? "var(--hub-accent)" : "var(--hub-border)",
                        background: picked ? "var(--hub-accent-soft)" : "var(--hub-surface-soft)",
                      }}
                    >
                      <span
                        style={{
                          color:
                            f.status === "added"
                              ? "var(--hub-emerald)"
                              : f.status === "deleted"
                                ? "var(--hub-danger)"
                                : "var(--hub-accent)",
                        }}
                      >
                        {f.status === "added" ? "新" : f.status === "deleted" ? "删" : "改"}
                      </span>
                      <span className="truncate">{f.path}</span>
                      <span style={{ color: "var(--hub-emerald)" }}>+{f.additions}</span>
                      {f.deletions > 0 && <span style={{ color: "var(--hub-danger)" }}>-{f.deletions}</span>}
                    </button>
                  );
                })}
              </div>

              {diff.truncated && (
                <div
                  className="rounded-lg px-2 py-1 text-[10px]"
                  style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
                >
                  改动体积较大（超过 180KB），服务端已截断部分内容，建议点击上方文件标签按文件查看。
                </div>
              )}

              <div className="flex items-center justify-between text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                <span>💡 点击任意代码行可添加行内批注</span>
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
                <div className="w-max min-w-full">
                  {visibleDiffLines.map((line) => {
                    const isDrafting = draftLineIdx === line.idx;
                    return (
                      <DiffLineRow
                        key={line.idx}
                        line={line}
                        comments={commentsByLineIdx.get(line.idx) ?? EMPTY_LINE_COMMENTS}
                        isDrafting={isDrafting}
                        draftText={isDrafting ? draftLineText : ""}
                        onToggleDraft={handleToggleDraftLine}
                        onChangeDraft={setDraftLineText}
                        onSubmitDraft={handleAddInlineComment}
                        onCancelDraft={handleCancelDraftLine}
                        onRemoveComment={handleRemoveInlineComment}
                      />
                    );
                  })}
                </div>
                {filteredDiffLines.length > visibleLineLimit && (
                  <div
                    className="sticky left-0 flex flex-wrap items-center justify-between gap-2 border-t px-2.5 py-1.5 text-[10.5px]"
                    style={{
                      borderColor: "var(--hub-border-subtle)",
                      background: "var(--hub-surface-soft)",
                      color: "var(--hub-text-secondary)",
                    }}
                  >
                    <span>
                      已显示前 {visibleDiffLines.length} / {filteredDiffLines.length} 行
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setVisibleLineLimit((n) => n + DIFF_PAGE_STEP)}
                        className="rounded-md border px-2 py-0.5 font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-accent)" }}
                      >
                        展开更多 (+{Math.min(DIFF_PAGE_STEP, filteredDiffLines.length - visibleLineLimit)} 行)
                      </button>
                      <button
                        type="button"
                        onClick={() => setVisibleLineLimit(filteredDiffLines.length)}
                        className="rounded-md px-1.5 py-0.5 hover:underline"
                        style={{ color: "var(--hub-text-muted)" }}
                      >
                        全部展开
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Verify Sandbox Bar (Worktree mode only) */}
              {directLoopback && selectedWt && (
                <div
                  className="space-y-1.5 rounded-lg border p-2"
                  style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
                >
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
                        title="保存为本项目自动验证门禁（干将改文件后自动运行）"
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
                        <span
                          className="inline-flex items-center gap-1 font-semibold"
                          style={{ color: verifyResult.ok ? "var(--hub-emerald)" : "var(--hub-danger)" }}
                        >
                          <CheckCircle2 size={11} />
                          {verifyResult.ok
                            ? `PASS (exit 0 · ${verifyResult.durationMs}ms)`
                            : `FAIL (exit ${verifyResult.exitCode} · ${verifyResult.durationMs}ms)`}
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

          {/* Rework Input & Actions */}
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
                    ? `已有 ${inlineComments.length} 条行内批注，可补充总意见或直接发送…`
                    : isMainSelected
                      ? `写一句批注让 ${primaryWorkerName} 直接修改…`
                      : "写一句批注打回原沙箱返工…"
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
                {isMainSelected
                  ? inlineComments.length > 0
                    ? `按 ${inlineComments.length} 条批注交给 ${primaryWorkerName}`
                    : `交给 ${primaryWorkerName} 改`
                  : inlineComments.length > 0
                    ? `按 ${inlineComments.length} 条批注返工`
                    : "返工"}
              </button>
            </div>

            {selectedWt && (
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
            )}
          </div>
        </div>
      )}
    </div>
  );
}
