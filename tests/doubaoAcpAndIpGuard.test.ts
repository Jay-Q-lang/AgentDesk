import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  DoubaoAdapter,
  buildDoubaoAcpArgs,
  parseDoubaoAcpUpdate,
} from "../server/adapters/doubao.ts";
import { loadConfig } from "../server/config.ts";
import { AgentPowerOffError, PowerGate, evaluateIpRisk } from "../server/powerGate.ts";

function createFakeAcpChild(onPrompt: (text: string, writeObj: (o: unknown) => void) => void) {
  const child = new EventEmitter() as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  (child as unknown as { kill: () => boolean }).kill = () => {
    child.killed = true;
    child.emit("close", 0);
    return true;
  };

  const writeObj = (o: unknown) => {
    child.stdout.write(`${JSON.stringify(o)}\n`);
  };

  let inBuf = "";
  child.stdin.on("data", (chunk: Buffer) => {
    inBuf += chunk.toString("utf8");
    const lines = inBuf.split(/\r?\n/);
    inBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
      if (req.method === "initialize") {
        writeObj({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentInfo: { name: "doubao" } } });
      } else if (req.method === "session/new") {
        writeObj({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-sid-001" } });
      } else if (req.method === "session/prompt") {
        const blocks = (req.params?.prompt as Array<{ text?: string }>) ?? [];
        const text = blocks.map((b) => b.text ?? "").join("\n");
        onPrompt(text, writeObj);
        writeObj({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      }
    }
  });

  return child;
}

test("buildDoubaoAcpArgs enforces default (read-only ask) mode in chat_only and bypass_permissions in work_chat", () => {
  const chatArgs = buildDoubaoAcpArgs({
    cwd: "D:\\work",
    capability: "chat_only",
    model: "person-deepseek-v4-1-flash-261017",
    effort: "low",
    sandboxDir: "D:\\sandbox",
  });
  assert.deepEqual(chatArgs.slice(0, 4), ["acp", "serve", "-C", "D:\\sandbox"]);
  assert.ok(chatArgs.includes("--permission-mode"));
  assert.equal(chatArgs[chatArgs.indexOf("--permission-mode") + 1], "default");
  assert.equal(chatArgs[chatArgs.indexOf("--effort") + 1], "low");

  const workArgs = buildDoubaoAcpArgs({
    cwd: "D:\\work",
    capability: "work_chat",
    sandboxDir: "D:\\sandbox",
  });
  assert.equal(workArgs[workArgs.indexOf("-C") + 1], "D:\\work");
  assert.equal(workArgs[workArgs.indexOf("--permission-mode") + 1], "bypass_permissions");
});

test("parseDoubaoAcpUpdate parses text deltas, thoughts, and tool calls", () => {
  const textEvs = parseDoubaoAcpUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "你好" },
  });
  assert.deepEqual(textEvs, [{ type: "delta", text: "你好" }]);

  const thoughtEvs = parseDoubaoAcpUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "先分析" },
  });
  assert.deepEqual(thoughtEvs, [{ type: "thinking", text: "先分析" }]);

  const toolEvs = parseDoubaoAcpUpdate({
    sessionUpdate: "tool_call",
    title: "读取文件",
  });
  assert.deepEqual(toolEvs, [{ type: "step", text: "调用工具：读取文件" }]);
});

test("DoubaoAdapter prewarms ACP session with zero prompts and reuses warm process across turns", async () => {
  let spawnCount = 0;
  const promptsSeen: string[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-db-acp-"));
  const adapter = new DoubaoAdapter({
    binPath: "fake-doubao",
    sandboxDir: dir,
    spawnFn: (() => {
      spawnCount += 1;
      return createFakeAcpChild((text, writeObj) => {
        promptsSeen.push(text);
        writeObj({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `回:${text}` } } },
        });
      });
    }) as unknown as typeof import("node:child_process").spawn,
  });

  try {
    // 1. Prewarm initializes ACP process + session without sending any model prompt
    await adapter.warmUp({
      sessionKey: "polish:doubao",
      cwd: dir,
      capability: "chat_only",
      model: "person-deepseek-v4-1-flash-261017",
      effort: "low",
    });
    assert.equal(spawnCount, 1);
    assert.equal(promptsSeen.length, 0);
    assert.equal(adapter.hasWarmSession("polish:doubao"), true);

    // 2. Two consecutive turns reuse the EXACT SAME warm ACP process (spawnCount stays 1!)
    const out1: string[] = [];
    await adapter.run({
      prompt: "第一句",
      cwd: dir,
      capability: "chat_only",
      model: "person-deepseek-v4-1-flash-261017",
      effort: "low",
      sessionKey: "polish:doubao",
      signal: new AbortController().signal,
      onEvent: (ev) => {
        if (ev.type === "delta") out1.push(ev.text);
      },
    });
    const out2: string[] = [];
    await adapter.run({
      prompt: "第二句",
      cwd: dir,
      capability: "chat_only",
      model: "person-deepseek-v4-1-flash-261017",
      effort: "low",
      sessionKey: "polish:doubao",
      signal: new AbortController().signal,
      onEvent: (ev) => {
        if (ev.type === "delta") out2.push(ev.text);
      },
    });
    assert.equal(spawnCount, 1);
    assert.equal(out1.join(""), "回:第一句");
    assert.equal(out2.join(""), "回:第二句");
  } finally {
    adapter.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DoubaoAdapter graceful ACP session/cancel keeps warm process alive for immediate steered follow-up", async () => {
  let spawnCount = 0;
  let cancelCount = 0;
  let activePromptReqId: number | null = null;
  let killCount = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-db-steer-"));

  const adapter = new DoubaoAdapter({
    binPath: "fake-doubao",
    sandboxDir: dir,
    acpCancelGraceMs: 400,
    spawnFn: (() => {
      spawnCount += 1;
      const child = new EventEmitter() as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        killed: boolean;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      (child as unknown as { kill: () => boolean }).kill = () => {
        killCount += 1;
        child.killed = true;
        child.emit("close", 0);
        return true;
      };
      const writeObj = (o: unknown) => child.stdout.write(`${JSON.stringify(o)}\n`);
      let inBuf = "";
      child.stdin.on("data", (chunk: Buffer) => {
        inBuf += chunk.toString("utf8");
        const lines = inBuf.split(/\r?\n/);
        inBuf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          if (req.method === "initialize") {
            writeObj({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } });
          } else if (req.method === "session/new") {
            writeObj({ jsonrpc: "2.0", id: req.id, result: { sessionId: "c0ee0259-6dbb-4f2d-879a-30303ae32ea6" } });
          } else if (req.method === "session/prompt") {
            const blocks = (req.params?.prompt as Array<{ text?: string }>) ?? [];
            const text = blocks.map((b) => b.text ?? "").join("\n");
            if (text.includes("LONG_TASK")) {
              activePromptReqId = req.id!;
              writeObj({
                jsonrpc: "2.0",
                method: "session/update",
                params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前半段" } } },
              });
            } else {
              writeObj({
                jsonrpc: "2.0",
                method: "session/update",
                params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `纠偏回复:${text}` } } },
              });
              writeObj({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
            }
          } else if (req.method === "session/cancel") {
            cancelCount += 1;
            if (activePromptReqId !== null) {
              const idToCancel = activePromptReqId;
              activePromptReqId = null;
              setTimeout(() => {
                writeObj({ jsonrpc: "2.0", id: idToCancel, result: { stopReason: "cancelled" } });
              }, 15);
            }
          }
        }
      });
      return child;
    }) as unknown as typeof import("node:child_process").spawn,
  });

  try {
    const ac1 = new AbortController();
    const out1: string[] = [];
    const turn1 = adapter.run({
      prompt: "LONG_TASK",
      cwd: dir,
      capability: "work_chat",
      sessionKey: "conv-steer",
      signal: ac1.signal,
      onEvent: (ev) => {
        if (ev.type === "delta") {
          out1.push(ev.text);
          ac1.abort();
        }
      },
    });
    await turn1;

    // Warm process must NOT have been killed; session/cancel handled it gracefully
    assert.equal(cancelCount, 1);
    assert.equal(killCount, 0);
    assert.equal(adapter.hasWarmSession("conv-steer"), true);

    // Immediate steered follow-up reuses the exact same warm ACP process!
    const out2: string[] = [];
    await adapter.run({
      prompt: "改需求只写3句",
      cwd: dir,
      capability: "work_chat",
      sessionKey: "conv-steer",
      signal: new AbortController().signal,
      onEvent: (ev) => {
        if (ev.type === "delta") out2.push(ev.text);
      },
    });
    assert.equal(spawnCount, 1);
    assert.equal(out1.join(""), "前半段");
    assert.equal(out2.join(""), "纠偏回复:改需求只写3句");
  } finally {
    adapter.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DoubaoAdapter retries ACP once on transient auth_unavailable disconnect before fallback", async () => {
  let spawnCount = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-db-retry-"));
  const adapter = new DoubaoAdapter({
    binPath: "fake-doubao",
    sandboxDir: dir,
    retryDelaysMs: [10, 20],
    sleepFn: async () => {},
    spawnFn: (() => {
      spawnCount += 1;
      if (spawnCount === 1) {
        const bad = new EventEmitter() as ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; killed: boolean };
        bad.stdin = new PassThrough();
        bad.stdout = new PassThrough();
        bad.stderr = new PassThrough();
        bad.killed = false;
        (bad as unknown as { kill: () => boolean }).kill = () => { bad.killed = true; return true; };
        setTimeout(() => {
          bad.stderr.write("auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试\n");
          bad.emit("close", 1);
        }, 10);
        return bad;
      }
      return createFakeAcpChild((text, writeObj) => {
        writeObj({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `重连成功:${text}` } } },
        });
      });
    }) as unknown as typeof import("node:child_process").spawn,
  });

  try {
    const out: string[] = [];
    await adapter.run({
      prompt: "测试重连",
      cwd: dir,
      capability: "work_chat",
      sessionKey: "conv-retry",
      resumeSessionId: "c0ee0259-6dbb-4f2d-879a-30303ae32ea6",
      signal: new AbortController().signal,
      onEvent: (ev) => {
        if (ev.type === "delta") out.push(ev.text);
      },
    });
    assert.equal(spawnCount, 2);
    assert.equal(out.join(""), "重连成功:测试重连");
  } finally {
    adapter.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PowerGate IP purity check parses ipapi.is risk levels, detects country jumps, and enforces foreign AI IP guardrail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ipguard-"));
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setBrowserBridgeEnabled(true);
  gate.replaceConfig({ ...gate.getConfig(), requireSafeIpForForeign: true });

  try {
    // 1. With guardrail ON and no IP checked yet -> blocks turning on foreign AI!
    assert.throws(() => gate.setPower("gemini", "on"), AgentPowerOffError);

    // 2. Restricted CN IP -> riskLevel = danger -> still blocks turning on foreign AI!
    const cnIp = await gate.fetchEgressIp(async () => ({
      ok: true,
      json: async () => ({
        ip: "113.108.1.2",
        is_datacenter: false,
        is_proxy: false,
        is_vpn: false,
        is_tor: false,
        is_abuser: false,
        asn: { org: "ChinaNet", type: "isp" },
        location: { country_code: "CN", country: "China", state: "Guangdong", city: "Shenzhen" },
      }),
    }));
    assert.equal(cnIp.countryCode, "CN");
    assert.equal(cnIp.riskLevel, "danger");
    assert.throws(() => gate.setPower("gemini", "on"), AgentPowerOffError);

    // 3. Clean US residential IP -> riskLevel = safe (with jump notice from CN -> US) -> allows foreign AI!
    const usIp = await gate.fetchEgressIp(async () => ({
      ok: true,
      json: async () => ({
        ip: "73.15.22.9",
        is_datacenter: false,
        is_proxy: false,
        is_vpn: false,
        is_tor: false,
        is_abuser: false,
        asn: { org: "Comcast Cable", type: "isp" },
        location: { country_code: "US", country: "United States", state: "California", city: "San Jose" },
      }),
    }));
    assert.equal(usIp.countryCode, "US");
    assert.equal(usIp.ipChangedFromPrev, true);
    assert.notEqual(usIp.riskLevel, "danger");
    assert.doesNotThrow(() => gate.setPower("gemini", "on"));

    // 4. Datacenter / Proxy IP evaluation -> caution
    const dcEval = evaluateIpRisk(
      {
        ip: "45.77.1.2",
        countryCode: "JP",
        country: "Japan",
        isDatacenter: true,
        isProxy: true,
        asnType: "hosting",
      },
      null
    );
    assert.equal(dcEval.riskLevel, "caution");
    assert.ok(dcEval.riskReasons.some((r) => r.includes("机房") || r.includes("代理")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
