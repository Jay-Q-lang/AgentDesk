import { useEffect, useRef, useState } from "react";
import { Globe, Lock, RefreshCw, ShieldAlert, X, Zap } from "lucide-react";
import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  EgressIpInfo,
  ModelListResult,
} from "../../../server/types";

export function AgentBrandIcon({ id, size = 24 }: { id: AgentId; size?: number }) {
  if (id === "doubao") {
    return <img src="/brands/doubao.svg" alt="豆包" width={size} height={size} className="shrink-0 rounded-full" />;
  }
  if (id === "workbuddy") {
    return <img src="/brands/workbuddy.svg" alt="WorkBuddy" width={size} height={size} className="shrink-0 rounded-full" />;
  }
  const initial = id === "claude" ? "C" : id === "chatgpt" ? "G" : "✦";
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
      style={{
        width: size,
        height: size,
        background: "var(--hub-surface-soft)",
        color: "var(--hub-text-muted)",
        border: "1px solid var(--hub-border)",
      }}
    >
      {initial}
    </span>
  );
}

export function PowerPopover({
  open,
  onClose,
  agents,
  modelsByAgent,
  egressIp,
  checkingIp,
  onCheckIp,
  onTogglePower,
  onChangeCapability,
  onChangeModel,
  onLoadModels,
}: {
  open: boolean;
  onClose: () => void;
  agents: AgentConfig[];
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  egressIp: EgressIpInfo | null;
  checkingIp: boolean;
  onCheckIp: () => void;
  onTogglePower: (id: AgentId, power: AgentPowerState) => void;
  onChangeCapability: (id: AgentId, cap: AgentCapability) => void;
  onChangeModel: (id: AgentId, model: string, effort?: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [loadingId, setLoadingId] = useState<AgentId | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [open, onClose]);

  if (!open) return null;

  const workers = agents.filter((a) => !a.locked);
  const locked = agents.filter((a) => a.locked);

  const ensureModels = async (id: AgentId, refresh = false) => {
    setLoadingId(id);
    try {
      await Promise.resolve(onLoadModels(id, refresh));
    } finally {
      setLoadingId(null);
    }
  };

  const panelBody = (
    <div className="space-y-3 p-3.5">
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

      {/* Domestic active group */}
      <div className="space-y-2">
        <div className="text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
          国内已登录 CLI（按需手动启停 · 支持切纯 Chat / Work+Chat）
        </div>
        {workers.map((agent) => {
          const isOn = agent.power === "on";
          const modelList = modelsByAgent[agent.id]?.models ?? [];
          const selectedModelObj = modelList.find((m) => m.id === agent.model);
          return (
            <div
              key={agent.id}
              className="rounded-xl border p-2.5 transition-colors"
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
                        {isOn ? "已接入" : "已断电"}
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

              {/* Capability toggle + model selector when ON */}
              {isOn && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <div
                    className="inline-flex rounded-lg p-0.5 text-[11px]"
                    style={{ background: "var(--hub-surface-soft)" }}
                  >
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

                  <div className="flex min-w-0 flex-1 items-center gap-1">
                    <select
                      value={agent.model ?? ""}
                      onFocus={() => {
                        if (modelList.length === 0) void ensureModels(agent.id);
                      }}
                      onChange={(e) => onChangeModel(agent.id, e.target.value, agent.effort)}
                      className="min-w-0 flex-1 truncate rounded-lg border px-2 py-1 text-[11px] outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <option value="">默认模型{modelList.length === 0 ? "（点击加载）" : ""}</option>
                      {modelList.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => void ensureModels(agent.id, true)}
                      title="刷新模型列表"
                      className="rounded-lg p-1 hover:bg-[var(--hub-surface-hover)]"
                      style={{ color: "var(--hub-text-muted)" }}
                    >
                      <RefreshCw size={12} className={loadingId === agent.id ? "animate-spin" : ""} />
                    </button>
                  </div>

                  {selectedModelObj?.efforts && selectedModelObj.efforts.length > 0 && (
                    <select
                      value={agent.effort ?? ""}
                      onChange={(e) => onChangeModel(agent.id, agent.model ?? "", e.target.value)}
                      className="rounded-lg border px-1.5 py-1 text-[11px] outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    >
                      <option value="">默认强度</option>
                      {selectedModelObj.efforts.map((ef) => (
                        <option key={ef} value={ef}>
                          {ef}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Foreign locked group */}
      <div className="space-y-1.5 border-t pt-2.5" style={{ borderColor: "var(--hub-border-subtle)" }}>
        <div className="flex items-center gap-1 text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
          <Lock size={11} />
          大脑组 · 防封号安全锁（已物理断电）
        </div>
        {locked.map((agent) => (
          <div
            key={agent.id}
            className="flex items-center justify-between rounded-xl border px-2.5 py-2 opacity-70"
            style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
          >
            <div className="flex items-center gap-2">
              <AgentBrandIcon id={agent.id} size={22} />
              <div>
                <div className="text-xs font-medium">{agent.name}</div>
                <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                  已断电 · 零探测零联网
                </div>
              </div>
            </div>
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
              style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
            >
              <Lock size={10} />
              已锁定
            </span>
          </div>
        ))}
      </div>

      {/* Manual egress IP check */}
      <div className="border-t pt-2.5" style={{ borderColor: "var(--hub-border-subtle)" }}>
        <button
          type="button"
          disabled={checkingIp}
          onClick={onCheckIp}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-50"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
        >
          <Globe size={13} className={checkingIp ? "animate-spin" : ""} />
          {checkingIp ? "查询出口 IP 中..." : "手动查当前出口 IP"}
        </button>
        {egressIp && (
          <div
            className="mt-2 rounded-lg px-2.5 py-1.5 text-[11px]"
            style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}
          >
            IP: <strong className="font-mono">{egressIp.ip}</strong>
            {egressIp.country || egressIp.city ? ` · ${[egressIp.country, egressIp.region, egressIp.city].filter(Boolean).join(" / ")}` : ""}
          </div>
        )}
        <p className="mt-2 flex items-center gap-1 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
          <ShieldAlert size={11} />
          未开启的 AI 绝不探测登录态或发起任何网络请求
        </p>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop popover */}
      <div
        ref={ref}
        className="absolute right-3 top-13 z-40 hidden w-[336px] rounded-2xl md:block"
        style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
      >
        {panelBody}
      </div>

      {/* Mobile bottom sheet */}
      <div className="fixed inset-0 z-50 flex flex-col justify-end md:hidden">
        <div className="flex-1 bg-black/35 backdrop-blur-[1px]" onClick={onClose} />
        <div
          className="max-h-[85vh] overflow-y-auto rounded-t-3xl pb-[env(safe-area-inset-bottom)]"
          style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
        >
          <div className="mx-auto mt-2.5 h-1 w-10 rounded-full" style={{ background: "var(--hub-border)" }} />
          {panelBody}
        </div>
      </div>
    </>
  );
}
