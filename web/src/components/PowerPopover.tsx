import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Gift, Globe, Lock, RefreshCw, ShieldAlert, X, Zap } from "lucide-react";
import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  EgressIpInfo,
  ModelListResult,
} from "../../../server/types";
import { api, type BridgeInfo } from "../api/client";
import { ModelPickerPopover } from "./ModelPickerPopover";

const AGENT_ICON_SRC: Record<AgentId, { src: string; alt: string }> = {
  doubao: { src: "/brands/doubao.png", alt: "豆包" },
  workbuddy: { src: "/brands/workbuddy.png", alt: "WorkBuddy" },
  trae: { src: "/brands/trae.svg", alt: "TRAE" },
  claude: { src: "/brands/claude.svg", alt: "Claude" },
  chatgpt: { src: "/brands/chatgpt.svg", alt: "ChatGPT" },
  gemini: { src: "/brands/gemini.svg", alt: "Gemini" },
  grok: { src: "/brands/grok.svg", alt: "Grok" },
};

export function AgentBrandIcon({ id, size = 24 }: { id: AgentId; size?: number }) {
  const meta = AGENT_ICON_SRC[id];
  return (
    <img
      src={meta.src}
      alt={meta.alt}
      width={size}
      height={size}
      className="shrink-0 rounded-full object-cover ring-1 ring-black/8"
      style={{ width: size, height: size }}
    />
  );
}

export function CaptainAvatar({ size = 24, backingAgentId }: { size?: number; backingAgentId?: AgentId }) {
  const badgeSize = Math.max(10, Math.round(size * 0.42));
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      <img
        src="/brands/captain.jpg"
        alt="主理人"
        width={size}
        height={size}
        className="h-full w-full rounded-full object-cover ring-2 ring-amber-400/75 shadow-xs"
      />
      {backingAgentId && size >= 24 && (
        <span
          className="absolute -right-0.5 -bottom-0.5 rounded-full bg-[var(--hub-surface)] p-[1px] shadow-xs"
          style={{ width: badgeSize + 2, height: badgeSize + 2 }}
        >
          <AgentBrandIcon id={backingAgentId} size={badgeSize} />
        </span>
      )}
    </span>
  );
}

export function PowerPopover({
  open,
  onClose,
  agents,
  modelsByAgent,
  bridgeInfo,
  egressIp,
  checkingIp,
  requireSafeIp,
  onToggleRequireSafeIp,
  onCheckIp,
  onTogglePower,
  onChangeCapability,
  onChangeModel,
  onToggleFavorite,
  onLoadModels,
  wakingProvider,
  onWakeProvider,
  onOpenBridgeSettings,
}: {
  open: boolean;
  onClose: () => void;
  agents: AgentConfig[];
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  bridgeInfo: BridgeInfo | null;
  egressIp: EgressIpInfo | null;
  checkingIp: boolean;
  requireSafeIp: boolean;
  onToggleRequireSafeIp: (next: boolean) => void;
  onCheckIp: () => void;
  onTogglePower: (id: AgentId, power: AgentPowerState) => void;
  onChangeCapability: (id: AgentId, cap: AgentCapability) => void;
  onChangeModel: (id: AgentId, model: string, effort?: string) => void;
  onToggleFavorite: (id: AgentId, modelId: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  wakingProvider: AgentId | null;
  onWakeProvider: (id: AgentId) => void;
  onOpenBridgeSettings: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [modelPickerFor, setModelPickerFor] = useState<AgentId | null>(null);
  const [claimingCheckin, setClaimingCheckin] = useState(false);
  const [checkinItems, setCheckinItems] = useState<Array<{ label: string; ok: boolean; message: string }> | null>(null);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setIsDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!open) {
      setModelPickerFor(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (modelPickerFor) setModelPickerFor(null);
        else onClose();
      }
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      // Do NOT close PowerPopover when clicking inside a child portal (e.g. ModelPickerPopover) or its TopBar trigger!
      if (target?.closest("[data-hub-popover]") || target?.closest("[data-hub-power-trigger]")) return;
      if (ref.current && !ref.current.contains(target)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [open, onClose, modelPickerFor]);

  if (!open) return null;

  const workers = agents.filter((a) => a.group === "worker");
  const brains = agents.filter((a) => a.group === "brain");
  const openTabsSet = new Set(bridgeInfo?.openProviders ?? []);

  const panelBody = (
    <div className="space-y-2.5 p-3 pb-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold">
          <Zap size={14} style={{ color: "var(--hub-emerald)" }} />
          AI 成员与电源总闸
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 hover:bg-[var(--hub-surface-hover)]"
          style={{ color: "var(--hub-text-muted)" }}
        >
          <X size={14} />
        </button>
      </div>

      <div className="space-y-2">
        <div className="text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
          国内已登录 CLI（手动启停 · 支持切纯 Chat / Work+Chat）
        </div>
        {workers.map((agent) => {
          const isOn = agent.power === "on";
          return (
            <div
              key={agent.id}
              className="relative rounded-xl border p-2.5 transition-colors"
              style={{
                borderColor: isOn ? "var(--hub-border)" : "var(--hub-border-subtle)",
                background: isOn ? "var(--hub-surface)" : "var(--hub-surface-soft)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <AgentBrandIcon id={agent.id} size={26} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[13px] font-semibold">{agent.name}</span>
                      <span
                        className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                        style={
                          isOn
                            ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                            : { background: "var(--hub-surface-hover)", color: "var(--hub-text-muted)" }
                        }
                      >
                        {isOn ? "已接入" : agent.id === "trae" ? "备用 · 需会员" : "已断电"}
                      </span>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isOn}
                  onClick={() => onTogglePower(agent.id, isOn ? "off" : "on")}
                  className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors"
                  style={{ background: isOn ? "var(--hub-emerald)" : "var(--hub-border)" }}
                >
                  <span
                    className="inline-block h-4.5 w-4.5 rounded-full bg-white shadow transition-transform"
                    style={{ transform: isOn ? "translateX(22px)" : "translateX(3px)" }}
                  />
                </button>
              </div>

              {isOn && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <div className="inline-flex rounded-lg p-0.5 text-[11px]" style={{ background: "var(--hub-surface-soft)" }}>
                    <button
                      type="button"
                      onClick={() => onChangeCapability(agent.id, "work_chat")}
                      className="rounded-md px-2 py-0.5 font-medium transition-all"
                      style={
                        agent.capability === "work_chat"
                          ? { background: "var(--hub-surface)", color: "var(--hub-accent)", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }
                          : { color: "var(--hub-text-muted)" }
                      }
                    >
                      Work+Chat
                    </button>
                    <button
                      type="button"
                      onClick={() => onChangeCapability(agent.id, "chat_only")}
                      className="rounded-md px-2 py-0.5 font-medium transition-all"
                      style={
                        agent.capability === "chat_only"
                          ? { background: "var(--hub-surface)", color: "var(--hub-emerald)", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }
                          : { color: "var(--hub-text-muted)" }
                      }
                    >
                      纯 Chat
                    </button>
                  </div>

                  {/* Custom Model Picker button (no native <select>!) */}
                  <div className="relative min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => setModelPickerFor((cur) => (cur === agent.id ? null : agent.id))}
                      className="flex w-full items-center justify-between gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <span className="truncate">
                        {agent.model || "默认模型"}
                        {agent.effort ? ` · ${agent.effort}` : ""}
                      </span>
                      <ChevronDown size={12} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
                    </button>
                    <ModelPickerPopover
                      open={modelPickerFor === agent.id}
                      onClose={() => setModelPickerFor(null)}
                      agents={agents}
                      activeAgentId={agent.id}
                      modelsByAgent={modelsByAgent}
                      onLoadModels={onLoadModels}
                      onPickModel={(aid, m, ef) => onChangeModel(aid, m, ef)}
                      onToggleFavorite={onToggleFavorite}
                      align="right"
                      placement="below"
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="space-y-1.5 border-t pt-2.5" style={{ borderColor: "var(--hub-border-subtle)" }}>
        <div className="flex items-center justify-between gap-2 text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
          <span className="inline-flex items-center gap-1">
            {bridgeInfo?.enabled ? (
              <span
                className="h-2 w-2 rounded-full"
                style={{ background: bridgeInfo.connected ? "var(--hub-emerald)" : "var(--hub-warn)" }}
              />
            ) : (
              <Lock size={11} />
            )}
            大脑组 · 国外免费网页桥（纯 Chat）
          </span>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenBridgeSettings();
            }}
            className="text-[11px] font-medium hover:underline"
            style={{ color: "var(--hub-accent)" }}
          >
            {bridgeInfo?.enabled ? (bridgeInfo.connected ? "扩展已连" : "配置扩展") : "去解锁配置"}
          </button>
        </div>

        {brains.map((agent) => {
          const isOn = !agent.locked && agent.power === "on";
          const tabOpen = openTabsSet.has(agent.id);
          return (
            <div
              key={agent.id}
              className={`relative rounded-xl border px-2.5 py-2 transition-colors ${agent.locked ? "opacity-70" : ""}`}
              style={{
                borderColor: isOn ? "var(--hub-border)" : "var(--hub-border-subtle)",
                background: isOn ? "var(--hub-surface)" : "var(--hub-surface-soft)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AgentBrandIcon id={agent.id} size={22} />
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <span>{agent.name}</span>
                      {!agent.locked && (
                        <span
                          className="rounded-full px-1.5 py-0.2 text-[10px]"
                          style={
                            tabOpen
                              ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                              : { background: "var(--hub-surface-hover)", color: "var(--hub-text-muted)" }
                          }
                        >
                          {tabOpen ? "标签就绪" : "待开网页"}
                        </span>
                      )}
                    </div>
                    <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                      {agent.locked
                        ? "已锁定 · 开机默认断电零联网"
                        : isOn
                          ? "已接入 · 复用本机浏览器免费会话"
                          : "已断电 · 查完出口 IP 再手动开启"}
                    </div>
                  </div>
                </div>
                {agent.locked ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
                  >
                    <Lock size={10} />
                    已锁定
                  </span>
                ) : (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {bridgeInfo?.connected && (
                      <button
                        type="button"
                        disabled={wakingProvider === agent.id}
                        onClick={() => onWakeProvider(agent.id)}
                        title={tabOpen ? "刷新并保活电脑 Edge 里的该网页标签（手机也可远程触发）" : "在电脑 Edge 后台自动打开该网页标签"}
                        className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[10.5px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
                        style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)", background: "var(--hub-surface)" }}
                      >
                        <RefreshCw size={10} className={wakingProvider === agent.id ? "animate-spin" : ""} />
                        <span>{wakingProvider === agent.id ? "唤醒中" : tabOpen ? "唤醒" : "开网页"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isOn}
                      onClick={() => onTogglePower(agent.id, isOn ? "off" : "on")}
                      className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors"
                      style={{ background: isOn ? "var(--hub-emerald)" : "var(--hub-border)" }}
                    >
                      <span
                        className="inline-block h-4.5 w-4.5 rounded-full bg-white shadow transition-transform"
                        style={{ transform: isOn ? "translateX(22px)" : "translateX(3px)" }}
                      />
                    </button>
                  </div>
                )}
              </div>

              {isOn && (
                <div className="mt-2 flex items-center gap-1.5">
                  <span
                    className="rounded-md px-2 py-0.5 text-[10px] font-medium"
                    style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                  >
                    纯 Chat
                  </span>
                  <div className="relative min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => setModelPickerFor((cur) => (cur === agent.id ? null : agent.id))}
                      className="flex w-full items-center justify-between gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium hover:bg-[var(--hub-surface-hover)]"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <span className="truncate">{agent.model && agent.model !== "web-session" ? agent.model : "跟随网页当前模型"}</span>
                      <ChevronDown size={12} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
                    </button>
                    <ModelPickerPopover
                      open={modelPickerFor === agent.id}
                      onClose={() => setModelPickerFor(null)}
                      agents={agents}
                      activeAgentId={agent.id}
                      modelsByAgent={modelsByAgent}
                      onLoadModels={onLoadModels}
                      onPickModel={(aid, m, ef) => onChangeModel(aid, m, ef)}
                      onToggleFavorite={onToggleFavorite}
                      align="right"
                      placement="below"
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="border-t pt-2.5 space-y-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
        <button
          type="button"
          disabled={claimingCheckin}
          onClick={async () => {
            setClaimingCheckin(true);
            setCheckinItems(null);
            try {
              const res = await api.claimCheckin("all");
              setCheckinItems([
                { label: "WorkBuddy", ok: res.items.workbuddy.ok, message: res.items.workbuddy.message },
                { label: "豆包", ok: res.items.doubao.ok, message: res.items.doubao.message },
                { label: "TRAE CN", ok: res.items.trae.ok, message: res.items.trae.message },
              ]);
            } catch (err) {
              setCheckinItems([
                { label: "签到", ok: false, message: err instanceof Error ? err.message : "领取失败" },
              ]);
            } finally {
              setClaimingCheckin(false);
            }
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
          style={{ borderColor: "rgba(217,119,6,0.35)", background: "rgba(245,158,11,0.08)", color: "#B45309" }}
        >
          <Gift size={13} className={claimingCheckin ? "animate-bounce" : ""} />
          {claimingCheckin ? "正在一键领取三家积分..." : "🎁 一键领今日积分（WorkBuddy · 豆包 · TRAE）"}
        </button>
        {checkinItems && (
          <div
            className="space-y-1 rounded-xl border px-2.5 py-2 text-[10.5px]"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
          >
            {checkinItems.map((it) => (
              <div key={it.label} className="flex items-start gap-1.5 leading-snug">
                <span className="shrink-0 font-semibold" style={{ color: it.ok ? "var(--hub-emerald)" : "var(--hub-warn)" }}>
                  {it.ok ? "✓" : "!"} {it.label}:
                </span>
                <span style={{ color: "var(--hub-text-secondary)" }}>{it.message}</span>
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          disabled={checkingIp}
          onClick={onCheckIp}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
        >
          <Globe size={13} className={checkingIp ? "animate-spin" : ""} />
          {checkingIp ? "检测出口 IP 与纯净度中..." : "查当前出口 IP 与纯净度（防封号）"}
        </button>

        {egressIp && (
          <div
            className="rounded-xl border px-2.5 py-2 text-[11px] space-y-1"
            style={{
              borderColor:
                egressIp.riskLevel === "danger"
                  ? "rgba(239,68,68,0.4)"
                  : egressIp.riskLevel === "caution"
                    ? "rgba(245,158,11,0.4)"
                    : "rgba(16,185,129,0.35)",
              background:
                egressIp.riskLevel === "danger"
                  ? "var(--hub-danger-soft)"
                  : egressIp.riskLevel === "caution"
                    ? "var(--hub-warn-soft)"
                    : "var(--hub-emerald-soft)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-mono font-semibold" style={{ color: "var(--hub-text)" }}>
                {egressIp.ip}
              </span>
              <span
                className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                style={{
                  background: "var(--hub-surface)",
                  color:
                    egressIp.riskLevel === "danger"
                      ? "var(--hub-danger)"
                      : egressIp.riskLevel === "caution"
                        ? "var(--hub-warn)"
                        : "var(--hub-emerald)",
                }}
              >
                {egressIp.riskLevel === "danger"
                  ? "🔴 高危禁区"
                  : egressIp.riskLevel === "caution"
                    ? "🟡 注意风控"
                    : "🟢 纯净低风险"}
              </span>
            </div>
            <div className="text-[10.5px]" style={{ color: "var(--hub-text-secondary)" }}>
              {[egressIp.countryCode || egressIp.country, egressIp.region, egressIp.city].filter(Boolean).join(" / ")}
              {egressIp.org ? ` · ${egressIp.org}` : ""}
            </div>
            <div className="flex flex-wrap gap-1">
              {egressIp.asnType === "isp" && (
                <span
                  className="rounded px-1.5 py-0.5 text-[9.5px] font-medium"
                  style={{ background: "var(--hub-surface)", color: "var(--hub-emerald)" }}
                >
                  住宅家宽 ISP
                </span>
              )}
              {(egressIp.isDatacenter || egressIp.asnType === "hosting") && (
                <span
                  className="rounded px-1.5 py-0.5 text-[9.5px] font-medium"
                  style={{ background: "var(--hub-surface)", color: "var(--hub-warn)" }}
                >
                  机房 IP
                </span>
              )}
              {(egressIp.isProxy || egressIp.isVpn) && (
                <span
                  className="rounded px-1.5 py-0.5 text-[9.5px] font-medium"
                  style={{ background: "var(--hub-surface)", color: "var(--hub-warn)" }}
                >
                  代理/VPN
                </span>
              )}
              {egressIp.ipChangedFromPrev && (
                <span
                  className="rounded px-1.5 py-0.5 text-[9.5px] font-medium"
                  style={{ background: "var(--hub-surface)", color: "var(--hub-warn)" }}
                >
                  IP 刚变更
                </span>
              )}
              {egressIp.source && (
                <span
                  className="rounded px-1.5 py-0.5 text-[9.5px]"
                  style={{ background: "var(--hub-surface)", color: "var(--hub-text-muted)" }}
                >
                  源: {egressIp.source}
                </span>
              )}
            </div>
            {egressIp.riskReasons && egressIp.riskReasons.length > 0 && (
              <div className="text-[10px] leading-snug" style={{ color: "var(--hub-text-secondary)" }}>
                {egressIp.riskReasons.join("；")}
              </div>
            )}
          </div>
        )}

        <label
          className="flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-[11px]"
          style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}
          title="开启后：如果未查 IP 或当前位于 CN/HK 等高危区，会自动拦截国外 AI 通电防手滑封号"
        >
          <span>🛡️ 出口 IP 防呆护栏（高危禁通国外 AI）</span>
          <input
            type="checkbox"
            checked={requireSafeIp}
            onChange={() => onToggleRequireSafeIp(!requireSafeIp)}
          />
        </label>

        <p className="flex items-center gap-1 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
          <ShieldAlert size={11} className="shrink-0" />
          手机经 Tailscale 直连本机，不泄露手机 IP（手机无需开 VPN）
        </p>
      </div>
    </div>
  );

  if (typeof document === "undefined") return null;

  // Render strictly ONE mounted copy via body portal at z-[60] so it NEVER gets buried behind RightWorkspace
  // and child ModelPickerPopover portals never duplicate!
  return createPortal(
    isDesktop ? (
      <div
        ref={ref}
        data-hub-popover="power-panel"
        className="fixed right-3 top-14 z-[60] max-h-[calc(100vh-4.25rem)] w-[356px] overflow-y-auto overscroll-contain rounded-2xl border"
        style={{
          borderColor: "var(--hub-border)",
          background: "var(--hub-surface)",
          boxShadow: "var(--hub-shadow-popover)",
        }}
      >
        {panelBody}
      </div>
    ) : (
      <div className="fixed inset-0 z-[60] flex flex-col justify-end">
        <div className="flex-1 bg-black/35 backdrop-blur-[1px]" onClick={onClose} />
        <div
          ref={ref}
          data-hub-popover="power-panel"
          className="max-h-[85vh] overflow-y-auto rounded-t-3xl pb-[env(safe-area-inset-bottom)]"
          style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
        >
          <div className="mx-auto mt-2.5 h-1 w-10 rounded-full" style={{ background: "var(--hub-border)" }} />
          {panelBody}
        </div>
      </div>
    ),
    document.body
  );
}
