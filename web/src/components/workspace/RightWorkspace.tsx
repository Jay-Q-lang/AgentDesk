import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen,
  FolderClock,
  FolderOpen,
  GitBranch,
  Maximize2,
  Minimize2,
  Paperclip,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import type {
  AgentConfig,
  Artifact,
  Conversation,
  DomesticAgentId,
  Project,
  TerminalSnapshot,
} from "../../../../server/types";
import { api, type RecentFileEntry } from "../../api/client";
import { ArtifactFileIcon } from "../chat/MessageBubble";
import { ArtifactCanvas } from "./ArtifactCanvas";
import { ProjectFileTree } from "./ProjectFileTree";
import { ProjectTerminal } from "./ProjectTerminal";
import { WorktreeReviewPanel } from "./WorktreeReviewPanel";

export type WorkspaceSubTab = "files" | "review" | "terminal";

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
  artifacts,
  openTabs,
  activeTabId,
  requestedSubTab,
  worktreeTick,
  terminalSnapshot,
  directLoopback,
  onOpenArtifact,
  onCloseTab,
  onSelectTab,
  onOpenProjectRules,
  onSyncTerminalSnapshot,
  onClearTerminalOutput,
  onSendToPrimaryWorker,
  onRefreshProjects,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  conversation: Conversation | null;
  conversationId: string;
  project?: Project | null;
  agents: AgentConfig[];
  artifacts: Artifact[];
  openTabs: Artifact[];
  activeTabId: string; // "summary" or artifact.id
  requestedSubTab?: { tab: WorkspaceSubTab; seq: number; worktreeId?: string } | null;
  worktreeTick?: number;
  terminalSnapshot: TerminalSnapshot | null;
  directLoopback: boolean;
  onOpenArtifact: (art: Artifact) => void;
  onCloseTab: (artId: string) => void;
  onSelectTab: (tabId: string) => void;
  onOpenProjectRules: () => void;
  onSyncTerminalSnapshot: (snap: TerminalSnapshot) => void;
  onClearTerminalOutput: () => void;
  onSendToPrimaryWorker: (prompt: string) => void;
  onRefreshProjects?: () => void;
  onToast: (msg: string) => void;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [subTab, setSubTab] = useState<WorkspaceSubTab>("files");
  const [activeWorktreeCount, setActiveWorktreeCount] = useState(0);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);

  useEffect(() => {
    if (requestedSubTab) setSubTab(requestedSubTab.tab);
  }, [requestedSubTab]);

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
    if (!open || subTab !== "files" || !conversationId) return;
    loadRecentFiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, subTab, conversationId, conversation?.workDir]);

  const activeArtifact =
    activeTabId !== "summary" ? openTabs.find((t) => t.id === activeTabId) ?? null : null;

  useEffect(() => {
    if (!activeArtifact && fullscreen) {
      setFullscreen(false);
    }
  }, [activeArtifact, fullscreen]);

  if (!open) return null;

  const primaryWorkerId: DomesticAgentId = conversation?.primaryWorker ?? "doubao";
  const primaryWorkerName = agents.find((a) => a.id === primaryWorkerId)?.name ?? primaryWorkerId;

  const outputArtifacts = artifacts.filter((a) => a.kind === "output");
  const uploadArtifacts = artifacts.filter((a) => a.kind === "upload");
  const totalArtifacts = outputArtifacts.length + uploadArtifacts.length;

  const termRunning = terminalSnapshot?.status === "running";
  const termFailed =
    (terminalSnapshot?.status === "exited" &&
      terminalSnapshot.exitCode !== null &&
      terminalSnapshot.exitCode !== 0) ||
    terminalSnapshot?.status === "error";

  const openRecentWorkFile = async (entry: RecentFileEntry) => {
    try {
      const res = await api.registerPreviewFile(conversationId, entry.path);
      onOpenArtifact(res.artifact);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "预览文件失败");
    }
  };

  const widthClass = activeArtifact
    ? "fixed inset-0 max-md:z-[55] w-full md:static md:z-auto md:w-[46%] md:min-w-[380px] md:max-w-[700px] md:shrink-0"
    : "fixed inset-0 max-md:z-[55] w-full md:static md:z-auto md:w-[340px] md:shrink-0";

  const panelEl = (
    <aside
      className={
        fullscreen && activeArtifact
          ? "hub-glass-modal fixed inset-0 z-[70] flex h-screen w-screen flex-col overflow-hidden"
          : `${widthClass} ${isMobile ? "hub-mobile-drawer" : "hub-glass-panel"} flex h-full flex-col overflow-x-hidden border-l`
      }
      style={{
        borderColor: "var(--hub-border-subtle)",
        ...(isMobile && !fullscreen ? { background: "var(--hub-drawer-mobile)" } : {}),
      }}
    >
      {/* Multi-tab preview strip + Fullscreen Portal + Close */}
      <div
        className="flex h-12 shrink-0 items-center justify-between gap-1 border-b px-2.5"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
          <button
            type="button"
            onClick={() => onSelectTab("summary")}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
            style={
              activeTabId === "summary"
                ? { background: "var(--hub-surface-soft)", color: "var(--hub-text)" }
                : { color: "var(--hub-text-muted)" }
            }
          >
            <FolderOpen size={13} />
            工作区
          </button>

          {openTabs.map((tab) => {
            const isActive = activeTabId === tab.id;
            return (
              <div
                key={tab.id}
                className="inline-flex max-w-[160px] shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors"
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
                  className="shrink-0 rounded p-0.5 hover:bg-black/10"
                  aria-label="关闭预览标签"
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
            title="收起右侧工作台"
            className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* Mode A: Multi-tab Artifact Preview Canvas */}
      {activeArtifact ? (
        <ArtifactCanvas artifact={activeArtifact} directLoopback={directLoopback} onToast={onToast} />
      ) : (
        /* Mode B: 3 Focused Workbench Tabs */
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 border-b px-2.5 py-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="hub-segmented grid grid-cols-3 gap-1 rounded-xl p-1">
            {(
              [
                {
                  id: "files" as const,
                  label: "文件与预览",
                  icon: FolderOpen,
                  badge: totalArtifacts > 0 ? totalArtifacts : null,
                  dot: null as string | null,
                },
                {
                  id: "review" as const,
                  label: "改动与门禁",
                  icon: GitBranch,
                  badge: activeWorktreeCount > 0 ? activeWorktreeCount : null,
                  dot: activeWorktreeCount > 0 ? "var(--hub-emerald)" : null,
                },
                {
                  id: "terminal" as const,
                  label: "终端",
                  icon: Terminal,
                  badge: null as number | null,
                  dot: termRunning ? "var(--hub-emerald)" : termFailed ? "var(--hub-danger)" : null,
                },
              ] as const
            ).map((tab) => {
              const active = subTab === tab.id;
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className="inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-[11.5px] font-medium transition-colors"
                  style={
                    active
                      ? {
                          background: "var(--hub-surface)",
                          color: "var(--hub-accent)",
                          boxShadow: "var(--hub-shadow-card)",
                        }
                      : { color: "var(--hub-text-secondary)" }
                  }
                >
                  {tab.dot ? (
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${termRunning && tab.id === "terminal" ? "animate-pulse" : ""}`}
                      style={{ background: tab.dot }}
                    />
                  ) : (
                    <Icon size={12} className="shrink-0 opacity-75" />
                  )}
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
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-3.5 py-3.5 text-xs">
            {/* TAB 1: Files & Preview */}
            {subTab === "files" && (
              <div className="space-y-4">
                {/* Quick Project Rules Button */}
                <button
                  type="button"
                  onClick={onOpenProjectRules}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors hover:border-[var(--hub-accent)] hover:bg-[var(--hub-surface-hover)]"
                  style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <BookOpen size={14} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold">📝 项目规则</div>
                      <div className="truncate text-[10.5px]" style={{ color: "var(--hub-text-muted)" }}>
                        编辑当前目录 PROJECT_MEMORY.md
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 text-[11px] font-medium" style={{ color: "var(--hub-accent)" }}>
                    打开 →
                  </span>
                </button>

                {/* Project File Tree */}
                <ProjectFileTree
                  conversationId={conversationId}
                  workDir={conversation?.workDir}
                  onOpenArtifact={onOpenArtifact}
                  onToast={onToast}
                />

                {/* Conversation Artifacts & Uploads */}
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                      <Paperclip size={12} />
                      本任务产物与上传 ({totalArtifacts})
                    </span>
                  </div>
                  {totalArtifacts === 0 ? (
                    <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      暂无对话产物或上传附件。点击上方文件树中任意文件（含 .docx / .pptx / .xlsx）即可直接在线预览。
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {[...outputArtifacts, ...uploadArtifacts].map((art) => (
                        <button
                          key={art.id}
                          type="button"
                          onClick={() => onOpenArtifact(art)}
                          className="flex w-full items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors hover:border-[var(--hub-accent)] hover:bg-[var(--hub-surface-hover)]"
                          style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
                        >
                          <ArtifactFileIcon name={art.name} size={14} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[11.5px] font-medium">{art.name}</div>
                            <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                              {art.kind === "upload" ? "上传附件" : "生成产物"} · {formatBytes(art.size)}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </section>

                {/* Recently Modified Workspace Files */}
                <section className="space-y-2 border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                      <FolderClock size={12} />
                      工作目录最近变动
                    </span>
                    <button
                      type="button"
                      onClick={loadRecentFiles}
                      className="rounded p-1 hover:bg-[var(--hub-surface-hover)]"
                      style={{ color: "var(--hub-text-muted)" }}
                      title="刷新最近变动文件"
                    >
                      <RefreshCw size={11} className={loadingRecent ? "animate-spin" : ""} />
                    </button>
                  </div>
                  {recentFiles.length === 0 ? (
                    <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      暂无最近变动文件
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {recentFiles.slice(0, 10).map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          onClick={() => void openRecentWorkFile(f)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--hub-surface-hover)]"
                          title={f.path}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <ArtifactFileIcon name={f.name} size={13} />
                            <span className="truncate text-[11.5px]">{f.name}</span>
                          </div>
                          <span className="shrink-0 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                            {formatBytes(f.size)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB 2: Changes & Verify Gate */}
            {subTab === "review" && (
              <WorktreeReviewPanel
                conversationId={conversationId}
                workDir={conversation?.workDir}
                project={project}
                directLoopback={directLoopback}
                agents={agents}
                primaryWorkerName={primaryWorkerName}
                refreshTick={worktreeTick}
                autoSelectSeq={requestedSubTab?.tab === "review" ? requestedSubTab.seq : undefined}
                autoSelectWorktreeId={requestedSubTab?.worktreeId}
                onRefreshProjects={onRefreshProjects}
                onSendMainRework={onSendToPrimaryWorker}
                onToast={onToast}
                onActiveCountChange={setActiveWorktreeCount}
              />
            )}

            {/* TAB 3: Live Streaming Terminal */}
            {subTab === "terminal" && (
              <ProjectTerminal
                conversationId={conversationId}
                workDir={conversation?.workDir}
                directLoopback={directLoopback}
                snapshot={terminalSnapshot}
                primaryWorkerName={primaryWorkerName}
                onSyncSnapshot={onSyncTerminalSnapshot}
                onClearOutput={onClearTerminalOutput}
                onFixError={onSendToPrimaryWorker}
                onToast={onToast}
              />
            )}
          </div>
        </div>
      )}
    </aside>
  );

  if ((isMobile || (fullscreen && activeArtifact)) && typeof document !== "undefined") {
    return createPortal(panelEl, document.body);
  }
  return panelEl;
}
