import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bell,
  BookOpen,
  Check,
  Copy,
  Globe,
  Loader2,
  Lock,
  Moon,
  Palette,
  Power,
  RefreshCw,
  Save,
  Search,
  Shield,
  Smartphone,
  Star,
  Sun,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  EgressIpInfo,
  ModelListResult,
  SendShortcut,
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
import { AgentBrandIcon } from "./PowerPopover";
import { ACCENT_OPTIONS, SURFACE_OPTIONS, useAppearance } from "../utils/appearance";

export type SettingsSection = "agents" | "bridge" | "rules" | "mobile" | "workspace";

const NAV_ITEMS: Array<{ id: SettingsSection; label: string; icon: typeof Zap }> = [
  { id: "agents", label: "AI 成员与模型", icon: Zap },
  { id: "bridge", label: "国外网页扩展桥", icon: Globe },
  { id: "rules", label: "项目规则与技能", icon: BookOpen },
  { id: "mobile", label: "手机 / MCP 联动", icon: Smartphone },
  { id: "workspace", label: "工作区与外观", icon: Palette },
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
  skills,
  activeWorkDir,
  egressIp,
  checkingIp,
  onCheckIp,
  onTogglePower,
  onChangeCapability,
  onChangeModel,
  onToggleFavorite,
  onLoadModels,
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
  skills: LocalSkill[];
  activeWorkDir: string;
  egressIp: EgressIpInfo | null;
  checkingIp: boolean;
  onCheckIp: () => void;
  onTogglePower: (id: AgentId, power: AgentPowerState) => void;
  onChangeCapability: (id: AgentId, cap: AgentCapability) => void;
  onChangeModel: (id: AgentId, model: string, effort?: string) => void;
  onToggleFavorite: (id: AgentId, modelId: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  onRefreshSettings: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const { surface, accent, setSurface, setAccent } = useAppearance();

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

  // Unified PROJECT_MEMORY.md state inside "项目规则与技能" tab
  const [rulesContent, setRulesContent] = useState("");
  const [loadingRules, setLoadingRules] = useState(false);
  const [savingRules, setSavingRules] = useState(false);

  useEffect(() => {
    if (settings?.defaultWorkDir) setWorkDirDraft(settings.defaultWorkDir);
  }, [settings?.defaultWorkDir]);

  const rulesTargetDir = activeWorkDir || settings?.defaultWorkDir || "";

  const loadRules = useCallback(async () => {
    if (!rulesTargetDir) return;
    setLoadingRules(true);
    try {
      const res = await api.getProjectMemory(rulesTargetDir);
      setRulesContent(res.content ?? "");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "读取项目规则失败");
    } finally {
      setLoadingRules(false);
    }
  }, [rulesTargetDir, onToast]);

  useEffect(() => {
    if (open && section === "rules" && rulesTargetDir) {
      void loadRules();
    }
  }, [open, section, rulesTargetDir, loadRules]);

  const activeAgent = agents.find((a) => a.id === selectedAgentId) ?? agents[0];
  const activeModels = activeAgent ? modelsByAgent[activeAgent.id]?.models ?? [] : [];
  const favSet = useMemo(() => new Set(activeAgent?.favoriteModels ?? []), [activeAgent?.favoriteModels]);

  useEffect(() => {
    if (!open || section !== "agents" || !activeAgent || activeAgent.locked || activeAgent.power !== "on") return;
    if (activeModels.length === 0) {
      setLoadingModels(true);
      void onLoadModels(activeAgent.id).finally(() => setLoadingModels(false));
    }
  }, [open, section, activeAgent, activeModels.length, onLoadModels]);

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

  const copyAddr = async (text: string) => {
    if (await copyText(text)) {
      setCopiedUrl(text);
      window.setTimeout(() => setCopiedUrl(null), 1500);
    }
  };

  const handleSaveRules = async () => {
    if (!rulesTargetDir || savingRules) return;
    setSavingRules(true);
    try {
      const res = await api.saveProjectMemory(rulesTargetDir, rulesContent);
      setRulesContent(res.content);
      onToast("已保存当前项目规则（PROJECT_MEMORY.md）");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存项目规则失败");
    } finally {
      setSavingRules(false);
    }
  };

  const handleShortcutChange = async (shortcut: SendShortcut) => {
    try {
      await api.patchSettings({ sendShortcut: shortcut });
      await onRefreshSettings();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存快捷键失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-[62] flex items-center justify-center bg-black/45 p-2 backdrop-blur-[3px] md:p-5"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="hub-glass-modal flex h-[90vh] w-full max-w-[920px] flex-col overflow-hidden rounded-2xl md:h-[650px] md:flex-row"
      >
        {/* Left Navigation Rail (5 clean V2 tabs) */}
        <nav
          className="hub-glass-sidebar flex shrink-0 flex-col border-b md:w-[216px] md:border-r md:border-b-0"
        >
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-[15px] font-semibold tracking-tight">工作台设置</span>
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
              AgentDesk V2 · 零付费隔离
            </div>
          </div>
        </nav>

        {/* Right Detail Panel */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            className="flex shrink-0 items-center justify-between border-b px-6 py-4"
            style={{ borderColor: "var(--hub-border-subtle)" }}
          >
            <div>
              <h2 className="text-[16px] font-semibold">
                {NAV_ITEMS.find((n) => n.id === section)?.label}
              </h2>
              <p className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                {section === "agents" && "管理国内免费干将 CLI 与国外免费网页外脑的电源、能力模式与模型库"}
                {section === "bridge" && "通过本机浏览器扩展桥复用已登录的 ChatGPT / Claude / Gemini / Grok 免费网页会话"}
                {section === "rules" && "统一编辑项目级 PROJECT_MEMORY.md 规则，并浏览已扫描的本机安全技能"}
                {section === "mobile" && "手机经 Tailscale 加密直连同步，以及 Muse Streamable HTTP MCP 受控接入"}
                {section === "workspace" && "主题外观、发送快捷键、默认工作目录与本地启动选项"}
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

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-xs">
            {/* TAB 1: AI Members & Models */}
            {section === "agents" && activeAgent && (
              <div className="space-y-4">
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

                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4"
                  style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                >
                  <div className="flex items-center gap-3">
                    <AgentBrandIcon id={activeAgent.id} size={36} />
                    <div>
                      <div className="flex items-center gap-2 text-sm font-semibold">
                        <span>{activeAgent.name}</span>
                        <span className="rounded-md px-1.5 py-0.5 text-[10px] font-medium" style={{ background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}>
                          {activeAgent.group === "worker" ? "国内干将 CLI" : "国外网页外脑"}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        {activeAgent.locked
                          ? "已物理断电锁定 · 开机零探测零联网"
                          : `当前模型：${activeAgent.model || "默认"} · 推理强度：${activeAgent.effort || "默认"}`}
                      </div>
                    </div>
                  </div>

                  {!activeAgent.locked ? (
                    <div className="flex flex-wrap items-center gap-2">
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

                      {activeAgent.group === "brain" ? (
                        <span
                          className="inline-flex items-center rounded-xl border px-2.5 py-1 text-[11px] font-medium"
                          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-emerald)" }}
                        >
                          纯 Chat（只读锁死）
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
                        正在读取 {activeAgent.name} 模型列表…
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

                <div
                  className="flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-[11px]"
                  style={{ borderColor: "var(--hub-warn-soft)", background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
                >
                  <Shield size={14} className="shrink-0" />
                  防封号铁律：全部 4 个国外网页外脑每次启动均强制复位为断电且锁定纯 Chat 只读模式，零后台探测、零自动唤醒。
                </div>
              </div>
            )}

            {/* TAB 2: Foreign Browser Extension Bridge */}
            {section === "bridge" && (
              <div className="space-y-4">
                <div className="space-y-3 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold">启用本机浏览器扩展桥（ChatGPT / Claude / Gemini / Grok）</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        复用 Edge / Chrome 已登录的免费网页标签页（不抓 Cookie、不抢焦点、仅纯 Chat 只读）。每次重启后 4 个国外外脑仍强制默认断电，查完出口 IP 再手动开启。
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(settings.browserBridgeEnabled)}
                      onChange={async () => {
                        const nextEnabled = !settings.browserBridgeEnabled;
                        await api.patchSettings({ browserBridgeEnabled: nextEnabled });
                        await onRefreshSettings();
                        onToast(nextEnabled ? "已解锁国外外脑网页桥开关（开机仍默认断电）" : "已重新锁定并断电所有国外外脑");
                      }}
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between gap-3 border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div>
                      <div className="font-medium">🛡️ 出口 IP 防呆护栏（未核验或高危地区禁止国外外脑通电）</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        开启后若未查询出口 IP 或处于受限高危区，自动拦截国外外脑通电防封号。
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

                <div className="space-y-3 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="text-sm font-semibold">30 秒安装步骤（Edge / Chrome 通用）</div>
                  <ol className="list-decimal space-y-2 pl-4 text-[12px] leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
                    <li>
                      在浏览器地址栏打开 <code className="rounded bg-[var(--hub-surface-soft)] px-1.5 py-0.5 font-mono">edge://extensions</code>，开启「<strong>开发人员模式</strong>」。
                    </li>
                    <li>
                      点「<strong>加载解压缩的扩展</strong>」，选择本地目录：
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
                      点击浏览器右上角扩展图标，粘贴下面本机桥接令牌点「保存并连接」即可：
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
                  人机验证保护：如网页端触发验证或额度用满，扩展立即暂停并提示你手动处理，绝不绕过任何安全检查。
                </div>
              </div>
            )}

            {/* TAB 3: Unified Project Rules (PROJECT_MEMORY.md) & Local Skills */}
            {section === "rules" && (
              <div className="space-y-5">
                <div className="space-y-2.5 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 font-semibold">
                        <span>当前工作目录项目规则</span>
                        <span className="rounded-full px-2 py-0.5 font-mono text-[10px]" style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-muted)" }}>
                          PROJECT_MEMORY.md
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px]" style={{ color: "var(--hub-text-muted)" }}>
                        {rulesTargetDir}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={loadingRules}
                        onClick={() => void loadRules()}
                        className="rounded-lg border p-1.5 hover:bg-[var(--hub-surface-hover)]"
                        style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
                        title="重新加载"
                      >
                        <RefreshCw size={12} className={loadingRules ? "animate-spin" : ""} />
                      </button>
                      <button
                        type="button"
                        disabled={savingRules || loadingRules}
                        onClick={() => void handleSaveRules()}
                        className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-[11px] font-medium text-white disabled:opacity-45"
                        style={{ background: "var(--hub-accent)" }}
                      >
                        {savingRules ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                        保存规则
                      </button>
                    </div>
                  </div>
                  <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                    本目录下所有任务自动注入前 2500 字规则；物理存放在 Hub 内部目录，绝不污染你的项目 Git 状态。
                  </p>
                  <textarea
                    rows={8}
                    value={rulesContent}
                    onChange={(e) => setRulesContent(e.target.value)}
                    placeholder="# 项目规则与踩坑备忘&#10;- 技术栈、代码规范、验收要求…"
                    className="w-full resize-y rounded-xl border p-3 font-mono text-xs leading-relaxed outline-none focus:border-[var(--hub-accent)]"
                    style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                  />
                </div>

                <div className="space-y-2.5 border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">已扫描本机安全技能 ({skills.length})</span>
                    <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      输入框打 / 可直接呼出
                    </span>
                  </div>
                  {skills.length === 0 ? (
                    <p className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      未在安全目录发现技能文件。
                    </p>
                  ) : (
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
                  )}
                </div>
              </div>
            )}

            {/* TAB 4: Mobile / Tailscale & Muse MCP */}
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
                      电脑与手机开启 Tailscale 后，浏览器打开下方地址并点「添加到主屏幕」，即可在手机端直接下发任务、预览 Word/PPT 与审查 Diff。
                    </p>
                    <div
                      className="rounded-lg px-2.5 py-1.5 text-[11px]"
                      style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                    >
                      🔒 所有 AI 请求从家里电脑本地发出，手机仅走 Tailscale 加密内网连回电脑，<strong>不会泄露手机 IP，手机无需开额外 VPN</strong>。
                    </div>
                    <div className="space-y-1.5">
                      {networkInfo.tailscaleUrls.length === 0 && (
                        <div className="rounded-lg px-2.5 py-1.5 text-[11px]" style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}>
                          暂未检测到 Tailscale 网卡（100.64.x.x），打开电脑 Tailscale 客户端后刷新即显示。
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
                    电脑本机直连 127.0.0.1 免密；所有非本机请求（含 Tailscale / 局域网）均强制口令鉴权，修改口令后旧会话立即失效。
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

                {/* Clean V2 Muse Streamable HTTP MCP Card */}
                <div className="space-y-2.5 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="font-semibold">🤖 Muse / 外部客户端 MCP 联动（Streamable HTTP）</div>
                  <p className="text-[11px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                    已精简为 8 个实用受控 MCP 工具：查看状态、读会话消息、单干将直发任务、查文件、读写项目规则、领 WorkBuddy 积分、查 Git 沙箱与 Diff（<strong>严格禁止自动开国外外脑电源与删文件</strong>）。
                  </p>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                      <span className="truncate font-mono text-[11px]">
                        <strong>[MCP 端点]</strong> http://127.0.0.1:3220/mcp
                      </span>
                      <button type="button" onClick={() => void copyAddr("http://127.0.0.1:3220/mcp")} style={{ color: "var(--hub-accent)" }}>
                        {copiedUrl === "http://127.0.0.1:3220/mcp" ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                      <span className="truncate font-mono text-[11px]">
                        <strong>[本地 Stdio JSON]</strong> 适用于支持 stdio MCP 的本地客户端
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void copyAddr(
                            JSON.stringify(
                              {
                                mcpServers: {
                                  agentdesk: {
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
                        复制 JSON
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

            {/* TAB 5: Workspace & Appearance */}
            {section === "workspace" && (
              <div className="space-y-4">
                {/* Theme + Liquid Glass Material + Accent Color */}
                <div className="space-y-4 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div>
                    <div className="mb-2.5 font-semibold">深浅模式</div>
                    <div className="grid grid-cols-2 gap-3">
                      {(
                        [
                          ["light", "冷玉通透", "通透冷白玻璃感，适合日间长时专注", Sun],
                          ["dark", "曜石暗夜", "深邃曜石玻璃底，夜间柔和低眩光", Moon],
                        ] as const
                      ).map(([theme, title, desc, Icon]) => (
                        <button
                          key={theme}
                          type="button"
                          onClick={async () => {
                            await api.patchSettings({ theme });
                            await onRefreshSettings();
                          }}
                          className="flex items-start gap-3 rounded-xl border p-3.5 text-left"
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

                  <div className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div className="mb-2.5 font-semibold">界面材质质感</div>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      {SURFACE_OPTIONS.map((opt) => {
                        const picked = surface === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setSurface(opt.id)}
                            className="rounded-xl border p-3 text-left transition-colors"
                            style={
                              picked
                                ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-text)" }
                                : { borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-text)" }
                            }
                          >
                            <div className="text-xs font-semibold">{opt.label}</div>
                            <div className="mt-1 text-[10.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                              {opt.desc}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="border-t pt-4" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div className="mb-2.5 font-semibold">强调色调</div>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      {ACCENT_OPTIONS.map((opt) => {
                        const picked = accent === opt.id;
                        const swatch = settings.theme === "dark" ? opt.swatchDark : opt.swatchLight;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setAccent(opt.id)}
                            className="flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors"
                            style={
                              picked
                                ? { borderColor: swatch, background: "var(--hub-accent-soft)", color: "var(--hub-text)" }
                                : { borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-text)" }
                            }
                          >
                            <span
                              className="h-4 w-4 shrink-0 rounded-full"
                              style={{ background: swatch, boxShadow: `0 0 10px ${opt.ring}` }}
                            />
                            <span className="text-xs font-medium">{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Send Shortcut (top-level V2 HubConfig.sendShortcut) */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <div>
                    <div className="font-semibold">发送消息快捷键</div>
                    <div className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                      写长需求习惯直接回车换行的话，可以切换为 Ctrl+Enter 发送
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
                        onClick={() => void handleShortcutChange(k)}
                        className="rounded-lg px-3 py-1.5 text-[11px] font-medium"
                        style={
                          settings.sendShortcut === k
                            ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }
                            : { color: "var(--hub-text-muted)" }
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Default WorkDir (directLoopback only) */}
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

                {/* Startup & Notification Switches */}
                <div className="space-y-3 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)" }}>
                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold">启动时自动预热豆包 & WorkBuddy 常驻热池</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        0 Token 消耗、跳过冷启动延迟；绝不触碰国外外脑。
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
                      <div className="font-semibold">服务重启时国内干将也强制断电</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        国外外脑始终强制断电；勾选此项则国内干将重启后也需手动通电。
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

                  <label className="flex cursor-pointer items-center justify-between gap-3 border-t pt-3" style={{ borderColor: "var(--hub-border-subtle)" }}>
                    <div>
                      <div className="flex items-center gap-1.5 font-semibold">
                        <Bell size={13} style={{ color: "var(--hub-accent)" }} />
                        <span>任务完成桌面提醒</span>
                      </div>
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                        长任务执行完成后弹出轻声桌面通知，不抢焦点。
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

                  {settings.directLoopback && autostart?.supported && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-3 border-t pt-3"
                      style={{ borderColor: "var(--hub-border-subtle)" }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-semibold">
                          <Power size={13} style={{ color: autostart.enabled ? "var(--hub-emerald)" : "var(--hub-text-muted)" }} />
                          <span>开机后台静默启动 AgentDesk</span>
                        </div>
                        <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                          写入当前用户启动目录（无黑框、免管理员权限、随时可关）。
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
                        {autostart.enabled ? "已开启 · 点此关闭" : "开启开机自启"}
                      </button>
                    </div>
                  )}
                </div>

                {/* Security Whitelist & Forbidden Paths */}
                <div className="space-y-2 rounded-2xl border p-4" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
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
          </div>
        </div>
      </div>
    </div>
  );
}
