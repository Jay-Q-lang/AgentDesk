import path from "node:path";
import type { CliAdapter } from "./adapters/types.ts";
import { PowerGate } from "./powerGate.ts";
import type { AgentId, PolishMode } from "./types.ts";

export interface PolishDeps {
  powerGate: PowerGate;
  adapterResolver: (id: AgentId) => CliAdapter | null;
  workDir: string;
  runsDir: string;
}

export interface PolishInput {
  text: string;
  mode?: PolishMode;
  engine?: AgentId;
}

export interface PolishResult {
  original: string;
  polished: string;
  engine: AgentId;
  mode: PolishMode;
  model: string | null;
  durationMs: number;
}

/** Remove accidental outer quotes or boilerplate prefixes ("润色后：") emitted by models. */
export function cleanPolishOutput(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^(?:润色(?:结果|后|版)?|改写(?:结果|后)?|整理(?:结果|后)?|优化(?:结果|后)?)\s*[:：]\s*/i, "").trim();
  const pairs: Array<[string, string]> = [
    ["「", "」"],
    ["『", "』"],
    ["“", "”"],
    ['"', '"'],
  ];
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
      const inner = s.slice(open.length, -close.length).trim();
      if (!inner.includes(close)) {
        s = inner;
      }
    }
  }
  return s.trim();
}

export function buildPolishPrompt(text: string, mode: PolishMode): string {
  if (mode === "expand") {
    return [
      "你是用户的「指挥台需求整理助手」，请把下面这段口语/零散想法整理成清晰、可直接发给多 AI 团队执行或讨论的需求说明。",
      "严格规则：",
      "1. 保留原文里的所有 @点名（如 @豆包、@Gemini、@Grok、@WorkBuddy）和 /命令，原样放在开头不要改乱。",
      "2. 修正语音识别常见的同音错别字（例如「唤醒即不跑」→「唤醒即补跑」）。",
      "3. 用极简、清晰的结构输出（如：目标 / 现状与痛点 / 期望输出），控制在 120~260 字，不要空洞套话。",
      "4. 只输出整理后的最终文本，不要解释、不要加「润色后：」前缀或外层引号。",
      "",
      "【用户原文】",
      text,
    ].join("\n");
  }

  return [
    "你是用户的「中文语音口述润色助手」，请对下面这段文本（通常来自中文快速语音口述或随手速记）做轻量润色。",
    "严格规则：",
    "1. 重点修正语速过快导致的吞字、口吃重复（如「就是就是那个」）、语音同音错别字（如「唤醒即不跑」→「唤醒即补跑」、「热词提示」→「热池提速」）、口水词与标点，让表达干脆通顺、重点清楚。",
    "2. 绝对不要改变用户原意，也不要把自然口语硬改成官腔或书面报告体。",
    "3. 严格原样保留所有 @点名（如 @豆包、@Gemini、@Grok、@WorkBuddy）和 /斜杠指令。",
    "4. 只输出润色后的最终文本本身，不要解释、不要加「润色后：」前缀、不要包一层引号。",
    "",
    "【用户原文】",
    text,
  ].join("\n");
}

export async function polishText(deps: PolishDeps, input: PolishInput): Promise<PolishResult> {
  const original = String(input.text ?? "").trim();
  if (!original) {
    throw new Error("请先在输入框输入或语音口述内容再润色");
  }
  if (original.length > 8000) {
    throw new Error("单次润色文本上限为 8000 字，请分段润色");
  }

  const cfg = deps.powerGate.getConfig();
  const mode: PolishMode = input.mode === "expand" ? "expand" : "clean";
  const engine: AgentId = input.engine ?? cfg.polishEngine ?? "doubao";

  // Strictly obey PowerGate — never silently wake a powered-off or locked foreign AI!
  const agentCfg = deps.powerGate.assertCallable(engine);
  const adapter = deps.adapterResolver(engine);
  if (!adapter) {
    throw new Error(`${agentCfg.name} 当前没有可用的执行适配器`);
  }

  const prompt = buildPolishPrompt(original, mode);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 65_000);
  const startedMs = Date.now();
  let accContent = "";
  let latestModel = agentCfg.model ?? null;
  let errorText: string | null = null;

  const effectiveEffort =
    engine === "doubao"
      ? agentCfg.effort || "low"
      : engine === "workbuddy"
        ? agentCfg.effort || "low"
        : agentCfg.effort;
  const sessionKey =
    engine === "workbuddy" ? "polish:workbuddy" : engine === "doubao" ? "polish:doubao" : undefined;

  try {
    await adapter.run({
      prompt,
      cwd: deps.workDir,
      capability: "chat_only",
      model: agentCfg.model,
      effort: effectiveEffort,
      // Dedicated warm pools for WorkBuddy & Doubao ACP so polish skips cold startup!
      sessionKey,
      logFile: path.join(deps.runsDir, `polish-${Date.now()}.log`),
      signal: controller.signal,
      onEvent: (ev) => {
        if (controller.signal.aborted) return;
        if (ev.type === "model") latestModel = ev.model;
        else if (ev.type === "delta") accContent += ev.text;
        else if (ev.type === "done" && ev.finalText && !accContent.trim()) accContent = ev.finalText;
        else if (ev.type === "error") errorText = ev.message;
      },
    });
  } finally {
    clearTimeout(timeout);
  }

  if (controller.signal.aborted) {
    throw new Error(`${agentCfg.name} 润色超时（>65s），可切换到 WorkBuddy 热池加速重试`);
  }
  if (errorText) {
    throw new Error(`${agentCfg.name} 润色失败：${errorText}`);
  }

  const polished = cleanPolishOutput(accContent);
  if (!polished) {
    throw new Error(`${agentCfg.name} 未返回润色结果，请重试`);
  }

  return {
    original,
    polished,
    engine,
    mode,
    model: latestModel,
    durationMs: Date.now() - startedMs,
  };
}
