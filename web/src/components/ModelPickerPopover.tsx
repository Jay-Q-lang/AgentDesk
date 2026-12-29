import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Lock, RefreshCw, Search, Star } from "lucide-react";
import type { AgentConfig, AgentId, ModelListResult } from "../../../server/types";
import { AgentBrandIcon } from "./PowerPopover";

export function ModelPickerPopover({
  open,
  onClose,
  agents,
  activeAgentId,
  onSwitchAgent,
  modelsByAgent,
  onLoadModels,
  onPickModel,
  onToggleFavorite,
  selectedModelOverride,
  selectedEffortOverride,
  defaultOptionLabel = "自动 / 默认模型",
  headerNote,
  align = "right",
  placement = "above",
}: {
  open: boolean;
  onClose: () => void;
  agents: AgentConfig[];
  activeAgentId: AgentId;
  onSwitchAgent?: (id: AgentId) => void;
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  onPickModel: (agentId: AgentId, model: string, effort?: string) => void;
  onToggleFavorite: (agentId: AgentId, modelId: string) => void;
  selectedModelOverride?: string;
  selectedEffortOverride?: string;
  defaultOptionLabel?: string;
  headerNote?: string;
  align?: "left" | "right";
  placement?: "above" | "below";
}) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "free" | "fav">("all");
  const [loading, setLoading] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);

  const agent = agents.find((a) => a.id === activeAgentId) ?? agents[0];
  const modelResult = agent ? modelsByAgent[agent.id] : undefined;
  const models = modelResult?.models ?? [];
  const favs = new Set(agent?.favoriteModels ?? []);

  useEffect(() => {
    if (!open || !agent || agent.locked || agent.power !== "on") return;
    if (models.length === 0) {
      setLoading(true);
      void onLoadModels(agent.id).finally(() => setLoading(false));
    }
  }, [open, agent, models.length, onLoadModels]);

  // Smart viewport-clamped portal positioning: never clips behind Sidebar or overflow-hidden!
  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    const updatePosition = () => {
      const anchor = markerRef.current?.parentElement;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      // Never spawn a ghost top-left portal when the anchor is hidden (display: none)
      if (rect.width === 0 && rect.height === 0) {
        setCoords(null);
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(336, vw - 24);
      const rawLeft = align === "right" ? rect.right - width : rect.left;
      const left = Math.max(12, Math.min(rawLeft, vw - width - 12));

      const preferAbove = placement === "above";
      const enoughAbove = rect.top >= 260;
      const enoughBelow = vh - rect.bottom >= 260;
      const showAbove = preferAbove ? enoughAbove || !enoughBelow : !enoughBelow && enoughAbove;

      if (showAbove) {
        setCoords({ left, bottom: Math.max(12, vh - rect.top + 8), width });
      } else {
        setCoords({ left, top: Math.min(vh - 120, rect.bottom + 8), width });
      }
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, align, placement]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current && ref.current.contains(target)) return;
      const anchor = markerRef.current?.parentElement;
      if (anchor && anchor.contains(target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open, onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models
      .filter((m) => {
        if (filter === "free" && !m.free) return false;
        if (filter === "fav" && !favs.has(m.id)) return false;
        if (q && !m.id.toLowerCase().includes(q) && !m.label.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => Number(favs.has(b.id)) - Number(favs.has(a.id)));
  }, [models, query, filter, favs]);

  if (!open || !agent) return <span ref={markerRef} className="hidden" />;

  const currentModel = selectedModelOverride !== undefined ? selectedModelOverride : agent.model ?? "";
  const currentEffort = selectedEffortOverride !== undefined ? selectedEffortOverride : agent.effort ?? "";
  const selectedModel = models.find((m) => m.id === currentModel) ?? models.find((m) => m.id === modelResult?.defaultModel);
  const efforts = selectedModel?.efforts ?? [];

  const handleRefresh = async () => {
    setLoading(true);
    try {
      await onLoadModels(agent.id, true);
    } finally {
      setLoading(false);
    }
  };

  const popoverNode = coords ? (
    <div
      ref={ref}
      data-hub-popover="model-picker"
      className="fixed z-[70] max-h-[75vh] overflow-y-auto rounded-2xl border p-2.5 text-xs"
      style={{
        left: coords.left,
        top: coords.top,
        bottom: coords.bottom,
        width: coords.width,
        borderColor: "var(--hub-border)",
        background: "var(--hub-surface)",
        boxShadow: "var(--hub-shadow-popover)",
      }}
    >
      {headerNote && (
        <div
          className="mb-2 rounded-xl px-2.5 py-1.5 text-[11px] font-medium"
          style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
        >
          {headerNote}
        </div>
      )}
      {/* Optional quick agent tab strip */}
      {onSwitchAgent && (
        <div className="mb-2 flex items-center gap-1 overflow-x-auto pb-1">
          {agents.map((a) => {
            const active = a.id === agent.id;
            const online = !a.locked && a.power === "on";
            return (
              <button
                key={a.id}
                type="button"
                disabled={a.locked}
                onClick={() => onSwitchAgent(a.id)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-45"
                style={
                  active
                    ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                    : { background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }
                }
              >
                <AgentBrandIcon id={a.id} size={14} />
                <span>{a.name}</span>
                {!online && !a.locked && (
                  <span className="text-[9.5px] opacity-70">断电</span>
                )}
                {a.locked && <Lock size={10} />}
              </button>
            );
          })}
        </div>
      )}

      {/* Search + refresh */}
      <div className="mb-2 flex items-center gap-1.5">
        <div
          className="flex flex-1 items-center gap-1.5 rounded-xl border px-2.5 py-1.5"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <Search size={12} style={{ color: "var(--hub-text-muted)" }} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`搜索 ${agent.name} 模型 (${models.length})...`}
            className="w-full bg-transparent text-xs outline-none placeholder:text-[var(--hub-text-muted)]"
          />
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          title="刷新模型列表"
          className="rounded-xl border p-1.5 hover:bg-[var(--hub-surface-hover)]"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
        >
          <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      {/* Filter pills */}
      <div className="mb-2 flex items-center gap-1">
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
            onClick={() => setFilter(k)}
            className="rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors"
            style={
              filter === k
                ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                : { color: "var(--hub-text-muted)" }
            }
          >
            {label}
          </button>
        ))}
      </div>

      {/* Models list */}
      {agent.power !== "on" || agent.locked ? (
        <div
          className="rounded-xl border border-dashed py-6 px-3 text-center text-[11px]"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-muted)" }}
        >
          {agent.name} 当前已断电，请先点右上角「⚡ 电源」开启后再切换模型。
        </div>
      ) : (
      <div className="max-h-52 space-y-0.5 overflow-y-auto pr-0.5">
        {!query && filter === "all" && (
          <button
            type="button"
            onClick={() => onPickModel(agent.id, "", currentEffort)}
            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={!currentModel ? { background: "var(--hub-accent-soft)" } : undefined}
          >
            <span className="font-medium">{defaultOptionLabel}</span>
            {!currentModel && <Check size={13} style={{ color: "var(--hub-accent)" }} />}
          </button>
        )}

        {loading && models.length === 0 ? (
          <div className="py-6 text-center text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
            正在读取 {agent.name} 模型列表…
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-5 text-center text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
            {modelResult?.note || "没有匹配的模型"}
          </div>
        ) : (
          filtered.map((m) => {
            const on = currentModel === m.id;
            const isFav = favs.has(m.id);
            return (
              <div
                key={m.id}
                className="flex items-center gap-1.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={on ? { background: "var(--hub-accent-soft)" } : undefined}
              >
                <button
                  type="button"
                  onClick={() => onPickModel(agent.id, m.id, currentEffort)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <span className="truncate font-medium" style={{ color: on ? "var(--hub-accent)" : "var(--hub-text)" }}>
                    {m.label}
                  </span>
                  {m.free && (
                    <span
                      className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium"
                      style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                    >
                      免费
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onToggleFavorite(agent.id, m.id)}
                  className="rounded p-1 hover:bg-black/5"
                  style={{ color: isFav ? "#F59E0B" : "var(--hub-text-muted)" }}
                  title={isFav ? "取消收藏" : "收藏常用模型"}
                >
                  <Star size={12} fill={isFav ? "currentColor" : "none"} />
                </button>
                {on && <Check size={13} className="shrink-0" style={{ color: "var(--hub-accent)" }} />}
              </div>
            );
          })
        )}
      </div>
      )}

      {/* Reasoning effort pills */}
      {efforts.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1 border-t pt-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
          <span className="mr-1 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
            推理深度
          </span>
          {["", ...efforts].map((ef) => {
            const on = currentEffort === ef;
            return (
              <button
                key={ef || "default"}
                type="button"
                onClick={() => onPickModel(agent.id, currentModel || selectedModel?.id || "", ef)}
                className="rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors"
                style={
                  on
                    ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                    : { borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }
                }
              >
                {ef || "默认"}
              </button>
            );
          })}
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      <span ref={markerRef} className="hidden" />
      {popoverNode && typeof document !== "undefined" ? createPortal(popoverNode, document.body) : null}
    </>
  );
}
