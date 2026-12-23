import { useState } from "react";
import {
  Check,
  FolderOpen,
  GitBranch,
  Menu,
  Mic,
  PanelRight,
  PanelRightClose,
  Square,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConfig,
  AgentId,
  Conversation,
  ModeratorConfig,
  ModeratorStatus,
} from "../../../server/types";
import { AgentBrandIcon } from "./PowerPopover";

export function TopBar({
  conversation,
  agents,
  moderatorStatus,
  powerOpen,
  rightOpen,
  onOpenMobileSidebar,
  onTogglePower,
  onToggleRight,
  onRename,
  onChangeWorkDir,
  onBranch,
  onStartModerator,
  onStopModerator,
}: {
  conversation: Conversation | null;
  agents: AgentConfig[];
  moderatorStatus: ModeratorStatus;
  powerOpen: boolean;
  rightOpen: boolean;
  onOpenMobileSidebar: () => void;
  onTogglePower: () => void;
  onToggleRight: () => void;
  onRename: (title: string) => void;
  onChangeWorkDir: (workDir: string) => void;
  onBranch: () => void;
  onStartModerator: (config: ModeratorConfig, topic?: string) => void;
  onStopModerator: () => void;
}) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState("");
  const [modPanelOpen, setModPanelOpen] = useState(false);

  const onlineAgents = agents.filter((a) => !a.locked && a.power === "on");
  const [facilitator, setFacilitator] = useState<AgentId>("doubao");
  const [maxRounds, setMaxRounds] = useState(5);
  const [allowWrite, setAllowWrite] = useState(false);
  const [goal, setGoal] = useState("");
  const [seedTopic, setSeedTopic] = useState("");

  const effectiveFacilitator = onlineAgents.some((a) => a.id === facilitator)
    ? facilitator
    : onlineAgents[0]?.id ?? "doubao";

  const handleStartMod = () => {
    if (onlineAgents.length === 0) return;
    onStartModerator(
      {
        enabled: true,
        facilitator: effectiveFacilitator,
        participants: onlineAgents.map((a) => a.id),
        maxRounds,
        allowWrite,
        goal: goal.trim() || undefined,
      },
      seedTopic.trim() || undefined
    );
    setSeedTopic("");
    setModPanelOpen(false);
  };

  return (
    <div className="relative z-20 shrink-0">
      <header
        className="flex h-13 items-center justify-between gap-2 border-b px-3 backdrop-blur-md md:px-4"
        style={{ borderColor: "var(--hub-border-subtle)", background: "color-mix(in srgb, var(--hub-surface) 88%, transparent)" }}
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
                    setDirDraft(conversation.workDir);
                    setEditingDir(true);
                  }}
                  title="点击切换工作目录"
                  className="hidden max-w-[220px] items-center gap-1 truncate rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)] lg:inline-flex"
                  style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)", background: "var(--hub-surface-soft)" }}
                >
                  <FolderOpen size={11} className="shrink-0" />
                  <span className="truncate">{conversation.workDir}</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Right controls: Moderator + Branch + Online avatars + Power trigger + Right panel toggle */}
        <div className="flex shrink-0 items-center gap-1.5">
          {moderatorStatus.running ? (
            <button
              type="button"
              onClick={onStopModerator}
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-90"
              style={{ background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
            >
              <Square size={11} fill="currentColor" />
              <span className="hidden sm:inline">
                主理人 {moderatorStatus.round}/{moderatorStatus.maxRounds} · 停止
              </span>
              <span className="sm:hidden">停止</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setModPanelOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={{
                borderColor: modPanelOpen ? "var(--hub-accent)" : "var(--hub-border)",
                color: modPanelOpen ? "var(--hub-accent)" : "var(--hub-text-secondary)",
                background: modPanelOpen ? "var(--hub-accent-soft)" : "var(--hub-surface)",
              }}
              title="开启主理人模式：AI 自主多轮讨论并支持随时插话"
            >
              <Mic size={12} />
              <span className="hidden sm:inline">主理人</span>
            </button>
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

          {/* Overlapping online AI avatars */}
          {onlineAgents.length > 0 && (
            <div className="hidden -space-x-1.5 sm:flex">
              {onlineAgents.map((a) => (
                <span key={a.id} className="rounded-full ring-2 ring-[var(--hub-surface)]">
                  <AgentBrandIcon id={a.id} size={22} />
                </span>
              ))}
            </div>
          )}

          {/* Power Popover trigger */}
          <button
            type="button"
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

      {/* Lightweight inline Moderator Mode config bar */}
      {modPanelOpen && !moderatorStatus.running && (
        <div
          className="border-b px-4 py-3 text-xs"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-3">
            <span className="font-semibold" style={{ color: "var(--hub-accent)" }}>
              🎙 主理人自主讨论
            </span>
            <label className="flex items-center gap-1.5">
              <span style={{ color: "var(--hub-text-secondary)" }}>主理人</span>
              <select
                value={effectiveFacilitator}
                onChange={(e) => setFacilitator(e.target.value as AgentId)}
                className="rounded-lg border px-2 py-1 outline-none"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
              >
                {onlineAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <span style={{ color: "var(--hub-text-secondary)" }}>轮数上限</span>
              <input
                type="number"
                min={1}
                max={12}
                value={maxRounds}
                onChange={(e) => setMaxRounds(Math.max(1, Math.min(12, Number(e.target.value) || 5)))}
                className="w-14 rounded-lg border px-2 py-1 outline-none"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
              />
            </label>
            <label className="flex cursor-pointer items-center gap-1.5" style={{ color: "var(--hub-text-secondary)" }}>
              <input
                type="checkbox"
                checked={allowWrite}
                onChange={(e) => setAllowWrite(e.target.checked)}
              />
              允许讨论中写文件（默认纯 Chat）
            </label>
          </div>
          <div className="mx-auto mt-2 flex max-w-4xl flex-wrap items-center gap-2">
            <input
              value={seedTopic}
              onChange={(e) => setSeedTopic(e.target.value)}
              placeholder="输入讨论话题（留空则直接围绕当前聊天最新内容继续讨论）"
              className="min-w-[200px] flex-1 rounded-xl border px-3 py-1.5 outline-none"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            />
            <input
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder="讨论目标（可选）"
              className="w-48 rounded-xl border px-3 py-1.5 outline-none"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
            />
            <button
              type="button"
              disabled={onlineAgents.length === 0}
              onClick={handleStartMod}
              className="rounded-xl px-3.5 py-1.5 font-medium text-white disabled:opacity-40"
              style={{ background: "var(--hub-accent)" }}
            >
              开始自主讨论
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
