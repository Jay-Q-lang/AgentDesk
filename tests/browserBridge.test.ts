import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHubServer } from "../server/index.ts";
import { normalizeBootConfig } from "../server/config.ts";

test("BrowserBridgeHub accepts loopback WebSocket with valid token, streams chunks/complete, and enforces boot-OFF anti-ban invariant", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-test-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const addr = hub.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Default boot: Grok + ChatGPT + Claude + Gemini are locked & OFF
    assert.equal(hub.powerGate.getAgent("grok").locked, true);
    assert.equal(hub.powerGate.getAgent("grok").power, "off");

    // 2. Enable browserBridgeEnabled -> unlocks foreign agents, keeps power OFF and pins chat_only
    const patchRes = await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ browserBridgeEnabled: true }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(hub.powerGate.getAgent("grok").locked, false);
    assert.equal(hub.powerGate.getAgent("grok").power, "off");
    assert.throws(() => hub.powerGate.setCapability("grok", "work_chat"));

    // Power ON grok and verify reboot STILL resets grok to power: "off"
    hub.powerGate.setPower("grok", "on");
    const rebooted = normalizeBootConfig(hub.powerGate.getConfig());
    assert.equal(rebooted.agents.grok.power, "off");
    assert.equal(rebooted.agents.grok.locked, false);

    // 3. Connect using Node 24's built-in WebSocket client with valid bridgeToken
    const statusRes = await (await fetch(`${baseUrl}/api/bridge/status`)).json() as {
      connected: boolean;
      bridgeToken: string;
    };
    assert.equal(statusRes.connected, false);
    assert.ok(statusRes.bridgeToken);

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/bridge/ws?token=${encodeURIComponent(statusRes.bridgeToken)}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws connect failed")), { once: true });
    });

    ws.send(JSON.stringify({ type: "bridge:hello", version: "1.0.0", openProviders: ["chatgpt", "grok"] }));
    await new Promise((r) => setTimeout(r, 40));

    const st2 = hub.browserBridge.getStatus();
    assert.equal(st2.connected, true);
    assert.deepEqual(st2.openProviders.sort(), ["chatgpt", "grok"]);

    // Echo incoming bridge:run with chunk + complete
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { type?: string; id?: string; provider?: string; prompt?: string };
      if (msg.type === "bridge:run" && msg.id) {
        ws.send(JSON.stringify({ type: "bridge:chunk", id: msg.id, text: "来自 Grok 网页：" }));
        ws.send(JSON.stringify({ type: "bridge:chunk", id: msg.id, text: "收到！" }));
        ws.send(JSON.stringify({ type: "bridge:complete", id: msg.id, text: "来自 Grok 网页：收到！" }));
      }
    });

    // 4. Send a real chat turn to Grok via ChatEngine through BrowserBridgeAdapter!
    const conv = hub.db.createConversation({ title: "桥接测试", workDir });
    const { done } = await hub.chatEngine.sendUserMessage(conv.id, {
      text: "测一下桥接",
      targetAgentId: "grok",
    });
    const replies = await done;
    assert.equal(replies.length, 1);
    assert.equal(replies[0].status, "done");
    assert.equal(replies[0].content, "来自 Grok 网页：收到！");

    ws.close();
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BrowserBridgeHub replies bridge:pong to bridge:ping and supports POST /api/bridge/wake/:provider", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-wake-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const addr = hub.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ browserBridgeEnabled: true }),
    });
    const statusRes = (await (await fetch(`${baseUrl}/api/bridge/status`)).json()) as { bridgeToken: string };
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/bridge/ws?token=${encodeURIComponent(statusRes.bridgeToken)}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws connect failed")), { once: true });
    });

    let gotPong = false;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { type?: string; id?: string; provider?: string };
      if (msg.type === "bridge:pong") {
        gotPong = true;
      }
      if (msg.type === "bridge:wake" && msg.id && msg.provider) {
        ws.send(
          JSON.stringify({
            type: "bridge:wake-result",
            id: msg.id,
            provider: msg.provider,
            ok: true,
            action: "reloaded",
            openProviders: ["gemini"],
          })
        );
      }
    });

    ws.send(JSON.stringify({ type: "bridge:ping", at: Date.now(), openProviders: [] }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(gotPong, true, "server must reply bridge:pong to keep MV3 service worker awake");

    const wakeRes = await fetch(`${baseUrl}/api/bridge/wake/gemini`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(wakeRes.status, 200);
    const wakeBody = (await wakeRes.json()) as { ok: boolean; action: string; openProviders: string[] };
    assert.equal(wakeBody.ok, true);
    assert.equal(wakeBody.action, "reloaded");
    assert.ok(wakeBody.openProviders.includes("gemini"));

    ws.close();
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BrowserBridgeHub allows multiple coexisting bridge clients (e.g. 2 browser profiles) without kicking each other off", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-multi-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const addr = hub.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ browserBridgeEnabled: true }),
    });
    hub.powerGate.setPower("gemini", "on");
    hub.powerGate.setPower("chatgpt", "on");
    const statusRes = (await (await fetch(`${baseUrl}/api/bridge/status`)).json()) as { bridgeToken: string };
    const wsUrl = `ws://127.0.0.1:${addr.port}/api/bridge/ws?token=${encodeURIComponent(statusRes.bridgeToken)}`;

    let ws1Closed = false;
    let ws2Closed = false;
    const ws1 = new WebSocket(wsUrl);
    const ws2 = new WebSocket(wsUrl);
    ws1.addEventListener("close", () => { ws1Closed = true; });
    ws2.addEventListener("close", () => { ws2Closed = true; });
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        ws1.addEventListener("open", () => resolve(), { once: true });
        ws1.addEventListener("error", () => reject(new Error("ws1 failed")), { once: true });
      }),
      new Promise<void>((resolve, reject) => {
        ws2.addEventListener("open", () => resolve(), { once: true });
        ws2.addEventListener("error", () => reject(new Error("ws2 failed")), { once: true });
      }),
    ]);

    ws1.send(JSON.stringify({ type: "bridge:hello", version: "1.1.4", openProviders: ["gemini"] }));
    ws2.send(JSON.stringify({ type: "bridge:hello", version: "1.1.4", openProviders: ["chatgpt"] }));
    await new Promise((r) => setTimeout(r, 80));

    // Neither client was kicked!
    assert.equal(ws1Closed, false, "ws1 must NOT be kicked when ws2 connects");
    assert.equal(ws2Closed, false, "ws2 must stay open");
    const st = hub.browserBridge.getStatus();
    assert.equal(st.connected, true);
    assert.deepEqual(st.openProviders.sort(), ["chatgpt", "gemini"]);

    // Route gemini strictly to ws1 (which has gemini open)
    ws1.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { type?: string; id?: string; provider?: string };
      if (msg.type === "bridge:run" && msg.id && msg.provider === "gemini") {
        ws1.send(JSON.stringify({ type: "bridge:chunk", id: msg.id, text: "来自客户端1的Gemini回复" }));
        ws1.send(JSON.stringify({ type: "bridge:complete", id: msg.id, text: "来自客户端1的Gemini回复" }));
      }
    });

    const conv = hub.db.createConversation({ title: "多客户端桥接测试", workDir });
    const { done } = await hub.chatEngine.sendUserMessage(conv.id, {
      text: "测多客户端路由",
      targetAgentId: "gemini",
    });
    const replies = await done;
    assert.equal(replies[0].status, "done");
    assert.equal(replies[0].content, "来自客户端1的Gemini回复");

    ws1.close();
    ws2.close();
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WebSocket normal Close frame (0x8) fires onClose, marks bridge offline, and fails pending inspect fast", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-close-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const addr = hub.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const statusRes = (await (await fetch(`${baseUrl}/api/bridge/status`)).json()) as { bridgeToken: string };
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/bridge/ws?token=${encodeURIComponent(statusRes.bridgeToken)}&clientId=c-close-test`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws failed")), { once: true });
    });
    ws.send(JSON.stringify({ type: "bridge:hello", version: "1.1.4", openProviders: ["gemini"] }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(hub.browserBridge.getStatus().connected, true);

    const inspectPromise = hub.browserBridge.inspectProvider("gemini");
    // Send a clean RFC 6455 Close frame (opcode 0x8)
    ws.close(1000, "extension reloaded");

    const started = Date.now();
    const inspectResult = await inspectPromise;
    assert.ok(Date.now() - started < 2000, "Pending inspect should fail immediately on WS close instead of waiting 5s timeout");
    assert.equal(inspectResult.error, "disconnected");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(hub.browserBridge.getStatus().connected, false, "Bridge must immediately report disconnected after clean WS close");
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BrowserBridgeHub recovers an in-flight bridge:run reply flushed after transient WS disconnect/reconnect", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-recover-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const addr = hub.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ browserBridgeEnabled: true }),
    });
    hub.powerGate.setPower("gemini", "on");
    const statusRes = (await (await fetch(`${baseUrl}/api/bridge/status`)).json()) as { bridgeToken: string };
    const wsUrl = `ws://127.0.0.1:${addr.port}/api/bridge/ws?token=${encodeURIComponent(statusRes.bridgeToken)}&clientId=c-recover`;

    const ws1 = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws1.addEventListener("open", () => resolve(), { once: true });
      ws1.addEventListener("error", () => reject(new Error("ws1 failed")), { once: true });
    });
    ws1.send(JSON.stringify({ type: "bridge:hello", version: "1.2.0", openProviders: ["gemini"] }));
    await new Promise((r) => setTimeout(r, 40));

    let capturedReqId = "";
    ws1.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { type?: string; id?: string };
      if (msg.type === "bridge:run" && msg.id) {
        capturedReqId = msg.id;
        // Simulate transient WS drop before the response completes
        ws1.close(1000, "MV3 worker sleep");
      }
    });

    const conv = hub.db.createConversation({ title: "断连捞回测试", workDir });
    const { done } = await hub.chatEngine.sendUserMessage(conv.id, {
      text: "给我一段方案建议",
      targetAgentId: "gemini",
    });

    // Wait for ws1 to receive bridge:run and drop
    for (let i = 0; i < 30 && !capturedReqId; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(capturedReqId, "ws1 must receive bridge:run id");
    await new Promise((r) => setTimeout(r, 60));

    // Reconnect extension WS and flush cached completed response
    const ws2 = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws2.addEventListener("open", () => resolve(), { once: true });
      ws2.addEventListener("error", () => reject(new Error("ws2 failed")), { once: true });
    });
    ws2.send(JSON.stringify({ type: "bridge:hello", version: "1.2.0", openProviders: ["gemini"] }));
    ws2.send(JSON.stringify({ type: "bridge:complete", id: capturedReqId, text: "断连后成功捞回的 Gemini 完整回复！" }));

    const replies = await done;
    assert.equal(replies.length, 1);
    assert.equal(replies[0].status, "done");
    assert.equal(replies[0].content, "断连后成功捞回的 Gemini 完整回复！");
    ws2.close();
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BrowserBridgeHub + ChatEngine recover missing suffix on mid-stream WS disconnect without duplicating prefix", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-midstream-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  const addr = hub.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ browserBridgeEnabled: true }),
    });
    hub.powerGate.setPower("gemini", "on");
    const statusRes = (await (await fetch(`${baseUrl}/api/bridge/status`)).json()) as { bridgeToken: string };
    const wsUrl = `ws://127.0.0.1:${addr.port}/api/bridge/ws?token=${encodeURIComponent(statusRes.bridgeToken)}&clientId=c-midstream`;

    const streamedDeltas: string[] = [];
    hub.events.onEvent((ev) => {
      if (ev.type === "message.delta") streamedDeltas.push(ev.delta);
    });

    const ws1 = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws1.addEventListener("open", () => resolve(), { once: true });
      ws1.addEventListener("error", () => reject(new Error("ws1 failed")), { once: true });
    });
    ws1.send(JSON.stringify({ type: "bridge:hello", version: "1.2.0", openProviders: ["gemini"] }));
    await new Promise((r) => setTimeout(r, 40));

    let capturedReqId = "";
    ws1.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { type?: string; id?: string };
      if (msg.type === "bridge:run" && msg.id) {
        capturedReqId = msg.id;
        // Deliver chunk 1 while connected, then drop WS mid-stream!
        ws1.send(JSON.stringify({ type: "bridge:chunk", id: msg.id, text: "前半段输出：" }));
        setTimeout(() => ws1.close(1000, "mid-stream drop"), 25);
      }
    });

    const conv = hub.db.createConversation({ title: "流中段断连恢复", workDir });
    const { done } = await hub.chatEngine.sendUserMessage(conv.id, {
      text: "输出完整两段内容",
      targetAgentId: "gemini",
    });

    for (let i = 0; i < 30 && !capturedReqId; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(capturedReqId);
    await new Promise((r) => setTimeout(r, 90));

    // Reconnect and flush bridge:complete containing prefix + recovered suffix
    const ws2 = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws2.addEventListener("open", () => resolve(), { once: true });
      ws2.addEventListener("error", () => reject(new Error("ws2 failed")), { once: true });
    });
    ws2.send(JSON.stringify({ type: "bridge:hello", version: "1.2.0", openProviders: ["gemini"] }));
    ws2.send(JSON.stringify({ type: "bridge:complete", id: capturedReqId, text: "前半段输出：后半段恢复内容！" }));

    const replies = await done;
    assert.equal(replies.length, 1);
    assert.equal(replies[0].status, "done");
    assert.equal(replies[0].content, "前半段输出：后半段恢复内容！");
    assert.deepEqual(streamedDeltas, ["前半段输出：", "后半段恢复内容！"]);
    ws2.close();
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
