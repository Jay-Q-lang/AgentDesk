import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { createHubServer } from "../server/index.ts";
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

async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-srv-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockDoubao: CliAdapter = {
    id: "doubao",
    listModels: async () => ({ models: [{ id: "seed-lite-7b", label: "豆包 Lite" }], fetchedAt: new Date().toISOString() }),
    run: async ({ onEvent }) => {
      onEvent({ type: "delta", text: "你好，我是豆包。" });
      onEvent({ type: "done", finalText: "你好，我是豆包。" });
    },
  };
  const mockWb: CliAdapter = {
    id: "workbuddy",
    listModels: async () => ({ models: [{ id: "hy4flash-free", label: "hy4flash-free (免费)", free: true }], fetchedAt: new Date().toISOString() }),
    run: async ({ onEvent }) => {
      onEvent({ type: "thinking", text: "思考中" });
      onEvent({ type: "delta", text: "WorkBuddy 收到。" });
      onEvent({ type: "done", finalText: "WorkBuddy 收到。" });
    },
  };

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    webDistDir: path.join(dir, "web-empty"),
    adapterResolver: (id) => (id === "doubao" ? mockDoubao : id === "workbuddy" ? mockWb : null),
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;

  return {
    hub,
    port,
    workDir,
    cleanup: async () => {
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Direct localhost accesses /api/agents without PIN; proxied X-Forwarded-For gets 401 until PIN login", async () => {
  const { hub, port, cleanup } = await startTestServer();
  try {
    const direct = await httpReq(port, "/api/agents");
    assert.equal(direct.status, 200);

    const proxied = await httpReq(port, "/api/agents", {
      headers: { "X-Forwarded-For": "100.90.1.2" },
    });
    assert.equal(proxied.status, 401);

    const pin = hub.powerGate.getConfig().accessPin;
    const login = await httpReq(port, "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "100.90.1.2" },
      body: JSON.stringify({ pin }),
    });
    assert.equal(login.status, 200);
    const setCookie = String(login.headers["set-cookie"]?.[0] ?? "");
    const cookiePair = setCookie.split(";")[0];

    const authed = await httpReq(port, "/api/agents", {
      headers: { "X-Forwarded-For": "100.90.1.2", Cookie: cookiePair },
    });
    assert.equal(authed.status, 200);
  } finally {
    await cleanup();
  }
});

test("Power gate enforces 403 AGENT_LOCKED for foreign AI and 403 AGENT_POWER_OFF for models while off", async () => {
  const { port, cleanup } = await startTestServer();
  try {
    const lockRes = await httpReq(port, "/api/agents/claude/power", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ power: "on" }),
    });
    assert.equal(lockRes.status, 403);
    assert.equal(JSON.parse(lockRes.body).code, "AGENT_LOCKED");

    const offModels = await httpReq(port, "/api/agents/doubao/models");
    assert.equal(offModels.status, 403);
    assert.equal(JSON.parse(offModels.body).code, "AGENT_POWER_OFF");

    const onRes = await httpReq(port, "/api/agents/doubao/power", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ power: "on" }),
    });
    assert.equal(onRes.status, 200);

    const okModels = await httpReq(port, "/api/agents/doubao/models");
    assert.equal(okModels.status, 200);
    assert.equal(JSON.parse(okModels.body).models[0].id, "seed-lite-7b");
  } finally {
    await cleanup();
  }
});

test("Chat message + SSE streaming + artifact path protection + open-host rejects proxied requests + V2 routes", async () => {
  const { hub, port, workDir, cleanup } = await startTestServer();
  try {
    await httpReq(port, "/api/agents/doubao/power", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ power: "on" }),
    });

    const createRes = await httpReq(port, "/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "工作台测试任务" }),
    });
    assert.equal(createRes.status, 201);
    const createdConv = (JSON.parse(createRes.body) as { conversation: { id: string } }).conversation;

    const msgRes = await httpReq(port, `/api/conversations/${createdConv.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(msgRes.status, 202);

    // Wait briefly for mock async run to complete
    await new Promise((r) => setTimeout(r, 80));
    const convRes = await httpReq(port, `/api/conversations/${createdConv.id}`);
    assert.equal(convRes.status, 200);
    const data = JSON.parse(convRes.body) as { messages: Array<{ role: string; content: string }> };
    assert.equal(data.messages.some((m) => m.role === "assistant" && m.content.includes("我是豆包")), true);

    // Insert an artifact outside workDir and verify content endpoint blocks it with 403
    const evilArt = hub.db.insertArtifact({
      conversationId: createdConv.id,
      path: "C:\\Users\\Jay\\.codex\\auth.json",
      name: "auth.json",
      mime: "application/json",
      size: 10,
      kind: "output",
    });
    const blocked = await httpReq(port, `/api/artifacts/${evilArt.id}/content`);
    assert.equal(blocked.status, 403);

    // Valid artifact inside workDir succeeds, but open-host rejects proxied request
    const safeFile = path.join(workDir, "ok.md");
    fs.writeFileSync(safeFile, "# hello");
    const okArt = hub.db.insertArtifact({
      conversationId: createdConv.id,
      path: safeFile,
      name: "ok.md",
      mime: "text/markdown",
      size: 7,
      kind: "output",
    });
    const contentRes = await httpReq(port, `/api/artifacts/${okArt.id}/content`);
    assert.equal(contentRes.status, 200);
    assert.equal(contentRes.body, "# hello");

    const pin = hub.powerGate.getConfig().accessPin;
    const login = await httpReq(port, "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "100.90.1.2" },
      body: JSON.stringify({ pin }),
    });
    const cookiePair = String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0];
    const openHostProxied = await httpReq(port, `/api/artifacts/${okArt.id}/open-host`, {
      method: "POST",
      headers: { "X-Forwarded-For": "100.90.1.2", Cookie: cookiePair },
    });
    assert.equal(openHostProxied.status, 403);

    // Remote PIN-authenticated client CAN append project memory for whitelisted workDir (V2 contract)
    const appendMem = await httpReq(port, "/api/project-memory/append", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "100.90.1.2", Cookie: cookiePair },
      body: JSON.stringify({ workDir, entry: "移动端新增项目规则" }),
    });
    assert.equal(appendMem.status, 200);
    assert.match(JSON.parse(appendMem.body).content, /移动端新增项目规则/);

    // Remote client is blocked from streaming terminal endpoints
    const remoteTerm = await httpReq(port, `/api/conversations/${createdConv.id}/terminal`, {
      headers: { "X-Forwarded-For": "100.90.1.2", Cookie: cookiePair },
    });
    assert.equal(remoteTerm.status, 403);

    // Deleted V1 routes return 404
    for (const deadPath of ["/api/bots", "/api/ledger", "/api/briefing", "/api/memories"]) {
      const deadRes = await httpReq(port, deadPath);
      assert.equal(deadRes.status, 404, `deleted route ${deadPath} must return 404`);
    }
  } finally {
    await cleanup();
  }
});

function httpReqRaw(
  port: number,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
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
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("Static assets and large JSON responses support gzip/br compression, Content-Length, and HEAD", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-compress-"));
  const workDir = path.join(dir, "work");
  const webDist = path.join(dir, "web");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(webDist, "assets"), { recursive: true });

  const sampleJs = `// OpenClaw Hub sample bundle\nexport const msg = ${JSON.stringify("hello mobile ".repeat(400))};\n`;
  fs.writeFileSync(path.join(webDist, "assets", "app-1234.js"), sampleJs, "utf8");
  fs.writeFileSync(path.join(webDist, "index.html"), "<!doctype html><html><body><div id='root'></div></body></html>", "utf8");

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    webDistDir: webDist,
    adapterResolver: () => null,
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;

  try {
    // 1. gzip static JS
    const gzRes = await httpReqRaw(port, "/assets/app-1234.js", {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers["content-encoding"], "gzip");
    assert.match(String(gzRes.headers["vary"] ?? ""), /accept-encoding/i);
    assert.equal(Number(gzRes.headers["content-length"]), gzRes.body.length);
    assert.ok(gzRes.body.length < Buffer.byteLength(sampleJs) / 3);
    assert.equal(zlib.gunzipSync(gzRes.body).toString("utf8"), sampleJs);

    // 2. brotli static JS
    const brRes = await httpReqRaw(port, "/assets/app-1234.js", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers["content-encoding"], "br");
    assert.equal(Number(brRes.headers["content-length"]), brRes.body.length);
    assert.equal(zlib.brotliDecompressSync(brRes.body).toString("utf8"), sampleJs);

    // 3. HEAD returns headers + Content-Length and empty body
    const headRes = await httpReqRaw(port, "/assets/app-1234.js", {
      method: "HEAD",
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body.length, 0);
    assert.ok(Number(headRes.headers["content-length"]) > 0);

    // 4. Large JSON API response compresses with gzip
    const jsonRes = await httpReqRaw(port, "/api/agents", {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers["content-encoding"], "gzip");
    const parsed = JSON.parse(zlib.gunzipSync(jsonRes.body).toString("utf8")) as { agents: unknown[] };
    assert.ok(Array.isArray(parsed.agents) && parsed.agents.length === 6);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP body parser returns 400 on malformed JSON and graceful 413 on oversized (>18MB) payload", async () => {
  const { port, cleanup } = await startTestServer();
  try {
    // 1. Malformed JSON -> HTTP 400 with clean Chinese error
    const badJson = await httpReq(port, "/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    assert.equal(badJson.status, 400);
    assert.equal(JSON.parse(badJson.body).error, "请求 JSON 格式无效");

    // 2. Oversized payload (>18MB) -> graceful HTTP 413 with Connection: close (no raw ECONNRESET)
    const oversizedPayload = Buffer.alloc(18 * 1024 * 1024 + 256 * 1024, 0x61); // 18.25MB
    const tooLarge = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/conversations",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(oversizedPayload.length),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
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
        req.end(oversizedPayload);
      }
    );
    assert.equal(tooLarge.status, 413);
    assert.match(JSON.parse(tooLarge.body).error, /请求体过大/);
    assert.equal(tooLarge.headers["connection"], "close");

    // 3. Server remains healthy after 413
    const ok = await httpReq(port, "/api/agents");
    assert.equal(ok.status, 200);
  } finally {
    await cleanup();
  }
});
