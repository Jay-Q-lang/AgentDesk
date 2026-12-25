import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { listRecentWorkFiles } from "./artifacts.ts";
import type { BotManager } from "./bots.ts";
import type { BrowserBridgeHub } from "./browserBridge.ts";
import type { ChatEngine } from "./chatEngine.ts";
import { getWorkbuddyCheckinStatus, runAllCheckins } from "./checkin.ts";
import { ALL_AGENT_IDS } from "./config.ts";
import type { HubDb } from "./db.ts";
import type { EventBus } from "./events.ts";
import { computeStalledTasks, type HeartbeatService } from "./heartbeat.ts";
import type { LeadOrchestrator } from "./orchestrator.ts";
import type { PowerGate } from "./powerGate.ts";
import type { AgentId } from "./types.ts";
import { getWorktreeDiff, inspectGitRepo } from "./worktree.ts";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const MAX_SESSIONS = 128;

interface McpDeps {
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  chatEngine: ChatEngine;
  orchestrator: LeadOrchestrator;
  heartbeat: HeartbeatService;
  browserBridge: BrowserBridgeHub;
  bots?: BotManager;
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
      "查看本机 AI 协作室当前状态：在线 AI 成员（豆包/WorkBuddy 及国外网页桥接状态）、活跃话题列表、未完成/停滞任务统计。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hub_read_messages",
    description:
      "读取指定话题（默认日常协作大厅 hall）最近的聊天记录，包含发言人、状态、消息正文与产物文件名。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "话题 ID，默认 'hall'（日常协作大厅），可从 hub_status 获取其他话题 ID。",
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
      "以群主/Muse 代班监管身份在指定话题发消息（支持用 @豆包 / @WorkBuddy 点名催进度、提修改意见、下发任务）。仅发给当前已通电的 AI，绝不自动开启国外 AI 电源。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标话题 ID，默认 'hall'。",
        },
        text: {
          type: "string",
          description: "要发送的中文消息内容（可用 @豆包 / @WorkBuddy 点名）。",
        },
        targetAgents: {
          type: "array",
          items: { type: "string" },
          description: "可选：明确指定由哪些在线 AI 回复（如 ['doubao'] 或 ['workbuddy']）。",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_start_captain",
    description:
      "把一个目标或议题交给「主理人（Captain）」智能研判：自动判断该分工并发干活还是组织讨论并汇总结论。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标话题 ID，默认 'hall'。",
        },
        goal: {
          type: "string",
          description: "要交给主理人推进的目标、需求或讨论主题。",
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_list_tasks",
    description: "查看 AI 协作室的任务账本（支持查看全部、进行中、停滞超期、或已完成任务）。",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["all", "open", "stalled", "done"],
          description: "筛选范围，默认 'open'。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_manage_task",
    description: "管理任务账本：新增待办(add)、标记完成(done)、延后明天再提醒(snooze)、或立即在群里继续推进(resume)。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "done", "snooze", "resume"],
          description: "操作类型。",
        },
        taskId: {
          type: "string",
          description: "任务 ID（done / snooze / resume 必填）。",
        },
        title: {
          type: "string",
          description: "任务标题（add 必填）。",
        },
        nextAction: {
          type: "string",
          description: "可选：下一步具体动作。",
        },
        conversationId: {
          type: "string",
          description: "关联话题 ID，默认 'hall'。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_list_files",
    description: "查看指定话题的附件/产出物清单，以及对应工作目录中最近修改的文件（只读，不含删除权限）。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标话题 ID，默认 'hall'。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_update_board",
    description: "更新指定话题的「群公告 / 课题活白板」，所有 AI 下一轮发言时会自动同步白板上的目标与结论。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标话题 ID，默认 'hall'。",
        },
        board: {
          type: "string",
          description: "新的群公告白板文本。",
        },
      },
      required: ["board"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_checkin",
    description:
      "查询或一键领取本机 WorkBuddy + 豆包 + TRAE CN 三合一每日签到积分（免启动桌面客户端、免手动贴 Cookie，幂等防重复；绝不触碰国外账号）。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "claim"],
          description: "status=查询当前状态；claim=一键领取今日积分。",
        },
        target: {
          type: "string",
          enum: ["all", "workbuddy", "doubao", "trae"],
          description: "领取范围，默认 all（三家一起领）。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "hub_worktrees",
    description: "查看指定话题绑定项目仓库的 Git 状态与所有并行隔离沙箱分支列表（只读，供远程代码审查）。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标话题 ID，默认 'hall'。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hub_worktree_diff",
    description: "读取某个并行 Git 沙箱分支的真实红绿 Unified Diff 与改动文件列表（只读，用于远程代码验收与挑错）。",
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
  {
    name: "hub_list_bots",
    description: "查看所有常驻自动化 Bot（SOUL.md + MEMORY.md + 定时计划 + 上次执行结果）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hub_run_bot",
    description: "立即触发某个常驻国内 Bot 执行一次巡检或任务（仅限已通电国内干将，绝不唤醒国外 AI）。",
    inputSchema: {
      type: "object",
      properties: {
        botId: {
          type: "string",
          description: "Bot ID（可从 hub_list_bots 获取）。",
        },
      },
      required: ["botId"],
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
              version: "1.0.0",
            },
            instructions:
              "你是用户的本机 AI 协作室（OpenClaw Hub）监管副驾。可随时查看在线成员、群聊进度、任务账本、产出文件，并可代发消息或启动主理人推进工作。注意：不能开启国外 AI 电源，也不能删除本地文件。",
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
    const { db, powerGate, events, chatEngine, orchestrator, heartbeat, browserBridge } = this.deps;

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
        const conversations = db
          .listConversations()
          .slice(0, 12)
          .map((c) => ({
            id: c.id,
            title: c.title,
            kind: c.kind ?? (c.isHall ? "hall" : "topic"),
            updatedAt: c.updatedAt,
            board: c.board ? c.board.slice(0, 120) : null,
          }));
        const allTasks = db.listLedgerTasks("all");
        const openTasks = allTasks.filter((t) => t.status !== "done");
        const stalled = computeStalledTasks(allTasks);
        return toolOk({
          onlineAgents: agents.filter((a) => !a.locked && a.power === "on").map((a) => `${a.name}(${a.id})`),
          agents,
          bridge: browserBridge.getStatus(),
          conversations,
          tasksSummary: {
            openCount: openTasks.length,
            stalledCount: stalled.length,
            stalledTitles: stalled.slice(0, 5).map((t) => ({ id: t.id, title: t.title })),
          },
        });
      }

      if (name === "hub_read_messages") {
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        const conv = db.getConversation(convId);
        if (!conv) return toolErr(`会话不存在: ${convId}`);
        const limit = Math.max(1, Math.min(Number(args.limit) || 20, 50));
        const msgs = db.listMessages(convId).slice(-limit);
        const arts = db.listArtifacts(convId);
        const artsByMsg = new Map<string, string[]>();
        for (const a of arts) {
          if (!a.messageId) continue;
          const list = artsByMsg.get(a.messageId) ?? [];
          list.push(a.name);
          artsByMsg.set(a.messageId, list);
        }
        return toolOk({
          conversation: { id: conv.id, title: conv.title, workDir: conv.workDir, board: conv.board ?? null },
          messages: msgs.map((m) => ({
            id: m.id,
            role: m.role,
            agentId: m.agentId ?? null,
            status: m.status,
            isProactive: Boolean(m.isProactive),
            createdAt: m.createdAt,
            content: m.content.slice(0, 1800),
            errorText: m.errorText ?? null,
            attachments: artsByMsg.get(m.id) ?? [],
          })),
        });
      }

      if (name === "hub_send_message") {
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) return toolErr("消息内容 text 不能为空");
        if (!db.getConversation(convId)) return toolErr(`会话不存在: ${convId}`);
        const targetAgents = Array.isArray(args.targetAgents)
          ? args.targetAgents.filter(
              (v): v is AgentId => typeof v === "string" && (ALL_AGENT_IDS as readonly string[]).includes(v)
            )
          : undefined;
        const { userMessage, targets } = await chatEngine.sendUserMessage(convId, {
          text,
          targetAgents: targetAgents && targetAgents.length > 0 ? targetAgents : undefined,
          sourceChannel: "web",
        });
        return toolOk({
          ok: true,
          messageId: userMessage.id,
          conversationId: convId,
          dispatchedTargets: targets,
          note:
            targets.length > 0
              ? `已发送给 ${targets.join(", ")}，可稍后调用 hub_read_messages 查看回复。`
              : "消息已发出，但当前没有已通电的在线 AI 响应。",
        });
      }

      if (name === "hub_start_captain") {
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        const goal = typeof args.goal === "string" ? args.goal.trim() : "";
        if (!goal) return toolErr("目标 goal 不能为空");
        if (!db.getConversation(convId)) return toolErr(`会话不存在: ${convId}`);
        const cfg = powerGate.getConfig().orchestration;
        await orchestrator.start(convId, {
          facilitatorId: cfg.defaultFacilitator,
          facilitatorModel: cfg.facilitatorModel || undefined,
          facilitatorEffort: cfg.facilitatorEffort || undefined,
          goal,
          requireApproval: false,
          sourceChannel: "web",
        });
        return toolOk({
          ok: true,
          conversationId: convId,
          facilitator: cfg.defaultFacilitator,
          note: "已交给主理人智能研判并启动调度，可稍后调用 hub_read_messages 查看进展。",
        });
      }

      if (name === "hub_list_tasks") {
        const statusArg = typeof args.status === "string" ? args.status : "open";
        const all = db.listLedgerTasks("all");
        const items =
          statusArg === "stalled"
            ? computeStalledTasks(all)
            : statusArg === "done"
              ? all.filter((t) => t.status === "done")
              : statusArg === "all"
                ? all
                : all.filter((t) => t.status !== "done");
        return toolOk({
          filter: statusArg,
          count: items.length,
          items: items.slice(0, 40).map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            assignee: t.assignee ?? null,
            nextAction: t.nextAction ?? null,
            blocker: t.blocker ?? null,
            snoozedUntil: t.snoozedUntil ?? null,
            conversationId: t.conversationId ?? null,
            lastTouchedAt: t.lastTouchedAt,
          })),
        });
      }

      if (name === "hub_manage_task") {
        const action = typeof args.action === "string" ? args.action : "";
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        if (action === "add") {
          const title = typeof args.title === "string" ? args.title.trim() : "";
          if (!title) return toolErr("新增任务时 title 不能为空");
          const created = db.insertLedgerTask({
            title,
            nextAction: typeof args.nextAction === "string" ? args.nextAction.trim() : null,
            conversationId: convId,
          });
          events.publish({ type: "ledger.upsert", item: created });
          return toolOk({ ok: true, action: "add", task: created });
        }
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) return toolErr(`操作 ${action} 必须提供 taskId`);
        if (action === "done") {
          const updated = db.updateLedgerTask(taskId, { status: "done", snoozedUntil: null });
          if (!updated) return toolErr(`任务不存在: ${taskId}`);
          events.publish({ type: "ledger.upsert", item: updated });
          return toolOk({ ok: true, action: "done", task: updated });
        }
        if (action === "snooze") {
          const until = new Date(Date.now() + 24 * 3600_000).toISOString();
          const updated = db.updateLedgerTask(taskId, { snoozedUntil: until });
          if (!updated) return toolErr(`任务不存在: ${taskId}`);
          events.publish({ type: "ledger.upsert", item: updated });
          return toolOk({ ok: true, action: "snooze", snoozedUntil: until, task: updated });
        }
        if (action === "resume") {
          const resumed = await heartbeat.resumeLedgerTask(taskId, convId);
          return toolOk({ ok: true, action: "resume", ...resumed });
        }
        return toolErr(`不支持的 action: ${action}`);
      }

      if (name === "hub_list_files") {
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        const conv = db.getConversation(convId);
        if (!conv) return toolErr(`会话不存在: ${convId}`);
        const artifacts = db
          .listArtifacts(convId)
          .slice(0, 30)
          .map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.size, createdAt: a.createdAt }));
        const recentWorkFiles = listRecentWorkFiles(conv.workDir, 25);
        return toolOk({
          conversationId: convId,
          workDir: conv.workDir,
          artifacts,
          recentWorkFiles,
        });
      }

      if (name === "hub_update_board") {
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        const board = typeof args.board === "string" ? args.board.trim() : "";
        if (!db.getConversation(convId)) return toolErr(`会话不存在: ${convId}`);
        const updated = db.updateConversation(convId, { board: board || null });
        if (updated) events.publish({ type: "conversation.upsert", conversation: updated });
        return toolOk({ ok: true, conversationId: convId, board: updated?.board ?? null });
      }

      if (name === "hub_checkin") {
        const action = args.action === "claim" ? "claim" : "status";
        if (action === "claim") {
          const targetArg = typeof args.target === "string" ? args.target : "all";
          const targets: Array<"workbuddy" | "doubao" | "trae"> =
            targetArg === "workbuddy" || targetArg === "doubao" || targetArg === "trae"
              ? [targetArg]
              : ["workbuddy", "doubao", "trae"];
          const claimed = await runAllCheckins({
            targets,
            webCheckin: (t) => browserBridge.runWebCheckin(t),
          });
          return toolOk(claimed);
        }
        const st = await getWorkbuddyCheckinStatus();
        return toolOk({
          workbuddy: st,
          bridgeConnected: browserBridge.getStatus().connected,
          extensionVersion: browserBridge.getStatus().extensionVersion,
          note: "豆包与 TRAE CN 走本机 Edge 扩展桥免手填 Cookie 领取，直接调用 action='claim' 即可三家一起领。",
        });
      }

      if (name === "hub_worktrees") {
        const convId = typeof args.conversationId === "string" && args.conversationId.trim() ? args.conversationId.trim() : "hall";
        const conv = db.getConversation(convId);
        if (!conv) return toolErr(`会话不存在: ${convId}`);
        const git = await inspectGitRepo(conv.workDir);
        const worktrees = db.listWorktrees(convId);
        return toolOk({ conversationId: convId, workDir: conv.workDir, git, worktrees });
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

      if (name === "hub_list_bots") {
        const list = this.deps.bots?.listBots() ?? [];
        return toolOk({
          count: list.length,
          bots: list.map((b) => ({
            id: b.id,
            name: b.name,
            emoji: b.emoji,
            description: b.description,
            agentId: b.agentId,
            capability: b.capability,
            conversationId: b.conversationId,
            workDir: b.workDir,
            scheduleMinutes: b.scheduleMinutes,
            enabled: b.enabled,
            lastRunAt: b.lastRunAt,
            lastRunStatus: b.lastRunStatus,
            lastRunSummary: b.lastRunSummary,
          })),
        });
      }

      if (name === "hub_run_bot") {
        if (!this.deps.bots) return toolErr("常驻 Bot 引擎未启用");
        const botId = typeof args.botId === "string" ? args.botId.trim() : "";
        if (!botId) return toolErr("必须提供 botId");
        const res = await this.deps.bots.runBot(botId, "manual");
        return toolOk({
          ok: res.status !== "error",
          status: res.status,
          posted: res.posted,
          summary: res.summary,
          messageId: res.messageId ?? null,
        });
      }

      return toolErr(`未知工具: ${name}`);
    } catch (err) {
      return toolErr(err instanceof Error ? err.message : String(err));
    }
  }
}
