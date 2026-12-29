import { useState } from "react";
import {
  Check,
  ChevronDown,
  FolderOpen,
  GitBranch,
  Menu,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelRightClose,
  Sparkles,
  Square,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConfig,
  AgentId,
  Conversation,
  ModelListResult,
  ModeratorStatus,
} from "../../../server/types";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { AgentBrandIcon, CaptainAvatar } from "./PowerPopover";

export function TopBar({
  conversation,
  agents,
  modelsByAgent,
  captainId,
  captainModel,
  captainEffort,
  moderatorStatus,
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
  onBranch,
  onChangeCaptain,
  onLoadModels,
  onToggleFavorite,
  onStopModerator,
  onToggleHeartbeat,
  onRunHeartbeat,
}: {
  conversation: Conversation | null;
  agents: AgentConfig[];
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  captainId: AgentId;
  captainModel: string;
  captainEffort: string;
  moderatorStatus: ModeratorStatus;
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
  onBranch: () => void;
  onChangeCaptain: (agentId: AgentId, model?: string, effort?: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  onToggleFavorite: (id: AgentId, modelId: string) => void;
  onStopModerator: () => void;
  onToggleHeartbeat: (enabled: boolean) => void;
  onRunHeartbeat: () => void;
}) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState("");
  const [captainPickerOpen, setCaptainPickerOpen] = useState(false);

  const onlineAgents = agents.filter((a) => !a.locked && a.power === "on");
  const captainAgent = agents.find((a) => a.id === captainId) ?? onlineAgents[0] ?? agents[0];
  const captainModelLabel = captainModel || captainAgent?.model || "默认";

  return (
    <div className="relative z-20 shrink-0">
      <header
        className="flex h-13 items-center justify-between gap-2 border-b px-3 backdrop-blur-md md:px-4"
        style={{
          borderColor: "var(--hub-border-subtle)",
          background: "color-mix(in srgb, var(--hub-surface) 88%, transparent)",
        }}
      >
        {/* Left: mobile menu + title + workdir */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onOpenMobileSidebar}
            className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)] md:hidden"
            style={{ color: "var(--hub-text-secondary)" }}
            aria-label="打开话题列表"
          >
            <Menu size={18} />
          </button>

          <button
            type="button"
            onClick={onToggleLeft}
            title={leftOpen ? "收起左侧话题栏" : "展开左侧话题栏"}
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
                    className="w-40 rounded-lg border px-2 py-1 text-sm font-semibold outline-none"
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
                    if (conversation.isHall) return;
                    setTitleDraft(conversation.title);
                    setEditingTitle(true);
                  }}
                  title={conversation.isHall ? "日常协作大厅" : "点击修改话题标题"}
                  className="truncate text-[14px] font-semibold tracking-tight hover:opacity-80"
                >
                  {conversation.title}
                </button>
              )}

              {/* Work directory chip (desktop) */}
              {editingDir ? (
                <form
                  className="hidden items-center gap-1 lg:flex"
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
                  title="点击选择本地工作目录（右键手动输入路径）"
                  className="hidden max-w-[200px] items-center gap-1 truncate rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)] lg:inline-flex"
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

        {/* Right controls: Captain AI+Model Picker + Stop Discussion + Branch + Online avatars + Power + Right Drawer */}
        <div className="flex shrink-0 items-center gap-1.5">
          {moderatorStatus.running && (
            <button
              type="button"
              onClick={onStopModerator}
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-90"
              style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
            >
              <Square size={10} fill="currentColor" />
              <span>停止讨论</span>
            </button>
          )}

          {/* Sleek Captain Seat Picker (AI + independent Model & Effort!) */}
          {captainAgent && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setCaptainPickerOpen((v) => !v)}
                title="点击切换主理人 AI 与独立模型（与群聊成员模型互不冲突）"
                className="inline-flex max-w-[225px] items-center gap-1.5 rounded-full border py-0.5 pr-2.5 pl-1 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={{
                  borderColor: captainPickerOpen ? "#D97706" : "var(--hub-border)",
                  background: captainPickerOpen ? "rgba(245, 158, 11, 0.12)" : "var(--hub-surface)",
                  color: "var(--hub-text)",
                }}
              >
                <CaptainAvatar size={20} />
                <span className="hidden truncate sm:inline">
                  主理人：{captainAgent.name} · {captainModelLabel}
                </span>
                <span className="truncate sm:hidden">{captainAgent.name}</span>
                <ChevronDown size={11} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
              </button>

              <ModelPickerPopover
                open={captainPickerOpen}
                onClose={() => setCaptainPickerOpen(false)}
                agents={agents}
                activeAgentId={captainAgent.id}
                onSwitchAgent={(nextId) => {
                  onChangeCaptain(nextId, "", "");
                }}
                modelsByAgent={modelsByAgent}
                onLoadModels={onLoadModels}
                onPickModel={(id, m, ef) => {
                  onChangeCaptain(id, m, ef ?? "");
                }}
                onToggleFavorite={onToggleFavorite}
                selectedModelOverride={captainModel}
                selectedEffortOverride={captainEffort}
                defaultOptionLabel={`跟随 ${captainAgent.name} 成员当前模型`}
                headerNote="👑 主理人独立席位：可选任意在线 AI 及专属强模型，不影响同名成员正常群聊干活"
                align="right"
                placement="below"
              />
            </div>
          )}

          {conversation && (
            <div className="hidden items-center gap-1 xl:flex">
              <button
                type="button"
                onClick={() => onToggleHeartbeat(!conversation.heartbeatEnabled)}
                title="Muse 自觉跟进（默认开启）：话题静默 3 分钟后主理人自动轻声巡检，仅限活跃 1 小时内的会话且仅调用国内豆包/WorkBuddy；不想被打扰点此关闭"
                className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors"
                style={
                  conversation.heartbeatEnabled
                    ? { borderColor: "var(--hub-warn)", background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }
                    : { borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }
                }
              >
                <Sparkles size={11} />
                <span>{conversation.heartbeatEnabled ? "主动跟进: 自动" : "主动跟进: 已关"}</span>
              </button>
              <button
                type="button"
                onClick={onRunHeartbeat}
                title="立刻让主理人巡检一次本话题，看看有没有值得主动提醒你的事"
                className="rounded-full border px-2 py-1 text-[11px] hover:bg-[var(--hub-surface-hover)]"
                style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
              >
                巡检
              </button>
            </div>
          )}

          {conversation && !conversation.isHall && (
            <button
              type="button"
              onClick={onBranch}
              title="基于当前话题记忆开新枝"
              className="hidden items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors hover:bg-[var(--hub-surface-hover)] xl:inline-flex"
              style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
            >
              <GitBranch size={12} />
              开新枝
            </button>
          )}

          {/* Online AI avatars (clean side-by-side spacing, no overlapping crush) */}
          {onlineAgents.length > 0 && (
            <div className="hidden items-center gap-1 sm:flex">
              {onlineAgents.map((a) => (
                <span key={a.id} className="inline-flex shrink-0 rounded-full ring-1 ring-[var(--hub-border)]" title={a.name}>
                  <AgentBrandIcon id={a.id} size={22} />
                </span>
              ))}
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
            <span>电源 · {onlineAgents.length}</span>
          </button>

          {/* Right workspace toggle */}
          <button
            type="button"
            onClick={onToggleRight}
            title={rightOpen ? "收回右侧资料栏" : "展开右侧资料栏"}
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
