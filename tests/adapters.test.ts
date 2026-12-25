import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { buildChildEnv, parseCmdShim } from "../server/adapters/windowsLaunch.ts";
import { buildDoubaoArgs, parseDoubaoLine, parseDoubaoModels, DoubaoAdapter } from "../server/adapters/doubao.ts";
import { buildWorkbuddyArgs, parseWorkbuddyLine, parseWorkbuddyModels } from "../server/adapters/workbuddy.ts";
import { getAdapter } from "../server/adapters/index.ts";
import { buildTraeArgs, parseTraeLine } from "../server/adapters/trae.ts";
import type { AdapterEvent } from "../server/adapters/types.ts";

test("parseCmdShim resolves codebuddy.cmd to node.exe + bin/codebuddy without cmd shell", () => {
  const shim = `@ECHO off
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*`;
  const parsed = parseCmdShim(shim, "D:\\work\\openclaw-hub\\tools\\npm-global");
  assert.ok(parsed);
  assert.equal(parsed.program, process.execPath);
  assert.deepEqual(parsed.preArgs, [
    "D:\\work\\openclaw-hub\\tools\\npm-global\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy",
  ]);
});

test("buildChildEnv preserves USERPROFILE, sets HOME when missing, and pins sandbox CODEX_HOME", () => {
  const env = buildChildEnv({ USERPROFILE: "C:\\Users\\Jay", Path: "C:\\Windows" });
  assert.equal(env.USERPROFILE, "C:\\Users\\Jay");
  assert.equal(env.HOME, "C:\\Users\\Jay");
  assert.equal(env.CODEX_HOME, "D:\\work\\openclaw-hub\\state\\sandbox-home\\.codex");
});

test("parseDoubaoLine extracts text_delta, tool_use steps, and final result object", () => {
  const init = parseDoubaoLine(JSON.stringify({ type: "system", subtype: "init", model: "seed-2-2" }));
  assert.deepEqual(init, [{ type: "model", model: "seed-2-2" }]);

  const delta = parseDoubaoLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "你好" } },
    })
  );
  assert.deepEqual(delta, [{ type: "delta", text: "你好" }]);

  const tool = parseDoubaoLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_start", content_block: { type: "tool_use", name: "read_file" } },
    })
  );
  assert.equal(tool[0].type, "step");

  const fin = parseDoubaoLine(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: { type: "text", content: "完整回答" },
    })
  );
  assert.deepEqual(fin, [{ type: "done", finalText: "完整回答" }]);
});

test("parseDoubaoModels parses trailing JSON result line after [cli-chat] logs", () => {
  const out = `[cli-chat] {"level":"info"}
{"type":"result","subtype":"success","is_error":false,"result":{"type":"model_list","models":[{"id":"seed-lite-7b","name":"豆包 Lite","efforts":["low","high"],"default_effort":"low","is_default":true}]}}`;
  const parsed = parseDoubaoModels(out);
  assert.equal(parsed.models.length, 1);
  assert.equal(parsed.models[0].id, "seed-lite-7b");
  assert.equal(parsed.defaultModel, "seed-lite-7b");
});

test("buildDoubaoArgs isolates chat_only in sandboxDir without ask_always (which fails in -p mode)", () => {
  const workArgs = buildDoubaoArgs({
    prompt: "改脚本",
    cwd: "D:\\work\\openclaw-hub",
    capability: "work_chat",
    model: "seed-lite-7b",
    effort: "low",
    sandboxDir: "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox",
  });
  assert.ok(workArgs.includes("-C"));
  assert.equal(workArgs[workArgs.indexOf("-C") + 1], "D:\\work\\openclaw-hub");
  assert.equal(workArgs.includes("--permission-mode"), false);

  const chatArgs = buildDoubaoArgs({
    prompt: "只讨论",
    cwd: "D:\\work\\openclaw-hub",
    capability: "chat_only",
    sandboxDir: "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox",
  });
  assert.equal(chatArgs[chatArgs.indexOf("-C") + 1], "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox");
  assert.equal(chatArgs.includes("--permission-mode"), false);

  const errEv = parseDoubaoLine(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["所选权限模式不可用。"],
    })
  );
  assert.deepEqual(errEv, [{ type: "error", message: "所选权限模式不可用。" }]);
});

function createFakeProcess(script: (stdout: PassThrough, stderr: PassThrough, finish: (code: number) => void) => void) {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: () => boolean;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = () => true;
  queueMicrotask(() => {
    script(proc.stdout, proc.stderr, (code) => {
      proc.stdout.end();
      proc.stderr.end();
      proc.emit("close", code, null);
    });
  });
  return proc;
}

test("DoubaoAdapter retries up to 2 times on auth_unavailable when zero text emitted, then succeeds", async () => {
  let attempts = 0;
  const adapter = new DoubaoAdapter({
    binPath: "doubao.exe",
    sandboxDir: "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox",
    retryDelaysMs: [1, 1],
    sleepFn: async () => {},
    spawnFn: () => {
      attempts += 1;
      return createFakeProcess((stdout, stderr, finish) => {
        if (attempts < 3) {
          stderr.write("auth_unavailable: 无法连接身份验证服务\n");
          finish(3);
        } else {
          stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "成功了" } } }) + "\n");
          stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: { type: "text", content: "成功了" } }) + "\n");
          finish(0);
        }
      }) as never;
    },
  });

  const events: AdapterEvent[] = [];
  await adapter.run({
    prompt: "hi",
    cwd: "D:\\work\\openclaw-hub",
    capability: "chat_only",
    signal: new AbortController().signal,
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(attempts, 3);
  assert.equal(events.filter((e) => e.type === "retrying").length, 2);
  assert.equal(events.some((e) => e.type === "done" && e.finalText === "成功了"), true);
});

test("DoubaoAdapter DOES NOT retry on auth_unavailable after partial text delta was emitted", async () => {
  let attempts = 0;
  const adapter = new DoubaoAdapter({
    binPath: "doubao.exe",
    sandboxDir: "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox",
    retryDelaysMs: [1, 1],
    sleepFn: async () => {},
    spawnFn: () => {
      attempts += 1;
      return createFakeProcess((stdout, stderr, finish) => {
        stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "半截内容" } } }) + "\n");
        stderr.write("auth_unavailable: connection dropped mid-stream\n");
        finish(3);
      }) as never;
    },
  });

  const events: AdapterEvent[] = [];
  await adapter.run({
    prompt: "hi",
    cwd: "D:\\work\\openclaw-hub",
    capability: "chat_only",
    signal: new AbortController().signal,
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(attempts, 1);
  assert.equal(events.some((e) => e.type === "retrying"), false);
  assert.equal(events.some((e) => e.type === "error"), true);
});

test("parseWorkbuddyLine extracts stream_event deltas, thinking blocks, tool_use, and usage", () => {
  const tDelta = parseWorkbuddyLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先分析..." } },
    })
  );
  assert.deepEqual(tDelta, [{ type: "thinking", text: "先分析..." }]);

  const txtDelta = parseWorkbuddyLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "结论" } },
    })
  );
  assert.deepEqual(txtDelta, [{ type: "delta", text: "结论" }]);

  const assistant = parseWorkbuddyLine(
    JSON.stringify({
      type: "assistant",
      message: {
        model: "hy4flash-free",
        content: [
          { type: "thinking", thinking: "思考全文" },
          { type: "tool_use", name: "Read" },
          { type: "text", text: "结论全文" },
        ],
      },
    })
  );
  assert.equal(assistant.some((e) => e.type === "model" && e.model === "hy4flash-free"), true);
  assert.equal(assistant.some((e) => e.type === "step"), true);

  const res = parseWorkbuddyLine(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "结论全文",
      total_cost_usd: 0,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 },
    })
  );
  assert.equal(res.some((e) => e.type === "usage" && e.usage.inputTokens === 120 && e.usage.outputTokens === 50), true);
  assert.equal(res.some((e) => e.type === "done" && e.finalText === "结论全文"), true);
});

test("buildWorkbuddyArgs enables partial streaming and restricts tools in chat_only", () => {
  const work = buildWorkbuddyArgs({
    prompt: "改代码",
    cwd: "D:\\work\\openclaw-hub",
    capability: "work_chat",
    model: "hy4flash-free",
  });
  assert.ok(work.includes("--include-partial-messages"));
  assert.ok(work.includes("-y"));
  assert.ok(work.includes("--add-dir"));

  const chatNoUpload = buildWorkbuddyArgs({
    prompt: "纯讨论",
    cwd: "D:\\work\\openclaw-hub",
    capability: "chat_only",
  });
  assert.ok(chatNoUpload.includes("--include-partial-messages"));
  assert.equal(chatNoUpload.includes("-y"), false);
  assert.equal(chatNoUpload[chatNoUpload.indexOf("--tools") + 1], "");

  const chatWithUpload = buildWorkbuddyArgs({
    prompt: "看图讨论",
    cwd: "D:\\work\\openclaw-hub",
    capability: "chat_only",
    uploadDir: "D:\\work\\openclaw-hub\\data\\hub\\uploads\\conv1",
  });
  assert.equal(chatWithUpload[chatWithUpload.indexOf("--tools") + 1], "Read");
  assert.equal(chatWithUpload[chatWithUpload.indexOf("--permission-mode") + 1], "plan");
  assert.equal(chatWithUpload[chatWithUpload.indexOf("--add-dir") + 1], "D:\\work\\openclaw-hub\\data\\hub\\uploads\\conv1");
});

test("parseWorkbuddyModels extracts models and flags free models", () => {
  const help = `--model <model> Model for session. Currently supported: (default-model, hy4flash-free, deepseek-v4.1-flash)`;
  const parsed = parseWorkbuddyModels(help);
  assert.equal(parsed.models.length, 3);
  assert.equal(parsed.models.find((m) => m.id === "hy4flash-free")?.free, true);
});

test("getAdapter returns null for locked foreign agents and returns TraeAdapter for trae", () => {
  assert.equal(getAdapter("claude"), null);
  assert.equal(getAdapter("chatgpt"), null);
  assert.equal(getAdapter("gemini"), null);
  assert.ok(getAdapter("doubao"));
  assert.ok(getAdapter("workbuddy"));
  assert.ok(getAdapter("trae"));
});

test("buildTraeArgs isolates chat_only with read-only sandbox and parseTraeLine extracts session, deltas, and usage", () => {
  const chatArgs = buildTraeArgs({ cwd: "D:\\work\\openclaw-hub\\workspace", capability: "chat_only", model: "glm-4.7" });
  assert.ok(chatArgs.includes("exec"));
  assert.ok(chatArgs.includes("--json"));
  assert.equal(chatArgs[chatArgs.indexOf("-s") + 1], "read-only");
  assert.equal(chatArgs[chatArgs.indexOf("-m") + 1], "glm-4.7");
  assert.equal(chatArgs.includes("--permission-mode"), false);

  const workArgs = buildTraeArgs({ cwd: "D:\\work\\openclaw-hub\\workspace", capability: "work_chat" });
  assert.equal(workArgs[workArgs.indexOf("-s") + 1], "workspace-write");
  assert.equal(workArgs[workArgs.indexOf("--permission-mode") + 1], "bypass_permissions");

  assert.deepEqual(parseTraeLine(JSON.stringify({ type: "thread.started", thread_id: "sess-1" })), [
    { type: "session", sessionId: "sess-1" },
  ]);
  assert.deepEqual(
    parseTraeLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "TRAE 完成" } })),
    [{ type: "done", finalText: "TRAE 完成" }]
  );
  const doneUsage = parseTraeLine(
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 20 } })
  );
  assert.equal(doneUsage.some((e) => e.type === "usage" && e.usage.inputTokens === 50), true);
  assert.equal(doneUsage.some((e) => e.type === "done"), true);
});
