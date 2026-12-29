import { useEffect, useMemo, useState } from "react";
import {
  Bell,
  Brain,
  Check,
  Copy,
  FolderLock,
  Globe,
  Lock,
  Mic,
  Moon,
  Palette,
  Plus,
  Power,
  RefreshCw,
  Search,
  Shield,
  Smartphone,
  Star,
  Sun,
  Trash2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  EgressIpInfo,
  Memory,
  ModelListResult,
} from "../../../server/types";
import {
  api,
  copyText,
  type AutostartStatus,
  type BridgeInfo,
  type HubSettings,
  type LocalSkill,
  type NetworkInfo,
} from "../api/client";
import { AgentBrandIcon, CaptainAvatar } from "./PowerPopover";

export type SettingsSection = "agents" | "bridge" | "orchestration" | "mobile" | "memory" | "workspace" | "appearance";

const NAV_ITEMS: Array<{ id: SettingsSection; label: string; icon: typeof Zap }> = [
  { id: "agents", label: "AI 成员与模型库", icon: Zap },
  { id: "bridge", label: "国外 AI 扩展桥", icon: Globe },
  { id: "orchestration", label: "主理人与编排", icon: Mic },
  { id: "mobile", label: "手机 / Tailscale 联动", icon: Smartphone },
  { id: "memory", label: "记忆与技能库", icon: Brain },
  { id: "workspace", label: "工作区与安全红线", icon: FolderLock },
  { id: "appearance", label: "外观与交互偏好", icon: Palette },
];

export function SettingsModal({
  open,
  initialSection = "agents",
  onClose,
  settings,
  networkInfo,
  bridgeInfo,
  autostart,
  onToggleAutostart,
  agents,
  modelsByAgent,
  memories,
  skills,
  activeConversationId,
  egressIp,
  checkingIp,
  onCheckIp,
  onTogglePower,
  onChangeCapability,
  onChangeModel,
  onChangeRole,
  onToggleFavorite,
  onLoadModels,
  onAddMemory,
  onDeleteMemory,
  onRefreshSettings,
  onToast,
}: {
  open: boolean;
  initialSection?: SettingsSection;
  onClose: () => void;
  settings: HubSettings | null;
  networkInfo: NetworkInfo | null;
  bridgeInfo: BridgeInfo | null;
  autostart: AutostartStatus | null;
  onToggleAutostart: (enabled: boolean) => Promise<void>;
  agents: AgentConfig[];
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  memories: Memory[];
  skills: LocalSkill[];
  activeConversationId: string;
  egressIp: EgressIpInfo | null;
  checkingIp: boolean;
  onCheckIp: () => void;
  onTogglePower: (id: AgentId, power: AgentPowerState) => void;
  onChangeCapability: (id: AgentId, cap: AgentCapability) => void;
  onChangeModel: (id: AgentId, model: string, effort?: string) => void;
  onChangeRole: (id: AgentId, role: AgentRolePreset) => void;
  onToggleFavorite: (id: AgentId, modelId: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  onAddMemory: (scope: "global" | "conversation", content: string) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
  onRefreshSettings: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [section, setSection] = useState<SettingsSection>(initialSection);

  useEffect(() => {
    if (open) setSection(initialSection);
  }, [open, initialSection]);
  const [selectedAgentId, setSelectedAgentId] = useState<AgentId>("doubao");
  const [modelQuery, setModelQuery] = useState("");
  const [modelFilter, setModelFilter] = useState<"all" | "free" | "fav">("all");
  const [loadingModels, setLoadingModels] = useState(false);

  const [newPin, setNewPin] = useState("");
  const [workDirDraft, setWorkDirDraft] = useState(settings?.defaultWorkDir ?? "D:\\work\\openclaw-hub\\workspace");
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [newMemText, setNewMemText] = useState("");
  const [newMemScope, setNewMemScope] = useState<"global" | "conversation">("global");

  useEffect(() => {
    if (settings?.defaultWorkDir) setWorkDirDraft(settings.defaultWorkDir);
  }, [settings?.defaultWorkDir]);

  const activeAgent = agents.find((a) => a.id === selectedAgentId) ?? agents[0];
  const activeModels = activeAgent ? modelsByAgent[activeAgent.id]?.models ?? [] : [];
  const favSet = useMemo(() => new Set(activeAgent?.favoriteModels ?? []), [activeAgent?.favoriteModels]);

  const captainId = settings?.orchestration.defaultFacilitator ?? "doubao";
  const captainAgent = agents.find((a) => a.id === captainId) ?? agents[0];
  const captainModels = captainAgent ? modelsByAgent[captainAgent.id]?.models ?? [] : [];

  useEffect(() => {
    if (!open || section !== "agents" || !activeAgent || activeAgent.locked || activeAgent.power !== "on") return;
    if (activeModels.length === 0) {
      setLoadingModels(true);
      void onLoadModels(activeAgent.id).finally(() => setLoadingModels(false));
    }
  }, [open, section, activeAgent, activeModels.length, onLoadModels]);

  useEffect(() => {
    if (!open || section !== "orchestration" || !captainAgent || captainAgent.locked || captainAgent.power !== "on") return;
    if (captainModels.length === 0) {
      void onLoadModels(captainAgent.id);
    }
  }, [open, section, captainAgent, captainModels.length, onLoadModels]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return activeModels
      .filter((m) => {
        if (modelFilter === "free" && !m.free) return false;
        if (modelFilter === "fav" && !favSet.has(m.id)) return false;
        if (q && !m.id.toLowerCase().includes(q) && !m.label.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => Number(favSet.has(b.id)) - Number(favSet.has(a.id)));
  }, [activeModels, modelQuery, modelFilter, favSet]);

  if (!open || !settings) return null;

  const refreshModels = async () => {
    if (!activeAgent || activeAgent.locked || activeAgent.power !== "on") return;
    setLoadingModels(true);
    try {
      await onLoadModels(activeAgent.id, true);
    } finally {
      setLoadingModels(false);
    }
  };

  const patchOrch = async (patch: Partial<HubSettings["orchestration"]>) => {
    try {
      await api.patchSettings({ orchestration: patch });
      await onRefreshSettings();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存失败");
    }
  };

  const copyAddr = async (text: string) => {
    if (await copyText(text)) {
      setCopiedUrl(text);
      window.setTimeout(() => setCopiedUrl(null), 1500);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2 backdrop-blur-[3px] md:p-5"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[90vh] w-full max-w-[920px] flex-col overflow-hidden rounded-2xl md:h-[650px] md:flex-row"
        style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
      >
        {/* Left Navigation Rail (Notion / Cursor / Cherry Studio Pro Settings) */}
        <nav
          className="flex shrink-0 flex-col border-b md:w-[220px] md:border-r md:border-b-0"
          style={{ background: "var(--hub-sidebar)", borderColor: "var(--hub-border-subtle)" }}
        >
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-[15px] font-semibold tracking-tight">系统设置</span>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1 hover:bg-[var(--hub-surface-hover)] md:hidden"
            >
              <X size={16} />
            </button>
          </div>

          <div className="flex flex-wrap gap-1 px-2.5 pb-2.5 md:flex-1 md:flex-col md:flex-nowrap md:overflow-y-auto md:pb-3">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = section === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSection(id)}
                  className="flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-left text-[12px] font-medium transition-all md:gap-2.5 md:px-3 md:py-2 md:text-[13px]"
                  style={
                    active
                      ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                      : { color: "var(--hub-text-secondary)" }
                  }
                >
                  <Icon size={15} className="shrink-0" />
                  <span className="whitespace-nowrap">{label}</span>
                </button>
              );
            })}
          </div>

          <div
            className="hidden border-t px-4 py-3 text-[11px] md:block"
            style={{ borderColor: "var(--hub-border-subtle)", color: "var(--hub-text-muted)" }}
          >
            <div className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: "var(--hub-emerald)" }} />
              本地运行 · 防封号隔离已启用
            </div>
          </div>
        </nav>

        {/* Right Detail Panel */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Panel header */}
          <div
            className="flex shrink-0 items-center justify-between border-b px-6 py-4"
            style={{ borderColor: "var(--hub-border-subtle)" }}
          >
            <div>
              <h2 className="text-[16px] font-semibold">
                {NAV_ITEMS.find((n) => n.id === section)?.label}
              </h2>
              <p className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                {section === "agents" && "管理本机 CLI 电源总闸、默认能力模式与自定义模型库"}
                {section === "bridge" && "复用开源浏览器扩展桥，把你本机已登录的 ChatGPT / Claude / Gemini / Grok 免费网页号接入群聊"}
                {section === "orchestration" && "配置 Grok 式主理人分工并发策略与成员角色"}
                {section === "mobile" && "手机与电脑经 Tailscale 加密直连，共享同一份会话与产物"}
                {section === "memory" && "集中管理长期记忆与本机安全技能目录"}
                {section === "workspace" && "控制工作目录白名单与物理隔离红线"}
                {section === "appearance" && "切换界面主题与发送快捷键习惯"}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {section === "agents" && (
                <button
                  type="button"
                  disabled={checkingIp}
                  onClick={onCheckIp}
                  className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium hover:bg-[var(--hub-surface-hover)]"
                  style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
                >
                  <Globe size={13} className={checkingIp ? "animate-spin" : ""} />
                  {checkingIp ? "查询中..." : egressIp ? egressIp.ip : "查出口 IP"}
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="hidden rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)] md:inline-flex"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-xs">
            {/* 1. AI Members & Custom Model Library */}
            {section === "agents" && activeAgent && (
              <div className="space-y-4">
                {/* Horizontal AI Selector Tabs */}
                <div className="flex flex-wrap gap-2">
                  {agents.map((a) => {
                    const active = a.id === activeAgent.id;
                    const isOn = !a.locked && a.power === "on";
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => {
                          setSelectedAgentId(a.id);
                          setModelQuery("");
                        }}
                        className="inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all"
                        style={
                          active
                            ? { borderColor: "var(--hub-accent)", background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-card)" }
                            : { borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }
                        }
                      >
                        <AgentBrandIcon id={a.id} size={18} />
                        <span>{a.name}</span>
                        {a.locked ? (
                          <span className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.2 text-[10px]" style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}>
                            <Lock size={9} /> 已锁定
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px]" style={{ color: isOn ? "var(--hub-emerald)" : "var(--hub-text-muted)" }}>
                            <span className="h-1.5 w-1.5 rounded-full bg-current" />
                            {isOn ? "在线" : "断电"}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Active AI Control Banner */}
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4"
                  style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                >
                  <div className="flex items-center gap-3">
                    <AgentBrandIcon id={activeAgent.id} size={36} />
                    <div>
                      <div className="flex items-center gap-2 text-sm font-semibold">
                        <span>{activeAgent.name} CLI</span>
                        <span className="rounded-md px-1.5 py-0.5 text-[10px] font-medium" style={{ background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}>
                          {activeAgent.group === "worker" ? "干将组" : "大脑组"}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        {activeAgent.locked
                          ? "已物理断电锁定 · 后端未挂载调用适配器 · 零探测零联网"
                          : `当前模型：${activeAgent.model || "默认"} · 推理强度：${activeAgent.effort || "默认"}`}
                      </div>
                    </div>
                  </div>

                  {!activeAgent.locked ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Power switch */}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={activeAgent.power === "on"}
                        onClick={() => onTogglePower(activeAgent.id, activeAgent.power === "on" ? "off" : "on")}
                        className="inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 font-medium"
                        style={{
                          borderColor: activeAgent.power === "on" ? "var(--hub-emerald)" : "var(--hub-border)",
                          background: activeAgent.power === "on" ? "var(--hub-emerald-soft)" : "var(--hub-surface)",
                          color: activeAgent.power === "on" ? "var(--hub-emerald)" : "var(--hub-text-secondary)",
                        }}
                      >
                        <span className="h-2 w-2 rounded-full bg-current" />
                        {activeAgent.power === "on" ? "已接入" : "已断电"}
                      </button>

                      {/* Capability segmented toggle (foreign brains strictly pinned to chat_only!) */}
                      {activeAgent.group === "brain" ? (
                        <span
                          className="inline-flex items-center rounded-xl border px-2.5 py-1 text-[11px] font-medium"
                          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-emerald)" }}
                          title="国外网页大脑固定为纯 Chat 模式，不接触本地文件"
                        >
                          纯 Chat（防封锁只读）
                        </span>
                      ) : (
                        <div className="inline-flex rounded-xl p-0.5" style={{ background: "var(--hub-surface)", border: "1px solid var(--hub-border)" }}>
                          {(["work_chat", "chat_only"] as const).map((cap) => (
                            <button
                              key={cap}
                              type="button"
                              onClick={() => onChangeCapability(activeAgent.id, cap)}
                              className="rounded-lg px-2.5 py-1 text-[11px] font-medium transition-all"
                              style={
                                activeAgent.capability === cap
                                  ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                                  : { color: "var(--hub-text-muted)" }
                              }
                            >
                              {cap === "work_chat" ? "Work+Chat" : "纯 Chat"}
                            </button>
                          ))}
                        </div>
                      )}

                      {activeAgent.power === "on" && (
                        <button
                          type="button"
                          onClick={() => void refreshModels()}
                          className="inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] hover:bg-[var(--hub-surface-hover)]"
                          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
                        >
                          <RefreshCw size={12} className={loadingModels ? "animate-spin" : ""} />
                          刷新模型
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium" style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}>
                      <Lock size={12} /> 防封号锁定中
                    </span>
                  )}
                </div>

                {/* Custom Model Library 2-Column Grid */}
                {!activeAgent.locked && activeAgent.power === "on" ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div
                        className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl border px-3 py-2"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                      >
                        <Search size={13} style={{ color: "var(--hub-text-muted)" }} />
                        <input
                          value={modelQuery}
                          onChange={(e) => setModelQuery(e.target.value)}
                          placeholder={`搜索 ${activeAgent.name} 模型 (${activeModels.length})...`}
                          className="w-full bg-transparent text-xs outline-none"
                        />
                      </div>
                      <div className="inline-flex rounded-xl p-1" style={{ background: "var(--hub-surface-soft)" }}>
                        {(
                          [
                            ["all", "全部"],
                            ["free", "仅免费"],
                            ["fav", "已收藏"],
                          ] as const
                        ).map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => setModelFilter(k)}
                            className="rounded-lg px-2.5 py-1 text-[11px] font-medium"
                            style={
                              modelFilter === k
                                ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }
                                : { color: "var(--hub-text-muted)" }
                            }
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {loadingModels && activeModels.length === 0 ? (
                      <div className="py-10 text-center" style={{ color: "var(--hub-text-muted)" }}>
                        正在从本地 {activeAgent.name} CLI 拉取真实模型列表…
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {filteredModels.map((m) => {
                          const selected = activeAgent.model === m.id;
                          const isFav = favSet.has(m.id);
                          return (
                            <div
                              key={m.id}
                              onClick={() => onChangeModel(activeAgent.id, m.id, activeAgent.effort)}
                              className="cursor-pointer rounded-2xl border p-3 transition-all hover:border-[var(--hub-accent)]"
                              style={{
                                borderColor: selected ? "var(--hub-accent)" : "var(--hub-border)",
                                background: selected ? "var(--hub-accent-soft)" : "var(--hub-surface)",
                              }}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate text-[13px] font-semibold">{m.label}</span>
                                    {selected && <Check size={14} style={{ color: "var(--hub-accent)" }} />}
                                  </div>
                                  <div className="mt-0.5 truncate font-mono text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                                    {m.id}
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                  {m.free && (
                                    <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}>
                                      免费
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onToggleFavorite(activeAgent.id, m.id);
                                    }}
                                    className="rounded-lg p-1 hover:bg-black/5"
                                    style={{ color: isFav ? "#F59E0B" : "var(--hub-text-muted)" }}
                                  >
                                    <Star size={13} fill={isFav ? "currentColor" : "none"} />
                                  </button>
                                </div>
                              </div>

                              {m.efforts && m.efforts.length > 0 && (
                                <div className="mt-2.5 flex flex-wrap items-center gap-1">
                                  <span className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                                    推理深度:
                                  </span>
                                  {m.efforts.map((ef) => {
                                    const efOn = selected && activeAgent.effort === ef;
                                    return (
                                      <button
                                        key={ef}
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onChangeModel(activeAgent.id, m.id, ef);
                                        }}
                                        className="rounded-md border px-1.5 py-0.5 text-[10px] font-medium"
                                        style={
                                          efOn
                                            ? { borderColor: "var(--hub-accent)", background: "var(--hub-surface)", color: "var(--hub-accent)" }
                                            : { borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }
                                        }
                                      >
                                        {ef}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : !activeAgent.locked ? (
                  <div className="rounded-2xl border border-dashed p-8 text-center" style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}>
                    {activeAgent.name} 当前处于断电状态（零探测、零联网）。点击上方「已断电」开关启动后即可管理其模型库。
                  </div>
                ) : null}

                {/* Safety callout */}
                <div
                  className="flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-[11px]"
                  style={{ borderColor: "var(--hub-warn-soft)", background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
                >
                  <Shield size={14} className="shrink-0" />
                  防封号保护：外网 AI（Claude / ChatGPT / Gemini）一期物理断电锁定，绝不在后台探测登录态或发起联网请求。
                </div>
              </div>
            )}

            {/* 1.5 Browser Extension Bridge for Foreign Free Web AIs */}
            {section === "bridge" && (
              <div className="space-y-4">
                <div className="rounded-2xl border p-4 space-y-3" style={{ borderColor: "var(--hub-border)" }}>
                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold">启用本机浏览器扩展桥（ChatGPT / Claude / Gemini / Grok）</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        改编自开源 RenZekta/AI-Bridge & TED-H-com/multi-ai-chat。复用你 Edge/Chrome 里已登录的免费网页标签页（不抓 Cookie、不抢焦点、仅纯 Chat）。每次重启后 4 个国外 AI 仍强制默认断电，查完出口 IP 再手动通电！
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(settings.browserBridgeEnabled)}
                      onChange={async () => {
                        const nextEnabled = !settings.browserBridgeEnabled;
                        await api.patchSettings({ browserBridgeEnabled: nextEnabled });
                        await onRefreshSettings();
                        onToast(nextEnabled ? "已解锁国外 AI 网页桥开关（开机仍默认断电）" : "已重新锁定并断电所有国外 AI");
                      }}
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between gap-3 border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div>
                      <div className="font-medium">🛡️ 出口 IP 防呆护栏（未核验或高危地区禁止国外 AI 通电）</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        借鉴开源 IP 纯净度检测（ipapi.is / ipwho.is）：每次点查 IP 时自动判定住宅家宽 vs 机房/代理及是否位于受限区；开启护栏后红灯状态自动拦截国外 AI 通电。
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(settings.requireSafeIpForForeign)}
                      onChange={async () => {
                        await api.patchSettings({ requireSafeIpForForeign: !settings.requireSafeIpForForeign });
                        await onRefreshSettings();
                      }}
                    />
                  </label>

                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5"
                    style={{ background: "var(--hub-surface-soft)" }}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 rounded-full"
                        style={{ background: bridgeInfo?.connected ? "var(--hub-emerald)" : "var(--hub-warn)" }}
                      />
                      <span className="font-semibold">
                        {bridgeInfo?.connected
                          ? `浏览器扩展已在线 (v${bridgeInfo.extensionVersion || "1.0"})`
                          : "尚未检测到浏览器扩展连接"}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(["chatgpt", "claude", "gemini", "grok"] as const).map((pid) => {
                        const ready = bridgeInfo?.openProviders.includes(pid);
                        return (
                          <span
                            key={pid}
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                            style={
                              ready
                                ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                                : { background: "var(--hub-surface)", color: "var(--hub-text-muted)" }
                            }
                          >
                            <AgentBrandIcon id={pid} size={13} />
                            {ready ? "已开" : "未开"}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 30-second Load Unpacked Guide + Copyable Path & Token */}
                <div className="rounded-2xl border p-4 space-y-3" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="text-sm font-semibold">30 秒安装步骤（Edge / Chrome 通用）</div>
                  <ol className="list-decimal space-y-2 pl-4 text-[12px] leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
                    <li>
                      在浏览器地址栏打开 <code className="rounded bg-[var(--hub-surface-soft)] px-1.5 py-0.5 font-mono">edge://extensions</code>（或 <code className="rounded bg-[var(--hub-surface-soft)] px-1.5 py-0.5 font-mono">chrome://extensions</code>），打开右上角/左侧「<strong>开发人员模式</strong>」。
                    </li>
                    <li>
                      点「<strong>加载解压缩的扩展</strong>」，选择下面这个本地目录：
                      <div className="mt-1.5 flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 font-mono text-[11px]" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                        <span className="truncate">{bridgeInfo?.extensionDir || "D:\\work\\openclaw-hub\\hub\\browser-bridge"}</span>
                        <button
                          type="button"
                          onClick={() => void copyAddr(bridgeInfo?.extensionDir || "D:\\work\\openclaw-hub\\hub\\browser-bridge")}
                          className="inline-flex shrink-0 items-center gap-1 font-sans font-medium"
                          style={{ color: "var(--hub-accent)" }}
                        >
                          {copiedUrl === (bridgeInfo?.extensionDir || "D:\\work\\openclaw-hub\\hub\\browser-bridge") ? <Check size={12} /> : <Copy size={12} />}
                          复制路径
                        </button>
                      </div>
                    </li>
                    <li>
                      点击浏览器右上角「AI 协作室 · 浏览器桥接」扩展图标，把下面这个<strong>本机桥接令牌</strong>粘贴进去点「保存并连接」，再保持已登录的 ChatGPT / Claude / Gemini / Grok 网页标签打开即可：
                      {bridgeInfo?.bridgeToken ? (
                        <div className="mt-1.5 flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 font-mono text-[11px]" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                          <span className="truncate">{bridgeInfo.bridgeToken}</span>
                          <button
                            type="button"
                            onClick={() => void copyAddr(bridgeInfo.bridgeToken!)}
                            className="inline-flex shrink-0 items-center gap-1 font-sans font-medium"
                            style={{ color: "var(--hub-accent)" }}
                          >
                            {copiedUrl === bridgeInfo.bridgeToken ? <Check size={12} /> : <Copy size={12} />}
                            复制令牌
                          </button>
                        </div>
                      ) : (
                        <div className="mt-1 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                          （安全限制：仅电脑本机访问 127.0.0.1 时显示桥接令牌）
                        </div>
                      )}
                    </li>
                  </ol>
                </div>

                <div
                  className="flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-[11px]"
                  style={{ borderColor: "var(--hub-warn-soft)", background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
                >
                  <Shield size={14} className="shrink-0" />
                  人机验证保护：如网页端触发 Cloudflare 验证或免费额度用满，扩展会立即暂停并提示你切回浏览器手动处理，绝不尝试绕过任何安全验证。
                </div>
              </div>
            )}

            {/* 2. Lead Orchestration Settings */}
            {section === "orchestration" && (
              <div className="space-y-4">
                <div className="rounded-2xl border p-4 space-y-3.5" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <CaptainAvatar size={32} backingAgentId={captainAgent?.id} />
                      <div>
                        <div className="font-semibold">主理人席位（Captain）· 智能意图路由</div>
                        <div className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                          主理人自动判断「干活分工」还是「多轮讨论」并自主收口，且与群聊成员席位完全独立（同名 AI 可同时担任主理人与普通成员）
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {agents
                        .filter((a) => !a.locked)
                        .map((a) => (
                          <button
                            key={a.id}
                            type="button"
                            onClick={() => void patchOrch({ defaultFacilitator: a.id, facilitatorModel: "", facilitatorEffort: "" })}
                            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 py-1.5 font-medium"
                            style={
                              settings.orchestration.defaultFacilitator === a.id
                                ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                                : { borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }
                            }
                          >
                            <AgentBrandIcon id={a.id} size={16} />
                            {a.name}
                          </button>
                        ))}
                    </div>
                  </div>

                  {/* Independent Captain Model Picker */}
                  {captainAgent && !captainAgent.locked && (
                    <div className="border-t pt-3 space-y-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="font-semibold">主理人专属模型（当前：{settings.orchestration.facilitatorModel || `跟随 ${captainAgent.name} 成员模型`}）</div>
                          <div className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                            比如让 {captainAgent.name} 用强模型做主理人调度验收，同时普通成员仍用免费快速模型并发干活
                          </div>
                        </div>
                        {captainAgent.power === "on" && (
                          <button
                            type="button"
                            onClick={() => void onLoadModels(captainAgent.id, true)}
                            className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] hover:bg-[var(--hub-surface-hover)]"
                            style={{ borderColor: "var(--hub-border)" }}
                          >
                            <RefreshCw size={11} /> 刷新
                          </button>
                        )}
                      </div>

                      {captainAgent.power !== "on" ? (
                        <div className="rounded-xl border border-dashed px-3 py-3 text-[11px]" style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}>
                          请先在「AI 成员与模型库」启动 {captainAgent.name} 电源，即可为主理人单独指定模型。
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => void patchOrch({ facilitatorModel: "", facilitatorEffort: "" })}
                            className="rounded-xl border px-2.5 py-1.5 text-[11px] font-medium"
                            style={
                              !settings.orchestration.facilitatorModel
                                ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                                : { borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }
                            }
                          >
                            跟随成员当前模型
                          </button>
                          {captainModels.map((m) => {
                            const picked = settings.orchestration.facilitatorModel === m.id;
                            return (
                              <button
                                key={m.id}
                                type="button"
                                onClick={() => void patchOrch({ facilitatorModel: m.id })}
                                className="inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium"
                                style={
                                  picked
                                    ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                                    : { borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }
                                }
                              >
                                <span>{m.label}</span>
                                {m.free && (
                                  <span className="rounded-full px-1 text-[9px]" style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}>
                                    免费
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  <label className="flex cursor-pointer items-center justify-between border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div>
                      <div className="font-semibold">派单前先等我审批分工（Fail-Closed 审批闸）</div>
                      <div className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        开启后，主理人拆完干活分工卡先暂停，等你点「批准并发开工」再全员启动；关闭则全自动并发执行
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.orchestration.requireApprovalBeforeDispatch}
                      onChange={() =>
                        void patchOrch({
                          requireApprovalBeforeDispatch: !settings.orchestration.requireApprovalBeforeDispatch,
                        })
                      }
                    />
                  </label>
                </div>

                <div className="rounded-2xl border p-4 space-y-3" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="flex items-center gap-2 font-semibold">
                    <Bell size={14} style={{ color: "#D97706" }} />
                    <span>开机自启 · 唤醒补跑早报 · 右下角提醒</span>
                  </div>

                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <div>
                      <div className="font-medium">服务启动自动预热豆包 & WorkBuddy 常驻热池</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        Hub 启动时静默预热国内豆包（ACP 常驻服务）与 WorkBuddy（stream-json 热池），0 Token 消耗、跳过 10 秒冷启动；绝不触碰国外 AI。
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.prewarmDomesticOnBoot !== false}
                      onChange={async () => {
                        await api.patchSettings({ prewarmDomesticOnBoot: !(settings.prewarmDomesticOnBoot !== false) });
                        await onRefreshSettings();
                      }}
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between gap-3 border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div>
                      <div className="font-medium">Windows 右下角系统桌面提醒</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        主动巡检发现可帮你的事，或电脑休眠唤醒检测到停滞待办时，在屏幕右下角轻声弹窗提醒（不抢焦点）
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.desktopNotifications !== false}
                      onChange={async () => {
                        await api.patchSettings({ desktopNotifications: !(settings.desktopNotifications !== false) });
                        await onRefreshSettings();
                      }}
                    />
                  </label>

                  <div className="flex flex-wrap items-center gap-2">
                    {settings.directLoopback && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.testDesktopNotify();
                            onToast("已发送一条测试通知，留意电脑屏幕右下角");
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : "测试失败");
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                      >
                        <Bell size={12} style={{ color: "#D97706" }} />
                        测试弹一条右下角提醒
                      </button>
                    )}

                    {typeof Notification !== "undefined" && Notification.permission !== "granted" && (
                      <button
                        type="button"
                        onClick={async () => {
                          const p = await Notification.requestPermission();
                          onToast(p === "granted" ? "已授权浏览器桌面通知" : "浏览器通知未授权，仍会使用 Windows 原生提醒");
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                      >
                        开启浏览器标签页提醒权限
                      </button>
                    )}
                  </div>

                  {settings.directLoopback && autostart?.supported && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-3 border-t pt-3"
                      style={{ borderColor: "var(--hub-border-subtle)" }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-medium">
                          <Power size={13} style={{ color: autostart.enabled ? "var(--hub-emerald)" : "var(--hub-text-muted)" }} />
                          <span>开机自动后台静默启动 Hub（唤醒即补跑早报）</span>
                        </div>
                        <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                          写入当前用户启动目录（无黑框、免管理员权限、随时可关）。重启后国外 AI 仍强制默认断电，仅国内主理人做早报与巡检。
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void onToggleAutostart(!autostart.enabled)}
                        className="shrink-0 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors"
                        style={
                          autostart.enabled
                            ? { borderColor: "var(--hub-emerald)", background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                            : { borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }
                        }
                      >
                        {autostart.enabled ? "已开启 · 点此关闭" : "一键开启开机自启"}
                      </button>
                    </div>
                  )}
                </div>

                <div className="rounded-2xl border p-4 space-y-2.5" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="font-semibold">成员默认分工角色（Grok 式专职定位）</div>
                  {agents
                    .filter((a) => !a.locked)
                    .map((a) => (
                      <div key={a.id} className="flex items-center justify-between rounded-xl px-3 py-2" style={{ background: "var(--hub-surface-soft)" }}>
                        <div className="flex items-center gap-2">
                          <AgentBrandIcon id={a.id} size={22} />
                          <span className="font-medium">{a.name}</span>
                        </div>
                        <div className="inline-flex gap-1">
                          {(
                            [
                              ["executor", "执行干将"],
                              ["critic", "挑刺复核 Critic"],
                              ["thinker", "方案智囊"],
                            ] as const
                          ).map(([role, label]) => (
                            <button
                              key={role}
                              type="button"
                              onClick={() => onChangeRole(a.id, role)}
                              className="rounded-lg px-2.5 py-1 text-[11px] font-medium"
                              style={
                                (a.defaultRole ?? "executor") === role
                                  ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }
                                  : { color: "var(--hub-text-muted)" }
                              }
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            )}

            {/* 3. Mobile / Tailscale */}
            {section === "mobile" && networkInfo && (
              <div className="space-y-4">
                <div
                  className="flex flex-col gap-4 rounded-2xl border p-4 sm:flex-row sm:items-center"
                  style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                >
                  <div
                    className="shrink-0 overflow-hidden rounded-xl bg-white p-2 shadow-sm"
                    dangerouslySetInnerHTML={{ __html: networkInfo.qrSvg }}
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="text-sm font-semibold">手机扫码直连 · PWA 独立体验</div>
                    <p className="text-[11px] leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
                      电脑与手机开启 Tailscale 后，浏览器打开下方地址并点「添加到主屏幕」，即可全屏使用并与电脑毫秒级同步。
                    </p>
                    <div
                      className="rounded-lg px-2.5 py-1.5 text-[11px]"
                      style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                    >
                      🔒 IP 安全说明：所有 AI 请求全部从家里这台电脑本地发出，手机只走 Tailscale 加密内网连回电脑，<strong>不会泄露手机 IP，手机无需也不建议再开额外 VPN</strong>。
                    </div>
                    <div className="space-y-1.5">
                      {networkInfo.tailscaleUrls.length === 0 && (
                        <div className="rounded-lg px-2.5 py-1.5 text-[11px]" style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}>
                          暂未检测到已连接的 Tailscale 网卡（100.64.x.x），打开电脑 Tailscale 客户端后刷新即显示。
                        </div>
                      )}
                      {networkInfo.tailscaleUrls.map((u) => (
                        <div key={u} className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}>
                          <span className="truncate font-mono text-[11px]">
                            <strong style={{ color: "var(--hub-emerald)" }}>[Tailscale]</strong> {u}
                          </span>
                          <button type="button" onClick={() => void copyAddr(u)} style={{ color: "var(--hub-accent)" }}>
                            {copiedUrl === u ? <Check size={13} /> : <Copy size={13} />}
                          </button>
                        </div>
                      ))}
                      {networkInfo.lanUrls.map((u) => (
                        <div key={u} className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}>
                          <span className="truncate font-mono text-[11px]">
                            <strong style={{ color: "var(--hub-text-muted)" }}>[局域网]</strong> {u}
                          </span>
                          <button type="button" onClick={() => void copyAddr(u)} style={{ color: "var(--hub-accent)" }}>
                            {copiedUrl === u ? <Check size={13} /> : <Copy size={13} />}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="font-semibold">远程访问口令 (PIN)</div>
                  <p className="mt-1 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                    电脑本机直连 127.0.0.1 免密；所有非本机请求（含 Tailscale / 局域网 / tailscale serve 代理）均强制口令鉴权，改口令后旧会话立刻失效。
                  </p>
                  {settings.directLoopback && settings.accessPin && (
                    <div className="mt-2.5 flex items-center gap-2">
                      <span className="rounded-xl px-3.5 py-1.5 font-mono text-sm font-bold tracking-widest" style={{ background: "var(--hub-surface-soft)" }}>
                        {settings.accessPin}
                      </span>
                      <button type="button" onClick={() => void copyAddr(settings.accessPin!)} className="text-xs hover:underline" style={{ color: "var(--hub-accent)" }}>
                        复制口令
                      </button>
                    </div>
                  )}
                  {settings.directLoopback && (
                    <div className="mt-3 flex gap-2">
                      <input
                        value={newPin}
                        onChange={(e) => setNewPin(e.target.value)}
                        placeholder="设置新口令（4~32位）"
                        className="flex-1 rounded-xl border px-3 py-2 outline-none"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          if (newPin.trim().length < 4) return onToast("口令至少 4 位");
                          await api.patchSettings({ newPin: newPin.trim() });
                          setNewPin("");
                          await onRefreshSettings();
                          onToast("远程口令已更新，旧设备需重新验证");
                        }}
                        className="rounded-xl px-4 py-2 font-medium text-white"
                        style={{ background: "var(--hub-accent)" }}
                      >
                        修改口令
                      </button>
                    </div>
                  )}
                </div>

                {/* Muse & Trae CN Streamable HTTP MCP Integration Card */}
                <div className="rounded-2xl border p-4 space-y-2.5" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold">🤖 Muse / Trae CN 外部接管（Streamable HTTP MCP）</div>
                    {settings.directLoopback && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const r = await api.openInTrae(activeConversationId);
                            onToast(`已在 TRAE CN 打开工作区：${r.workDir}`);
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : "打开 TRAE CN 失败");
                          }
                        }}
                        className="rounded-xl border px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-accent)" }}
                      >
                        在 TRAE CN 打开当前工作区
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                    已开放受控 MCP 端点（含 7 席位状态、读群聊、查/管任务、替你发言、催主理人、看产物与 WorkBuddy/豆包/TRAE 三合一领积分，<strong>严格禁止开国外 AI 电源和删文件</strong>）。
                  </p>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                      <span className="truncate font-mono text-[11px]">
                        <strong>[MCP 端点]</strong> http://127.0.0.1:3220/mcp（公网可配 Tailscale Funnel）
                      </span>
                      <button type="button" onClick={() => void copyAddr("http://127.0.0.1:3220/mcp")} style={{ color: "var(--hub-accent)" }}>
                        {copiedUrl === "http://127.0.0.1:3220/mcp" ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                      <span className="truncate font-mono text-[11px]">
                        <strong>[Trae 本地 JSON]</strong> 免填密钥直接粘贴到 TRAE 手动配置
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void copyAddr(
                            JSON.stringify(
                              {
                                mcpServers: {
                                  "openclaw-hub": {
                                    command: "node",
                                    args: ["D:\\work\\openclaw-hub\\hub\\bin\\mcp-stdio.mjs"],
                                  },
                                },
                              },
                              null,
                              2
                            )
                          )
                        }
                        className="shrink-0 text-[11px] font-medium hover:underline"
                        style={{ color: "var(--hub-accent)" }}
                      >
                        复制配置 JSON
                      </button>
                    </div>
                    {settings.directLoopback && settings.mcpToken && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                        <span className="truncate font-mono text-[11px]">
                          <strong>[Bearer Token]</strong> {settings.mcpToken}
                        </span>
                        <button type="button" onClick={() => void copyAddr(settings.mcpToken!)} style={{ color: "var(--hub-accent)" }}>
                          {copiedUrl === settings.mcpToken ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 4. Memories & Local Skills Library */}
            {section === "memory" && (
              <div className="space-y-5">
                <div className="space-y-2.5">
                  <div className="font-semibold">长期记忆管理（全局 + 当前话题）</div>
                  <div className="flex gap-2">
                    <select
                      value={newMemScope}
                      onChange={(e) => setNewMemScope(e.target.value as "global" | "conversation")}
                      className="rounded-xl border px-2.5 py-2 text-xs outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <option value="global">全局记忆</option>
                      <option value="conversation">仅当前话题</option>
                    </select>
                    <input
                      value={newMemText}
                      onChange={(e) => setNewMemText(e.target.value)}
                      placeholder="例如：说话直接、结论先行、优先免费模型"
                      className="flex-1 rounded-xl border px-3 py-2 outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        if (!newMemText.trim()) return;
                        await onAddMemory(newMemScope, newMemText.trim());
                        setNewMemText("");
                        onToast("记忆已保存");
                      }}
                      className="inline-flex items-center gap-1 rounded-xl px-3.5 py-2 font-medium text-white"
                      style={{ background: "var(--hub-accent)" }}
                    >
                      <Plus size={14} /> 添加
                    </button>
                  </div>
                  <div className="space-y-1.5">
                    {memories.map((m) => (
                      <div key={m.id} className="flex items-center justify-between gap-2 rounded-xl px-3 py-2" style={{ background: "var(--hub-surface-soft)" }}>
                        <div className="min-w-0">
                          <span className="mr-1.5 rounded px-1.5 py-0.5 text-[10px] font-medium" style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}>
                            {m.scope === "global" ? "全局" : "话题"}
                          </span>
                          <span>{m.content}</span>
                        </div>
                        <button type="button" onClick={() => void onDeleteMemory(m.id)} style={{ color: "var(--hub-text-muted)" }}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5 border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">已扫描本地安全技能 ({skills.length})</span>
                    <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      聊天框打 / 可直接呼出
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {skills.map((sk) => (
                      <div key={sk.name} className="rounded-xl border p-2.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                        <div className="flex items-center gap-1.5 font-semibold">
                          <Wrench size={12} style={{ color: "var(--hub-accent)" }} />
                          /{sk.name}
                        </div>
                        <div className="mt-1 line-clamp-2 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                          {sk.description}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* 5. Workspace & Security Boundaries */}
            {section === "workspace" && (
              <div className="space-y-4">
                {settings.directLoopback && (
                  <div className="rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                    <div className="mb-1.5 font-semibold">默认工作目录</div>
                    <div className="flex gap-2">
                      <input
                        value={workDirDraft}
                        onChange={(e) => setWorkDirDraft(e.target.value)}
                        className="flex-1 rounded-xl border px-3 py-2 font-mono text-xs outline-none"
                        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.patchSettings({ defaultWorkDir: workDirDraft.trim() });
                            await onRefreshSettings();
                            onToast("默认工作目录已更新");
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : "保存失败");
                          }
                        }}
                        className="rounded-xl px-4 py-2 font-medium text-white"
                        style={{ background: "var(--hub-accent)" }}
                      >
                        保存
                      </button>
                    </div>
                  </div>
                )}

                <label className="flex cursor-pointer items-center justify-between rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div>
                    <div className="font-semibold">服务重启时全部强制断电</div>
                    <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      当前默认（选项 B）：外网 AI 永锁断电；国内豆包/WorkBuddy 记住开关但开机零探测联网
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.powerOffAllOnBoot}
                    onChange={async () => {
                      await api.patchSettings({ powerOffAllOnBoot: !settings.powerOffAllOnBoot });
                      await onRefreshSettings();
                    }}
                  />
                </label>

                <div className="rounded-2xl border p-4 space-y-2" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                  <div className="font-semibold">安全白名单 & 物理隔离目录</div>
                  <div className="text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
                    允许工作区：<span className="font-mono">{settings.workDirWhitelist.join(" , ")}</span>
                  </div>
                  <div className="text-[11px]" style={{ color: "var(--hub-warn)" }}>
                    强制禁访（任何预览/技能扫描/CLI 均无法触碰）：<span className="font-mono">~/.claude, ~/.codex, ~/.gemini, data/hub, backup, logs, state</span>
                  </div>
                </div>
              </div>
            )}

            {/* 6. Appearance & Interaction */}
            {section === "appearance" && (
              <div className="space-y-4">
                <div className="rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="mb-3 font-semibold">界面主题</div>
                  <div className="grid grid-cols-2 gap-3">
                    {(
                      [
                        ["light", "极简暖白", "清爽柔和，类似 Craft / 飞书新版", Sun],
                        ["dark", "暗夜护眼", "深灰沉浸，夜间低眩光", Moon],
                      ] as const
                    ).map(([theme, title, desc, Icon]) => (
                      <button
                        key={theme}
                        type="button"
                        onClick={async () => {
                          await api.patchSettings({ theme });
                          await onRefreshSettings();
                        }}
                        className="flex items-start gap-3 rounded-xl border p-3.5 text-left transition-all"
                        style={
                          settings.theme === theme
                            ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-text)" }
                            : { borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-text)" }
                        }
                      >
                        <Icon size={18} style={{ color: settings.theme === theme ? "var(--hub-accent)" : "var(--hub-text-secondary)" }} />
                        <div>
                          <div className="font-semibold">{title}</div>
                          <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                            {desc}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div>
                    <div className="font-semibold">发送消息快捷键</div>
                    <div className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      写长需求习惯直接回车换行的话，可以改成 Ctrl+Enter 发送
                    </div>
                  </div>
                  <div className="inline-flex rounded-xl p-1" style={{ background: "var(--hub-surface-soft)" }}>
                    {(
                      [
                        ["enter", "Enter 发送"],
                        ["ctrl_enter", "Ctrl+Enter 发送"],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => void patchOrch({ sendShortcut: k })}
                        className="rounded-lg px-3 py-1.5 text-[11px] font-medium"
                        style={
                          settings.orchestration.sendShortcut === k
                            ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }
                            : { color: "var(--hub-text-muted)" }
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
