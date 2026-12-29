import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { listRecentWorkFiles, validateWorkDir } from "./artifacts.ts";
import type { BrowserBridgeHub } from "./browserBridge.ts";
import type { ChatEngine } from "./chatEngine.ts";
import { claimWorkbuddyCheckin, getWorkbuddyCheckinStatus } from "./checkin.ts";
import { DOMESTIC_AGENTS } from "./config.ts";
import type { HubDb } from "./db.ts";
import type { EventBus } from "./events.ts";
import type { PowerGate } from "./powerGate.ts";
import type { ProjectMemoryStore } from "./projectMemory.ts";
import type { Conversation, DomesticAgentId } from "./types.ts";
import { getWorktreeDiff, inspectGitRepo } from "./worktree.ts";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const MAX_SESSIONS = 128;
const MAX_PROJECT_RULES_BYTES = 32 * 1024;

interface McpDeps {
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  chatEngine: ChatEngine;
  browserBridge: BrowserBridgeHub;
  projectMemory: ProjectMemoryStore;
  forbiddenRoots?: string[];
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: "hub_status",
    description:
      "查看 AgentDesk V2 本地工作台当前状态：在线国内干将（豆包/WorkBuddy）、国外网页扩展桥状态、已登记项目列表与最近活跃会话列表。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hub_read_messages",
    description:
      "读取指定会话最近的对话记录（含发言人、状态、自动验证门禁结果、消息正文与附件名）；不传 conversationId 时默认读取最近活跃会话。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "会话 ID；省略时默认取最近活跃会话。",
        },
        limit: {
          type: "integer",
          description: "返回最近多少条消息（1~50，默认 20）。",
          minimum: 1,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_send_message",
    description:
      "直接向单个国内干将（豆包或 WorkBuddy）下发任务或指令。缺省使用目标会话的主力干将 primaryWorker；绝不群发、绝不触碰或自动开启国外 AI 电源。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标会话 ID；省略时默认取最近活跃会话。",
        },
        text: {
          type: "string",
          description: "要发送的中文任务指令或修改意见。",
        },
        targetAgentId: {
          type: "string",
          enum: ["doubao", "workbuddy"],
          description: "可选：明确指定单个国内干将（doubao 或 workbuddy）。",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_list_files",
    description:
      "查看指定会话的附件/产出物清单，以及对应工作目录中最近修改的文件（只读，不含删除权限）。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标会话 ID；省略时默认取最近活跃会话。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_project_rules",
    description:
      "读取、覆写或追加指定项目目录的统一项目规则记忆（PROJECT_MEMORY.md，实际安全存储于 Hub 内部目录不污染 Git 仓库）。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["get", "set", "append"],
          description: "get=读取规则；set=完整更新规则；append=追加一条规则。",
        },
        workDir: {
          type: "string",
          description: "项目目录路径（须在白名单或已登记项目内）；省略时取最近活跃会话的工作目录。",
        },
        content: {
          type: "string",
          description: "action='set' 时写入的完整 Markdown 内容（上限 32KB）。",
        },
        entry: {
          type: "string",
          description: "action='append' 时追加的单条规则内容。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_checkin",
    description:
      "查询或一键领取本机 WorkBuddy 每日签到积分（直连 API，免启动客户端、幂等防重复，绝不触碰国外账号）。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "claim"],
          description: "status=查询当前状态；claim=一键领取今日积分。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_worktrees",
    description:
      "查看指定会话绑定项目仓库的 Git 状态与所有隔离沙箱分支列表（只读，供远程代码审查）。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标会话 ID；省略时默认取最近活跃会话。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_worktree_diff",
    description:
      "读取某个 Git 沙箱分支的真实红绿 Unified Diff 与改动文件列表（只读，用于远程代码验收与挑错）。",
    inputSchema: {
      type: "object",
      properties: {
        worktreeId: {
          type: "string",
          description: "沙箱 ID（可从 hub_worktrees 获取）。",
        },
      },
      required: ["worktreeId"],
      additionalProperties: false,
    },
  },
] as const;

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) {
        req.destroy();
        reject(new Error("MCP 请求体过大"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJsonRpc(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const buf = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(buf.length),
    ...extraHeaders,
  });
  res.end(buf);
}

function toolOk(data: unknown) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function toolErr(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export class HubMcpServer {
  private readonly deps: McpDeps;
  private readonly sessions = new Map<string, { createdAt: number; protocolVersion: string }>();

  constructor(deps: McpDeps) {
    this.deps = deps;
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const expected = this.deps.powerGate.getConfig().mcpToken;
    if (!expected) return false;
    const authHeader = String(req.headers["authorization"] ?? "").trim();
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (!match) return false;
    return safeTokenEqual(match[1].trim(), expected);
  }

  private createSession(protocolVersion: string): string {
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    const sid = crypto.randomUUID();
    this.sessions.set(sid, { createdAt: Date.now(), protocolVersion });
    return sid;
  }

  private resolveConversation(rawId: unknown): Conversation | null {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (id) {
      return this.deps.db.getConversation(id);
    }
    const all = this.deps.db.listConversations();
    return all[0] ?? null;
  }

  private resolveSafeProjectWorkDir(rawDir: unknown): string {
    const cfg = this.deps.powerGate.getConfig();
    const latestConv = this.deps.db.listConversations()[0];
    const candidate =
      typeof rawDir === "string" && rawDir.trim()
        ? rawDir.trim()
        : latestConv?.workDir || cfg.defaultWorkDir;
    const allowedRoots = [
      ...cfg.workDirWhitelist,
      cfg.defaultWorkDir,
      ...this.deps.db.listProjects().map((p) => p.workDir),
    ];
    return validateWorkDir(candidate, allowedRoots, this.deps.forbiddenRoots ?? []);
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();

    // Always enforce Bearer auth before exposing any MCP metadata or behavior
    if (!this.isAuthorized(req)) {
      writeJsonRpc(
        res,
        401,
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Unauthorized: valid Authorization: Bearer <token> header required" },
        },
        { "WWW-Authenticate": 'Bearer realm="openclaw-hub-mcp"' }
      );
      return;
    }

    if (method === "GET") {
      res.writeHead(405, {
        Allow: "POST, DELETE",
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify({ error: "Method Not Allowed: use POST for Streamable HTTP MCP requests" }));
      return;
    }

    if (method === "DELETE") {
      const sid = String(req.headers["mcp-session-id"] ?? "").trim();
      if (sid) this.sessions.delete(sid);
      writeJsonRpc(res, 200, { ok: true });
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let raw = "";
    try {
      raw = await readJsonBody(req);
    } catch (err) {
      writeJsonRpc(res, 413, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: err instanceof Error ? err.message : "Payload too large" },
      });
      return;
    }

    let body: JsonRpcRequest;
    try {
      body = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      writeJsonRpc(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      });
      return;
    }

    const rpcMethod = typeof body?.method === "string" ? body.method : "";
    const id = body?.id;
    const isNotification = id === undefined || id === null;

    if (rpcMethod === "initialize") {
      const requested = typeof body.params?.protocolVersion === "string" ? body.params.protocolVersion : "";
      const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : "2025-03-26";
      const sid = this.createSession(negotiated);
      writeJsonRpc(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "openclaw-hub-mcp",
              version: "2.0.0",
            },
            instructions:
              "你是用户的本机 AgentDesk V2 工作台远程副驾。可查看在线国内干将、项目与会话进度、项目规则、Git 沙箱 Diff，并可向单个国内干将下发任务或领取 WorkBuddy 积分。注意：不能开启国外 AI 电源，也不能删除本地文件。",
          },
        },
        { "Mcp-Session-Id": sid }
      );
      return;
    }

    if (isNotification || rpcMethod === "notifications/initialized" || rpcMethod.startsWith("notifications/")) {
      res.writeHead(202);
      res.end();
      return;
    }

    const incomingSid = String(req.headers["mcp-session-id"] ?? "").trim();
    const sessionHeader: Record<string, string> = incomingSid ? { "Mcp-Session-Id": incomingSid } : {};

    if (rpcMethod === "ping") {
      writeJsonRpc(res, 200, { jsonrpc: "2.0", id, result: {} }, sessionHeader);
      return;
    }

    if (rpcMethod === "tools/list") {
      writeJsonRpc(
        res,
        200,
        {
          jsonrpc: "2.0",
          id,
          result: { tools: TOOL_DEFINITIONS },
        },
        sessionHeader
      );
      return;
    }

    if (rpcMethod === "tools/call") {
      const params = body.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      const result = await this.executeTool(toolName, args);
      writeJsonRpc(res, 200, { jsonrpc: "2.0", id, result }, sessionHeader);
      return;
    }

    writeJsonRpc(
      res,
      200,
      {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${rpcMethod}` },
      },
      sessionHeader
    );
  }

  private async executeTool(name: string, args: Record<string, unknown>) {
    const { db, powerGate, events, chatEngine, browserBridge, projectMemory } = this.deps;

    try {
      if (name === "hub_status") {
        const agents = powerGate.listAgents().map((a) => ({
          id: a.id,
          name: a.name,
          group: a.group,
          power: a.power,
          locked: a.locked,
          capability: a.capability,
          model: a.model || "default",
        }));
        const projects = db.listProjects().map((p) => ({
          id: p.id,
          name: p.name,
          workDir: p.workDir,
          verifyCommand: p.verifyCommand ?? null,
        }));
        const conversations = db
          .listConversations()
          .slice(0, 12)
          .map((c) => ({
            id: c.id,
            title: c.title,
            kind: c.kind,
            primaryWorker: c.primaryWorker,
            projectId: c.projectId ?? null,
            workDir: c.workDir,
            updatedAt: c.updatedAt,
          }));
        return toolOk({
          onlineDomesticWorkers: agents
            .filter((a) => a.group === "worker" && !a.locked && a.power === "on")
            .map((a) => `${a.name}(${a.id})`),
          agents,
          bridge: browserBridge.getStatus(),
          projects,
          conversations,
        });
      }

      if (name === "hub_read_messages") {
        const conv = this.resolveConversation(args.conversationId);
        if (!conv) {
          return toolErr(
            typeof args.conversationId === "string" && args.conversationId.trim()
              ? `会话不存在: ${args.conversationId.trim()}`
              : "当前还没有任何活跃会话"
          );
        }
        const limit = Math.max(1, Math.min(Number(args.limit) || 20, 50));
        const msgs = db.listMessages(conv.id).slice(-limit);
        const arts = db.listArtifacts(conv.id);
        const artsByMsg = new Map<string, string[]>();
        for (const a of arts) {
          if (!a.messageId) continue;
          const list = artsByMsg.get(a.messageId) ?? [];
          list.push(a.name);
          artsByMsg.set(a.messageId, list);
        }
        return toolOk({
          conversation: {
            id: conv.id,
            title: conv.title,
            kind: conv.kind,
            primaryWorker: conv.primaryWorker,
            workDir: conv.workDir,
          },
          messages: msgs.map((m) => ({
            id: m.id,
            role: m.role,
            agentId: m.agentId ?? null,
            status: m.status,
            isInterject: m.isInterject,
            createdAt: m.createdAt,
            content: m.content.slice(0, 1800),
            verifyGate: m.verifyGate ?? null,
            errorText: m.errorText ?? null,
            attachments: artsByMsg.get(m.id) ?? [],
          })),
        });
      }

      if (name === "hub_send_message") {
        const conv = this.resolveConversation(args.conversationId);
        if (!conv) {
          return toolErr(
            typeof args.conversationId === "string" && args.conversationId.trim()
              ? `会话不存在: ${args.conversationId.trim()}`
              : "当前还没有任何活跃会话，请先在工作台创建任务"
          );
        }
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) return toolErr("消息内容 text 不能为空");

        let targetAgentId: DomesticAgentId | undefined;
        if (typeof args.targetAgentId === "string" && args.targetAgentId.trim()) {
          const rawTarget = args.targetAgentId.trim();
          if (!(DOMESTIC_AGENTS as readonly string[]).includes(rawTarget)) {
            return toolErr("MCP 远程指令仅允许派发给单个国内干将（doubao 或 workbuddy），严禁调用国外 AI");
          }
          targetAgentId = rawTarget as DomesticAgentId;
        } else {
          const onlineDomestic = powerGate
            .onlineAgentIds()
            .filter((id): id is DomesticAgentId => (DOMESTIC_AGENTS as readonly string[]).includes(id));
          targetAgentId = onlineDomestic.includes(conv.primaryWorker) ? conv.primaryWorker : onlineDomestic[0];
          if (!targetAgentId) {
            return toolErr("当前没有已通电的国内干将（豆包/WorkBuddy），请在工作台开启后再试");
          }
        }

        const { userMessage, targets } = await chatEngine.sendUserMessage(conv.id, {
          text,
          targetAgentId,
          sourceChannel: "web",
        });
        return toolOk({
          ok: true,
          messageId: userMessage.id,
          conversationId: conv.id,
          dispatchedTargets: targets,
          note: `已派发给 ${targets[0]}，可稍后调用 hub_read_messages 查看回复。`,
        });
      }

      if (name === "hub_list_files") {
        const conv = this.resolveConversation(args.conversationId);
        if (!conv) {
          return toolErr(
            typeof args.conversationId === "string" && args.conversationId.trim()
              ? `会话不存在: ${args.conversationId.trim()}`
              : "当前还没有任何活跃会话"
          );
        }
        const artifacts = db
          .listArtifacts(conv.id)
          .slice(0, 30)
          .map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.size, createdAt: a.createdAt }));
        const recentWorkFiles = listRecentWorkFiles(conv.workDir, 25);
        return toolOk({
          conversationId: conv.id,
          workDir: conv.workDir,
          artifacts,
          recentWorkFiles,
        });
      }

      if (name === "hub_project_rules") {
        const action = typeof args.action === "string" ? args.action : "get";
        const workDir = this.resolveSafeProjectWorkDir(args.workDir);
        if (action === "get") {
          return toolOk({ workDir, content: projectMemory.read(workDir) });
        }
        if (action === "set") {
          const rawContent = typeof args.content === "string" ? args.content : "";
          const capped = rawContent.slice(-MAX_PROJECT_RULES_BYTES);
          const saved = projectMemory.write(workDir, capped);
          events.publish({ type: "memory.changed", workDir });
          return toolOk({ ok: true, action: "set", workDir, content: saved });
        }
        if (action === "append") {
          const entry = typeof args.entry === "string" ? args.entry.trim() : "";
          if (!entry) return toolErr("action='append' 时 entry 不能为空");
          const saved = projectMemory.append(workDir, "MCP", entry);
          const capped = saved.length > MAX_PROJECT_RULES_BYTES ? projectMemory.write(workDir, saved.slice(-MAX_PROJECT_RULES_BYTES)) : saved;
          events.publish({ type: "memory.changed", workDir });
          return toolOk({ ok: true, action: "append", workDir, content: capped });
        }
        return toolErr(`不支持的 action: ${action}（仅支持 get / set / append）`);
      }

      if (name === "hub_checkin") {
        const action = args.action === "claim" ? "claim" : "status";
        if (action === "claim") {
          const claimed = await claimWorkbuddyCheckin();
          return toolOk(claimed);
        }
        const st = await getWorkbuddyCheckinStatus();
        return toolOk(st);
      }

      if (name === "hub_worktrees") {
        const conv = this.resolveConversation(args.conversationId);
        if (!conv) {
          return toolErr(
            typeof args.conversationId === "string" && args.conversationId.trim()
              ? `会话不存在: ${args.conversationId.trim()}`
              : "当前还没有任何活跃会话"
          );
        }
        const git = await inspectGitRepo(conv.workDir);
        const worktrees = db.listWorktrees(conv.id);
        return toolOk({ conversationId: conv.id, workDir: conv.workDir, git, worktrees });
      }

      if (name === "hub_worktree_diff") {
        const worktreeId = typeof args.worktreeId === "string" ? args.worktreeId.trim() : "";
        if (!worktreeId) return toolErr("必须提供 worktreeId");
        const wt = db.getWorktree(worktreeId);
        if (!wt) return toolErr(`沙箱不存在: ${worktreeId}`);
        if (wt.status !== "active" || !fs.existsSync(wt.worktreePath)) {
          return toolOk({ worktree: wt, clean: true, note: "该沙箱已合并或清理，无活跃 Diff" });
        }
        const diff = await getWorktreeDiff(wt.worktreePath, wt.baseBranch);
        return toolOk({
          worktree: wt,
          clean: diff.clean,
          files: diff.files,
          totalAdditions: diff.totalAdditions,
          totalDeletions: diff.totalDeletions,
          truncated: diff.truncated || diff.rawDiff.length > 16_000,
          rawDiff: diff.rawDiff.slice(0, 16_000),
        });
      }

      return toolErr(`未知工具: ${name}`);
    } catch (err) {
      return toolErr(err instanceof Error ? err.message : String(err));
    }
  }
}
