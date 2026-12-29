import fs from "node:fs";
import path from "node:path";
import { classifyFileKind, estimateTokens, parseLocalFile, type ParsedDocument } from "./docParser.ts";
import type {
  AgentId,
  ContextPackFileEntry,
  ContextPackSnapshot,
  ParsedDocKind,
  UploadedParseMeta,
} from "./types.ts";

export interface ScannedProjectFile {
  relativePath: string;
  absPath: string;
  name: string;
  ext: string;
  kind: ParsedDocKind;
  size: number;
  mtimeMs: number;
}

export interface ParsedAttachmentInfo extends UploadedParseMeta {
  content?: string;
}

export interface ExtractedQueryKeywords {
  filenames: string[];
  extensions: string[];
  tokens: string[];
  slideNumbers: number[];
  allTerms: string[];
}

const MAX_UPLOAD_PARSE_BYTES = 25 * 1024 * 1024;
const FULL_PARSE_CACHE_CHARS = 120_000;
const MAX_PARSE_CACHE_ENTRIES = 128;

interface CachedParsedEntry {
  size: number;
  mtimeMs: number;
  doc: ParsedDocument;
}

const parsedFileCache = new Map<string, CachedParsedEntry>();

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".hub-worktrees",
  "dist",
  "build",
  ".next",
  "__pycache__",
  ".venv",
  "target",
  "coverage",
]);

const RICH_DOC_KINDS = new Set<ParsedDocKind>(["pptx", "docx", "pdf", "xlsx"]);

const EN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "have",
  "been",
  "will",
  "are",
  "was",
  "were",
  "not",
  "but",
  "you",
  "your",
  "can",
  "all",
  "any",
  "how",
  "what",
  "why",
  "who",
  "when",
  "where",
  "please",
  "help",
  "about",
  "just",
  "some",
  "more",
  "only",
  "than",
  "then",
  "also",
  "does",
  "did",
  "use",
  "using",
  "show",
  "tell",
  "give",
  "make",
  "need",
  "want",
  "look",
  "check",
  "file",
  "files",
  "code",
]);

const CN_STOPWORDS = new Set([
  "帮我",
  "帮忙",
  "请帮",
  "请问",
  "一下",
  "这个",
  "那个",
  "这些",
  "那些",
  "怎么",
  "什么",
  "如何",
  "为什么",
  "可以",
  "能否",
  "需要",
  "应该",
  "关于",
  "以及",
  "或者",
  "并且",
  "因为",
  "所以",
  "如果",
  "但是",
  "然后",
  "里面",
  "其中",
  "目前",
  "现在",
  "已经",
  "没有",
  "不是",
  "就是",
  "还是",
  "进行",
  "看看",
  "分析",
  "总结",
  "修改",
  "查看",
  "告诉",
  "文件",
  "内容",
  "项目",
  "目录",
  "问题",
  "这里",
  "那里",
  "一下吧",
  "告诉我",
  "有什么",
  "有没有",
  "是什么",
  "怎么做",
  "怎样",
  "是否",
  "我们",
  "你们",
  "他们",
  "它们",
  "一下这",
  "里的",
  "中的",
  "上的",
  "下的",
]);

const CN_SPLIT_PARTICLES_RE = /[的了在是我你他它们和与或对把被给让从到中上下里呢吗吧啊呀哦嗯嘛，。！？、；：（）【】《》“”‘’\s]+/g;

function toPosixRelative(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).replace(/\\/g, "/");
}

function isPathInsideRoot(rootDir: string, candidateAbs: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normCandidate = path.resolve(candidateAbs);
  if (process.platform === "win32") {
    const r = normRoot.toLowerCase();
    const c = normCandidate.toLowerCase();
    return c === r || c.startsWith(`${r}${path.sep}`);
  }
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`);
}

function resolveSafeFileInsideRoot(rootDir: string, relOrPath: string): string | null {
  if (!relOrPath || relOrPath.includes("\0")) return null;
  const resolvedRoot = path.resolve(rootDir);
  const normalizedInput = relOrPath.replace(/\\/g, "/").trim();
  if (!normalizedInput) return null;

  const candidate = path.resolve(resolvedRoot, normalizedInput);
  if (!isPathInsideRoot(resolvedRoot, candidate) || candidate === resolvedRoot) {
    return null;
  }

  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathInsideRoot(realRoot, realCandidate) || realCandidate === realRoot) {
      return null;
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    return candidate;
  } catch {
    return null;
  }
}

function fileSortPriority(file: ScannedProjectFile): number {
  if (RICH_DOC_KINDS.has(file.kind)) return 0;
  if (/^readme(\.|$)/i.test(file.name)) return 1;
  if (file.kind === "text") return 2;
  if (file.kind === "image") return 3;
  return 4;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getCachedParsedDoc(filePath: string): ParsedDocument {
  const absPath = path.resolve(filePath);
  const name = path.basename(absPath);
  const ext = path.extname(name).toLowerCase();
  const kind = classifyFileKind(absPath);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch (err) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: 0,
      text: "",
      chars: 0,
      summary: "文件不存在或无法读取",
      truncated: false,
      warning: err instanceof Error ? err.message : "无法读取文件",
    };
  }

  if (!stat.isFile()) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: stat.size,
      text: "",
      chars: 0,
      summary: "非普通文件",
      truncated: false,
      warning: "目标路径不是普通文件",
    };
  }

  if (stat.size > MAX_UPLOAD_PARSE_BYTES) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: stat.size,
      text: "",
      chars: 0,
      summary: `超大文件（${formatByteSize(stat.size)}）`,
      truncated: false,
      warning: `文件体积 ${formatByteSize(stat.size)} 超过 25 MB 上限，已跳过本地解析`,
    };
  }

  const cacheKey = process.platform === "win32" ? absPath.toLowerCase() : absPath;
  const cached = parsedFileCache.get(cacheKey);
  if (cached && cached.size === stat.size && Math.abs(cached.mtimeMs - stat.mtimeMs) < 0.5) {
    // Refresh insertion order for LRU eviction
    parsedFileCache.delete(cacheKey);
    parsedFileCache.set(cacheKey, cached);
    return cached.doc;
  }

  const doc = parseLocalFile(absPath, { maxChars: FULL_PARSE_CACHE_CHARS });
  if (parsedFileCache.size >= MAX_PARSE_CACHE_ENTRIES) {
    const oldestKey = parsedFileCache.keys().next().value;
    if (oldestKey) parsedFileCache.delete(oldestKey);
  }
  parsedFileCache.set(cacheKey, {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    doc,
  });
  return doc;
}

export function inspectSingleUploadedFile(filePath: string): Omit<ParsedAttachmentInfo, "content"> {
  const doc = getCachedParsedDoc(filePath);
  if (doc.kind === "image") {
    return {
      path: doc.path,
      name: doc.name,
      kind: "image",
      parsed: false,
      chars: 0,
      truncated: false,
      ...(doc.warning ? { warning: doc.warning } : {}),
    };
  }
  if (doc.kind === "binary") {
    return {
      path: doc.path,
      name: doc.name,
      kind: "binary",
      parsed: false,
      chars: 0,
      truncated: false,
      ...(doc.warning ? { warning: doc.warning } : {}),
    };
  }

  const hasText = doc.text.trim().length > 0;
  return {
    path: doc.path,
    name: doc.name,
    kind: doc.kind,
    parsed: hasText,
    chars: hasText ? doc.chars : 0,
    truncated: doc.truncated,
    ...(doc.warning ? { warning: doc.warning } : {}),
  };
}

export function parseUploadedAttachments(
  attachmentPaths: string[],
  opts?: { isForeignBrain?: boolean; totalMaxChars?: number; perFileMaxChars?: number }
): { promptSection: string; items: ParsedAttachmentInfo[] } {
  const isForeignBrain = Boolean(opts?.isForeignBrain);
  const totalMaxChars = Math.max(200, opts?.totalMaxChars ?? 10_000);
  const perFileMaxChars = Math.max(100, opts?.perFileMaxChars ?? 5_000);

  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const raw of attachmentPaths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    uniquePaths.push(resolved);
  }

  if (uniquePaths.length === 0) {
    return { promptSection: "", items: [] };
  }

  const headerLine = "【用户本次上传附件内容（本地零额度解析）】";
  const footerLine = "【上传附件结束】";
  const wrapperOverhead = headerLine.length + footerLine.length + 4;
  let remainingBudget = Math.max(120, totalMaxChars - wrapperOverhead);

  const items: ParsedAttachmentInfo[] = [];
  const blocks: string[] = [];

  const pushBlock = (block: string): boolean => {
    const sep = blocks.length > 0 ? 2 : 0;
    if (block.length + sep <= remainingBudget) {
      blocks.push(block);
      remainingBudget -= block.length + sep;
      return true;
    }
    if (remainingBudget > sep + 48) {
      const suffix = "…（已达总字数上限）";
      const clipped = `${block.slice(0, Math.max(0, remainingBudget - sep - suffix.length))}${suffix}`;
      blocks.push(clipped);
      remainingBudget = 0;
      return true;
    }
    return false;
  };

  for (const absPath of uniquePaths) {
    const doc = getCachedParsedDoc(absPath);

    if (doc.kind === "image") {
      items.push({
        path: doc.path,
        name: doc.name,
        kind: "image",
        parsed: false,
        chars: 0,
        truncated: false,
        ...(doc.warning ? { warning: doc.warning } : {}),
      });
      const imgLine = isForeignBrain
        ? `[图片附件: ${doc.name}（本机文件，网页会话无法直读像素，如涉及图中内容请以文字描述补充）]`
        : `[图片附件: ${doc.name} | 本机路径: ${doc.path}]`;
      pushBlock(imgLine);
      continue;
    }

    const hasText = doc.kind !== "binary" && doc.text.trim().length > 0;
    if (!hasText) {
      const warn = doc.warning || (doc.kind === "binary" ? "该格式暂不支持纯本地文本提取" : "未提取到可读文本内容");
      items.push({
        path: doc.path,
        name: doc.name,
        kind: doc.kind,
        parsed: false,
        chars: 0,
        truncated: false,
        warning: warn,
      });
      const note = isForeignBrain
        ? `- 附件：${doc.name}（${doc.kind}）— ${warn}`
        : `- 附件：${doc.name}（${doc.kind}）— ${warn} | 本机路径：${doc.path}`;
      pushBlock(note);
      continue;
    }

    const sectionHeader = isForeignBrain
      ? `=== 附件：${doc.name}（${doc.summary}）===`
      : `=== 附件：${doc.name}（${doc.summary} | 本机路径：${doc.path}）===`;
    const warningPrefix = doc.warning ? `[提示] ${doc.warning}\n` : "";
    const sep = blocks.length > 0 ? 2 : 0;
    const overhead = sep + sectionHeader.length + 1 + warningPrefix.length;
    const allowedBody = Math.min(perFileMaxChars, remainingBudget - overhead);

    if (allowedBody < 60) {
      const budgetWarn = doc.warning
        ? `${doc.warning}；已达附件总字数预算上限，未展开正文`
        : "已达附件总字数预算上限，未展开正文";
      items.push({
        path: doc.path,
        name: doc.name,
        kind: doc.kind,
        parsed: true,
        chars: 0,
        truncated: true,
        warning: budgetWarn,
        content: "",
      });
      pushBlock(`- 附件：${doc.name}（${doc.summary}，已达总字数上限，省略正文）`);
      continue;
    }

    let content = doc.text;
    let truncated = doc.truncated;
    if (content.length > allowedBody) {
      const suffix = `\n...（已按预算截断，原长 ${doc.text.length} 字）`;
      const sliceLen = Math.max(0, allowedBody - suffix.length);
      content = `${content.slice(0, sliceLen)}${suffix}`;
      truncated = true;
    }

    items.push({
      path: doc.path,
      name: doc.name,
      kind: doc.kind,
      parsed: true,
      chars: content.length,
      truncated,
      ...(doc.warning ? { warning: doc.warning } : {}),
      content,
    });

    const fullBlock = `${sectionHeader}\n${warningPrefix}${content}`;
    blocks.push(fullBlock);
    remainingBudget = Math.max(0, remainingBudget - (sep + fullBlock.length));
  }

  let promptSection = blocks.length > 0 ? [headerLine, blocks.join("\n\n"), footerLine].join("\n") : "";
  if (promptSection.length > totalMaxChars) {
    const suffix = `\n...（已截断）\n${footerLine}`;
    promptSection = `${promptSection.slice(0, Math.max(0, totalMaxChars - suffix.length))}${suffix}`;
  }

  return { promptSection, items };
}

export function extractQueryKeywords(query?: string): ExtractedQueryKeywords {
  const empty: ExtractedQueryKeywords = {
    filenames: [],
    extensions: [],
    tokens: [],
    slideNumbers: [],
    allTerms: [],
  };
  if (!query || !query.trim()) return empty;

  const raw = query.trim();
  const filenames = new Set<string>();
  const extensions = new Set<string>();
  const tokens = new Set<string>();
  const slideNumbers = new Set<number>();

  // 1. Slide / page number hints: 第18页 / 第 18 页 / slide 18 / page 18 / p18
  const slideRe = /(?:第\s*(\d{1,4})\s*[页张节章节]|(?:slide|page|sheet)\s*#?\s*(\d{1,4})|\bp(\d{1,4})\b)/gi;
  let sm: RegExpExecArray | null;
  while ((sm = slideRe.exec(raw)) !== null) {
    const numStr = sm[1] ?? sm[2] ?? sm[3];
    const num = Number.parseInt(numStr, 10);
    if (Number.isInteger(num) && num > 0 && num <= 2000) {
      slideNumbers.add(num);
    }
  }

  // 2. Explicit filenames / relative paths (e.g. calc_profit.js, server/terminal.ts, deck.pptx)
  const fileRe = /([a-zA-Z0-9_\-./\\]+\.[a-zA-Z0-9]{1,8})(?![a-zA-Z0-9_])/g;
  let fm: RegExpExecArray | null;
  while ((fm = fileRe.exec(raw)) !== null) {
    const candidate = fm[1].replace(/\\/g, "/").replace(/^\.\//, "");
    const lower = candidate.toLowerCase();
    const ext = path.posix.extname(lower);
    if (!ext || /^\.\d+$/.test(ext)) continue; // skip version numbers like 1.5
    filenames.add(lower);
    const base = path.posix.basename(lower);
    filenames.add(base);
    extensions.add(ext);
    const stem = base.slice(0, -ext.length);
    if (stem.length >= 2) {
      tokens.add(stem);
      for (const part of stem.split(/[_\-.]+/)) {
        if (part.length >= 2 && !EN_STOPWORDS.has(part)) tokens.add(part);
      }
    }
  }

  // 3. Standalone extensions & format hints
  const extRe = /(?:^|[\s,，。！？(（/])(\.[a-zA-Z][a-zA-Z0-9]{0,7})(?![a-zA-Z0-9])/g;
  let em: RegExpExecArray | null;
  while ((em = extRe.exec(raw)) !== null) {
    extensions.add(em[1].toLowerCase());
  }
  if (/\b(?:pptx?|幻灯片|演示文稿)\b|(?<![a-z])ppt(?![a-z])|幻灯片/i.test(raw)) extensions.add(".pptx");
  if (/\bdocx?\b|word文档|word\s*报告/i.test(raw)) extensions.add(".docx");
  if (/\bxlsx?\b|excel|工作表/i.test(raw)) extensions.add(".xlsx");
  if (/\bpdf\b/i.test(raw)) extensions.add(".pdf");

  // 4. English / numeric tokens >= 2 chars (with camelCase & snake_case decomposition)
  const enRe = /[a-zA-Z0-9_][a-zA-Z0-9_-]{1,}/g;
  let tm: RegExpExecArray | null;
  while ((tm = enRe.exec(raw)) !== null) {
    const rawTok = tm[0];
    const lower = rawTok.toLowerCase();
    if (!EN_STOPWORDS.has(lower) && lower.length >= 2) {
      tokens.add(lower);
    }
    // Split camelCase and snake/kebab into sub-tokens >= 2 chars
    const splitParts = rawTok
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[_\-\s]+/);
    for (const part of splitParts) {
      const p = part.toLowerCase();
      if (p.length >= 2 && !EN_STOPWORDS.has(p)) {
        tokens.add(p);
      }
    }
  }

  // 5. Chinese 2-4 char chunks minus common stopwords
  const cnTerms = new Set<string>();
  const cnRuns = raw.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cnRuns) {
    const segments = run.split(CN_SPLIT_PARTICLES_RE).filter((s) => s.length >= 2);
    for (const seg of segments) {
      // Strip leading/trailing common stopwords from segment
      let cleaned = seg;
      for (const sw of CN_STOPWORDS) {
        if (cleaned.length > sw.length + 1 && cleaned.startsWith(sw)) {
          cleaned = cleaned.slice(sw.length);
        }
        if (cleaned.length > sw.length + 1 && cleaned.endsWith(sw)) {
          cleaned = cleaned.slice(0, -sw.length);
        }
      }
      if (cleaned.length < 2) continue;
      if (cleaned.length <= 4) {
        if (!CN_STOPWORDS.has(cleaned)) cnTerms.add(cleaned);
        if (cleaned.length >= 3) {
          for (let i = 0; i <= cleaned.length - 2; i += 1) {
            const sub2 = cleaned.slice(i, i + 2);
            if (!CN_STOPWORDS.has(sub2)) cnTerms.add(sub2);
          }
        }
      } else {
        // Generate 4, 3, 2 char chunks from longer Chinese phrases
        for (const n of [4, 3, 2]) {
          for (let i = 0; i <= cleaned.length - n; i += 1) {
            const chunk = cleaned.slice(i, i + n);
            if (!CN_STOPWORDS.has(chunk)) cnTerms.add(chunk);
          }
        }
      }
    }
  }

  // Prioritize longer Chinese chunks first and cap total keyword count for speed
  const sortedCn = [...cnTerms].sort((a, b) => b.length - a.length).slice(0, 28);
  const sortedEn = [...tokens].sort((a, b) => b.length - a.length).slice(0, 24);
  const filenameList = [...filenames].slice(0, 12);
  const extList = [...extensions].slice(0, 8);
  const slideList = [...slideNumbers].slice(0, 8);

  const allTerms = Array.from(new Set([...filenameList, ...sortedEn, ...sortedCn])).slice(0, 48);

  return {
    filenames: filenameList,
    extensions: extList,
    tokens: Array.from(new Set([...sortedEn, ...sortedCn])),
    slideNumbers: slideList,
    allTerms,
  };
}

function countOccurrences(haystackLower: string, needleLower: string, maxCount = 6): number {
  if (!needleLower || !haystackLower) return 0;
  let count = 0;
  let idx = 0;
  while (count < maxCount) {
    const found = haystackLower.indexOf(needleLower, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needleLower.length;
  }
  return count;
}

function scoreTextForKeywords(text: string, kw: ExtractedQueryKeywords): number {
  if (!text) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  let distinctHits = 0;

  for (const num of kw.slideNumbers) {
    const slidePattern = new RegExp(`(?:第\\s*${num}\\s*页|\\bslide\\s*${num}\\b|\\bpage\\s*${num}\\b)`, "i");
    if (slidePattern.test(text)) {
      score += 65;
      distinctHits += 1;
    }
  }

  for (const term of kw.allTerms) {
    const hits = countOccurrences(lower, term, 5);
    if (hits > 0) {
      distinctHits += 1;
      const lenWeight = term.length >= 4 ? 14 : term.length === 3 ? 11 : 8;
      score += lenWeight + (hits - 1) * 2;
    }
  }

  // Reward matching multiple distinct query terms in the same block
  if (distinctHits >= 2) {
    score += distinctHits * 6;
  }
  return score;
}

function scoreFilePathForQuery(file: ScannedProjectFile, kw: ExtractedQueryKeywords): number {
  const relLower = file.relativePath.toLowerCase();
  const nameLower = file.name.toLowerCase();
  const stemLower = file.ext ? nameLower.slice(0, -file.ext.length) : nameLower;
  let score = 0;

  for (const fn of kw.filenames) {
    if (relLower === fn || nameLower === fn) {
      score += 120;
    } else if (relLower.endsWith(`/${fn}`) || nameLower.includes(fn)) {
      score += 80;
    }
  }

  if (file.ext && kw.extensions.includes(file.ext)) {
    score += 22;
  }

  for (const term of kw.allTerms) {
    if (stemLower === term) {
      score += 55;
    } else if (nameLower.includes(term)) {
      score += 24;
    } else if (relLower.includes(term)) {
      score += 14;
    }
  }

  if (RICH_DOC_KINDS.has(file.kind)) score += 10;
  else if (/^readme(\.|$)/i.test(file.name)) score += 4;

  return score;
}

function extractWindowExcerpt(fullText: string, kw: ExtractedQueryKeywords, budget: number): string {
  const lines = fullText.split(/\r?\n/);
  const scoredLines: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineScore = scoreTextForKeywords(lines[i], kw);
    if (lineScore > 0) {
      scoredLines.push({ idx: i, score: lineScore });
    }
  }

  if (scoredLines.length === 0) {
    const suffix = `\n...（已截断，原长 ${fullText.length} 字）`;
    return `${fullText.slice(0, Math.max(0, budget - suffix.length))}${suffix}`;
  }

  // Group top-scoring lines into non-overlapping context windows
  scoredLines.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const pickedRanges: Array<{ start: number; end: number; score: number }> = [];
  const contextRadius = 10;

  for (const hit of scoredLines) {
    if (pickedRanges.length >= 6) break;
    const start = Math.max(0, hit.idx - contextRadius);
    const end = Math.min(lines.length - 1, hit.idx + contextRadius);
    const overlaps = pickedRanges.find((r) => !(end < r.start - 2 || start > r.end + 2));
    if (overlaps) {
      overlaps.start = Math.min(overlaps.start, start);
      overlaps.end = Math.max(overlaps.end, end);
      overlaps.score += hit.score;
    } else {
      pickedRanges.push({ start, end, score: hit.score });
    }
  }

  // Pick ranges by score until budget fills, then output in document order
  pickedRanges.sort((a, b) => b.score - a.score);
  const sep = "\n...（已按提问关键词跳过无关片段）...\n";
  const chosen: Array<{ start: number; end: number; text: string }> = [];
  let used = 0;

  // Keep a small leading preview if budget is comfortable and range 0 isn't already covered
  const headCap = budget >= 1600 ? Math.min(260, Math.floor(budget * 0.16)) : 0;
  let headPrefix = "";
  if (headCap > 0 && !pickedRanges.some((r) => r.start === 0)) {
    headPrefix = fullText.slice(0, headCap).trimEnd();
    used += headPrefix.length + sep.length;
  }

  for (const r of pickedRanges) {
    const rawRangeText = lines.slice(r.start, r.end + 1).join("\n");
    const overhead = chosen.length > 0 || headPrefix ? sep.length : 0;
    const avail = budget - used - overhead;
    if (avail < 120) break;

    if (rawRangeText.length <= avail) {
      chosen.push({ start: r.start, end: r.end, text: rawRangeText });
      used += overhead + rawRangeText.length;
    } else {
      // Center around the highest-scoring line inside this range
      const bestLine = scoredLines.find((s) => s.idx >= r.start && s.idx <= r.end)?.idx ?? r.start;
      const bestOffsetInRange = lines.slice(r.start, bestLine).join("\n").length;
      const half = Math.floor((avail - 20) / 2);
      const startChar = Math.max(0, Math.min(rawRangeText.length - avail, bestOffsetInRange - half));
      const slice = rawRangeText.slice(startChar, startChar + avail);
      chosen.push({ start: r.start, end: r.end, text: slice });
      used += overhead + slice.length;
      break;
    }
  }

  chosen.sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  if (headPrefix) parts.push(headPrefix);
  for (const c of chosen) parts.push(c.text);

  let joined = parts.join(sep);
  if (joined.length > budget) {
    const suffix = "\n...（已截断）";
    joined = `${joined.slice(0, Math.max(0, budget - suffix.length))}${suffix}`;
  }
  return joined;
}

function selectRelevantExcerpt(
  fullText: string,
  kw: ExtractedQueryKeywords,
  budget: number
): { text: string; truncated: boolean } {
  if (fullText.length <= budget) {
    return { text: fullText, truncated: false };
  }

  // Split by Markdown heading / slide / sheet markers when structured sections exist
  const sectionStarts: number[] = [];
  const headingRe = /^#{1,4}\s+.+$/gm;
  let hm: RegExpExecArray | null;
  while ((hm = headingRe.exec(fullText)) !== null) {
    sectionStarts.push(hm.index);
  }

  if (sectionStarts.length >= 2) {
    const sections: Array<{ index: number; text: string; score: number }> = [];
    if (sectionStarts[0] > 0) {
      const preamble = fullText.slice(0, sectionStarts[0]).trim();
      if (preamble) {
        sections.push({ index: 0, text: preamble, score: scoreTextForKeywords(preamble, kw) });
      }
    }
    for (let i = 0; i < sectionStarts.length; i += 1) {
      const start = sectionStarts[i];
      const end = i + 1 < sectionStarts.length ? sectionStarts[i + 1] : fullText.length;
      const body = fullText.slice(start, end).trim();
      if (!body) continue;
      sections.push({
        index: sections.length,
        text: body,
        score: scoreTextForKeywords(body, kw),
      });
    }

    const matching = sections.filter((s) => s.score > 0);
    if (matching.length > 0) {
      // Pick highest-scoring sections first, then restore original order
      const ranked = [...matching].sort((a, b) => b.score - a.score || a.index - b.index);
      const sep = "\n\n...（已按提问关键词跳过无关片段）...\n\n";
      const chosen: Array<{ index: number; text: string }> = [];
      let used = 0;

      for (const sec of ranked) {
        const overhead = chosen.length > 0 ? sep.length : 0;
        const avail = budget - used - overhead;
        if (avail < 120) break;

        if (sec.text.length <= avail) {
          chosen.push({ index: sec.index, text: sec.text });
          used += overhead + sec.text.length;
        } else {
          // Single matching section exceeds remaining budget -> extract matching window inside it
          const innerExcerpt = extractWindowExcerpt(sec.text, kw, avail);
          chosen.push({ index: sec.index, text: innerExcerpt });
          used += overhead + innerExcerpt.length;
          break;
        }
      }

      // If plenty of budget remains and first section (title/overview) wasn't picked, include it for context
      if (sections.length > 0 && !chosen.some((c) => c.index === 0)) {
        const first = sections[0];
        const overhead = chosen.length > 0 ? sep.length : 0;
        if (first.text.length + overhead <= budget - used && first.text.length <= Math.floor(budget * 0.35)) {
          chosen.push({ index: first.index, text: first.text });
        }
      }

      chosen.sort((a, b) => a.index - b.index);
      let joined = chosen.map((c) => c.text).join(sep);
      if (joined.length > budget) {
        const suffix = "\n...（已截断）";
        joined = `${joined.slice(0, Math.max(0, budget - suffix.length))}${suffix}`;
      }
      return { text: joined, truncated: true };
    }
  }

  return {
    text: extractWindowExcerpt(fullText, kw, budget),
    truncated: true,
  };
}

export function scanProjectFiles(
  workDir: string,
  opts?: { maxFiles?: number; maxDepth?: number }
): ScannedProjectFile[] {
  const maxFiles = Math.max(1, opts?.maxFiles ?? 120);
  const maxDepth = Math.max(0, opts?.maxDepth ?? 5);
  const rootDir = path.resolve(workDir);

  if (!fs.existsSync(rootDir)) return [];
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(rootDir);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  let realRoot = rootDir;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    // keep rootDir
  }

  const results: ScannedProjectFile[] = [];
  const rawScanCap = Math.max(maxFiles * 8, 1200);

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || results.length >= rawScanCap) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= rawScanCap) break;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(path.join(dir, name), depth + 1);
        continue;
      }

      if (entry.isSymbolicLink()) continue;
      if (!entry.isFile()) continue;

      const absPath = path.join(dir, name);
      if (!isPathInsideRoot(rootDir, absPath)) continue;

      try {
        const realAbs = fs.realpathSync(absPath);
        if (!isPathInsideRoot(realRoot, realAbs)) continue;
        const stat = fs.statSync(absPath);
        if (!stat.isFile()) continue;
        const ext = path.extname(name).toLowerCase();
        results.push({
          relativePath: toPosixRelative(rootDir, absPath),
          absPath,
          name,
          ext,
          kind: classifyFileKind(absPath),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // skip unreadable file
      }
    }
  };

  walk(rootDir, 0);

  results.sort((a, b) => {
    const pa = fileSortPriority(a);
    const pb = fileSortPriority(b);
    if (pa !== pb) return pa - pb;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.relativePath.localeCompare(b.relativePath);
  });

  return results.slice(0, maxFiles);
}

export function buildContextPack(
  workDir: string,
  opts?: { selectedPaths?: string[]; maxChars?: number; perFileMaxChars?: number; query?: string }
): ContextPackSnapshot {
  const rootDir = path.resolve(workDir);
  const maxChars = Math.max(400, opts?.maxChars ?? 12000);
  const perFileMaxChars = Math.max(200, opts?.perFileMaxChars ?? 4500);
  const queryKeywords = extractQueryKeywords(opts?.query);
  const hasQuery =
    queryKeywords.allTerms.length > 0 ||
    queryKeywords.extensions.length > 0 ||
    queryKeywords.slideNumbers.length > 0;
  const scanned = scanProjectFiles(rootDir);

  const byRel = new Map<string, ScannedProjectFile>();
  for (const item of scanned) {
    byRel.set(item.relativePath, item);
  }

  const explicitMode = Array.isArray(opts?.selectedPaths) && opts.selectedPaths.length > 0;
  const candidateFiles: ScannedProjectFile[] = [];
  const seenRel = new Set<string>();

  if (explicitMode) {
    for (const rawPath of opts!.selectedPaths!) {
      const safeAbs = resolveSafeFileInsideRoot(rootDir, rawPath);
      if (!safeAbs) continue;
      const rel = toPosixRelative(rootDir, safeAbs);
      if (seenRel.has(rel)) continue;
      seenRel.add(rel);

      const existing = byRel.get(rel);
      if (existing) {
        candidateFiles.push(existing);
      } else {
        try {
          const stat = fs.statSync(safeAbs);
          const name = path.basename(safeAbs);
          const item: ScannedProjectFile = {
            relativePath: rel,
            absPath: safeAbs,
            name,
            ext: path.extname(name).toLowerCase(),
            kind: classifyFileKind(safeAbs),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          };
          byRel.set(rel, item);
          candidateFiles.push(item);
        } catch {
          // ignore unreadable
        }
      }
    }
  } else {
    for (const item of scanned) {
      if (item.kind === "binary") continue;
      candidateFiles.push(item);
    }
  }

  // When a query is supplied, score files by path/name + mtime-cached body content hits
  const preParsedByRel = new Map<string, ParsedDocument>();
  if (hasQuery && candidateFiles.length > 0) {
    const scored = candidateFiles.map((file, origIdx) => {
      let score = scoreFilePathForQuery(file, queryKeywords);
      if (file.kind !== "image" && file.kind !== "binary" && file.size <= 5 * 1024 * 1024) {
        const doc = getCachedParsedDoc(file.absPath);
        preParsedByRel.set(file.relativePath, doc);
        if (doc.text) {
          score += scoreTextForKeywords(doc.text, queryKeywords);
        }
      }
      return { file, score, origIdx };
    });

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (!explicitMode) {
        const pa = fileSortPriority(a.file);
        const pb = fileSortPriority(b.file);
        if (pa !== pb) return pa - pb;
        if (b.file.mtimeMs !== a.file.mtimeMs) return b.file.mtimeMs - a.file.mtimeMs;
      }
      return a.origIdx - b.origIdx;
    });

    candidateFiles.length = 0;
    for (const entry of scored) {
      candidateFiles.push(entry.file);
    }
  }

  // Build compact directory tree header (up to 60 files)
  const listedFiles = Array.from(byRel.values());
  const headerLines: string[] = [`【项目目录清单（共 ${listedFiles.length} 个文件）】`];
  const maxListed = 60;
  for (const item of listedFiles.slice(0, maxListed)) {
    headerLines.push(`- ${item.relativePath} (${formatByteSize(item.size)}, ${item.kind})`);
  }
  if (listedFiles.length > maxListed) {
    headerLines.push(`- ... 其余 ${listedFiles.length - maxListed} 个文件已省略`);
  }
  let headerText = headerLines.join("\n");
  let truncated = false;

  if (headerText.length > Math.floor(maxChars * 0.45)) {
    const allowedHeader = Math.max(120, Math.floor(maxChars * 0.45) - 24);
    headerText = `${headerText.slice(0, allowedHeader)}\n...（目录清单已截断）`;
    truncated = true;
  }

  const entryMap = new Map<string, ContextPackFileEntry>();
  for (const item of listedFiles) {
    entryMap.set(item.relativePath, {
      relativePath: item.relativePath,
      name: item.name,
      ext: item.ext,
      kind: item.kind,
      size: item.size,
      mtimeMs: item.mtimeMs,
      included: false,
      chars: 0,
    });
  }

  const sections: string[] = [headerText];
  let currentLen = headerText.length;
  let includedCount = 0;
  const includedPaths: string[] = [];

  for (const file of candidateFiles) {
    const remaining = maxChars - currentLen;
    if (remaining < 120) {
      truncated = true;
      break;
    }

    const sectionOverhead = 48 + file.relativePath.length;
    const bodyBudget = Math.min(perFileMaxChars, Math.max(80, remaining - sectionOverhead));

    let parsed: ParsedDocument;
    let body: string;
    let fileTruncated = false;

    if (hasQuery && file.kind !== "image" && file.kind !== "binary") {
      parsed = preParsedByRel.get(file.relativePath) ?? getCachedParsedDoc(file.absPath);
      const excerpt = selectRelevantExcerpt(parsed.text, queryKeywords, bodyBudget);
      body = excerpt.text;
      fileTruncated = parsed.truncated || excerpt.truncated;
    } else {
      parsed = parseLocalFile(file.absPath, { maxChars: bodyBudget });
      body = parsed.text;
      fileTruncated = parsed.truncated;
    }

    if (!body && parsed.warning) {
      body = `[提示] ${parsed.warning}`;
    } else if (body && parsed.warning) {
      body = `[提示] ${parsed.warning}\n${body}`;
    } else if (!body) {
      body = "（空文件）";
    }

    let section = `=== 文件：${file.relativePath}（${parsed.summary}）===\n${body}`;
    const sepLen = 2; // "\n\n"
    if (currentLen + sepLen + section.length > maxChars) {
      const allowedSection = maxChars - currentLen - sepLen;
      if (allowedSection < 80) {
        truncated = true;
        break;
      }
      const suffix = "\n...（已达资料包字数上限）";
      section = `${section.slice(0, Math.max(0, allowedSection - suffix.length))}${suffix}`;
      truncated = true;
    }

    if (fileTruncated) {
      truncated = true;
    }

    sections.push(section);
    currentLen += sepLen + section.length;
    includedCount += 1;
    includedPaths.push(file.relativePath);

    const entry = entryMap.get(file.relativePath);
    if (entry) {
      entry.included = true;
      entry.chars = body.length;
      entry.summary = parsed.summary;
      if (parsed.warning) entry.warning = parsed.warning;
    }
  }

  let packText = sections.join("\n\n");
  if (packText.length > maxChars) {
    const suffix = "\n...（已截断）";
    packText = `${packText.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
    truncated = true;
  }

  const files = Array.from(entryMap.values());
  const totalChars = packText.length;

  return {
    workDir: rootDir,
    generatedAt: new Date().toISOString(),
    selectedPaths: includedPaths,
    totalFilesScanned: listedFiles.length,
    includedCount,
    totalChars,
    estimatedTokens: estimateTokens(packText),
    maxChars,
    truncated,
    briefText: null,
    briefGeneratedBy: null,
    files,
    packText,
  };
}

export function buildOneShotBriefPrompt(pack: ContextPackSnapshot, userGoal?: string): string {
  const goalBlock = userGoal?.trim() ? `用户当前目标：\n${userGoal.trim()}\n\n` : "";

  return [
    "你是高信息密度技术文档压缩专家。请将下方由本地 0 额度提取的项目资料包压缩为一份 **不超过 2200 字** 的超浓缩「1 发简报」，用于直接喂给国外顶级大模型（Gemini / Claude / ChatGPT / Grok）一次看懂并立刻产出高质量方案或代码。",
    "",
    "必须严格遵守以下要求：",
    "1. 保留所有硬性要求、约束条件、评分标准与验收清单，绝不遗漏细节。",
    "2. 若包含 PPT / Word / PDF，逐页或逐节保留核心指令、关键指标、表格结论与备注要求。",
    "3. 保留所有精确文件路径、核心目录结构、数据列名/字段类型、接口契约与可执行命令。",
    "4. 零寒暄、零废话、零重复，不编造资料包中未出现的内容；若发现某文件解析受限或缺失信息，用 1 句话显式标出。",
    "5. 使用结构化 Markdown 输出（项目概况 / 硬性要求与验收 / 关键文档要点 / 关键代码与数据结构 / 待确认风险）。",
    "",
    goalBlock +
      `资料包元信息：目录 ${pack.workDir} | 已收录 ${pack.includedCount}/${pack.totalFilesScanned} 个文件 | 约 ${pack.estimatedTokens} tokens`,
    "",
    "=== 原始项目资料包开始 ===",
    pack.packText,
    "=== 原始项目资料包结束 ===",
  ].join("\n");
}

interface PersistedContextPackStore {
  version: number;
  items: Record<string, ContextPackSnapshot>;
}

export class ContextPackManager {
  private readonly storePath: string | null;
  private readonly maxEntries: number;
  private readonly packs = new Map<string, ContextPackSnapshot>();
  private readonly autoCache = new Map<
    string,
    {
      sig: string;
      richDocCount: number;
      richDocPaths: string[];
      directInjection: string;
      manifestOnly: string;
    }
  >();

  constructor(opts?: { storePath?: string; maxEntries?: number }) {
    this.storePath = opts?.storePath ? path.resolve(opts.storePath) : null;
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 50);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = fs.readFileSync(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedContextPackStore | Record<string, ContextPackSnapshot>;
      const items =
        parsed && typeof parsed === "object" && "items" in parsed && parsed.items && typeof parsed.items === "object"
          ? (parsed.items as Record<string, ContextPackSnapshot>)
          : (parsed as Record<string, ContextPackSnapshot>);
      for (const [convId, snap] of Object.entries(items)) {
        if (snap && typeof snap === "object" && typeof snap.packText === "string") {
          this.packs.set(convId, snap);
        }
      }
      this.pruneOverflow();
    } catch {
      // Ignore corrupt store file and start clean
    }
  }

  private pruneOverflow(): void {
    if (this.packs.size <= this.maxEntries) return;
    const entries = Array.from(this.packs.entries()).sort((a, b) => {
      const ta = Date.parse(a[1].generatedAt || "") || 0;
      const tb = Date.parse(b[1].generatedAt || "") || 0;
      return ta - tb;
    });
    const toRemove = entries.length - this.maxEntries;
    for (let i = 0; i < toRemove; i += 1) {
      this.packs.delete(entries[i][0]);
    }
  }

  private persistToDisk(): void {
    if (!this.storePath) return;
    this.pruneOverflow();
    try {
      const dir = path.dirname(this.storePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload: PersistedContextPackStore = {
        version: 1,
        items: Object.fromEntries(this.packs.entries()),
      };
      const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmpPath, this.storePath);
    } catch {
      // Ignore transient disk persistence errors
    }
  }

  get(conversationId: string): ContextPackSnapshot | null {
    return this.packs.get(conversationId) ?? null;
  }

  set(conversationId: string, snapshot: ContextPackSnapshot): ContextPackSnapshot {
    this.packs.delete(conversationId);
    this.packs.set(conversationId, snapshot);
    this.persistToDisk();
    return snapshot;
  }

  setBrief(conversationId: string, briefText: string, agentId: AgentId): ContextPackSnapshot | null {
    const existing = this.packs.get(conversationId);
    if (!existing) return null;
    const updated: ContextPackSnapshot = {
      ...existing,
      briefText: briefText.trim(),
      briefGeneratedBy: agentId,
    };
    this.packs.set(conversationId, updated);
    this.persistToDisk();
    return updated;
  }

  clear(conversationId: string): boolean {
    const removed = this.packs.delete(conversationId);
    if (removed) this.persistToDisk();
    return removed;
  }

  getPromptInjection(
    conversationId: string,
    workDir?: string,
    opts?: { autoScanDocs?: boolean }
  ): string {
    const pinned = this.packs.get(conversationId);
    if (pinned) {
      const hasBrief = Boolean(pinned.briefText && pinned.briefText.trim().length > 0);
      const body = hasBrief ? pinned.briefText!.trim() : pinned.packText;
      const modeNote = hasBrief
        ? `（已由 ${pinned.briefGeneratedBy ?? "本地助手"} 压缩为 1 发简报，原资料包收录 ${pinned.includedCount}/${pinned.totalFilesScanned} 个文件）`
        : `（已收录 ${pinned.includedCount}/${pinned.totalFilesScanned} 个文件，约 ${pinned.estimatedTokens} tokens）`;
      return [
        "=== 📦 项目资料包（本地 0 额度提取，严禁猜测未提及内容）===",
        `工作目录：${pinned.workDir} ${modeNote}`,
        body,
        "=== 📦 项目资料包结束 ===",
      ].join("\n");
    }

    if (opts?.autoScanDocs && workDir) {
      const inspected = this.inspectAutoFolder(workDir);
      if (inspected.directInjection) {
        return inspected.directInjection;
      }
    }

    return "";
  }

  inspectAutoFolder(workDir?: string): {
    sig: string;
    richDocCount: number;
    richDocPaths: string[];
    directInjection: string;
    manifestOnly: string;
  } {
    if (!workDir || !fs.existsSync(workDir)) {
      return { sig: "", richDocCount: 0, richDocPaths: [], directInjection: "", manifestOnly: "" };
    }
    const scanned = scanProjectFiles(workDir, { maxFiles: 80, maxDepth: 4 });
    if (scanned.length === 0) {
      return { sig: "", richDocCount: 0, richDocPaths: [], directInjection: "", manifestOnly: "" };
    }
    const sig =
      `${path.resolve(workDir)}|` +
      scanned
        .slice(0, 45)
        .map((f) => `${f.relativePath}:${f.size}:${Math.floor(f.mtimeMs)}`)
        .join(",");

    const cached = this.autoCache.get(workDir);
    if (cached && cached.sig === sig) {
      return cached;
    }

    const manifestLines = scanned
      .slice(0, 35)
      .map((f) => `- ${f.relativePath} (${f.kind}, ${formatByteSize(f.size)})`);
    if (scanned.length > 35) {
      manifestLines.push(`- ... 另有 ${scanned.length - 35} 个文件`);
    }
    const manifestOnly = [
      `【绑定项目目录清单：${workDir}（共 ${scanned.length} 个文件）】`,
      ...manifestLines,
    ].join("\n");

    const richDocs = scanned.filter((f) => RICH_DOC_KINDS.has(f.kind));
    const richDocPaths = richDocs.map((d) => d.relativePath);
    let directInjection = "";

    if (richDocPaths.length > 0) {
      const directPack = buildContextPack(workDir, {
        selectedPaths: richDocPaths,
        maxChars: 6500,
        perFileMaxChars: 3200,
      });
      if (directPack.includedCount > 0) {
        directInjection = [
          "=== 📦 项目资料包（本地 0 额度提取，严禁猜测未提及内容）===",
          `工作目录：${directPack.workDir}（自动发现并提取 ${directPack.includedCount} 份本地文档，约 ${directPack.estimatedTokens} tokens）`,
          directPack.packText,
          "=== 📦 项目资料包结束 ===",
        ].join("\n");
      }
    }

    const entry = {
      sig,
      richDocCount: richDocs.length,
      richDocPaths,
      directInjection,
      manifestOnly,
    };
    if (this.autoCache.size > 30) {
      const oldestKey = this.autoCache.keys().next().value;
      if (oldestKey) this.autoCache.delete(oldestKey);
    }
    this.autoCache.set(workDir, entry);
    return entry;
  }

  getAutoContextForTurn(opts: {
    conversationId: string;
    workDir?: string;
    isForeignBrain: boolean;
    isIncrementalDomestic: boolean;
    query?: string;
  }): string {
    const pinned = this.getPromptInjection(opts.conversationId);
    if (pinned) return pinned;

    if (!opts.workDir) return "";
    const inspected = this.inspectAutoFolder(opts.workDir);
    if (!inspected.sig) return "";

    const trimmedQuery = opts.query?.trim() || "";

    // Foreign web brains ALWAYS receive deterministic 0-quota query-prioritized slicing
    // covering BOTH Office/PDF documents AND matching code/text files (no silent domestic wait).
    if (opts.isForeignBrain) {
      const pack = buildContextPack(opts.workDir, {
        maxChars: 12_000,
        perFileMaxChars: 4_500,
        query: trimmedQuery || undefined,
      });
      if (pack.includedCount > 0) {
        const modeLabel = trimmedQuery
          ? `按提问关键词精准提取 ${pack.includedCount}/${pack.totalFilesScanned} 个文件`
          : `自动提取 ${pack.includedCount}/${pack.totalFilesScanned} 个文件`;
        return [
          "=== 📦 项目资料包（本地 0 额度提取，严禁猜测未提及内容）===",
          `工作目录：${pack.workDir}（${modeLabel}，约 ${pack.estimatedTokens} tokens）`,
          pack.packText,
          "=== 📦 项目资料包结束 ===",
        ].join("\n");
      }
      return inspected.manifestOnly;
    }

    // Domestic CLI workers: avoid re-pasting full doc context on incremental warm turns.
    if (opts.isIncrementalDomestic) return "";

    if (inspected.richDocCount > 0) {
      if (trimmedQuery) {
        const focusedPack = buildContextPack(opts.workDir, {
          selectedPaths: inspected.richDocPaths,
          maxChars: 6500,
          perFileMaxChars: 3500,
          query: trimmedQuery,
        });
        if (focusedPack.includedCount > 0) {
          return [
            "=== 📦 项目资料包（本地 0 额度提取，严禁猜测未提及内容）===",
            `工作目录：${focusedPack.workDir}（按提问关键词提取 ${focusedPack.includedCount} 份本地文档，约 ${focusedPack.estimatedTokens} tokens）`,
            focusedPack.packText,
            "=== 📦 项目资料包结束 ===",
          ].join("\n");
        }
      }
      return inspected.directInjection;
    }

    return "";
  }
}
