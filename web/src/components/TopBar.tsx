import { useState } from "react";
import {
  Check,
  ChevronDown,
  FolderOpen,
  Menu,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelRightClose,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConfig,
  AgentId,
  Conversation,
  DomesticAgentId,
  ModelListResult,
} from "../../../server/types";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { AgentBrandIcon } from "./PowerPopover";

export function TopBar({
  conversation,
  agents,
  modelsByAgent,
  powerOpen,
  leftOpen,
  rightOpen,
  onOpenMobileSidebar,
  onToggleLeft,
  onTogglePower,
  onToggleRight,
  onRename,
  onChangeWorkDir,
  onPickWorkDir,
  onChangePrimaryWorker,
  onChangeModel,
  onLoadModels,
  onToggleFavorite,
}: {
  conversation: Conversation | null;
  agents: AgentConfig[];
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  powerOpen: boolean;
  leftOpen: boolean;
  rightOpen: boolean;
  onOpenMobileSidebar: () => void;
  onToggleLeft: () => void;
  onTogglePower: () => void;
  onToggleRight: () => void;
  onRename: (title: string) => void;
  onChangeWorkDir: (workDir: string) => void;
  onPickWorkDir?: () => void;
  onChangePrimaryWorker: (workerId: DomesticAgentId) => void;
  onChangeModel: (id: AgentId, model: string, effort?: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  onToggleFavorite: (id: AgentId, modelId: string) => void;
}) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState("");
  const [workerPickerOpen, setWorkerPickerOpen] = useState(false);

  const onlineAgents = agents.filter((a) => !a.locked && a.power === "on");
  const domesticWorkers = agents.filter((a) => a.group === "worker");
  const primaryWorkerId: DomesticAgentId = conversation?.primaryWorker ?? "doubao";
  const activeWorker =
    domesticWorkers.find((a) => a.id === primaryWorkerId) ?? domesticWorkers[0] ?? null;
  const workerOnline = Boolean(activeWorker && !activeWorker.locked && activeWorker.power === "on");
  const workerModelLabel = activeWorker?.model || "默认模型";

  return (
    <div className="relative z-20 shrink-0">
      <header
        className="flex h-12 items-center justify-between gap-2 border-b px-3 backdrop-blur-md md:px-4"
        style={{
          borderColor: "var(--hub-border-subtle)",
          background: "color-mix(in srgb, var(--hub-surface) 90%, transparent)",
        }}
      >
        {/* Left: Sidebar toggle + editable task title + clickable workDir pill */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onOpenMobileSidebar}
            className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)] md:hidden"
            style={{ color: "var(--hub-text-secondary)" }}
            aria-label="打开项目与任务栏"
          >
            <Menu size={18} />
          </button>

          <button
            type="button"
            onClick={onToggleLeft}
            title={leftOpen ? "收起左侧栏" : "展开左侧栏"}
            className="hidden rounded-lg p-1.5 transition-colors hover:bg-[var(--hub-surface-hover)] md:inline-flex"
            style={{ color: leftOpen ? "var(--hub-text-secondary)" : "var(--hub-accent)" }}
          >
            {leftOpen ? <PanelLeftClose size={17} /> : <PanelLeft size={17} />}
          </button>

          {conversation && (
            <div className="flex min-w-0 items-center gap-2">
              {editingTitle ? (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (titleDraft.trim()) onRename(titleDraft.trim());
                    setEditingTitle(false);
                  }}
                >
                  <input
                    autoFocus
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => e.key === "Escape" && setEditingTitle(false)}
                    className="w-40 rounded-lg border px-2 py-0.5 text-sm font-semibold outline-none"
                    style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
                  />
                  <button type="submit" className="rounded p-1" style={{ color: "var(--hub-accent)" }}>
                    <Check size={14} />
                  </button>
                  <button type="button" onClick={() => setEditingTitle(false)} className="rounded p-1">
                    <X size={14} />
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setTitleDraft(conversation.title);
                    setEditingTitle(true);
                  }}
                  title="点击重命名任务标题"
                  className="truncate text-[14px] font-semibold tracking-tight hover:opacity-80"
                >
                  {conversation.title}
                </button>
              )}

              {/* Clickable workDir pill */}
              {editingDir ? (
                <form
                  className="hidden items-center gap-1 sm:flex"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (dirDraft.trim()) onChangeWorkDir(dirDraft.trim());
                    setEditingDir(false);
                  }}
                >
                  <input
                    autoFocus
                    value={dirDraft}
                    onChange={(e) => setDirDraft(e.target.value)}
                    onKeyDown={(e) => e.key === "Escape" && setEditingDir(false)}
                    className="w-56 rounded-lg border px-2 py-0.5 font-mono text-[11px] outline-none"
                    style={{ borderColor: "var(--hub-accent)", background: "var(--hub-surface)" }}
                  />
                  <button type="submit" className="rounded p-0.5" style={{ color: "var(--hub-accent)" }}>
                    <Check size={13} />
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (onPickWorkDir) {
                      onPickWorkDir();
                    } else {
                      setDirDraft(conversation.workDir);
                      setEditingDir(true);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setDirDraft(conversation.workDir);
                    setEditingDir(true);
                  }}
                  title={`工作目录：${conversation.workDir}（点击切换，右键手输）`}
                  className="hidden max-w-[220px] items-center gap-1 truncate rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)] sm:inline-flex"
                  style={{
                    borderColor: "var(--hub-border)",
                    color: "var(--hub-text-muted)",
                    background: "var(--hub-surface-soft)",
                  }}
                >
                  <FolderOpen size={11} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                  <span className="truncate">{conversation.workDir}</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Right: Active Worker + Model dropdown pill + Power + Right workbench toggle */}
        <div className="flex shrink-0 items-center gap-1.5">
          {activeWorker && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setWorkerPickerOpen((v) => !v)}
                title="点击切换本会话主力干将（豆包 / WorkBuddy）或更换模型与推理深度"
                className="inline-flex max-w-[240px] items-center gap-1.5 rounded-full border py-1 pr-2.5 pl-1.5 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={{
                  borderColor: workerPickerOpen
                    ? "var(--hub-accent)"
                    : workerOnline
                      ? "var(--hub-border)"
                      : "var(--hub-warn)",
                  background: workerPickerOpen ? "var(--hub-accent-soft)" : "var(--hub-surface)",
                  color: "var(--hub-text)",
                }}
              >
                <span className="relative shrink-0">
                  <AgentBrandIcon id={activeWorker.id} size={19} />
                  <span
                    className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-1 ring-[var(--hub-surface)]"
                    style={{ background: workerOnline ? "var(--hub-emerald)" : "var(--hub-warn)" }}
                  />
                </span>
                <span className="truncate">
                  {activeWorker.name}
                  <span className="hidden font-normal sm:inline" style={{ color: "var(--hub-text-secondary)" }}>
                    {" · "}
                    {workerOnline ? workerModelLabel : "已断电"}
                  </span>
                </span>
                <ChevronDown size={12} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
              </button>

              <ModelPickerPopover
                open={workerPickerOpen}
                onClose={() => setWorkerPickerOpen(false)}
                agents={domesticWorkers}
                activeAgentId={activeWorker.id}
                onSwitchAgent={(nextId) => {
                  if (nextId === "doubao" || nextId === "workbuddy") {
                    onChangePrimaryWorker(nextId);
                  }
                }}
                modelsByAgent={modelsByAgent}
                onLoadModels={onLoadModels}
                onPickModel={(id, m, ef) => onChangeModel(id, m, ef)}
                onToggleFavorite={onToggleFavorite}
                headerNote="切换本任务的主力干将（豆包 / WorkBuddy），或直接指定模型与推理深度"
                align="right"
                placement="below"
              />
            </div>
          )}

          {/* Power Popover trigger */}
          <button
            type="button"
            data-hub-power-trigger="true"
            onClick={onTogglePower}
            className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-all hover:bg-[var(--hub-surface-hover)]"
            style={{
              borderColor: powerOpen ? "var(--hub-emerald)" : "var(--hub-border)",
              background: powerOpen ? "var(--hub-emerald-soft)" : "var(--hub-surface)",
              color: onlineAgents.length > 0 ? "var(--hub-text)" : "var(--hub-warn)",
            }}
          >
            <Zap size={12} style={{ color: onlineAgents.length > 0 ? "var(--hub-emerald)" : "var(--hub-warn)" }} />
            <span>电源</span>
            <span
              className="rounded-full px-1.5 py-0.2 text-[10px] tabular-nums"
              style={{
                background: onlineAgents.length > 0 ? "var(--hub-emerald-soft)" : "var(--hub-warn-soft)",
                color: onlineAgents.length > 0 ? "var(--hub-emerald)" : "var(--hub-warn)",
              }}
            >
              {onlineAgents.length}
            </span>
          </button>

          {/* Right workbench toggle */}
          <button
            type="button"
            onClick={onToggleRight}
            title={rightOpen ? "收起右侧工作台" : "展开右侧工作台"}
            className="rounded-lg p-1.5 transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: rightOpen ? "var(--hub-accent)" : "var(--hub-text-secondary)" }}
          >
            {rightOpen ? <PanelRightClose size={17} /> : <PanelRight size={17} />}
          </button>
        </div>
      </header>
    </div>
  );
}
