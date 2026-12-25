#!/usr/bin/env node
/**
 * Local zero-secret stdio-to-Streamable-HTTP MCP bridge for TRAE CN / IDE MCP clients.
 * Reads mcpToken directly from local Hub config.json and forwards JSON-RPC to http://127.0.0.1:3220/mcp.
 */
import fs from "node:fs";
import readline from "node:readline";

const HUB_MCP_URL = process.env.HUB_MCP_URL || "http://127.0.0.1:3220/mcp";
const CONFIG_PATH = process.env.HUB_CONFIG_PATH || "D:\\work\\openclaw-hub\\data\\hub\\config.json";

function readToken() {
  if (process.env.HUB_MCP_TOKEN) return process.env.HUB_MCP_TOKEN.trim();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return String(raw.mcpToken || "").trim();
  } catch {
    return "";
  }
}

let sessionId = "";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }

  const token = readToken();
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
  };

  try {
    const res = await fetch(HUB_MCP_URL, {
      method: "POST",
      headers,
      body: trimmed,
    });
    const nextSid = res.headers.get("mcp-session-id");
    if (nextSid) sessionId = nextSid;

    // Notifications return 202 with empty body -> emit nothing to stdout
    if (res.status === 202 || parsed.id === undefined || parsed.id === null) return;

    const text = await res.text();
    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  } catch (err) {
    if (parsed.id !== undefined && parsed.id !== null) {
      const errorResp = {
        jsonrpc: "2.0",
        id: parsed.id,
        error: {
          code: -32000,
          message: `无法连接本地 AI 协作室 (${HUB_MCP_URL}): ${err instanceof Error ? err.message : String(err)}`,
        },
      };
      process.stdout.write(`${JSON.stringify(errorResp)}\n`);
    }
  }
});
