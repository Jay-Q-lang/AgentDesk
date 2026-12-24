import {
  BookmarkPlus,
  CheckSquare,
  Cpu,
  FolderKanban,
  GitBranch,
  Globe,
  Mic,
  Scissors,
  Sparkles,
  Wrench,
} from "lucide-react";
import type { LocalSkill } from "../../api/client";

export interface SlashItem {
  id: string;
  command: string;
  label: string;
  description: string;
  kind: "command" | "skill";
  skill?: LocalSkill;
}

export const BUILTIN_SLASH_COMMANDS: SlashItem[] = [
  { id: "cmd:moderator", command: "/主理人", label: "/主理人", description: "开启多轮自主讨论模式（支持随时插话）", kind: "command" },
  { id: "cmd:peer", command: "/互评", label: "/互评", description: "让另一位在线 AI 点评最新一条回复", kind: "command" },
  { id: "cmd:topic", command: "/话题", label: "/话题", description: "将大厅当前阶段抽离为独立话题", kind: "command" },
  { id: "cmd:branch", command: "/新枝", label: "/新枝", description: "基于当前记忆与前情开一个新枝话题", kind: "command" },
  { id: "cmd:artifacts", command: "/产物", label: "/产物", description: "展开右侧对话资料与产物预览栏", kind: "command" },
  { id: "cmd:model", command: "/模型", label: "/模型", description: "打开电源总闸切换 AI 模式与模型", kind: "command" },
  { id: "cmd:memory", command: "/记忆 ", label: "/记忆 <内容>", description: "快速写入一条本话题长期记忆", kind: "command" },
  { id: "cmd:todo", command: "/待办 ", label: "/待办 <任务>", description: "快速记进任务账本（停滞时早报与右下角自动提醒）", kind: "command" },
  { id: "cmd:ip", command: "/ip", label: "/ip", description: "手动查询当前电脑出口 IP 与地区", kind: "command" },
];

export function filterSlashItems(query: string, skills: LocalSkill[]): SlashItem[] {
  const q = query.replace(/^\//, "").trim().toLowerCase();
  const skillItems: SlashItem[] = skills.map((s) => ({
    id: `skill:${s.name}`,
    command: `/skill:${s.name}`,
    label: `/${s.name}`,
    description: s.description,
    kind: "skill",
    skill: s,
  }));
  const all = [...BUILTIN_SLASH_COMMANDS, ...skillItems];
  if (!q) return all;
  return all.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.command.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
  );
}

function CommandIcon({ id }: { id: string }) {
  if (id === "cmd:moderator") return <Mic size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:peer") return <Sparkles size={14} style={{ color: "var(--hub-emerald)" }} />;
  if (id === "cmd:topic") return <Scissors size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:branch") return <GitBranch size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:artifacts") return <FolderKanban size={14} style={{ color: "var(--hub-emerald)" }} />;
  if (id === "cmd:model") return <Cpu size={14} style={{ color: "var(--hub-warn)" }} />;
  if (id === "cmd:memory") return <BookmarkPlus size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:todo") return <CheckSquare size={14} style={{ color: "#D97706" }} />;
  if (id === "cmd:ip") return <Globe size={14} style={{ color: "var(--hub-emerald)" }} />;
  return <Wrench size={14} style={{ color: "var(--hub-text-secondary)" }} />;
}

export function SlashMenu({
  items,
  selectedIndex,
  onSelect,
}: {
  items: SlashItem[];
  selectedIndex: number;
  onSelect: (item: SlashItem) => void;
}) {
  if (items.length === 0) return null;

  return (
    <div
      className="absolute bottom-full left-0 right-0 z-30 mb-2 max-h-72 overflow-y-auto rounded-2xl p-1.5"
      style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
    >
      <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
        快捷命令与本机技能（↑↓ 选择 · Enter 确认）
      </div>
      {items.map((item, idx) => {
        const active = idx === selectedIndex;
        return (
          <button
            key={item.id}
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(item);
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors"
            style={{ background: active ? "var(--hub-surface-hover)" : "transparent" }}
          >
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
              style={{ background: "var(--hub-surface-soft)" }}
            >
              <CommandIcon id={item.id} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-medium">{item.label}</span>
                {item.kind === "skill" && (
                  <span
                    className="rounded px-1.5 py-0.2 text-[10px]"
                    style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
                  >
                    技能
                  </span>
                )}
              </div>
              <div className="truncate text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                {item.description}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
