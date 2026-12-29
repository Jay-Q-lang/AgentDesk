import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Moon,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type { Conversation, Project } from "../../../server/types";
import { ACCENT_OPTIONS, SURFACE_OPTIONS, useAppearance } from "../utils/appearance";

function relativeTime(iso: string): string {
  const diff = Math.max(0, Date.now() - Date.parse(iso));
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function Sidebar({
  conversations,
  projects,
  activeId,
  hasTailscale,
  directLoopback,
  theme = "light",
  onToggleTheme,
  onSelect,
  onCreate,
  onCreateInProject,
  onAddProject,
  onOpenProjectRules,
  onChangeProjectFolder,
  onDeleteProject,
  onPickFolder,
  onPin,
  onDelete,
  onOpenSettings,
  desktopOpen = true,
  mobileOpen,
  onCloseMobile,
}: {
  conversations: Conversation[];
  projects: Project[];
  activeId: string;
  hasTailscale: boolean;
  directLoopback: boolean;
  theme?: "light" | "dark";
  onToggleTheme?: (theme: "light" | "dark") => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onCreateInProject: (projectId: string) => void;
  onAddProject: (input: { name?: string; workDir: string }) => Promise<void>;
  onOpenProjectRules: (workDir: string, projectName?: string) => void;
  onChangeProjectFolder: (project: Project) => void;
  onDeleteProject: (projectId: string) => void;
  onPickFolder: (initialPath?: string) => Promise<string | null>;
  onPin: (id: string, pinned: boolean) => void;
  onDelete: (id: string) => void;
  onOpenSettings: () => void;
  desktopOpen?: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [projMenuId, setProjMenuId] = useState<string | null>(null);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [addingProject, setAddingProject] = useState(false);
  const [projDirDraft, setProjDirDraft] = useState("");
  const [projNameDraft, setProjNameDraft] = useState("");
  const [pickingFolder, setPickingFolder] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const appearanceRef = useRef<HTMLDivElement>(null);
  const { surface, accent, setSurface, setAccent } = useAppearance();

  useEffect(() => {
    if (!appearanceOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAppearanceOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (appearanceRef.current && !appearanceRef.current.contains(e.target as Node)) {
        setAppearanceOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [appearanceOpen]);

  const projectIdSet = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);

  const { quickList, convsByProject, filteredProjects } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filteredConvs = q
      ? conversations.filter(
          (c) =>
            c.title.toLowerCase().includes(q) ||
            (c.lastMessagePreview ?? "").toLowerCase().includes(q) ||
            c.workDir.toLowerCase().includes(q)
        )
      : conversations;

    const byProj = new Map<string, Conversation[]>();
    const quick: Conversation[] = [];

    for (const c of filteredConvs) {
      if (c.projectId && projectIdSet.has(c.projectId)) {
        const arr = byProj.get(c.projectId) ?? [];
        arr.push(c);
        byProj.set(c.projectId, arr);
      } else {
        quick.push(c);
      }
    }

    const visibleProjects = q
      ? projects.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.workDir.toLowerCase().includes(q) ||
            (byProj.get(p.id)?.length ?? 0) > 0
        )
      : projects;

    return {
      quickList: quick,
      convsByProject: byProj,
      filteredProjects: visibleProjects,
    };
  }, [conversations, projects, query, projectIdSet]);

  const handleBrowseFolder = async () => {
    setPickingFolder(true);
    try {
      const picked = await onPickFolder(projDirDraft.trim() || undefined);
      if (picked) {
        setProjDirDraft(picked);
        if (!projNameDraft.trim()) {
          const parts = picked.replace(/[\\/]+$/, "").split(/[\\/]/);
          setProjNameDraft(parts[parts.length - 1] || "");
        }
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleSubmitProject = async () => {
    if (!projDirDraft.trim() || savingProject) return;
    setSavingProject(true);
    try {
      await onAddProject({ name: projNameDraft.trim() || undefined, workDir: projDirDraft.trim() });
      setAddingProject(false);
      setProjDirDraft("");
      setProjNameDraft("");
    } finally {
      setSavingProject(false);
    }
  };

  const renderTaskRow = (conv: Conversation, compact = false) => {
    const active = conv.id === activeId;
    const menuOpen = menuId === conv.id;
    return (
      <div
        key={conv.id}
        className="group relative"
        onMouseLeave={() => {
          if (menuOpen) setMenuId(null);
        }}
      >
        <button
          type="button"
          onClick={() => {
            onSelect(conv.id);
            onCloseMobile();
          }}
          className={`flex w-full items-center gap-2 rounded-xl text-left transition-all ${
            compact ? "px-2 py-1.5" : "px-2.5 py-2"
          }`}
          style={
            active
              ? { background: "var(--hub-accent-soft)", boxShadow: "inset 2px 0 0 var(--hub-accent)" }
              : { background: "transparent" }
          }
        >
          <div className="min-w-0 flex-1 pr-4">
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1">
                {conv.isPinned && (
                  <Pin size={10} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                )}
                <span
                  className="truncate text-[12.5px] font-medium"
                  style={{ color: active ? "var(--hub-text)" : "var(--hub-text-secondary)" }}
                >
                  {conv.title}
                </span>
              </div>
              <span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--hub-text-muted)" }}>
                {relativeTime(conv.updatedAt)}
              </span>
            </div>
            {conv.lastMessagePreview ? (
              <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                {conv.lastMessagePreview.replace(/\s+/g, " ")}
              </div>
            ) : (
              <div className="mt-0.5 text-[10.5px]" style={{ color: "var(--hub-text-muted)" }}>
                {conv.artifactCount ? `${conv.artifactCount} 个文件` : "等待下发指令"}
              </div>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setMenuId(menuOpen ? null : conv.id);
          }}
          className={`absolute right-1.5 top-2 rounded-lg p-1 transition-opacity hover:bg-[var(--hub-surface-hover)] ${
            active || menuOpen ? "opacity-100" : "opacity-100 md:opacity-0 md:group-hover:opacity-100"
          }`}
          style={{
            background: active || menuOpen ? "var(--hub-surface)" : undefined,
            color: "var(--hub-text-muted)",
          }}
          aria-label="任务操作"
          title="置顶或删除"
        >
          <MoreHorizontal size={13} />
        </button>

        {menuOpen && (
          <div
            className="absolute right-1 top-8 z-30 w-36 rounded-xl border p-1 text-xs"
            style={{
              borderColor: "var(--hub-border)",
              background: "var(--hub-surface)",
              boxShadow: "var(--hub-shadow-popover)",
            }}
          >
            <button
              type="button"
              onClick={() => {
                setMenuId(null);
                onPin(conv.id, !conv.isPinned);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-surface-hover)]"
            >
              {conv.isPinned ? <PinOff size={12} /> : <Pin size={12} />}
              {conv.isPinned ? "取消置顶" : "置顶任务"}
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuId(null);
                onDelete(conv.id);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-danger-soft)]"
              style={{ color: "var(--hub-danger)" }}
            >
              <Trash2 size={12} />
              删除会话
            </button>
          </div>
        )}
      </div>
    );
  };

  const inner = (
    <aside className="hub-glass-sidebar flex h-full w-[236px] shrink-0 flex-col border-r">
      {/* Brand header */}
      <div className="flex items-center justify-between px-3.5 pt-3.5 pb-2.5">
        <div className="flex items-center gap-2.5">
          <div
            className="flex h-7 w-7 items-center justify-center rounded-xl p-0.5"
            style={{
              background: "var(--hub-accent-soft)",
              boxShadow: "0 4px 12px -2px rgba(var(--hub-accent-rgb), 0.25), inset 0 1px 0 var(--hub-glass-highlight)",
            }}
          >
            <img src="/brands/hub-icon.svg" alt="" className="h-6 w-6 rounded-lg" />
          </div>
          <span className="text-[15px] font-semibold tracking-tight">AgentDesk</span>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          className="rounded-lg p-1.5 md:hidden"
          style={{ color: "var(--hub-text-muted)" }}
          aria-label="关闭侧栏"
        >
          <X size={16} />
        </button>
      </div>

      {/* Primary New Task + Search */}
      <div className="space-y-2 px-3 pb-3">
        <button
          type="button"
          onClick={() => {
            onCreate();
            onCloseMobile();
          }}
          className="hub-glass-card-interactive flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-semibold"
          style={{ color: "var(--hub-text)" }}
        >
          <Plus size={15} style={{ color: "var(--hub-accent)" }} />
          新任务
        </button>
        <div
          className="flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 transition-colors focus-within:border-[var(--hub-accent)]"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <Search size={13} style={{ color: "var(--hub-text-muted)" }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索任务或项目"
            className="w-full bg-transparent text-xs outline-none placeholder:text-[var(--hub-text-muted)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="rounded p-0.5 hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-text-muted)" }}
            >
              <X size={11} />
            </button>
          )}
        </div>
      </div>

      {/* Main scrollable list: Section 1 Projects + Section 2 Quick Sessions */}
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {/* Section 1: Projects */}
        <div className="mb-4">
          <div className="flex items-center justify-between px-2 pb-1.5">
            <span className="text-[10.5px] font-semibold tracking-wider" style={{ color: "var(--hub-text-muted)" }}>
              项目
            </span>
            <button
              type="button"
              onClick={() => setAddingProject((v) => !v)}
              title="添加本地文件夹项目"
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-accent)" }}
            >
              <Plus size={11} />
              <span>添加项目</span>
            </button>
          </div>

          {addingProject && (
            <div
              className="mx-1 mb-2 space-y-1.5 rounded-xl border p-2 text-xs"
              style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
            >
              {directLoopback && (
                <button
                  type="button"
                  disabled={pickingFolder}
                  onClick={() => void handleBrowseFolder()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
                  style={{ borderColor: "var(--hub-border)", color: "var(--hub-accent)" }}
                >
                  <FolderOpen size={13} />
                  {pickingFolder ? "正在打开文件夹窗口…" : "选择本地文件夹"}
                </button>
              )}
              <input
                value={projDirDraft}
                onChange={(e) => setProjDirDraft(e.target.value)}
                placeholder="本地路径，如 D:\work\my-app"
                className="w-full rounded-lg border px-2 py-1 font-mono text-[11px] outline-none"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
              />
              <input
                value={projNameDraft}
                onChange={(e) => setProjNameDraft(e.target.value)}
                placeholder="项目名称（默认取文件夹名）"
                className="w-full rounded-lg border px-2 py-1 text-[11px] outline-none"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
              />
              <div className="flex justify-end gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setAddingProject(false);
                    setProjDirDraft("");
                    setProjNameDraft("");
                  }}
                  className="rounded-lg px-2 py-1 text-[11px]"
                  style={{ color: "var(--hub-text-muted)" }}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!projDirDraft.trim() || savingProject}
                  onClick={() => void handleSubmitProject()}
                  className="rounded-lg px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                  style={{ background: "var(--hub-accent)" }}
                >
                  {savingProject ? "创建中…" : "确定"}
                </button>
              </div>
            </div>
          )}

          {filteredProjects.length === 0 ? (
            <button
              type="button"
              onClick={() => setAddingProject(true)}
              className="mx-1 flex w-[calc(100%-8px)] items-center gap-1.5 rounded-xl border border-dashed px-2.5 py-2 text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}
            >
              <Folder size={13} />
              <span>绑定本地项目文件夹，文件与门禁自动联动</span>
            </button>
          ) : (
            <div className="space-y-1">
              {filteredProjects.map((proj) => {
                const pConvs = convsByProject.get(proj.id) ?? [];
                const collapsed = Boolean(collapsedProjects[proj.id]);
                const hasActive = pConvs.some((c) => c.id === activeId);
                const pMenuOpen = projMenuId === proj.id;
                return (
                  <div
                    key={proj.id}
                    className="group/proj relative"
                    onMouseLeave={() => {
                      if (pMenuOpen) setProjMenuId(null);
                    }}
                  >
                    <div
                      className="flex items-center gap-0.5 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-[var(--hub-surface-hover)]"
                      style={hasActive ? { background: "var(--hub-surface-soft)" } : undefined}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (pConvs.length === 0) {
                            onCreateInProject(proj.id);
                            onCloseMobile();
                          } else {
                            setCollapsedProjects((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }));
                          }
                        }}
                        title={proj.workDir}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <span style={{ color: "var(--hub-text-muted)" }}>
                          {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        </span>
                        {collapsed ? (
                          <Folder size={14} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                        ) : (
                          <FolderOpen size={14} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                        )}
                        <span
                          className="truncate text-[12.5px] font-medium"
                          style={{ color: hasActive ? "var(--hub-text)" : "var(--hub-text-secondary)" }}
                        >
                          {proj.name}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenProjectRules(proj.workDir, proj.name);
                          onCloseMobile();
                        }}
                        title={`编辑「${proj.name}」项目规则（PROJECT_MEMORY.md）`}
                        className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1 py-0.5 text-[10px] font-medium opacity-75 transition-opacity hover:bg-[var(--hub-surface)] hover:opacity-100 md:opacity-0 md:group-hover/proj:opacity-100"
                        style={{ color: "var(--hub-accent)" }}
                      >
                        <BookOpen size={11} />
                        <span>规则</span>
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                          onCreateInProject(proj.id);
                          onCloseMobile();
                        }}
                        title={`在「${proj.name}」新建任务`}
                        className="rounded-md p-1 opacity-75 transition-opacity hover:bg-[var(--hub-surface)] hover:opacity-100 md:opacity-0 md:group-hover/proj:opacity-100"
                        style={{ color: "var(--hub-text-muted)" }}
                      >
                        <Plus size={12} />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setProjMenuId(pMenuOpen ? null : proj.id);
                        }}
                        title="项目操作"
                        className="rounded-md p-1 transition-opacity hover:bg-[var(--hub-surface)] md:opacity-0 md:group-hover/proj:opacity-100"
                        style={{ color: "var(--hub-text-muted)", opacity: pMenuOpen ? 1 : undefined }}
                      >
                        <MoreHorizontal size={12} />
                      </button>
                    </div>

                    {pMenuOpen && (
                      <div
                        className="absolute right-1 top-8 z-30 w-40 rounded-xl border p-1 text-xs"
                        style={{
                          borderColor: "var(--hub-border)",
                          background: "var(--hub-surface)",
                          boxShadow: "var(--hub-shadow-popover)",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setProjMenuId(null);
                            onOpenProjectRules(proj.workDir, proj.name);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-surface-hover)]"
                        >
                          <BookOpen size={13} />
                          编辑项目规则
                        </button>
                        {directLoopback && (
                          <button
                            type="button"
                            onClick={() => {
                              setProjMenuId(null);
                              onChangeProjectFolder(proj);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-surface-hover)]"
                          >
                            <FolderOpen size={13} />
                            更换本地文件夹
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setProjMenuId(null);
                            onDeleteProject(proj.id);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-danger-soft)]"
                          style={{ color: "var(--hub-danger)" }}
                        >
                          <Trash2 size={13} />
                          移除项目
                        </button>
                      </div>
                    )}

                    {!collapsed && pConvs.length > 0 && (
                      <div
                        className="ml-3 mt-0.5 space-y-0.5 border-l pl-1.5"
                        style={{ borderColor: "var(--hub-border-subtle)" }}
                      >
                        {pConvs.map((c) => renderTaskRow(c, true))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Section 2: Quick Sessions */}
        <div>
          <div className="px-2 pb-1.5 text-[10.5px] font-semibold tracking-wider" style={{ color: "var(--hub-text-muted)" }}>
            临时会话
          </div>
          {quickList.length === 0 ? (
            <p className="px-2 py-2 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              暂无临时会话
            </p>
          ) : (
            <div className="space-y-0.5">{quickList.map((c) => renderTaskRow(c, false))}</div>
          )}
        </div>
      </div>

      {/* Footer: Status dot + Quick Liquid Glass Popover (✦) + Settings */}
      <div
        ref={appearanceRef}
        className="relative flex items-center justify-between gap-1 border-t px-3 py-2.5 text-xs"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        {appearanceOpen && (
          <div
            data-hub-popover="quick-appearance"
            className="hub-glass-popover absolute bottom-full left-2 right-2 z-50 mb-2 space-y-3 rounded-2xl p-3 text-xs"
          >
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold">
                <Sparkles size={12} style={{ color: "var(--hub-accent)" }} />
                界面质感与主题
              </span>
              <button
                type="button"
                onClick={() => onToggleTheme?.(theme === "dark" ? "light" : "dark")}
                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-text)" }}
                title="切换浅色 / 暗夜模式"
              >
                {theme === "dark" ? <Sun size={11} style={{ color: "var(--hub-warn)" }} /> : <Moon size={11} style={{ color: "var(--hub-accent)" }} />}
                <span>{theme === "dark" ? "浅色" : "暗夜"}</span>
              </button>
            </div>

            <div className="grid grid-cols-3 gap-1 rounded-xl p-1" style={{ background: "var(--hub-surface-soft)" }}>
              {SURFACE_OPTIONS.map((opt) => {
                const active = surface === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setSurface(opt.id)}
                    className="rounded-lg py-1 text-[10.5px] font-medium transition-colors"
                    style={
                      active
                        ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "var(--hub-shadow-card)" }
                        : { color: "var(--hub-text-secondary)" }
                    }
                  >
                    {opt.shortLabel}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[10.5px]" style={{ color: "var(--hub-text-muted)" }}>
                强调色
              </span>
              <div className="flex items-center gap-2">
                {ACCENT_OPTIONS.map((opt) => {
                  const picked = accent === opt.id;
                  const swatch = theme === "dark" ? opt.swatchDark : opt.swatchLight;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAccent(opt.id)}
                      title={opt.label}
                      aria-label={opt.label}
                      className="h-5 w-5 rounded-full transition-transform hover:scale-110"
                      style={{
                        background: swatch,
                        boxShadow: picked ? `0 0 0 2px var(--hub-surface-solid), 0 0 0 4px ${swatch}` : "inset 0 1px 0 rgba(255,255,255,0.4)",
                      }}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        )}

        <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ background: "var(--hub-emerald)", boxShadow: "0 0 8px rgba(16,185,129,0.55)" }}
          />
          <span className="truncate">{hasTailscale ? "本地 · Tailscale" : "本地运行"}</span>
        </span>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => setAppearanceOpen((v) => !v)}
            title="快速切换液态玻璃、深浅色与强调色"
            aria-label="外观质感快捷切换"
            className="inline-flex items-center justify-center rounded-lg p-1.5 transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: appearanceOpen ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: appearanceOpen ? "var(--hub-accent-soft)" : "transparent",
            }}
          >
            <Sparkles size={14} />
          </button>
          <button
            type="button"
            onClick={() => {
              setAppearanceOpen(false);
              onOpenSettings();
              onCloseMobile();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
          >
            <Settings size={14} />
            设置
          </button>
        </div>
      </div>
    </aside>
  );

  return (
    <>
      {desktopOpen && <div className="hidden h-full md:block">{inner}</div>}
      {mobileOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="fixed inset-0 z-[55] flex md:hidden">
            <div
              className="hub-mobile-drawer h-full shadow-2xl"
              style={{ background: "var(--hub-drawer-mobile)" }}
            >
              {inner}
            </div>
            <div className="flex-1 bg-black/50 backdrop-blur-[4px]" onClick={onCloseMobile} />
          </div>,
          document.body
        )}
    </>
  );
}
