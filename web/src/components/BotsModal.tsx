import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Clock,
  FolderOpen,
  Inbox,
  Play,
  Plus,
  Save,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentCapability,
  BotSuggestion,
  BotTriggerEvent,
  Conversation,
  DomesticAgentId,
  Project,
  StandingBotDetail,
} from "../../../server/types";
import { api, type BotTemplate } from "../api/client";
import { BotSuggestionsPanel } from "./BotSuggestionsPanel";

const SCHEDULE_OPTIONS = [
  { value: 0, label: "仅手动触发" },
  { value: 30, label: "每 30 分钟自动巡检" },
  { value: 60, label: "每 1 小时自动巡检" },
  { value: 180, label: "每 3 小时自动巡检" },
  { value: 1440, label: "每天自动巡检" },
];

export function BotsModal({
  open,
  onClose,
  conversations,
  projects,
  defaultWorkDir,
  activeConversationId,
  directLoopback,
  botSuggestions = [],
  suggestionBusyId,
  onAcceptSuggestion,
  onDismissSuggestion,
  onDeleteSuggestion,
  onToast,
  onBotsCountChange,
}: {
  open: boolean;
  onClose: () => void;
  conversations: Conversation[];
  projects: Project[];
  defaultWorkDir: string;
  activeConversationId: string;
  directLoopback: boolean;
  botSuggestions?: BotSuggestion[];
  suggestionBusyId?: string | null;
  onAcceptSuggestion?: (s: BotSuggestion) => void | Promise<void>;
  onDismissSuggestion?: (s: BotSuggestion) => void | Promise<void>;
  onDeleteSuggestion?: (id: string) => void | Promise<void>;
  onToast: (msg: string) => void;
  onBotsCountChange?: (count: number) => void;
}) {
  const [bots, setBots] = useState<StandingBotDetail[]>([]);
  const [templates, setTemplates] = useState<BotTemplate[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [tidying, setTidying] = useState(false);
  const [modalView, setModalView] = useState<"bots" | "inbox">("bots");
  const [docTab, setDocTab] = useState<"soul" | "memory" | "project">("soul");
  const [projectMem, setProjectMem] = useState("");
  const [projectMemDirty, setProjectMemDirty] = useState(false);
  const [triggerEvents, setTriggerEvents] = useState<BotTriggerEvent[]>([]);

  // Draft fields for selected bot
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("🤖");
  const [description, setDescription] = useState("");
  const [agentId, setAgentId] = useState<DomesticAgentId>("doubao");
  const [capability, setCapability] = useState<AgentCapability>("chat_only");
  const [conversationId, setConversationId] = useState("hall");
  const [workDir, setWorkDir] = useState(defaultWorkDir);
  const [scheduleMinutes, setScheduleMinutes] = useState(60);
  const [enabled, setEnabled] = useState(true);
  const [soul, setSoul] = useState("");
  const [memory, setMemory] = useState("");

  const syncDraftFromBot = (b: StandingBotDetail) => {
    setName(b.name);
    setEmoji(b.emoji);
    setDescription(b.description);
    setAgentId(b.agentId);
    setCapability(b.capability);
    setConversationId(b.conversationId);
    setWorkDir(b.workDir);
    setScheduleMinutes(b.scheduleMinutes);
    setTriggerEvents(b.triggerEvents ?? []);
    setEnabled(b.enabled);
    setSoul(b.soul);
    setMemory(b.memory);
    setProjectMemDirty(false);
  };

  // Safely reload shared PROJECT_MEMORY.md whenever workDir changes (never overwrite new folder with old folder's memory!)
  useEffect(() => {
    if (!open || !workDir.trim()) return;
    let cancelled = false;
    setProjectMemDirty(false);
    void api
      .getProjectMemory(workDir.trim())
      .then((r) => {
        if (!cancelled) setProjectMem(r.content);
      })
      .catch(() => {
        if (!cancelled) setProjectMem("");
      });
    return () => {
      cancelled = true;
    };
  }, [open, workDir, selectedId]);

  const loadAll = async (keepId?: string | null) => {
    setLoading(true);
    try {
      const res = await api.listBots();
      setBots(res.bots);
      setTemplates(res.templates);
      onBotsCountChange?.(res.bots.filter((b) => b.enabled).length);
      const target =
        (keepId ? res.bots.find((b) => b.id === keepId) : undefined) ??
        (selectedId ? res.bots.find((b) => b.id === selectedId) : undefined) ??
        res.bots[0] ??
        null;
      if (target) {
        setSelectedId(target.id);
        syncDraftFromBot(target);
      } else {
        setSelectedId(null);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "加载常驻 Bot 失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const activeConv = conversations.find((c) => c.id === activeConversationId);
  const baseDir = activeConv?.workDir || projects[0]?.workDir || defaultWorkDir;

  const handleCreateFromTemplate = async (tpl?: BotTemplate) => {
    try {
      const res = await api.createBot({
        name: tpl?.name ?? "自定义巡检 Bot",
        emoji: tpl?.emoji ?? "🤖",
        description: tpl?.description ?? "按 SOUL.md 设定持续关注项目并汇报",
        agentId: "doubao",
        capability: tpl?.capability ?? "chat_only",
        conversationId: activeConversationId || "hall",
        workDir: baseDir,
        scheduleMinutes: tpl?.scheduleMinutes ?? 60,
        triggerEvents: tpl?.triggerEvents ?? [],
        enabled: true,
        soul: tpl?.soul,
      });
      onToast(`已创建常驻 Bot「${res.bot.emoji} ${res.bot.name}」`);
      await loadAll(res.bot.id);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "创建 Bot 失败");
    }
  };

  const handleSave = async () => {
    if (!selectedId || saving) return;
    setSaving(true);
    try {
      const res = await api.updateBot(selectedId, {
        name,
        emoji,
        description,
        agentId,
        capability,
        conversationId,
        workDir,
        scheduleMinutes,
        triggerEvents,
        enabled,
        soul,
        memory,
      });
      if (projectMemDirty) {
        await api.saveProjectMemory(workDir, projectMem);
        setProjectMemDirty(false);
      }
      syncDraftFromBot(res.bot);
      await loadAll(res.bot.id);
      onToast(`已保存 Bot「${res.bot.name}」（SOUL / MEMORY / 项目共享记忆已同步）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存 Bot 失败");
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async (id: string) => {
    if (runningId) return;
    setRunningId(id);
    try {
      const res = await api.runBot(id);
      onToast(res.posted ? `Bot 已完成并汇报到群聊` : res.summary);
      await loadAll(id);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "执行 Bot 失败");
    } finally {
      setRunningId(null);
    }
  };

  const handleTidyMemory = async () => {
    if (!selectedId || tidying) return;
    const targetId = selectedId;
    setTidying(true);
    try {
      const res = await api.tidyBotMemory(targetId);
      if (res.ok && res.appliedOps > 0) {
        setBots((prev) => prev.map((b) => (b.id === targetId ? { ...b, memory: res.memory } : b)));
        if (selectedIdRef.current === targetId) {
          setMemory(res.memory);
        }
        onToast(
          `🧹 MEMORY.md 已智能整理：${res.beforeCount} → ${res.afterCount} 条（执行 ${res.appliedOps} 次合并/去重，已严格保护 ${res.protectedCount} 条群主规则）`
        );
      } else {
        onToast(res.skippedReason || "当前记忆很干净，无需整理");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "整理 MEMORY.md 失败");
    } finally {
      setTidying(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteBot(id);
      onToast("已删除该常驻 Bot");
      setSelectedId(null);
      await loadAll(null);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "删除 Bot 失败");
    }
  };

  const handlePickFolder = async () => {
    try {
      const r = await api.pickFolder(workDir);
      if (r.path) setWorkDir(r.path);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "打开文件夹选择器失败");
    }
  };

  const selectedBot = bots.find((b) => b.id === selectedId) ?? null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px]">
      <div
        className="flex h-[84vh] w-full max-w-[920px] flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{ background: "var(--hub-surface)", borderColor: "var(--hub-border)" }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: "var(--hub-border-subtle)" }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-xl"
              style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
            >
              <Bot size={18} />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold">常驻自动化 Bots（SOUL.md + MEMORY.md）</h2>
              <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                每个 Bot 拥有独立灵魂设定、长期记忆与定时计划，仅调用已通电的国内干将（绝不后台唤醒国外 AI）
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-xl p-0.5 text-xs" style={{ background: "var(--hub-surface-soft)" }}>
              <button
                type="button"
                onClick={() => setModalView("bots")}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium"
                style={
                  modalView === "bots"
                    ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.08)" }
                    : { color: "var(--hub-text-muted)" }
                }
              >
                <Bot size={12} />
                Bot 管理
              </button>
              <button
                type="button"
                onClick={() => setModalView("inbox")}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium"
                style={
                  modalView === "inbox"
                    ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.08)" }
                    : { color: "var(--hub-text-muted)" }
                }
              >
                <Inbox size={12} />
                建议箱
                {botSuggestions.filter((s) => s.status === "open").length > 0 && (
                  <span
                    className="rounded-full px-1.5 text-[10px] font-semibold text-white"
                    style={{ background: "var(--hub-accent)" }}
                  >
                    {botSuggestions.filter((s) => s.status === "open").length}
                  </span>
                )}
              </button>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-text-muted)" }}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {modalView === "inbox" ? (
          <div className="min-h-0 flex-1 overflow-hidden p-5">
            <BotSuggestionsPanel
              suggestions={botSuggestions}
              busyId={suggestionBusyId}
              onAccept={async (s) => {
                try {
                  await onAcceptSuggestion?.(s);
                  onClose();
                } catch {
                  // Keep modal open so user sees the error banner
                }
              }}
              onDismiss={(s) => onDismissSuggestion?.(s)}
              onDelete={(id) => onDeleteSuggestion?.(id)}
            />
          </div>
        ) : (
        /* Body */
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Left rail: Bot list + Templates */}
          <div
            className="flex max-h-[34vh] w-full shrink-0 flex-col border-b p-3 md:max-h-none md:w-[260px] md:border-r md:border-b-0"
            style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-sidebar)" }}
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                我的常驻 Bot（{bots.length}）
              </span>
              {directLoopback && (
                <button
                  type="button"
                  onClick={() => void handleCreateFromTemplate()}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-white"
                  style={{ background: "var(--hub-accent)" }}
                >
                  <Plus size={12} />
                  新建
                </button>
              )}
            </div>

            <div className="flex-1 space-y-1 overflow-y-auto">
              {loading && bots.length === 0 ? (
                <div className="py-6 text-center text-xs" style={{ color: "var(--hub-text-muted)" }}>
                  加载中…
                </div>
              ) : bots.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed p-3 text-[11px] leading-relaxed"
                  style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}
                >
                  还没有常驻 Bot。从下方一键选个模板开始，它会定时巡检并沉淀长期记忆！
                </div>
              ) : (
                bots.map((b) => {
                  const active = b.id === selectedId;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => {
                        setSelectedId(b.id);
                        syncDraftFromBot(b);
                      }}
                      className="flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors"
                      style={{
                        background: active ? "var(--hub-accent-soft)" : "transparent",
                        boxShadow: active ? "inset 2px 0 0 var(--hub-accent)" : undefined,
                      }}
                    >
                      <span className="mt-0.5 text-base">{b.emoji}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="truncate text-[12.5px] font-medium">{b.name}</span>
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ background: b.enabled ? "#10B981" : "#9CA3AF" }}
                          />
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px]" style={{ color: "var(--hub-text-muted)" }}>
                          <Clock size={10} />
                          <span>{b.scheduleMinutes > 0 ? `每 ${b.scheduleMinutes}m` : "手动"}</span>
                          <span>·</span>
                          <span>{b.agentId === "workbuddy" ? "WorkBuddy" : b.agentId === "trae" ? "TRAE" : "豆包"}</span>
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Templates */}
            {directLoopback && templates.length > 0 && (
              <div className="mt-3 border-t pt-2.5" style={{ borderColor: "var(--hub-border-subtle)" }}>
                <div className="mb-1.5 flex items-center gap-1 text-[10.5px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                  <Sparkles size={11} style={{ color: "var(--hub-accent)" }} />
                  一键模板创建
                </div>
                <div className="space-y-1">
                  {templates.map((tpl) => (
                    <button
                      key={tpl.key}
                      type="button"
                      onClick={() => void handleCreateFromTemplate(tpl)}
                      className="flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
                    >
                      <span>{tpl.emoji}</span>
                      <span className="truncate font-medium">{tpl.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Right pane: Selected Bot Editor */}
          <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-5">
            {!selectedBot ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs" style={{ color: "var(--hub-text-muted)" }}>
                <Bot size={28} />
                <p>从左侧选择一个常驻 Bot，或点击模板一键新建</p>
              </div>
            ) : (
              <div className="space-y-4">
                {/* Action bar */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <input
                      value={emoji}
                      onChange={(e) => setEmoji(e.target.value)}
                      className="w-10 rounded-xl border py-1 text-center text-lg outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    />
                    <input
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="rounded-xl border px-3 py-1.5 text-sm font-semibold outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    />
                    <label className="ml-1 inline-flex cursor-pointer items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => setEnabled(e.target.checked)}
                      />
                      <span>启用定时</span>
                    </label>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={runningId === selectedBot.id}
                      onClick={() => void handleRunNow(selectedBot.id)}
                      className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                      style={{ background: "var(--hub-emerald)" }}
                    >
                      <Play size={12} fill="currentColor" />
                      {runningId === selectedBot.id ? "执行中…" : "立即执行"}
                    </button>
                    {directLoopback && (
                      <>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleSave()}
                          className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                          style={{ background: "var(--hub-accent)" }}
                        >
                          <Save size={12} />
                          {saving ? "保存中…" : "保存"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete(selectedBot.id)}
                          className="rounded-xl p-1.5 hover:bg-[var(--hub-danger-soft)]"
                          style={{ color: "var(--hub-danger)" }}
                          title="删除 Bot"
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Config grid */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span style={{ color: "var(--hub-text-muted)" }}>执行干将（仅国内已通电 AI）</span>
                    <select
                      value={agentId}
                      onChange={(e) => setAgentId(e.target.value as DomesticAgentId)}
                      className="w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <option value="doubao">豆包</option>
                      <option value="workbuddy">WorkBuddy</option>
                      <option value="trae">TRAE（备用）</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span style={{ color: "var(--hub-text-muted)" }}>权限模式</span>
                    <select
                      value={capability}
                      onChange={(e) => setCapability(e.target.value as AgentCapability)}
                      className="w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <option value="chat_only">只读巡检（纯 Chat，推荐）</option>
                      <option value="work_chat">允许动手改文件（Work+Chat）</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span style={{ color: "var(--hub-text-muted)" }}>定时计划</span>
                    <select
                      value={scheduleMinutes}
                      onChange={(e) => setScheduleMinutes(Number(e.target.value))}
                      className="w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      {SCHEDULE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span style={{ color: "var(--hub-text-muted)" }}>汇报目标话题</span>
                    <select
                      value={conversationId}
                      onChange={(e) => setConversationId(e.target.value)}
                      className="w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      {conversations.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.title}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {/* Project folder */}
                <div className="space-y-1 text-xs">
                  <span style={{ color: "var(--hub-text-muted)" }}>绑定项目文件夹</span>
                  <div className="flex gap-2">
                    <input
                      value={workDir}
                      onChange={(e) => setWorkDir(e.target.value)}
                      className="min-w-0 flex-1 rounded-xl border px-2.5 py-1.5 font-mono text-[11px] outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    />
                    {directLoopback && (
                      <button
                        type="button"
                        onClick={() => void handlePickFolder()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)" }}
                      >
                        <FolderOpen size={13} style={{ color: "var(--hub-accent)" }} />
                        选择文件夹
                      </button>
                    )}
                  </div>
                </div>

                {/* Event triggers */}
                <div className="space-y-1.5 text-xs">
                  <span style={{ color: "var(--hub-text-muted)" }}>事件自动触发（免等定时器）</span>
                  <div className="flex flex-wrap gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={triggerEvents.includes("worktree_ready")}
                        onChange={(e) =>
                          setTriggerEvents((prev) =>
                            e.target.checked
                              ? Array.from(new Set([...prev, "worktree_ready"]))
                              : prev.filter((x) => x !== "worktree_ready")
                          )
                        }
                      />
                      <span>🌿 干将拉起/更新 Git 沙箱时自动触发</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={triggerEvents.includes("orchestration_concluded")}
                        onChange={(e) =>
                          setTriggerEvents((prev) =>
                            e.target.checked
                              ? Array.from(new Set([...prev, "orchestration_concluded"]))
                              : prev.filter((x) => x !== "orchestration_concluded")
                          )
                        }
                      />
                      <span>🏁 主理人本轮协作收口时自动触发</span>
                    </label>
                  </div>
                </div>

                {/* Last run status */}
                {selectedBot.lastRunAt && (
                  <div
                    className="rounded-xl border px-3 py-2 text-[11px]"
                    style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
                  >
                    <span className="font-medium">上次执行：</span>
                    <span>{new Date(selectedBot.lastRunAt).toLocaleString()}</span>
                    <span className="mx-1.5">·</span>
                    <span>{selectedBot.lastRunSummary || selectedBot.lastRunStatus}</span>
                  </div>
                )}

                {/* SOUL.md & MEMORY.md tabs */}
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setDocTab("soul")}
                      className="rounded-lg px-2.5 py-1 text-xs font-medium"
                      style={
                        docTab === "soul"
                          ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                          : { color: "var(--hub-text-muted)" }
                      }
                    >
                      SOUL.md（灵魂与职责）
                    </button>
                    <button
                      type="button"
                      onClick={() => setDocTab("memory")}
                      className="rounded-lg px-2.5 py-1 text-xs font-medium"
                      style={
                        docTab === "memory"
                          ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                          : { color: "var(--hub-text-muted)" }
                      }
                    >
                      MEMORY.md（Bot 记忆）
                    </button>
                    <button
                      type="button"
                      onClick={() => setDocTab("project")}
                      className="rounded-lg px-2.5 py-1 text-xs font-medium"
                      style={
                        docTab === "project"
                          ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                          : { color: "var(--hub-text-muted)" }
                      }
                    >
                      项目共享记忆（全员共用）
                    </button>
                    {docTab === "memory" && directLoopback && (
                      <button
                        type="button"
                        disabled={tidying}
                        onClick={() => void handleTidyMemory()}
                        title="按 Orca 规则合并冗余记忆，严格保护群主规则且单次最多压缩 25%"
                        className="ml-auto inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
                        style={{ borderColor: "var(--hub-border)", color: "var(--hub-accent)" }}
                      >
                        <Sparkles size={11} />
                        {tidying ? "整理中…" : "一键整理记忆"}
                      </button>
                    )}
                  </div>
                  <textarea
                    rows={10}
                    value={docTab === "soul" ? soul : docTab === "memory" ? memory : projectMem}
                    onChange={(e) => {
                      if (docTab === "soul") setSoul(e.target.value);
                      else if (docTab === "memory") setMemory(e.target.value);
                      else {
                        setProjectMem(e.target.value);
                        setProjectMemDirty(true);
                      }
                    }}
                    placeholder={
                      docTab === "project"
                        ? "记录本项目的代码规范、架构约定与历史踩坑，所有 Bot 与主理人会自动共享读取…"
                        : undefined
                    }
                    className="w-full rounded-xl border p-3 font-mono text-xs leading-relaxed outline-none"
                    style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
