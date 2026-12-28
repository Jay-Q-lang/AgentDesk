import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BotSuggestion,
  BotSuggestionStatus,
  MemoryTidyOp,
  MemoryTidyResult,
  StandingBot,
} from "./types.ts";

export interface RawBotSuggestion {
  title: string;
  why: string;
  ask: string;
  link?: string | null;
}

export interface BotSuggestionFilter {
  conversationId?: string;
  botId?: string;
  status?: BotSuggestionStatus | "all";
}

export interface NumberedMemoryEntry {
  ref: string;
  lineIndex: number;
  text: string;
  protected: boolean;
}

export const TIDY_UP_OPS_MAX_LOSS = 0.25;
export const SUGGESTION_DEDUP_SIMILARITY_THRESHOLD = 0.62;
const MAX_SUGGESTIONS_PER_ADD = 3;
const MAX_STORED_SUGGESTIONS = 200;
const MIN_ELIGIBLE_FOR_TIDY = 4;

const BOT_SUGGESTIONS_BLOCK_RE = /```bot-suggestions\s*([\s\S]*?)```/gi;
const BOT_SUGGESTIONS_TRAILING_OPEN_RE = /```bot-suggestions[\s\S]*$/i;
const MEMORY_TIDY_BLOCK_RE = /```memory-tidy\s*([\s\S]*?)```/i;
const AUTO_MEMORY_LINE_RE = /^- \[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s+(.+)$/;
const PROTECTED_TAG_RE = /\[\s*(?:群主|规则|owner|锁定)\s*\]/i;

function nowIso(): string {
  return new Date().toISOString();
}

function formatMemoryStamp(date = new Date()): string {
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function normalizeWorkDir(workDir?: string | null): string {
  if (!workDir) return "";
  const resolved = path.resolve(workDir.trim());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function cleanInlineText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function cleanMultilineText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function parseJsonLenient(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Tolerate trailing commas before ] or }
    const repaired = trimmed.replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(repaired);
    } catch {
      return null;
    }
  }
}

export function normalizeSuggestionTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function buildCharBigrams(str: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < str.length - 1; i += 1) {
    out.add(str.slice(i, i + 2));
  }
  return out;
}

export function titleBigramSimilarity(aNorm: string, bNorm: string): number {
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;
  if (aNorm.length < 2 || bNorm.length < 2) return 0;
  const setA = buildCharBigrams(aNorm);
  const setB = buildCharBigrams(bNorm);
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const bg of setA) {
    if (setB.has(bg)) overlap += 1;
  }
  // Sørensen–Dice coefficient on character bigrams
  return (2 * overlap) / (setA.size + setB.size);
}

export function isDuplicateSuggestionTitle(candidateTitle: string, existingTitle: string): boolean {
  const a = normalizeSuggestionTitle(candidateTitle);
  const b = normalizeSuggestionTitle(existingTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 6 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  return titleBigramSimilarity(a, b) >= SUGGESTION_DEDUP_SIMILARITY_THRESHOLD;
}

function sanitizeRawSuggestion(item: unknown): RawBotSuggestion | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const title = cleanInlineText(rec.title, 80);
  const why = cleanInlineText(rec.why, 260);
  const ask = cleanMultilineText(rec.ask, 800);
  const linkRaw = cleanInlineText(rec.link, 200);
  if (!title || !why || !ask) return null;
  return {
    title,
    why,
    ask,
    link: linkRaw || null,
  };
}

export function stripBotSuggestionsBlock(raw: string, stripUnclosed = false): string {
  let out = raw.replace(BOT_SUGGESTIONS_BLOCK_RE, "");
  if (stripUnclosed) {
    out = out.replace(BOT_SUGGESTIONS_TRAILING_OPEN_RE, "");
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

export function parseBotSuggestions(raw: string): {
  suggestions: RawBotSuggestion[];
  stripped: string;
} {
  const suggestions: RawBotSuggestion[] = [];
  BOT_SUGGESTIONS_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BOT_SUGGESTIONS_BLOCK_RE.exec(raw)) !== null) {
    const parsed = parseJsonLenient(match[1] ?? "");
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).suggestions)
        ? ((parsed as Record<string, unknown>).suggestions as unknown[])
        : null;
    if (!arr) continue;
    for (const item of arr) {
      const clean = sanitizeRawSuggestion(item);
      if (clean) suggestions.push(clean);
    }
  }
  const stripped = stripBotSuggestionsBlock(raw, false);
  return { suggestions, stripped };
}

export class BotSuggestionStore {
  private readonly botsRoot: string;
  private readonly filePath: string;
  private items: BotSuggestion[] = [];

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
    this.filePath = path.join(botsRoot, "suggestions.json");
    fs.mkdirSync(this.botsRoot, { recursive: true });
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.items = [];
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (Array.isArray(parsed)) {
        this.items = parsed.filter(
          (x): x is BotSuggestion =>
            Boolean(x) &&
            typeof x === "object" &&
            typeof (x as BotSuggestion).id === "string" &&
            typeof (x as BotSuggestion).title === "string" &&
            typeof (x as BotSuggestion).createdAt === "string" &&
            typeof (x as BotSuggestion).updatedAt === "string"
        );
      } else {
        this.items = [];
      }
    } catch {
      this.items = [];
    }
  }

  private persist(): void {
    fs.mkdirSync(this.botsRoot, { recursive: true });
    const tmpName = `suggestions.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    const tmpPath = path.join(this.botsRoot, tmpName);
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(this.items, null, 2), "utf8");
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private trimHistory(): void {
    if (this.items.length <= MAX_STORED_SUGGESTIONS) return;
    const openItems = this.items.filter((s) => s.status === "open");
    const dismissedItems = this.items
      .filter((s) => s.status === "dismissed")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const startedItems = this.items
      .filter((s) => s.status === "started")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const minDismissed = Math.min(40, dismissedItems.length);
    const remainingBudget = Math.max(0, MAX_STORED_SUGGESTIONS - openItems.length - minDismissed);
    const extraClosed = [...dismissedItems.slice(minDismissed), ...startedItems].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
    this.items = [...openItems, ...dismissedItems.slice(0, minDismissed), ...extraClosed.slice(0, remainingBudget)];
  }

  list(filter?: BotSuggestionFilter): BotSuggestion[] {
    const out = this.items.filter((item) => {
      if (filter?.conversationId && item.conversationId !== filter.conversationId) return false;
      if (filter?.botId && item.botId !== filter.botId) return false;
      if (filter?.status && filter.status !== "all" && item.status !== filter.status) return false;
      return true;
    });
    return out
      .sort((a, b) => {
        const cmp = b.updatedAt.localeCompare(a.updatedAt);
        return cmp !== 0 ? cmp : b.createdAt.localeCompare(a.createdAt);
      })
      .map((s) => ({ ...s }));
  }

  get(id: string): BotSuggestion | null {
    const found = this.items.find((s) => s.id === id);
    return found ? { ...found } : null;
  }

  addSuggestions(bot: StandingBot, items: RawBotSuggestion[]): BotSuggestion[] {
    if (!Array.isArray(items) || items.length === 0) return [];
    const targetWorkDirNorm = normalizeWorkDir(bot.workDir);
    const scopeExisting = this.items.filter(
      (s) =>
        s.botId === bot.id ||
        (targetWorkDirNorm !== "" && normalizeWorkDir(s.workDir) === targetWorkDirNorm)
    );

    const added: BotSuggestion[] = [];
    for (const rawItem of items) {
      if (added.length >= MAX_SUGGESTIONS_PER_ADD) break;
      const clean = sanitizeRawSuggestion(rawItem);
      if (!clean) continue;

      const isDupExisting = scopeExisting.some((existing) =>
        isDuplicateSuggestionTitle(clean.title, existing.title)
      );
      if (isDupExisting) continue;

      const isDupBatch = added.some((existing) =>
        isDuplicateSuggestionTitle(clean.title, existing.title)
      );
      if (isDupBatch) continue;

      const ts = nowIso();
      const suggestion: BotSuggestion = {
        id: `sug-${crypto.randomBytes(5).toString("hex")}`,
        botId: bot.id,
        botName: bot.name,
        botEmoji: bot.emoji,
        conversationId: bot.conversationId,
        workDir: bot.workDir,
        title: clean.title,
        why: clean.why,
        ask: clean.ask,
        link: clean.link ?? null,
        status: "open",
        dismissReason: null,
        orchestrationId: null,
        createdAt: ts,
        updatedAt: ts,
      };
      this.items.push(suggestion);
      scopeExisting.push(suggestion);
      added.push({ ...suggestion });
    }

    if (added.length > 0) {
      this.trimHistory();
      this.persist();
    }
    return added;
  }

  updateStatus(
    id: string,
    status: BotSuggestionStatus,
    extra?: { dismissReason?: string; orchestrationId?: string }
  ): BotSuggestion | null {
    const item = this.items.find((s) => s.id === id);
    if (!item) return null;
    item.status = status;
    if (extra?.dismissReason !== undefined) {
      item.dismissReason = cleanInlineText(extra.dismissReason, 200) || null;
    }
    if (extra?.orchestrationId !== undefined) {
      item.orchestrationId = extra.orchestrationId.trim() || null;
    }
    item.updatedAt = nowIso();
    this.persist();
    return { ...item };
  }

  remove(id: string): boolean {
    const idx = this.items.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    this.persist();
    return true;
  }

  buildHistoryPromptBlock(botId: string, workDir?: string): string {
    const targetWorkDirNorm = normalizeWorkDir(workDir);
    const scoped = this.items
      .filter(
        (s) =>
          s.botId === botId ||
          (targetWorkDirNorm !== "" && normalizeWorkDir(s.workDir) === targetWorkDirNorm)
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const open = scoped.filter((s) => s.status === "open").slice(0, 12);
    const started = scoped.filter((s) => s.status === "started").slice(0, 12);
    const dismissed = scoped.filter((s) => s.status === "dismissed").slice(0, 12);

    if (open.length === 0 && started.length === 0 && dismissed.length === 0) {
      return "";
    }

    const lines: string[] = [
      "=== 建议箱历史记录（严格去重红线）===",
      "【红线规则】",
      "- `history.dismissed` 中是群主明确忽略的建议：绝对禁止再次提出，即使换种说法、拆细或合并表述也不行！",
      "- `history.open`（待处理）和 `history.started`（已交办）中的建议不要重复提出。",
    ];

    if (open.length > 0) {
      lines.push("history.open（已在建议箱待处理）：");
      for (const s of open) {
        lines.push(`- ${s.title}${s.link ? ` (${s.link})` : ""}`);
      }
    }

    if (started.length > 0) {
      lines.push("history.started（已交办处理）：");
      for (const s of started) {
        lines.push(`- ${s.title}${s.link ? ` (${s.link})` : ""}`);
      }
    }

    if (dismissed.length > 0) {
      lines.push("history.dismissed（群主已忽略，永不再提）：");
      for (const s of dismissed) {
        lines.push(
          `- ${s.title}${s.dismissReason ? `（忽略原因：${s.dismissReason}）` : ""}`
        );
      }
    }

    return lines.join("\n");
  }
}

/* =========================================================================
 * Orca-Style MEMORY.md Auto-Tidy Engine
 * ========================================================================= */

export function isProtectedMemoryLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("#")) return true;
  if (trimmed.includes("创建时间：") || trimmed.includes("创建时间:")) return true;
  if (PROTECTED_TAG_RE.test(trimmed)) return true;
  if (!AUTO_MEMORY_LINE_RE.test(trimmed)) return true;
  return false;
}

function hashMemoryLine(line: string): string {
  return crypto.createHash("sha1").update(line.trim()).digest("hex").slice(0, 4);
}

export function numberAndHashMemory(memoryMd: string): {
  annotated: string;
  entries: NumberedMemoryEntry[];
} {
  const rawLines = memoryMd.split(/\r?\n/);
  const entries: NumberedMemoryEntry[] = [];
  const annotatedLines: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const trimmed = line.trim();
    const isBullet = trimmed.startsWith("- ") || trimmed.startsWith("* ");
    if (isBullet) {
      const ref = `L${i + 1}#${hashMemoryLine(line)}`;
      const isProt = isProtectedMemoryLine(line);
      entries.push({
        ref,
        lineIndex: i,
        text: line,
        protected: isProt,
      });
      annotatedLines.push(
        `${ref} [${isProt ? "保护-不可删改" : "可整理"}] ${line}`
      );
    } else {
      annotatedLines.push(line);
    }
  }

  return {
    annotated: annotatedLines.join("\n"),
    entries,
  };
}

export function buildMemoryTidyPrompt(memoryMd: string): {
  prompt: string;
  eligibleCount: number;
  protectedCount: number;
} {
  const { annotated, entries } = numberAndHashMemory(memoryMd);
  const eligibleCount = entries.filter((e) => !e.protected).length;
  const protectedCount = entries.filter((e) => e.protected).length;
  const maxRemovable = Math.floor(eligibleCount * TIDY_UP_OPS_MAX_LOSS);

  const prompt = [
    "你是常驻 Bot 的记忆整理引擎，请对下面的 MEMORY.md 做轻度、保守的去重与归档整理。",
    "",
    "【强制安全规则】",
    "1. 标有 `[保护-不可删改]` 的条目（含标题、创建时间、群主规则、非自动时间戳条目）绝对禁止出现在任何操作中。",
    `2. 当前共有 ${eligibleCount} 条 \`[可整理]\` 条目，必须保留至少 75%（本次最多允许净删减 ${maxRemovable} 条），严禁大面积清空记忆。`,
    "3. 每条引用必须精确使用行首的 `L<行号>#<4位哈希>` 标识。",
    "4. 支持的操作类型：",
    '   - `merge`：合并 2 条及以上高度重复的条目，给出精炼的 `replacement`（无需自带时间戳）。',
    '   - `retire`：淘汰已明显过期/无效的冗余条目。',
    '   - `demote`：将低优先级历史事实降级归档（可提供简短 `replacement`）。',
    "5. 如果没有需要整理的冗余条目，输出空数组 `[]`。",
    "",
    "请仅输出一个 fenced JSON 代码块：",
    "```memory-tidy",
    '[{"op":"merge","lines":["L5#a1b2","L8#c3d4"],"replacement":"合并后的精炼记忆","reason":"内容重复"}]',
    "```",
    "",
    "=== 带编号与哈希的 MEMORY.md ===",
    annotated,
  ].join("\n");

  return { prompt, eligibleCount, protectedCount };
}

export function parseMemoryTidyOps(raw: string): MemoryTidyOp[] {
  const m = MEMORY_TIDY_BLOCK_RE.exec(raw);
  if (!m?.[1]) return [];
  const parsed = parseJsonLenient(m[1]);
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).ops)
      ? ((parsed as Record<string, unknown>).ops as unknown[])
      : null;
  if (!arr) return [];

  const ops: MemoryTidyOp[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const op = rec.op;
    if (op !== "merge" && op !== "retire" && op !== "demote") continue;
    if (!Array.isArray(rec.lines)) continue;
    const lines = rec.lines
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
    if (lines.length === 0) continue;
    const replacement =
      typeof rec.replacement === "string" && rec.replacement.trim()
        ? rec.replacement.replace(/\r?\n/g, " ").trim()
        : undefined;
    const reason =
      typeof rec.reason === "string" && rec.reason.trim()
        ? rec.reason.replace(/\r?\n/g, " ").trim()
        : undefined;
    ops.push({ op, lines, replacement, reason });
  }
  return ops;
}

function extractBodyForDemote(line: string): string {
  const m = AUTO_MEMORY_LINE_RE.exec(line.trim());
  const body = (m ? m[2] : line.trim().replace(/^[-*]\s+/, ""))
    .replace(/^\[归档\]\s*/, "")
    .trim();
  return body.length > 90 ? `${body.slice(0, 87)}...` : body;
}

export function applyMemoryTidyOps(
  memoryMd: string,
  ops: MemoryTidyOp[],
  maxLossRatio = TIDY_UP_OPS_MAX_LOSS
): MemoryTidyResult {
  const { entries } = numberAndHashMemory(memoryMd);
  const eligibleCount = entries.filter((e) => !e.protected).length;
  const protectedCount = entries.filter((e) => e.protected).length;

  if (eligibleCount < MIN_ELIGIBLE_FOR_TIDY) {
    return {
      ok: false,
      skippedReason: `记忆条目较少（<${MIN_ELIGIBLE_FOR_TIDY} 条可整理项），无需压缩`,
      beforeCount: eligibleCount,
      afterCount: eligibleCount,
      appliedOps: 0,
      protectedCount,
      memory: memoryMd,
    };
  }

  if (!Array.isArray(ops) || ops.length === 0) {
    return {
      ok: true,
      beforeCount: eligibleCount,
      afterCount: eligibleCount,
      appliedOps: 0,
      protectedCount,
      memory: memoryMd,
    };
  }

  const byRef = new Map<string, NumberedMemoryEntry>();
  for (const e of entries) {
    byRef.set(e.ref, e);
  }

  const stamp = formatMemoryStamp();
  const touched = new Set<number>();
  const replacements = new Map<number, string>();
  const removals = new Set<number>();
  let appliedOps = 0;

  for (const op of ops) {
    // Resolve only exact-hash, non-protected, untouched entries
    const resolved: NumberedMemoryEntry[] = [];
    const seenInOp = new Set<number>();
    for (const ref of op.lines) {
      const entry = byRef.get(ref.trim());
      if (!entry) continue;
      if (entry.protected) continue;
      if (touched.has(entry.lineIndex) || seenInOp.has(entry.lineIndex)) continue;
      seenInOp.add(entry.lineIndex);
      resolved.push(entry);
    }

    if (op.op === "merge") {
      const rep = op.replacement?.replace(/\r?\n/g, " ").trim();
      if (resolved.length < 2 || !rep) continue;
      const [first, ...rest] = resolved;
      touched.add(first.lineIndex);
      replacements.set(first.lineIndex, `- [${stamp}] ${rep}`);
      for (const r of rest) {
        touched.add(r.lineIndex);
        removals.add(r.lineIndex);
      }
      appliedOps += 1;
    } else if (op.op === "retire") {
      if (resolved.length < 1) continue;
      for (const r of resolved) {
        touched.add(r.lineIndex);
        removals.add(r.lineIndex);
      }
      appliedOps += 1;
    } else if (op.op === "demote") {
      if (resolved.length < 1) continue;
      const customRep = op.replacement?.replace(/\r?\n/g, " ").trim();
      for (let i = 0; i < resolved.length; i += 1) {
        const entry = resolved[i];
        const summary = (i === 0 && customRep) ? customRep : extractBodyForDemote(entry.text);
        touched.add(entry.lineIndex);
        replacements.set(entry.lineIndex, `- [${stamp}] [归档] ${summary}`);
      }
      appliedOps += 1;
    }
  }

  const maxAllowedLoss = Math.floor(eligibleCount * maxLossRatio);
  const netLoss = removals.size;
  if (netLoss > maxAllowedLoss) {
    const pct = Math.round(maxLossRatio * 100);
    return {
      ok: false,
      skippedReason: `本次整理拟删减 ${netLoss} 条，超过 ${pct}% 保护上限（最多允许删减 ${maxAllowedLoss} 条 / 共 ${eligibleCount} 条可整理项），已拒绝执行`,
      beforeCount: eligibleCount,
      afterCount: eligibleCount,
      appliedOps: 0,
      protectedCount,
      memory: memoryMd,
    };
  }

  if (appliedOps === 0) {
    return {
      ok: true,
      beforeCount: eligibleCount,
      afterCount: eligibleCount,
      appliedOps: 0,
      protectedCount,
      memory: memoryMd,
    };
  }

  const originalLines = memoryMd.split(/\r?\n/);
  const nextLines: string[] = [];
  for (let i = 0; i < originalLines.length; i += 1) {
    if (removals.has(i)) continue;
    if (replacements.has(i)) {
      nextLines.push(replacements.get(i)!);
    } else {
      nextLines.push(originalLines[i]);
    }
  }

  return {
    ok: true,
    beforeCount: eligibleCount,
    afterCount: eligibleCount - netLoss,
    appliedOps,
    protectedCount,
    memory: nextLines.join("\n"),
  };
}
