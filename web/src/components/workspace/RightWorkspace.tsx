import { useEffect, useState } from "react";
import {
  Brain,
  ChevronRight,
  ClipboardList,
  FolderClock,
  Maximize2,
  Minimize2,
  Plus,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type { Artifact, Memory, TaskRun } from "../../../../server/types";
import { api, type LocalSkill, type RecentFileEntry } from "../../api/client";
import { ArtifactFileIcon } from "../chat/MessageBubble";
import { ArtifactCanvas } from "./ArtifactCanvas";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function RightWorkspace({
  open,
  onClose,
  conversationId,
  artifacts,
  memories,
  tasks,
  skills,
  openTabs,
  activeTabId,
  directLoopback,
  onOpenArtifact,
  onCloseTab,
  onSelectTab,
  onAddMemory,
  onDeleteMemory,
  onSelectSkill,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  artifacts: Artifact[];
  memories: Memory[];
  tasks: TaskRun[];
  skills: LocalSkill[];
  openTabs: Artifact[];
  activeTabId: string; // "summary" or artifact.id
  directLoopback: boolean;
  onOpenArtifact: (art: Artifact) => void;
  onCloseTab: (artId: string) => void;
  onSelectTab: (tabId: string) => void;
  onAddMemory: (scope: "global" | "conversation", content: string) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
  onSelectSkill: (skill: LocalSkill) => void;
  onToast: (msg: string) => void;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const [addingMem, setAddingMem] = useState(false);
  const [memInput, setMemInput] = useState("");
  const [memScope, setMemScope] = useState<"conversation" | "global">("conversation");
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>([]);
  const [expandedTaskLog, setExpandedTaskLog] = useState<{ id: string; log: string } | null>(null);

  useEffect(() => {
    if (!recentOpen || !conversationId) return;
    void api
      .recentFiles(conversationId)
      .then((res) => setRecentFiles(res.files))
      .catch(() => {});
  }, [recentOpen, conversationId]);

  if (!open) return null;

  const activeArtifact = activeTabId !== "summary" ? openTabs.find((t) => t.id === activeTabId) ?? null : null;
  const outputArtifacts = artifacts.filter((a) => a.kind === "output");
  const uploadArtifacts = artifacts.filter((a) => a.kind === "upload");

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

  const widthClass = fullscreen
    ? "fixed inset-0 z-50 w-full"
    : activeArtifact
      ? "fixed inset-0 z-40 w-full md:static md:w-[46%] md:min-w-[400px] md:max-w-[720px]"
      : "fixed inset-0 z-40 w-full md:static md:w-[310px] md:shrink-0";

  return (
    <aside
      className={`${widthClass} flex h-full flex-col border-l transition-all duration-200`}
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
                  onClick={() => onCloseTab(tab.id)}
                  className="rounded p-0.5 hover:bg-black/10"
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
        /* Mode 1: Doubao-style Agent Summary & Resource Drawer */
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 text-xs">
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
                      className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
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

          {/* 2. Conversation Artifacts */}
          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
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

          {/* 4. Background Tasks */}
          <section className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <div className="mb-2 text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
              后台任务 ({tasks.length})
            </div>
            {tasks.length === 0 ? (
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                暂无执行记录
              </p>
            ) : (
              <div className="space-y-1.5">
                {tasks.slice(0, 12).map((task) => (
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
                        className="mt-1 max-h-40 overflow-auto rounded-lg border p-2 font-mono text-[10px]"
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

          {/* 5. Collapsible Skills & Workspace Recent Files */}
          <section className="space-y-1 border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
            <button
              type="button"
              onClick={() => setSkillsOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-xl px-2 py-2 font-medium hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-text-secondary)" }}
            >
              <span className="flex items-center gap-2">
                <Wrench size={13} />
                技能 ({skills.length})
              </span>
              <ChevronRight size={14} className={`transition-transform ${skillsOpen ? "rotate-90" : ""}`} />
            </button>
            {skillsOpen && (
              <div className="space-y-1 pl-2">
                {skills.map((s) => (
                  <button
                    key={s.name}
                    type="button"
                    onClick={() => onSelectSkill(s)}
                    className="block w-full rounded-lg px-2 py-1.5 text-left hover:bg-[var(--hub-surface-hover)]"
                  >
                    <div className="font-medium">/{s.name}</div>
                    <div className="truncate text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                      {s.description}
                    </div>
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={() => setRecentOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-xl px-2 py-2 font-medium hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-text-secondary)" }}
            >
              <span className="flex items-center gap-2">
                <FolderClock size={13} />
                工作区最近文件
              </span>
              <ChevronRight size={14} className={`transition-transform ${recentOpen ? "rotate-90" : ""}`} />
            </button>
            {recentOpen && (
              <div className="space-y-1 pl-2">
                {recentFiles.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => void openRecentWorkFile(f)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--hub-surface-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <ArtifactFileIcon name={f.name} size={13} />
                      <span className="truncate">{f.name}</span>
                    </span>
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
    </aside>
  );
}
