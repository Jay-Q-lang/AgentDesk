import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createHubServer } from "../server/index.ts";
import type { CliAdapter } from "../server/adapters/types.ts";

async function startMcpTestHub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-mcp-test-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "demo.md"), "# Demo Deliverable\n", "utf8");

  const mockDoubao: CliAdapter = {
    id: "doubao",
    listModels: async () => ({ models: [{ id: "seed-lite", label: "豆包" }], fetchedAt: new Date().toISOString() }),
    run: async ({ onEvent }) => {
      onEvent({ type: "delta", text: "收到，豆包立刻跟进！" });
      onEvent({ type: "done", finalText: "收到，豆包立刻跟进！" });
    },
  };

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    adapterResolver: (id) => (id === "doubao" ? mockDoubao : null),
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = hub.powerGate.getConfig().mcpToken;

  return {
    hub,
    baseUrl,
    token,
    cleanup: async () => {
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Streamable HTTP /mcp enforces Bearer auth, negotiates protocol & session, and executes supervision tools safely", async () => {
  const { hub, baseUrl, token, cleanup } = await startMcpTestHub();
  try {
    assert.ok(token && token.length >= 32, "mcpToken must be auto-generated");

    // 1. Missing or invalid Bearer token -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    assert.equal(unauth.status, 401);

    const wrongTok = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    assert.equal(wrongTok.status, 401);

    // 2. initialize negotiates 2025-11-25 and returns Mcp-Session-Id
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "muse-client", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId && sessionId.length > 8, "Mcp-Session-Id header must be returned");
    const initBody = (await initRes.json()) as {
      jsonrpc: string;
      id: number;
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    assert.equal(initBody.result.protocolVersion, "2025-11-25");
    assert.equal(initBody.result.serverInfo.name, "openclaw-hub-mcp");

    const authHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "Mcp-Session-Id": sessionId,
    };

    // 3. notifications/initialized -> 202
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifRes.status, 202);

    // 4. tools/list returns curated supervision tools (never foreign power toggles or file delete)
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listBody.result.tools.map((t) => t.name);
    for (const required of [
      "hub_status",
      "hub_read_messages",
      "hub_send_message",
      "hub_start_captain",
      "hub_list_tasks",
      "hub_manage_task",
      "hub_list_files",
      "hub_update_board",
    ]) {
      assert.ok(names.includes(required), `missing tool ${required}`);
    }
    assert.equal(names.some((n) => /power|delete/i.test(n)), false, "must never expose power or delete tools");

    // 5. tools/call hub_manage_task(add) + hub_list_tasks + hub_update_board + hub_send_message + hub_read_messages
    const addTaskRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hub_manage_task", arguments: { action: "add", title: "验收豆包前端改动" } },
      }),
    });
    assert.equal(addTaskRes.status, 200);
    const addTaskBody = (await addTaskRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    assert.notEqual(addTaskBody.result.isError, true);
    assert.match(addTaskBody.result.content[0].text, /验收豆包前端改动/);

    const boardRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "hub_update_board", arguments: { conversationId: "hall", board: "今日目标：完成 Work 压测" } },
      }),
    });
    assert.equal(boardRes.status, 200);
    assert.equal(hub.db.getConversation("hall")?.board, "今日目标：完成 Work 压测");

    // Turn on doubao locally and verify hub_send_message delivers message
    hub.powerGate.setPower("doubao", "on");
    const sendRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "hub_send_message", arguments: { conversationId: "hall", text: "@豆包 汇报一下进度" } },
      }),
    });
    assert.equal(sendRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    const readRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "hub_read_messages", arguments: { conversationId: "hall", limit: 10 } },
      }),
    });
    const readBody = (await readRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(readBody.result.content[0].text, /豆包立刻跟进/);

    // 6. GET /mcp -> 405, DELETE /mcp -> 200
    const getRes = await fetch(`${baseUrl}/mcp`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(getRes.status, 405);

    const delRes = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: authHeaders });
    assert.equal(delRes.status, 200);
  } finally {
    await cleanup();
  }
});
