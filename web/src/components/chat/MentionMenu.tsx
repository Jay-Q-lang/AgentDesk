import { Users } from "lucide-react";
import type { AgentConfig } from "../../../../server/types";
import { AgentBrandIcon } from "../PowerPopover";

export interface MentionOption {
  id: string;
  token: string;
  label: string;
  subtitle: string;
  agent?: AgentConfig;
}

export function buildMentionOptions(query: string, agents: AgentConfig[]): MentionOption[] {
  const online = agents.filter((a) => !a.locked && a.power === "on");
  const all: MentionOption[] = [];
  if (online.length > 1) {
    all.push({
      id: "all",
      token: "@全体在线 ",
      label: "全体在线 AI",
      subtitle: online.map((a) => a.name).join("、"),
    });
  }
  for (const a of online) {
    all.push({
      id: a.id,
      token: `@${a.name} `,
      label: a.name,
      subtitle: `${a.capability === "work_chat" ? "Work+Chat" : "纯 Chat"}${a.model ? ` · ${a.model}` : ""}`,
      agent: a,
    });
  }
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(
    (o) =>
      o.label.toLowerCase().includes(q) ||
      o.id.toLowerCase().includes(q) ||
      o.token.toLowerCase().includes(q)
  );
}

export function MentionMenu({
  options,
  selectedIndex,
  onSelect,
}: {
  options: MentionOption[];
  selectedIndex: number;
  onSelect: (opt: MentionOption) => void;
}) {
  if (options.length === 0) return null;

  return (
    <div
      className="absolute bottom-full left-0 z-30 mb-2 w-72 overflow-hidden rounded-2xl p-1.5"
      style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
    >
      <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
        点名当前在线 AI（仅显示已通电成员）
      </div>
      {options.map((opt, idx) => (
        <button
          key={opt.id}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            onSelect(opt);
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors"
          style={{ background: idx === selectedIndex ? "var(--hub-surface-hover)" : "transparent" }}
        >
          {opt.agent ? (
            <AgentBrandIcon id={opt.agent.id} size={24} />
          ) : (
            <span
              className="flex h-6 w-6 items-center justify-center rounded-full"
              style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
            >
              <Users size={13} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium">{opt.label}</div>
            <div className="truncate text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
              {opt.subtitle}
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}
