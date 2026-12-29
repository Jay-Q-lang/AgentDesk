import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHubServer } from "../server/index.ts";
import { defaultConfig, updatePin } from "../server/config.ts";
import { DoubaoAdapter } from "../server/adapters/doubao.ts";
import type { CliAdapter } from "../server/adapters/types.ts";

function httpReq(
  port: number,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("Review #1 & #2: DEFAULT_WORK_DIR excludes data/hub and conversation workDir rejects credential/out-of-whitelist paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sec1-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const dataDir = path.join(dir, "data");
  const hub = createHubServer({ dataDir, defaultWorkDir: workDir, webDistDir: path.join(dir, "web") });
  await new Promise<void>((r) => hub.server.listen(0, "127.0.0.1", () => r()));
  const port = (hub.server.address() as AddressInfo).port;
  try {
    // Default config workDir must not equal parent containing data/hub
    assert.equal(defaultConfig().defaultWorkDir.toLowerCase().endsWith("\\workspace"), true);

    // Reject creating conversation pointing to .codex or dataDir
    const bad1 = await httpReq(port, "/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "bad", workDir: "C:\\Users\\Jay\\.codex" }),
    });
    assert.equal(bad1.status, 403);

    const conv = hub.db.createConversation({ title: "安全测试", workDir });
    const bad2 = await httpReq(port, `/api/conversations/${conv.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workDir: dataDir }),
    });
    assert.equal(bad2.status, 403);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Review #3: Powering off a running work_chat agent aborts it immediately", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sec3-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  let wbAborted = false;
  let wbStartedResolve!: () => void;
  const wbStarted = new Promise<void>((r) => { wbStartedResolve = r; });

  const mockWb: CliAdapter = {
    id: "workbuddy",
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ signal, onEvent }) => {
      wbStartedResolve();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          onEvent({ type: "done", finalText: "should have aborted" });
          resolve();
        }, 5000);
        signal.addEventListener("abort", () => {
          wbAborted = true;
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    },
  };

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    webDistDir: path.join(dir, "web"),
    adapterResolver: (id) => (id === "workbuddy" ? mockWb : null),
  });
  hub.powerGate.setPower("workbuddy", "on");
  const conv = hub.db.createConversation({ title: "断电测试", workDir, primaryWorker: "workbuddy" });
  try {
    const res = await hub.chatEngine.sendUserMessage(conv.id, { text: "干活" });
    await wbStarted;
    hub.powerGate.setPower("workbuddy", "off", () => hub.chatEngine.abortAgent("workbuddy"));
    await res.done;
    assert.equal(wbAborted, true);
    const msgs = hub.db.listMessages(conv.id);
    assert.equal(msgs.some((m) => m.agentId === "workbuddy" && m.status === "stopped"), true);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Review #4 & #5: HTML/SVG artifacts include sandbox CSP + nosniff; cross-origin CSRF POST is blocked", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sec45-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const htmlFile = path.join(workDir, "xss.html");
  fs.writeFileSync(htmlFile, "<script>alert(1)</script>");

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    webDistDir: path.join(dir, "web"),
  });
  await new Promise<void>((r) => hub.server.listen(0, "127.0.0.1", () => r()));
  const port = (hub.server.address() as AddressInfo).port;
  const conv = hub.db.createConversation({ title: "CSP测试", workDir });
  try {
    const art = hub.db.insertArtifact({
      conversationId: conv.id,
      path: htmlFile,
      name: "xss.html",
      mime: "text/html; charset=utf-8",
      size: 24,
      kind: "output",
    });
    const res = await httpReq(port, `/api/artifacts/${art.id}/content`);
    assert.equal(res.status, 200);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.match(String(res.headers["content-security-policy"] ?? ""), /sandbox/);

    // Cross-origin POST from malicious site on loopback must be rejected (403)
    const csrf1 = await httpReq(port, "/api/agents/doubao/power", {
      method: "POST",
      headers: { Origin: "https://evil.com", "Content-Type": "text/plain" },
      body: JSON.stringify({ power: "on" }),
    });
    assert.equal(csrf1.status, 403);

    const csrf2 = await httpReq(port, "/api/agents/doubao/power", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
      body: JSON.stringify({ power: "on" }),
    });
    assert.equal(csrf2.status, 403);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Review #7 & #8: preview-file rejects directories; updatePin rotates sessionSecret; login rate-limits brute force", async () => {
  const cfg = defaultConfig();
  const updated = updatePin(cfg, "654321");
  assert.notEqual(updated.sessionSecret, cfg.sessionSecret);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sec78-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    webDistDir: path.join(dir, "web"),
  });
  await new Promise<void>((r) => hub.server.listen(0, "127.0.0.1", () => r()));
  const port = (hub.server.address() as AddressInfo).port;
  const conv = hub.db.createConversation({ title: "预览测试", workDir });
  try {
    // Directory preview must fail with 400 instead of crashing on EISDIR
    const dirRes = await httpReq(port, `/api/conversations/${conv.id}/preview-file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: workDir }),
    });
    assert.equal(dirRes.status, 400);

    // 6 wrong PIN attempts should trigger 429 rate limit
    let lastStatus = 0;
    for (let i = 0; i < 6; i++) {
      const r = await httpReq(port, "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "100.77.1.9" },
        body: JSON.stringify({ pin: "000000" }),
      });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Review #11: DoubaoAdapter does not retry after tool_use step was already executed", async () => {
  let attempts = 0;
  const adapter = new DoubaoAdapter({
    binPath: "doubao.exe",
    sandboxDir: path.join(os.tmpdir(), "hub-sbx"),
    retryDelaysMs: [1],
    sleepFn: async () => {},
    spawnFn: () => {
      attempts += 1;
      const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: () => boolean };
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.kill = () => true;
      queueMicrotask(() => {
        proc.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "write_file" } } }) + "\n");
        proc.stderr.write("auth_unavailable\n");
        proc.stdout.end();
        proc.stderr.end();
        proc.emit("close", 3, null);
      });
      return proc as never;
    },
  });
  await adapter.run({
    prompt: "x",
    cwd: os.tmpdir(),
    capability: "work_chat",
    signal: new AbortController().signal,
    onEvent: () => {},
  });
  assert.equal(attempts, 1);
});

test("Review #16: Latest user message is not duplicated in agent prompt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sec16-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const prompts: Record<string, string> = {};

  const makeMock = (id: "doubao" | "workbuddy", reply: string): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ prompt, onEvent }) => {
      prompts[id] = prompt;
      onEvent({ type: "done", finalText: reply });
    },
  });

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    webDistDir: path.join(dir, "web"),
    adapterResolver: (id) => (id === "doubao" ? makeMock("doubao", "豆包产出了脚本V1") : id === "workbuddy" ? makeMock("workbuddy", "WorkBuddy已复核") : null),
  });
  hub.powerGate.setPower("doubao", "on");
  hub.powerGate.setPower("workbuddy", "on");
  const conv = hub.db.createConversation({ title: "去重测试", workDir, primaryWorker: "doubao" });
  try {
    const res = await hub.chatEngine.sendUserMessage(conv.id, { text: "唯一测试句XYZ" });
    await res.done;
    const countInDoubao = (prompts.doubao.match(/唯一测试句XYZ/g) ?? []).length;
    assert.equal(countInDoubao, 1);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
