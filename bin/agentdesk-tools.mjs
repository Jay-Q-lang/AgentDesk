#!/usr/bin/env node
/**
 * AgentDesk Universal Local Deliverable CLI Toolkit
 * Invoked via: node --import tsx "<hub>/bin/agentdesk-tools.mjs" <subcommand> [options]
 *
 * Subcommands:
 *   parse <filePath> [--max-chars 12000]
 *   capture-cmd --cwd <dir> --out <png> --cmd "<command>" [--title "..."] [--timeout 60000]
 *   capture-web --target <url_or_html> --out <png> [--width 1280] [--height 820] [--wait 800] [--timeout 30000]
 *   build-docx --md <input.md> --out <output.docx> [--base-dir <dir>] [--title "..."] [--subtitle "..."] [--allow-warnings]
 *   verify-deliverable --md <input.md> [--base-dir <dir>] [--docx <output.docx>]
 */
import path from "node:path";
import {
  buildDocxFromMarkdown,
  captureCommandScreenshot,
  captureWebScreenshot,
  verifyDeliverable,
} from "../server/deliverableTools.ts";

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        const key = arg.slice(2, eqIdx);
        flags[key] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function toInt(val, fallback) {
  if (val === undefined || val === true) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function printUsage() {
  const usage = [
    "AgentDesk Tools CLI",
    "Usage: node --import tsx bin/agentdesk-tools.mjs <subcommand> [options]",
    "",
    "Subcommands:",
    "  parse <filePath> [--max-chars 12000]",
    '  capture-cmd --cwd <dir> --out <png> --cmd "<command>" [--title "..."] [--timeout 60000]',
    "  capture-web --target <url_or_html> --out <png> [--width 1280] [--height 820] [--wait 800] [--timeout 30000]",
    '  build-docx --md <input.md> --out <output.docx> [--base-dir <dir>] [--title "..."] [--subtitle "..."] [--allow-warnings]',
    "  verify-deliverable --md <input.md> [--base-dir <dir>] [--docx <output.docx>]",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
}

function fail(message, code = 1) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exit(code);
}

async function runParse(positionals, flags) {
  const filePath = positionals[0] || (typeof flags.file === "string" ? flags.file : "");
  if (!filePath) fail("缺少参数: parse <filePath> [--max-chars 12000]");
  const absPath = path.resolve(filePath);
  const maxChars = toInt(flags["max-chars"], 12000);

  let mod;
  try {
    mod = await import("../server/docParser.ts");
  } catch (err) {
    fail(`无法加载文档解析模块 server/docParser.ts: ${err instanceof Error ? err.message : String(err)}`);
  }

  const fn =
    mod.parseLocalFile ||
    mod.parseDocumentFile ||
    mod.parseDocument ||
    mod.parseFile ||
    mod.extractDocumentText ||
    mod.default;
  if (typeof fn !== "function") {
    fail("server/docParser.ts 未导出可用的解析函数");
  }

  const result = await fn(absPath, { maxChars });
  if (typeof result === "string") {
    process.stdout.write(`# Parsed Document: ${path.basename(absPath)}\n\n${result.slice(0, maxChars)}\n`);
    return;
  }

  const body = String(result?.text ?? result?.markdown ?? result?.content ?? "");
  const kind = result?.kind || path.extname(absPath).replace(/^\./, "") || "unknown";
  const summary = result?.summary ? ` | ${result.summary}` : "";
  const warning = result?.warning ? `\n> Warning: ${result.warning}` : "";
  const truncatedNote = result?.truncated ? " [truncated]" : "";
  const header = `<!-- source: ${absPath} | kind: ${kind} | chars: ${body.length}${truncatedNote}${summary} -->${warning}\n\n`;
  process.stdout.write(`${header}${body}\n`);
}

async function runCaptureCmd(flags) {
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const outPath = typeof flags.out === "string" ? flags.out : "";
  const command = typeof flags.cmd === "string" ? flags.cmd : "";
  if (!outPath) fail("缺少必填参数: --out <png>");
  if (!command) fail("缺少必填参数: --cmd <command>");

  const res = await captureCommandScreenshot({
    cwd,
    command,
    outPath,
    title: typeof flags.title === "string" ? flags.title : undefined,
    timeoutMs: toInt(flags.timeout, 60_000),
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.ok) process.exit(1);
}

async function runCaptureWeb(flags) {
  const target = typeof flags.target === "string" ? flags.target : "";
  const outPath = typeof flags.out === "string" ? flags.out : "";
  if (!target) fail("缺少必填参数: --target <url_or_html>");
  if (!outPath) fail("缺少必填参数: --out <png>");

  const res = await captureWebScreenshot({
    target,
    outPath,
    width: toInt(flags.width, 1280),
    height: toInt(flags.height, 820),
    waitMs: toInt(flags.wait, 800),
    timeoutMs: toInt(flags.timeout, 30_000),
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.ok) process.exit(1);
}

function runBuildDocx(flags) {
  const markdownPath = typeof flags.md === "string" ? flags.md : "";
  const outPath = typeof flags.out === "string" ? flags.out : "";
  if (!markdownPath) fail("缺少必填参数: --md <input.md>");
  if (!outPath) fail("缺少必填参数: --out <output.docx>");

  const res = buildDocxFromMarkdown({
    markdownPath,
    baseDir: typeof flags["base-dir"] === "string" ? flags["base-dir"] : undefined,
    outPath,
    title: typeof flags.title === "string" ? flags.title : undefined,
    subtitle: typeof flags.subtitle === "string" ? flags.subtitle : undefined,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  const allowWarnings = flags["allow-warnings"] === true || flags["allow-warnings"] === "true";
  if (!res.check.ok && !allowWarnings) process.exit(1);
}

function runVerifyDeliverable(flags) {
  const markdownPath = typeof flags.md === "string" ? flags.md : "";
  if (!markdownPath) fail("缺少必填参数: --md <input.md>");

  const res = verifyDeliverable({
    markdownPath,
    baseDir: typeof flags["base-dir"] === "string" ? flags["base-dir"] : undefined,
    docxPath: typeof flags.docx === "string" ? flags.docx : undefined,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.ok) process.exit(1);
}

async function main() {
  const [, , subcommand, ...rest] = process.argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    printUsage();
    return;
  }

  const { positionals, flags } = parseArgs(rest);

  switch (subcommand) {
    case "parse":
      await runParse(positionals, flags);
      break;
    case "capture-cmd":
      await runCaptureCmd(flags);
      break;
    case "capture-web":
      await runCaptureWeb(flags);
      break;
    case "build-docx":
      runBuildDocx(flags);
      break;
    case "verify-deliverable":
      runVerifyDeliverable(flags);
      break;
    default:
      fail(`未知子命令: ${subcommand}（支持: parse | capture-cmd | capture-web | build-docx | verify-deliverable）`);
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
