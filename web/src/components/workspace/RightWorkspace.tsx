import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  Brain,
  Check,
  CheckSquare,
  ClipboardList,
  Clock,
  FolderClock,
  Maximize2,
  Megaphone,
  MessageCircle,
  Minimize2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Terminal,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from "lucide-react";
import type {
  AgentConfig,
  AgentId,
  Artifact,
  BotSuggestion,
  Conversation,
  LedgerTask,
  Memory,
  Message,
  Project,
  TaskRun,
} from "../../../../server/types";
import { api, type BridgeInfo, type LocalSkill, type RecentFileEntry } from "../../api/client";
import { BotSuggestionsPanel } from "../BotSuggestionsPanel";
import { AgentBrandIcon } from "../PowerPopover";
import { ArtifactFileIcon } from "../chat/MessageBubble";
import { ArtifactCanvas } from "./ArtifactCanvas";
import { ProjectExplorerTerminal } from "./ProjectExplorerTerminal";
import { WorktreeReviewPanel } from "./WorktreeReviewPanel";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function RightWorkspace({
  open,
  onClose,
  conversation,
  conversationId,
  project,
  agents,
  bridgeInfo,
  messages,
  artifacts,
  memories,
  tasks,
  ledgerTasks,
  botSuggestions,
  suggestionBusyId,
  skills,
  openTabs,
  activeTabId,
  requestedSubTab,
  worktreeTick,
  directLoopback,
  onOpenArtifact,
  onCloseTab,
  onSelectTab,
  onAddMemory,
  onDeleteMemory,
  onAddLedgerTask,
  onResumeLedgerTask,
  onSnoozeLedgerTask,
  onToggleLedgerDone,
  onDeleteLedgerTask,
  onExtractLedgerTasks,
  onAcceptSuggestion,
  onDismissSuggestion,
  onDeleteSuggestion,
  onOpenBots,
  onSaveBoard,
  onToggleMute,
  onOpenDm,
  onSelectSkill,
  onRefreshProjects,
  onSendErrorToCaptain,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  conversation: Conversation | null;
  conversationId: string;
  project?: Project | null;
  agents: AgentConfig[];
  bridgeInfo: BridgeInfo | null;
  messages: Message[];
  artifacts: Artifact[];
  memories: Memory[];
  tasks: TaskRun[];
  ledgerTasks: LedgerTask[];
  botSuggestions: BotSuggestion[];
  suggestionBusyId?: string | null;
  skills: LocalSkill[];
  openTabs: Artifact[];
  activeTabId: string; // "summary" or artifact.id
  requestedSubTab?: { tab: "room" | "files" | "review" | "tasks" | "skills"; seq: number; worktreeId?: string } | null;
  worktreeTick?: number;
  directLoopback: boolean;
  onOpenArtifact: (art: Artifact) => void;
  onCloseTab: (artId: string) => void;
  onSelectTab: (tabId: string) => void;
  onAddMemory: (scope: "global" | "conversation", content: string) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
  onAddLedgerTask: (title: string, nextAction?: string) => Promise<void>;
  onResumeLedgerTask: (task: LedgerTask) => Promise<void>;
  onSnoozeLedgerTask: (task: LedgerTask) => Promise<void>;
  onToggleLedgerDone: (task: LedgerTask) => Promise<void>;
  onDeleteLedgerTask: (id: string) => Promise<void>;
  onExtractLedgerTasks: () => Promise<void>;
  onAcceptSuggestion: (suggestion: BotSuggestion) => void | Promise<void>;
  onDismissSuggestion: (suggestion: BotSuggestion) => void | Promise<void>;
  onDeleteSuggestion: (id: string) => void | Promise<void>;
  onOpenBots?: () => void;
  onSaveBoard: (board: string) => Promise<void>;
  onToggleMute: (agentId: AgentId, muted: boolean) => void;
  onOpenDm: (agentId: AgentId) => void;
  onSelectSkill: (skill: LocalSkill) => void;
  onRefreshProjects?: () => void;
  onSendErrorToCaptain?: (prompt: string) => void;
  onToast: (msg: string) => void;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const [subTab, setSubTab] = useState<"room" | "files" | "review" | "tasks" | "skills">("room");
  useEffect(() => {
    if (requestedSubTab) setSubTab(requestedSubTab.tab);
  }, [requestedSubTab]);
  const [activeWorktreeCount, setActiveWorktreeCount] = useState(0);
  const [addingMem, setAddingMem] = useState(false);
  const [memInput, setMemInput] = useState("");
  const [memScope, setMemScope] = useState<"conversation" | "global">("conversation");
  const [editingBoard, setEditingBoard] = useState(false);
  const [boardDraft, setBoardDraft] = useState("");
  const [addingLedger, setAddingLedger] = useState(false);
  const [ledgerTitle, setLedgerTitle] = useState("");
  const [ledgerNext, setLedgerNext] = useState("");
  const [showDoneLedger, setShowDoneLedger] = useState(false);
  const [extractingLedger, setExtractingLedger] = useState(false);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [expandedTaskLog, setExpandedTaskLog] = useState<{ id: string; log: string } | null>(null);

  const loadRecentFiles = () => {
    if (!conversationId) return;
    setLoadingRecent(true);
    void api
      .recentFiles(conversationId)
      .then((res) => setRecentFiles(res.files))
      .catch(() => {})
      .finally(() => setLoadingRecent(false));
  };

  useEffect(() => {
    if (subTab !== "files" || !conversationId) return;
    loadRecentFiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, conversationId, conversation?.workDir]);

  if (!open) return null;

  const activeArtifact = activeTabId !== "summary" ? openTabs.find((t) => t.id === activeTabId) ?? null : null;
  const outputArtifacts = artifacts.filter((a) => a.kind === "output");
  const uploadArtifacts = artifacts.filter((a) => a.kind === "upload");

  useEffect(() => {
    if (!activeArtifact && fullscreen) {
      setFullscreen(false);
    }
  }, [activeArtifact, fullscreen]);
  const runningTaskCount = tasks.filter((t) => t.status === "running").length;
  const openLedgerCount = ledgerTasks.filter((t) => t.status !== "done").length;
  const openSuggestionsCount = botSuggestions.filter((s) => s.status === "open").length;

  const submitMemory = async () => {
    if (!memInput.trim()) return;
    await onAddMemory(memScope, memInput.trim());
    setMemInput("");
    setAddingMem(false);
  };

  const inspectTaskLog = async (task: TaskRun) => {
    if (expandedTaskLog?.id === task.id) {
      setExpandedTaskLog(null);
      return;
    }
    try {
      const res = await api.getTaskLog(task.id, conversationId);
      setExpandedTaskLog({ id: task.id, log: res.log });
    } catch {
      onToast("读取任务日志失败");
    }
  };

  const openRecentWorkFile = async (entry: RecentFileEntry) => {
    try {
      const res = await api.registerPreviewFile(conversationId, entry.path);
      onOpenArtifact(res.artifact);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "预览文件失败");
    }
  };

  const widthClass = activeArtifact
    ? "fixed inset-0 z-40 w-full md:static md:w-[46%] md:min-w-[380px] md:max-w-[680px] md:shrink-0"
    : "fixed inset-0 z-40 w-full md:static md:w-[310px] md:shrink-0";

  const panelEl = (
    <aside
      className={
        fullscreen && activeArtifact
          ? "fixed inset-0 z-[70] flex h-screen w-screen flex-col overflow-hidden"
          : `${widthClass} flex h-full flex-col overflow-x-hidden border-l`
      }
      style={{ background: "var(--hub-surface)", borderColor: "var(--hub-border-subtle)" }}
    >
      {/* Top tab strip (WorkBuddy multi-tab + Doubao summary tab + fullscreen + collapse) */}
      <div
        className="flex h-13 shrink-0 items-center justify-between gap-1 border-b px-2.5"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
          <button
            type="button"
            onClick={() => onSelectTab("summary")}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors"
            style={
              activeTabId === "summary"
                ? { background: "var(--hub-surface-soft)", color: "var(--hub-text)" }
                : { color: "var(--hub-text-muted)" }
            }
          >
            <ClipboardList size={13} />
            对话资料
          </button>

          {openTabs.map((tab) => {
            const isActive = activeTabId === tab.id;
            return (
              <div
                key={tab.id}
                className="inline-flex max-w-[160px] shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors"
                style={
                  isActive
                    ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                    : { color: "var(--hub-text-secondary)", background: "transparent" }
                }
              >
                <button
                  type="button"
                  onClick={() => onSelectTab(tab.id)}
                  className="flex min-w-0 items-center gap-1 truncate font-medium"
                >
                  <ArtifactFileIcon name={tab.name} size={12} />
                  <span className="truncate">{tab.name}</span>
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                  className="shrink-0 rounded p-1 hover:bg-black/10"
                  aria-label="关闭标签"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeArtifact && (
            <button
              type="button"
              onClick={() => setFullscreen((v) => !v)}
              title={fullscreen ? "退出全屏" : "全屏预览"}
              className="hidden rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)] md:inline-flex"
              style={{ color: "var(--hub-text-secondary)" }}
            >
              {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setFullscreen(false);
              onClose();
            }}
            title="收回右侧栏"
            className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* Mode 2: Multi-tab Artifact Preview Canvas */}
      {activeArtifact ? (
        <ArtifactCanvas artifact={activeArtifact} directLoopback={directLoopback} onToast={onToast} />
      ) : (
        /* Mode 1: Segmented Top Navigation Bar + Focused Panel */
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Segmented Top Navigation Bar so Background Tasks / Files / Diff Review / Skills never get buried */}
          <div
            className="grid shrink-0 grid-cols-5 gap-1 border-b px-2 py-2"
            style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
          >
            {(
              [
                {
                  id: "room",
                  label: "群聊",
                  badge: openLedgerCount + openSuggestionsCount > 0 ? openLedgerCount + openSuggestionsCount : null,
                  pulse: openSuggestionsCount > 0,
                },
                { id: "review", label: "审查", badge: activeWorktreeCount > 0 ? activeWorktreeCount : null, pulse: activeWorktreeCount > 0 },
                { id: "files", label: "文件", badge: outputArtifacts.length + uploadArtifacts.length > 0 ? outputArtifacts.length + uploadArtifacts.length : null, pulse: false },
                { id: "tasks", label: "任务", badge: tasks.length > 0 ? tasks.length : null, pulse: runningTaskCount > 0 },
                { id: "skills", label: "技能", badge: memories.length + skills.length > 0 ? memories.length + skills.length : null, pulse: false },
              ] as const
            ).map((tab) => {
              const active = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className="inline-flex items-center justify-center gap-0.5 whitespace-nowrap rounded-lg px-1 py-1.5 text-[11px] font-medium transition-all"
                  style={
                    active
                      ? {
                          background: "var(--hub-surface)",
                          color: "var(--hub-accent)",
                          boxShadow: "0 1px 3px rgba(0,0,0,0.08)",
                        }
                      : { color: "var(--hub-text-secondary)" }
                  }
                >
                  {tab.pulse && <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: "var(--hub-emerald)" }} />}
                  <span>{tab.label}</span>
                  {tab.badge !== null && (
                    <span
                      className="rounded-full px-1 text-[9.5px] tabular-nums"
                      style={{
                        background: active ? "var(--hub-accent-soft)" : "var(--hub-surface)",
                        color: active ? "var(--hub-accent)" : "var(--hub-text-muted)",
                      }}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="min-h-0 min-w-0 flex-1 space-y-5 overflow-y-auto overflow-x-hidden px-4 py-4 text-xs">
          {/* TAB 1: Room (Group Notice + Task Ledger + Live Members) */}
          {subTab === "room" && (
            <>
          {/* 0a. QQ Group Notice / Living Whiteboard */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <Megaphone size={12} style={{ color: "var(--hub-accent)" }} />
                群公告 · 课题活白板
              </span>
              <button
                type="button"
                onClick={() => {
                  setBoardDraft(conversation?.board ?? "");
                  setEditingBoard((v) => !v);
                }}
                className="rounded-md p-1 hover:bg-[var(--hub-surface-hover)]"
                style={{ color: "var(--hub-text-secondary)" }}
                title="编辑群公告/白板"
              >
                <Pencil size={12} />
              </button>
            </div>
            {editingBoard ? (
              <div className="space-y-1.5 rounded-xl border p-2" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                <textarea
                  rows={4}
                  value={boardDraft}
                  onChange={(e) => setBoardDraft(e.target.value)}
                  placeholder="记下本话题已拍板结论、待办分工、踩坑备忘，所有 AI 每轮都会读到它…"
                  className="w-full resize-none bg-transparent text-xs leading-relaxed outline-none"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEditingBoard(false)}
                    className="rounded-lg px-2 py-1 text-[11px]"
                    style={{ color: "var(--hub-text-muted)" }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void onSaveBoard(boardDraft).then(() => setEditingBoard(false));
                    }}
                    className="rounded-lg px-2.5 py-1 text-[11px] font-medium text-white"
                    style={{ background: "var(--hub-accent)" }}
                  >
                    发布公告
                  </button>
                </div>
              </div>
            ) : conversation?.board?.trim() ? (
              <div
                className="whitespace-pre-wrap rounded-xl border p-2.5 text-[11.5px] leading-relaxed"
                style={{
                  borderColor: "color-mix(in srgb, var(--hub-accent) 25%, var(--hub-border))",
                  background: "var(--hub-accent-soft)",
                  color: "var(--hub-text)",
                }}
              >
                {conversation.board}
              </div>
            ) : (
              <div
                className="rounded-xl border border-dashed px-3 py-2.5 text-[11px]"
                style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}
              >
                主理人会后总结会自动贴在这里，也可点右上角铅笔手动钉住目标与结论。
              </div>
            )}
          </section>

          {/* 0a1. Orca-style Bot Suggestions Inbox */}
          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <BotSuggestionsPanel
              suggestions={botSuggestions}
              compact
              busyId={suggestionBusyId}
              onAccept={onAcceptSuggestion}
              onDismiss={onDismissSuggestion}
              onDelete={onDeleteSuggestion}
              onOpenBots={onOpenBots}
            />
          </section>

          {/* 0a2. Muse Task Ledger (Persistent Follow-Up & Stale Tracking) */}
          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="mb-2 flex items-center justify-between gap-1">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <CheckSquare size={12} style={{ color: "#D97706" }} />
                任务账本（{ledgerTasks.filter((t) => t.status !== "done").length} 待办）
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={extractingLedger}
                  onClick={() => {
                    setExtractingLedger(true);
                    void onExtractLedgerTasks().finally(() => setExtractingLedger(false));
                  }}
                  title="让主理人扫一眼当前聊天，自动抓未完成待办进账本"
                  className="rounded-md p-1 hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
                  style={{ color: "var(--hub-text-secondary)" }}
                >
                  <ScanSearch size={12} className={extractingLedger ? "animate-pulse" : ""} />
                </button>
                <button
                  type="button"
                  onClick={() => setAddingLedger((v) => !v)}
                  title="记一条新待办"
                  className="rounded-md p-1 hover:bg-[var(--hub-surface-hover)]"
                  style={{ color: "var(--hub-text-secondary)" }}
                >
                  <Plus size={13} />
                </button>
              </div>
            </div>

            {addingLedger && (
              <div className="mb-2 space-y-1.5 rounded-xl border p-2" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                <input
                  autoFocus
                  value={ledgerTitle}
                  onChange={(e) => setLedgerTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && ledgerTitle.trim()) {
                      void onAddLedgerTask(ledgerTitle.trim(), ledgerNext.trim() || undefined).then(() => {
                        setLedgerTitle("");
                        setLedgerNext("");
                        setAddingLedger(false);
                      });
                    }
                  }}
                  placeholder="任务标题（如：测高音降调推理）"
                  className="w-full bg-transparent text-xs outline-none"
                />
                <input
                  value={ledgerNext}
                  onChange={(e) => setLedgerNext(e.target.value)}
                  placeholder="下一步最小动作（可选）"
                  className="w-full bg-transparent text-[11px] outline-none"
                  style={{ color: "var(--hub-text-secondary)" }}
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAddingLedger(false)}
                    className="rounded-lg px-2 py-0.5 text-[11px]"
                    style={{ color: "var(--hub-text-muted)" }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={!ledgerTitle.trim()}
                    onClick={() => {
                      if (!ledgerTitle.trim()) return;
                      void onAddLedgerTask(ledgerTitle.trim(), ledgerNext.trim() || undefined).then(() => {
                        setLedgerTitle("");
                        setLedgerNext("");
                        setAddingLedger(false);
                      });
                    }}
                    className="rounded-lg px-2.5 py-0.5 text-[11px] font-medium text-white disabled:opacity-45"
                    style={{ background: "var(--hub-accent)" }}
                  >
                    记入
                  </button>
                </div>
              </div>
            )}

            {(() => {
              const visible = showDoneLedger ? ledgerTasks : ledgerTasks.filter((t) => t.status !== "done");
              const doneCount = ledgerTasks.filter((t) => t.status === "done").length;
              if (visible.length === 0) {
                return (
                  <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                    暂无待办。点消息下方「📌 记待办」、输入 /待办，或点右上角 🔍 自动提炼。
                  </p>
                );
              }
              return (
                <div className="space-y-1.5">
                  {visible.slice(0, 12).map((t) => {
                    const isDone = t.status === "done";
                    const snoozed = Boolean(t.snoozedUntil && Date.parse(t.snoozedUntil) > Date.now());
                    return (
                      <div
                        key={t.id}
                        className="group rounded-xl border px-2.5 py-2"
                        style={{
                          borderColor: "var(--hub-border-subtle)",
                          background: "var(--hub-surface-soft)",
                          opacity: isDone ? 0.65 : 1,
                        }}
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <div className="min-w-0 flex-1">
                            <div className={`font-medium leading-snug ${isDone ? "line-through" : ""}`} style={{ color: "var(--hub-text)" }}>
                              {t.title}
                            </div>
                            {(t.nextAction || snoozed) && (
                              <div className="mt-0.5 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                                {snoozed ? "⏰ 已推迟至明天" : t.nextAction}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => void onDeleteLedgerTask(t.id)}
                            className="shrink-0 opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100"
                            style={{ color: "var(--hub-text-muted)" }}
                            title="删除任务"
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1">
                          {!isDone && (
                            <>
                              <button
                                type="button"
                                onClick={() => void onResumeLedgerTask(t)}
                                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-white"
                                style={{ background: "var(--hub-accent)" }}
                                title="把任务接回群聊继续推进"
                              >
                                <Play size={9} fill="currentColor" />
                                继续
                              </button>
                              <button
                                type="button"
                                onClick={() => void onSnoozeLedgerTask(t)}
                                className="inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10px]"
                                style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
                                title="推迟 24 小时"
                              >
                                <Clock size={9} />
                                明天
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => void onToggleLedgerDone(t)}
                            className="inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10px]"
                            style={{ borderColor: "var(--hub-border)", color: isDone ? "var(--hub-text-secondary)" : "var(--hub-emerald)" }}
                          >
                            {isDone ? <RotateCcw size={9} /> : <Check size={9} />}
                            {isDone ? "重开" : "完成"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {doneCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowDoneLedger((v) => !v)}
                      className="text-[10.5px] hover:underline"
                      style={{ color: "var(--hub-text-muted)" }}
                    >
                      {showDoneLedger ? "隐藏已完成" : `查看已完成 (${doneCount})`}
                    </button>
                  )}
                </div>
              );
            })()}
          </section>

          {/* 0b. QQ-style Group Member List with live status & 1v1 DM button */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <Users size={12} />
                群成员（{agents.filter((a) => !a.locked && a.power === "on").length}/{agents.length} 在线）
              </span>
            </div>
            <div className="space-y-1">
              {agents.map((a) => {
                const isOn = !a.locked && a.power === "on";
                const isMuted = Boolean(conversation?.mutedAgents?.includes(a.id));
                const isThinking = messages.some(
                  (m) => m.agentId === a.id && (m.status === "running" || m.status === "queued")
                );
                const isWeb = a.group === "brain";
                const tabOpen = bridgeInfo?.openProviders.includes(a.id) ?? false;
                const dotColor = isThinking ? "#2F6BFF" : isMuted ? "#F59E0B" : isOn ? "#10B981" : isWeb && tabOpen ? "#F59E0B" : "#9CA3AF";
                const statusLabel = isThinking
                  ? "思考中…"
                  : isMuted
                    ? "已禁言 · 旁听上下文"
                    : isOn
                    ? isWeb
                      ? "网页热在线"
                      : "热在线"
                    : a.locked
                      ? "未解锁桥接"
                      : isWeb && tabOpen
                        ? "标签已开·未通电"
                        : "未启动";
                return (
                  <div
                    key={a.id}
                    className="flex items-center justify-between gap-2 rounded-xl px-2 py-1.5 transition-colors hover:bg-[var(--hub-surface-soft)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="relative shrink-0">
                        <AgentBrandIcon id={a.id} size={26} />
                        <span
                          className={`absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--hub-surface)] ${isThinking ? "animate-pulse" : ""}`}
                          style={{ background: dotColor }}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1">
                          <span className="truncate text-[12px] font-medium" style={{ color: "var(--hub-text)" }}>
                            {a.name}
                          </span>
                          <span
                            className="shrink-0 rounded px-1 py-[1px] text-[9px]"
                            style={{
                              background: a.group === "brain" ? "rgba(139,92,246,0.12)" : "var(--hub-accent-soft)",
                              color: a.group === "brain" ? "#7C3AED" : "var(--hub-accent)",
                            }}
                          >
                            {a.group === "brain" ? "大脑" : "干将"}
                          </span>
                        </div>
                        <div className="truncate text-[10px]" style={{ color: isThinking ? "var(--hub-accent)" : "var(--hub-text-muted)" }}>
                          {statusLabel}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onToggleMute(a.id, !isMuted)}
                        title={isMuted ? `解除 ${a.name} 禁言（恢复自动发言）` : `禁言 ${a.name}（不主动发言，但仍保留完整聊天记忆，@点名可随时唤醒）`}
                        className="inline-flex items-center gap-1 rounded-lg border px-1.5 py-1 text-[10.5px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                        style={
                          isMuted
                            ? { borderColor: "#F59E0B", background: "rgba(245, 158, 11, 0.12)", color: "#B45309" }
                            : { borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }
                        }
                      >
                        {isMuted ? <VolumeX size={10} /> : <Volume2 size={10} />}
                        <span>{isMuted ? "已禁言" : "禁言"}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenDm(a.id)}
                      title={`与 ${a.name} 1v1 私聊`}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[10px] transition-colors hover:border-[var(--hub-accent)] hover:text-[var(--hub-accent)]"
                      style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
                    >
                      <MessageCircle size={10} />
                      私聊
                    </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
            </>
          )}

          {/* TAB 4: Memories & Local Skills */}
          {subTab === "skills" && (
            <>
          {/* 1. Related memories */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <Brain size={12} />
                相关记忆
              </span>
              <button
                type="button"
                onClick={() => setAddingMem((v) => !v)}
                className="rounded-md p-1 hover:bg-[var(--hub-surface-hover)]"
                style={{ color: "var(--hub-text-secondary)" }}
                title="添加记忆"
              >
                <Plus size={13} />
              </button>
            </div>

            {addingMem && (
              <div className="mb-2 space-y-1.5 rounded-xl border p-2" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                <textarea
                  rows={2}
                  value={memInput}
                  onChange={(e) => setMemInput(e.target.value)}
                  placeholder="例如：优先免费模型、所有文件放 D:\work"
                  className="w-full resize-none bg-transparent text-xs outline-none"
                />
                <div className="flex items-center justify-between">
                  <select
                    value={memScope}
                    onChange={(e) => setMemScope(e.target.value as "conversation" | "global")}
                    className="rounded-md border px-1.5 py-0.5 text-[11px] outline-none"
                    style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
                  >
                    <option value="conversation">仅本话题</option>
                    <option value="global">全局生效</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => void submitMemory()}
                    className="rounded-lg px-2.5 py-1 text-[11px] font-medium text-white"
                    style={{ background: "var(--hub-accent)" }}
                  >
                    保存
                  </button>
                </div>
              </div>
            )}

            {memories.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                暂无记忆，点击右上角 + 或输入 /记忆 添加
              </p>
            ) : (
              <div className="space-y-1.5">
                {memories.map((m) => (
                  <div
                    key={m.id}
                    className="group flex items-start justify-between gap-2 rounded-xl px-2.5 py-2"
                    style={{ background: "var(--hub-surface-soft)" }}
                  >
                    <div className="min-w-0 leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
                      {m.scope === "global" && (
                        <span
                          className="mr-1 rounded px-1 py-0.2 text-[10px] font-medium"
                          style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
                        >
                          全局
                        </span>
                      )}
                      {m.content}
                    </div>
                    <button
                      type="button"
                      onClick={() => void onDeleteMemory(m.id)}
                      className="shrink-0 opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100"
                      style={{ color: "var(--hub-text-muted)" }}
                      title="删除记忆"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <Wrench size={12} />
                本地技能 ({skills.length})
              </span>
              <span className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                点选即激活
              </span>
            </div>
            {skills.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                未扫描到本地技能
              </p>
            ) : (
              <div className="space-y-1">
                {skills.map((s) => (
                  <button
                    key={s.name}
                    type="button"
                    onClick={() => onSelectSkill(s)}
                    className="block w-full rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--hub-surface-hover)]"
                    style={{ background: "var(--hub-surface-soft)" }}
                  >
                    <div className="font-medium" style={{ color: "var(--hub-text)" }}>
                      /{s.name}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                      {s.description}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
            </>
          )}

          {/* TAB 2: Git Worktree Sandbox & Red/Green Diff Review (Orca-style) */}
          {subTab === "review" && (
            <WorktreeReviewPanel
              conversationId={conversationId}
              workDir={conversation?.workDir}
              project={project}
              directLoopback={directLoopback}
              agents={agents}
              refreshTick={worktreeTick}
              autoSelectSeq={requestedSubTab?.tab === "review" ? requestedSubTab.seq : 0}
              autoSelectWorktreeId={requestedSubTab?.tab === "review" ? requestedSubTab.worktreeId : undefined}
              onRefreshProjects={onRefreshProjects}
              onToast={onToast}
              onActiveCountChange={setActiveWorktreeCount}
            />
          )}

          {/* TAB 3: Files (Project File Tree + Built-in Terminal + Output Artifacts + Uploaded Resources + Recent Files) */}
          {subTab === "files" && (
            <>
          <ProjectExplorerTerminal
            conversationId={conversationId}
            workDir={conversation?.workDir}
            directLoopback={directLoopback}
            onOpenArtifact={onOpenArtifact}
            onSendErrorToCaptain={onSendErrorToCaptain}
            onToast={onToast}
          />
          {/* 2. Conversation Artifacts */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                对话产物 ({outputArtifacts.length})
              </span>
            </div>
            {outputArtifacts.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                AI 在 Work+Chat 模式下生成或修改的文件会自动出现在这里
              </p>
            ) : (
              <div className="space-y-1">
                {outputArtifacts.map((art) => {
                  const isOpen = openTabs.some((t) => t.id === art.id);
                  return (
                    <button
                      key={art.id}
                      type="button"
                      onClick={() => onOpenArtifact(art)}
                      className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--hub-surface-hover)]"
                      style={{ background: isOpen ? "var(--hub-accent-soft)" : "transparent" }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ArtifactFileIcon name={art.name} size={15} />
                        <div className="min-w-0">
                          <div className="truncate font-medium" style={{ color: "var(--hub-text)" }}>
                            {art.name}
                          </div>
                          <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                            {formatBytes(art.size)}
                          </div>
                        </div>
                      </div>
                      {isOpen && (
                        <span
                          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                          style={{ background: "var(--hub-surface)", color: "var(--hub-accent)" }}
                        >
                          已打开
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3. Conversation Resources (Uploads) */}
          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="mb-2 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
              对话资源 ({uploadArtifacts.length})
            </div>
            {uploadArtifacts.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                粘贴截图或上传附件后将展示缩略图
              </p>
            ) : (
              <div className="grid grid-cols-3 gap-2">
                {uploadArtifacts.map((up) => {
                  const img = up.mime.startsWith("image/");
                  return (
                    <button
                      key={up.id}
                      type="button"
                      onClick={() => onOpenArtifact(up)}
                      title={up.name}
                      className="flex aspect-square flex-col items-center justify-center overflow-hidden rounded-xl border p-1 transition-all hover:border-[var(--hub-accent)]"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      {img ? (
                        <img
                          src={`/api/artifacts/${encodeURIComponent(up.id)}/content`}
                          alt={up.name}
                          className="h-full w-full rounded-lg object-cover"
                        />
                      ) : (
                        <>
                          <ArtifactFileIcon name={up.name} size={18} />
                          <span className="mt-1 w-full truncate text-center text-[10px]" style={{ color: "var(--hub-text-secondary)" }}>
                            {up.name}
                          </span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3b. Workspace Recent Files */}
          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <FolderClock size={12} />
                工作区最近文件 ({recentFiles.length})
              </span>
              <button
                type="button"
                onClick={loadRecentFiles}
                title="刷新工作区最近文件"
                className="rounded-md p-1 hover:bg-[var(--hub-surface-hover)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <RefreshCw size={11} className={loadingRecent ? "animate-spin" : ""} />
              </button>
            </div>
            {recentFiles.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                {loadingRecent ? "正在扫描工作区文件…" : "工作区暂无最近文件"}
              </p>
            ) : (
              <div className="space-y-1">
                {recentFiles.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => void openRecentWorkFile(f)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--hub-surface-hover)]"
                    style={{ background: "var(--hub-surface-soft)" }}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <ArtifactFileIcon name={f.name} size={13} />
                      <span className="truncate font-medium">{f.name}</span>
                    </span>
                    <span className="shrink-0 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                      {formatBytes(f.size)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
            </>
          )}

          {/* TAB 3: Background Tasks & Real-Time Logs */}
          {subTab === "tasks" && (
          <section>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                <Terminal size={12} />
                后台任务 ({tasks.length})
              </span>
              {runningTaskCount > 0 && (
                <span className="rounded-full px-2 py-0.5 text-[10px] font-medium" style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}>
                  {runningTaskCount} 运行中
                </span>
              )}
            </div>
            {tasks.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                暂无执行记录。AI 每次回复或干活都会在这里留下可点开的运行日志。
              </p>
            ) : (
              <div className="space-y-1.5">
                {tasks.slice(0, 30).map((task) => (
                  <div key={task.id}>
                    <button
                      type="button"
                      onClick={() => void inspectTaskLog(task)}
                      className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--hub-surface-hover)]"
                      style={{ background: "var(--hub-surface-soft)" }}
                    >
                      <Terminal size={13} style={{ color: task.status === "running" ? "var(--hub-emerald)" : "var(--hub-text-muted)" }} />
                      <span className="min-w-0 flex-1 truncate">{task.title}</span>
                      <span
                        className="shrink-0 text-[10px] font-medium"
                        style={{
                          color:
                            task.status === "running"
                              ? "var(--hub-emerald)"
                              : task.status === "error"
                                ? "var(--hub-danger)"
                                : "var(--hub-text-muted)",
                        }}
                      >
                        {task.status === "running" ? "运行中" : task.status === "done" ? "完成" : task.status === "stopped" ? "已停" : "出错"}
                      </span>
                    </button>
                    {expandedTaskLog?.id === task.id && (
                      <pre
                        className="mt-1 max-h-56 overflow-auto rounded-lg border p-2 font-mono text-[10px]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-code-bg)", color: "var(--hub-text-secondary)" }}
                      >
                        {expandedTaskLog?.log}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
          )}
          </div>
        </div>
      )}
    </aside>
  );

  if (fullscreen && activeArtifact && typeof document !== "undefined") {
    return createPortal(panelEl, document.body);
  }
  return panelEl;
}
