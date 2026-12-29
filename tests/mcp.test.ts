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
    workDir,
    baseUrl,
    token,
    cleanup: async () => {
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Streamable HTTP /mcp enforces Bearer auth, exposes exact 8 V2 tools, and executes them safely", async () => {
  const { hub, workDir, baseUrl, token, cleanup } = await startMcpTestHub();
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
          clientInfo: { name: "muse-client", version: "2.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId && sessionId.length > 8, "Mcp-Session-Id header must be returned");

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

    // 4. tools/list returns EXACTLY the 8 V2 workbench tools
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listBody.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "hub_checkin",
      "hub_list_files",
      "hub_project_rules",
      "hub_read_messages",
      "hub_send_message",
      "hub_status",
      "hub_worktree_diff",
      "hub_worktrees",
    ]);
    assert.equal(names.some((n) => /power|delete/i.test(n)), false, "must never expose power or delete tools");

    // Seed an active task conversation so omitted conversationId defaults to it
    const conv = hub.db.createConversation({ title: "MCP 联调任务", workDir, primaryWorker: "doubao" });

    // 5. hub_project_rules (set + append + get)
    const setRulesRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "hub_project_rules",
          arguments: { action: "set", workDir, content: "# 规则\n- 使用 TypeScript 严格模式" },
        },
      }),
    });
    assert.equal(setRulesRes.status, 200);

    const appendRulesRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "hub_project_rules",
          arguments: { action: "append", workDir, entry: "提交前必须跑单测" },
        },
      }),
    });
    assert.equal(appendRulesRes.status, 200);
    const rulesContent = hub.projectMemory.read(workDir);
    assert.match(rulesContent, /使用 TypeScript 严格模式/);
    assert.match(rulesContent, /提交前必须跑单测/);

    // 6. hub_send_message rejects foreign brain targets
    const badForeign = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "hub_send_message", arguments: { text: "测试", targetAgentId: "gemini" } },
      }),
    });
    const badForeignBody = (await badForeign.json()) as { result: { isError?: boolean } };
    assert.equal(badForeignBody.result.isError, true);

    // 7. Turn on doubao locally and verify hub_send_message defaults to latest active conv & hub_read_messages reads reply
    hub.powerGate.setPower("doubao", "on");
    const sendRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "hub_send_message", arguments: { text: "汇报一下进度" } },
      }),
    });
    assert.equal(sendRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    const readRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "hub_read_messages", arguments: { limit: 10 } },
      }),
    });
    const readBody = (await readRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(readBody.result.content[0].text, /豆包立刻跟进/);
    assert.match(readBody.result.content[0].text, new RegExp(conv.id));

    // 8. hub_list_files & hub_status
    const filesRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "hub_list_files", arguments: {} },
      }),
    });
    const filesBody = (await filesRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(filesBody.result.content[0].text, /demo\.md/);

    // 9. GET /mcp -> 405, DELETE /mcp -> 200
    const getRes = await fetch(`${baseUrl}/mcp`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(getRes.status, 405);

    const delRes = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: authHeaders });
    assert.equal(delRes.status, 200);
  } finally {
    await cleanup();
  }
});
