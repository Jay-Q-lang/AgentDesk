import { useMemo, useState } from "react";
import {
  GitBranch,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import type { AgentConfig, AgentId, Conversation } from "../../../server/types";
import { AgentBrandIcon } from "./PowerPopover";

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
  activeId,
  agents,
  hasTailscale,
  onSelect,
  onCreate,
  onPin,
  onBranch,
  onDelete,
  onOpenSettings,
  onOpenDm,
  desktopOpen = true,
  mobileOpen,
  onCloseMobile,
}: {
  conversations: Conversation[];
  activeId: string;
  agents: AgentConfig[];
  hasTailscale: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onPin: (id: string, pinned: boolean) => void;
  onBranch: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenSettings: () => void;
  onOpenDm: (agentId: AgentId) => void;
  desktopOpen?: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);

  const onlineAgents = agents.filter((a) => !a.locked && a.power === "on");

  const { pinnedList, dmList, topicList } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? conversations.filter(
          (c) => c.title.toLowerCase().includes(q) || (c.lastMessagePreview ?? "").toLowerCase().includes(q)
        )
      : conversations;
    return {
      pinnedList: filtered.filter((c) => c.isHall || (c.isPinned && c.kind !== "dm")),
      dmList: filtered.filter((c) => c.kind === "dm"),
      topicList: filtered.filter((c) => !c.isHall && !c.isPinned && c.kind !== "dm"),
    };
  }, [conversations, query]);

  const renderItem = (conv: Conversation) => {
    const active = conv.id === activeId;
    const menuOpen = menuId === conv.id;
    const dmAgent = conv.kind === "dm" && conv.dmAgentId ? agents.find((a) => a.id === conv.dmAgentId) : null;
    const dmOnline = Boolean(dmAgent && !dmAgent.locked && dmAgent.power === "on");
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
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-all"
          style={
            active
              ? { background: "var(--hub-accent-soft)", boxShadow: "inset 2px 0 0 var(--hub-accent)" }
              : { background: "transparent" }
          }
        >
          {/* QQ-style avatar slot */}
          {conv.isHall ? (
            <div className="relative grid h-9 w-9 shrink-0 grid-cols-2 gap-[1px] overflow-hidden rounded-xl bg-[var(--hub-surface-soft)] p-[2px]">
              {(onlineAgents.length > 0 ? onlineAgents : agents).slice(0, 4).map((a) => (
                <img
                  key={a.id}
                  src={a.id === "doubao" ? "/brands/doubao.png" : a.id === "workbuddy" ? "/brands/workbuddy.png" : `/brands/${a.id}.svg`}
                  alt=""
                  className="h-full w-full rounded-[4px] object-cover"
                />
              ))}
            </div>
          ) : dmAgent ? (
            <div className="relative shrink-0">
              <AgentBrandIcon id={dmAgent.id} size={34} />
              <span
                className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--hub-sidebar)]"
                style={{ background: dmOnline ? "#10B981" : "#9CA3AF" }}
              />
            </div>
          ) : (
            <div
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs font-semibold"
              style={{ background: "var(--hub-surface)", color: active ? "var(--hub-accent)" : "var(--hub-text-muted)" }}
            >
              #
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-1">
              <div className="flex min-w-0 items-center gap-1">
                {conv.isHall && <Pin size={11} className="shrink-0" style={{ color: "var(--hub-accent)" }} />}
                {!conv.isHall && conv.isPinned && (
                  <Pin size={10} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
                )}
                <span
                  className="truncate text-[13px] font-medium"
                  style={{ color: active ? "var(--hub-text)" : "var(--hub-text-secondary)" }}
                >
                  {dmAgent ? dmAgent.name : conv.title}
                </span>
              </div>
              <span className="shrink-0 text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                {relativeTime(conv.updatedAt)}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              {conv.lastMessagePreview ? (
                <span className="truncate">{conv.lastMessagePreview.replace(/\s+/g, " ")}</span>
              ) : conv.isHall ? (
                <span className="truncate">
                  {onlineAgents.length > 0 ? `${onlineAgents.length} 位在线：${onlineAgents.map((a) => a.name).join("、")}` : "暂无在线 AI"}
                </span>
              ) : dmAgent ? (
                <span>{dmOnline ? "1v1 在线可聊" : "离线（需先开电源）"}</span>
              ) : (
                <span>{conv.artifactCount ? `${conv.artifactCount} 个产物` : "空话题"}</span>
              )}
            </div>
          </div>
        </button>

        {!conv.isHall && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setMenuId(menuOpen ? null : conv.id);
            }}
            className="absolute right-1.5 top-2 rounded-lg p-1 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-muted)", opacity: menuOpen ? 1 : undefined }}
            aria-label="话题操作"
          >
            <MoreHorizontal size={14} />
          </button>
        )}

        {menuOpen && (
          <div
            className="absolute right-1 top-8 z-30 w-40 rounded-xl p-1 text-xs"
            style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
          >
            <button
              type="button"
              onClick={() => {
                setMenuId(null);
                onPin(conv.id, !conv.isPinned);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-surface-hover)]"
            >
              {conv.isPinned ? <PinOff size={13} /> : <Pin size={13} />}
              {conv.isPinned ? "取消置顶" : "置顶话题"}
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuId(null);
                onBranch(conv.id);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--hub-surface-hover)]"
            >
              <GitBranch size={13} />
              以此记忆开新枝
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
              <Trash2 size={13} />
              删除话题
            </button>
          </div>
        )}
      </div>
    );
  };

  const inner = (
    <aside
      className="flex h-full w-[240px] shrink-0 flex-col border-r"
      style={{ background: "var(--hub-sidebar)", borderColor: "var(--hub-border-subtle)" }}
    >
      {/* Brand header */}
      <div className="flex items-center justify-between px-3.5 pt-3.5 pb-2.5">
        <div className="flex items-center gap-2">
          <img src="/brands/hub-icon.svg" alt="" className="h-7 w-7 rounded-lg" />
          <span className="text-[15px] font-semibold tracking-tight">AI 协作室</span>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          className="rounded-lg p-1.5 md:hidden"
          style={{ color: "var(--hub-text-muted)" }}
        >
          <X size={16} />
        </button>
      </div>

      {/* New topic button + Search */}
      <div className="space-y-2 px-3 pb-3">
        <button
          type="button"
          onClick={() => {
            onCreate();
            onCloseMobile();
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-medium transition-all hover:brightness-95"
          style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-card)", color: "var(--hub-text)" }}
        >
          <Plus size={15} style={{ color: "var(--hub-accent)" }} />
          新话题
        </button>
        <div
          className="flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
        >
          <Search size={13} style={{ color: "var(--hub-text-muted)" }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索话题"
            className="w-full bg-transparent text-xs outline-none placeholder:text-[var(--hub-text-muted)]"
          />
        </div>
      </div>

      {/* Lists */}
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {pinnedList.length > 0 && (
          <div className="mb-3">
            <div className="px-2 pb-1 text-[10px] font-semibold tracking-wider" style={{ color: "var(--hub-text-muted)" }}>
              置顶群聊
            </div>
            <div className="space-y-0.5">{pinnedList.map(renderItem)}</div>
          </div>
        )}

        {/* QQ-style quick 1v1 DM strip */}
        <div className="mb-3">
          <div className="flex items-center justify-between px-2 pb-1 text-[10px] font-semibold tracking-wider" style={{ color: "var(--hub-text-muted)" }}>
            <span>1v1 私聊</span>
            <span className="font-normal">点头像直聊</span>
          </div>
          <div className="flex flex-wrap gap-1.5 px-1.5 pb-1">
            {agents.map((a) => {
              const isOn = !a.locked && a.power === "on";
              return (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => {
                    onOpenDm(a.id);
                    onCloseMobile();
                  }}
                  title={`与 ${a.name} 1v1 私聊（${isOn ? "在线" : "未通电"}）`}
                  className="relative rounded-full p-0.5 transition-transform hover:scale-105"
                  style={{ opacity: isOn ? 1 : 0.45 }}
                >
                  <AgentBrandIcon id={a.id} size={26} />
                  <span
                    className="absolute right-0 bottom-0 h-2 w-2 rounded-full ring-1 ring-[var(--hub-sidebar)]"
                    style={{ background: isOn ? "#10B981" : "#9CA3AF" }}
                  />
                </button>
              );
            })}
          </div>
          {dmList.length > 0 && <div className="mt-1 space-y-0.5">{dmList.map(renderItem)}</div>}
        </div>

        <div>
          <div className="px-2 pb-1 text-[10px] font-semibold tracking-wider" style={{ color: "var(--hub-text-muted)" }}>
            阶段话题
          </div>
          {topicList.length === 0 ? (
            <p className="px-2 py-2 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              暂无独立话题
            </p>
          ) : (
            <div className="space-y-0.5">{topicList.map(renderItem)}</div>
          )}
        </div>
      </div>

      {/* Footer status & settings */}
      <div
        className="flex items-center justify-between border-t px-3 py-2.5 text-xs"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        <span className="inline-flex items-center gap-1.5 truncate text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
          <span className="h-2 w-2 rounded-full" style={{ background: "var(--hub-emerald)" }} />
          {hasTailscale ? "本地 · Tailscale" : "本地运行"}
        </span>
        <button
          type="button"
          onClick={() => {
            onOpenSettings();
            onCloseMobile();
          }}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
          style={{ color: "var(--hub-text-secondary)" }}
        >
          <Settings size={14} />
          设置
        </button>
      </div>
    </aside>
  );

  return (
    <>
      {desktopOpen && <div className="hidden h-full md:block">{inner}</div>}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div className="h-full shadow-2xl">{inner}</div>
          <div className="flex-1 bg-black/30 backdrop-blur-[1px]" onClick={onCloseMobile} />
        </div>
      )}
    </>
  );
}
