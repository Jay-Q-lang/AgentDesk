import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_WORK_DIR } from "./config.ts";
import type {
  AgentCapability,
  AgentId,
  Artifact,
  ArtifactKind,
  Conversation,
  HallArchive,
  LedgerTask,
  LedgerTaskStatus,
  Memory,
  Message,
  MessageRole,
  MessageStatus,
  MessageStep,
  MessageUsage,
  ModeratorConfig,
  ModeratorMessageMeta,
  OrchestrationPhase,
  OrchestrationRun,
  OrchestrationSubtask,
  OrchestrationVerdict,
  Project,
  SourceChannel,
  TaskRun,
  WorktreeRecord,
} from "./types.ts";

export const HALL_ID = "hall";

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface CreateConversationInput {
  id?: string;
  title: string;
  kind?: "hall" | "topic" | "dm";
  dmAgentId?: AgentId | null;
  projectId?: string | null;
  workDir?: string;
  isPinned?: boolean;
  activeAgents?: AgentId[];
  parentConversationId?: string | null;
  branchSummary?: string | null;
  board?: string | null;
  heartbeatEnabled?: boolean;
  moderatorConfig?: ModeratorConfig | null;
}

export interface AgentSessionRecord {
  conversationId: string;
  agentId: AgentId;
  sessionId: string | null;
  lastMessageId: string | null;
  updatedAt: string;
}

export interface InsertMessageInput {
  id?: string;
  conversationId: string;
  role: MessageRole;
  agentId?: AgentId | null;
  model?: string | null;
  effort?: string | null;
  capability?: AgentCapability | null;
  status?: MessageStatus;
  content: string;
  thinking?: string | null;
  quoteMessageId?: string | null;
  isInterject?: boolean;
  isProactive?: boolean;
  usage?: MessageUsage | null;
  steps?: MessageStep[];
  errorText?: string | null;
  durationMs?: number | null;
  moderatorMeta?: ModeratorMessageMeta | null;
  sourceChannel?: SourceChannel;
  createdAt?: string;
}

export interface InsertArtifactInput {
  id?: string;
  conversationId: string;
  messageId?: string | null;
  path: string;
  name: string;
  mime: string;
  size: number;
  kind: ArtifactKind;
}

export interface InsertMemoryInput {
  id?: string;
  scope: "global" | "conversation";
  conversationId?: string | null;
  content: string;
}

export interface InsertTaskInput {
  id?: string;
  conversationId: string;
  messageId?: string | null;
  agentId: AgentId;
  title: string;
  status: TaskRun["status"];
  logPath?: string | null;
}

export interface InsertLedgerTaskInput {
  id?: string;
  conversationId?: string | null;
  sourceMessageId?: string | null;
  title: string;
  status?: LedgerTaskStatus;
  assignee?: AgentId | "user" | null;
  nextAction?: string | null;
  blocker?: string | null;
  snoozedUntil?: string | null;
  staleAfterHours?: number;
  lastTouchedAt?: string;
}

export class HubDb {
  private db: DatabaseSync;

  constructor(dbPath: string, defaultWorkDir: string = DEFAULT_WORK_DIR) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
    this.seedHall(defaultWorkDir);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        is_hall INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        work_dir TEXT NOT NULL,
        active_agents_json TEXT NOT NULL DEFAULT '["doubao","workbuddy"]',
        parent_conversation_id TEXT,
        branch_summary TEXT,
        moderator_config_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        agent_id TEXT,
        model TEXT,
        effort TEXT,
        capability TEXT,
        status TEXT NOT NULL DEFAULT 'done',
        content TEXT NOT NULL DEFAULT '',
        thinking TEXT,
        quote_message_id TEXT,
        is_interject INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        error_text TEXT,
        duration_ms INTEGER,
        moderator_meta_json TEXT,
        source_channel TEXT NOT NULL DEFAULT 'web',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'output',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_conv ON artifacts(conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        conversation_id TEXT,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        log_path TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_conv ON tasks(conversation_id, started_at);

      CREATE TABLE IF NOT EXISTS hall_archives (
        id TEXT PRIMARY KEY,
        boundary_message_id TEXT NOT NULL,
        target_conversation_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orchestrations (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        round INTEGER NOT NULL DEFAULT 1,
        phase TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT 'work',
        facilitator_id TEXT NOT NULL,
        facilitator_model TEXT,
        goal TEXT NOT NULL,
        require_approval INTEGER NOT NULL DEFAULT 0,
        subtasks_json TEXT NOT NULL DEFAULT '[]',
        verdict_json TEXT,
        error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orchestrations_conv ON orchestrations(conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS agent_sessions (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        session_id TEXT,
        last_message_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS ledger_tasks (
        id TEXT PRIMARY KEY,
        conversation_id TEXT,
        source_message_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'todo',
        assignee TEXT,
        next_action TEXT,
        blocker TEXT,
        snoozed_until TEXT,
        stale_after_hours REAL NOT NULL DEFAULT 18,
        last_touched_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_tasks_status ON ledger_tasks(status, updated_at);

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        work_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        repo_dir TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_worktrees_conv ON worktrees(conversation_id, created_at);
    `);

    const orchCols = (this.db.prepare("PRAGMA table_info(orchestrations)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!orchCols.includes("intent")) {
      this.db.exec("ALTER TABLE orchestrations ADD COLUMN intent TEXT NOT NULL DEFAULT 'work';");
    }
    if (!orchCols.includes("facilitator_model")) {
      this.db.exec("ALTER TABLE orchestrations ADD COLUMN facilitator_model TEXT;");
    }

    const convCols = (this.db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!convCols.includes("kind")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'topic';");
      this.db.exec("UPDATE conversations SET kind = 'hall' WHERE is_hall = 1;");
    }
    if (!convCols.includes("dm_agent_id")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN dm_agent_id TEXT;");
    }
    if (!convCols.includes("project_id")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN project_id TEXT;");
    }
    if (!convCols.includes("muted_agents_json")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN muted_agents_json TEXT NOT NULL DEFAULT '[]';");
    }

    const projCols = (this.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!projCols.includes("verify_command")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN verify_command TEXT;");
    }
    if (!convCols.includes("board")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN board TEXT;");
    }
    if (!convCols.includes("heartbeat_enabled")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN heartbeat_enabled INTEGER NOT NULL DEFAULT 0;");
    }
    if (!convCols.includes("last_heartbeat_at")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN last_heartbeat_at TEXT;");
    }

    const msgCols = (this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!msgCols.includes("is_proactive")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN is_proactive INTEGER NOT NULL DEFAULT 0;");
    }
  }

  private seedHall(defaultWorkDir: string): void {
    const existing = this.db.prepare("SELECT id FROM conversations WHERE id = ?").get(HALL_ID);
    if (!existing) {
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO conversations (id, title, is_hall, is_pinned, work_dir, active_agents_json, heartbeat_enabled, created_at, updated_at)
           VALUES (?, ?, 1, 1, ?, '["doubao","workbuddy"]', 1, ?, ?)`
        )
        .run(HALL_ID, "日常协作大厅", defaultWorkDir, ts, ts);
    }
  }

  checkpoint(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* ignore */
    }
  }

  close(): void {
    this.checkpoint();
    this.db.close();
  }

  private mapConversation(row: Record<string, unknown>): Conversation {
    const isHall = Boolean(row.is_hall);
    const rawKind = typeof row.kind === "string" ? row.kind : isHall ? "hall" : "topic";
    const kind: "hall" | "topic" | "dm" = rawKind === "hall" || rawKind === "dm" ? rawKind : isHall ? "hall" : "topic";
    return {
      id: String(row.id),
      title: String(row.title),
      kind,
      dmAgentId: row.dm_agent_id ? (String(row.dm_agent_id) as AgentId) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      isHall,
      isPinned: Boolean(row.is_pinned),
      workDir: String(row.work_dir),
      activeAgents: parseJson<AgentId[]>(row.active_agents_json, ["doubao", "workbuddy"]),
      mutedAgents: parseJson<AgentId[]>(row.muted_agents_json, []),
      parentConversationId: row.parent_conversation_id ? String(row.parent_conversation_id) : null,
      branchSummary: row.branch_summary ? String(row.branch_summary) : null,
      board: row.board ? String(row.board) : null,
      heartbeatEnabled: Boolean(row.heartbeat_enabled),
      lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
      moderatorConfig: parseJson<ModeratorConfig | null>(row.moderator_config_json, null),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      artifactCount: typeof row.artifact_count === "number" ? row.artifact_count : undefined,
      lastMessagePreview: typeof row.last_preview === "string" ? row.last_preview : undefined,
    };
  }

  listConversations(): Conversation[] {
    const rows = this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM artifacts a WHERE a.conversation_id = c.id AND a.kind = 'output') AS artifact_count,
                (SELECT substr(m.content, 1, 80) FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_preview
         FROM conversations c
         ORDER BY c.is_hall DESC, c.is_pinned DESC, c.updated_at DESC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapConversation(r));
  }

  getConversation(id: string): Conversation | null {
    const row = this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM artifacts a WHERE a.conversation_id = c.id AND a.kind = 'output') AS artifact_count
         FROM conversations c WHERE c.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapConversation(row) : null;
  }

  createConversation(input: CreateConversationInput): Conversation {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    const title = input.title.trim() || "新话题";
    const kind = input.kind ?? "topic";
    const dmAgentId = input.dmAgentId ?? null;
    const projectId = input.projectId ?? null;
    const workDir = input.workDir || DEFAULT_WORK_DIR;
    const isPinned = input.isPinned ? 1 : 0;
    const activeAgents = JSON.stringify(input.activeAgents ?? ["doubao", "workbuddy"]);
    const modJson = input.moderatorConfig ? JSON.stringify(input.moderatorConfig) : null;
    const board = input.board ?? null;
    // Muse-style default: new conversations follow up proactively by default (user can opt out anytime)
    const heartbeatEnabled = input.heartbeatEnabled === false ? 0 : 1;

    this.db
      .prepare(
        `INSERT INTO conversations
         (id, title, kind, dm_agent_id, project_id, is_hall, is_pinned, work_dir, active_agents_json, parent_conversation_id, branch_summary, board, heartbeat_enabled, moderator_config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        title,
        kind,
        dmAgentId,
        projectId,
        isPinned,
        workDir,
        activeAgents,
        input.parentConversationId ?? null,
        input.branchSummary ?? null,
        board,
        heartbeatEnabled,
        modJson,
        ts,
        ts
      );
    return this.getConversation(id)!;
  }

  ensureDmConversation(agentId: AgentId, agentName: string, defaultWorkDir: string = DEFAULT_WORK_DIR): Conversation {
    const id = `dm-${agentId}`;
    const existing = this.getConversation(id);
    if (existing) return existing;
    return this.createConversation({
      id,
      title: `与 ${agentName} 私聊`,
      kind: "dm",
      dmAgentId: agentId,
      workDir: defaultWorkDir,
      activeAgents: [agentId],
    });
  }

  updateConversation(
    id: string,
    patch: Partial<{
      title: string;
      isPinned: boolean;
      projectId: string | null;
      workDir: string;
      activeAgents: AgentId[];
      mutedAgents: AgentId[];
      board: string | null;
      heartbeatEnabled: boolean;
      lastHeartbeatAt: string | null;
      moderatorConfig: ModeratorConfig | null;
      updatedAt: string;
    }>
  ): Conversation | null {
    const existing = this.getConversation(id);
    if (!existing) return null;
    const nextTitle = patch.title !== undefined ? patch.title.trim() || existing.title : existing.title;
    const nextPinned = existing.isHall ? 1 : patch.isPinned !== undefined ? (patch.isPinned ? 1 : 0) : existing.isPinned ? 1 : 0;
    const nextProjectId = patch.projectId !== undefined ? patch.projectId : existing.projectId ?? null;
    const nextWorkDir = patch.workDir !== undefined ? patch.workDir : existing.workDir;
    const nextAgents = patch.activeAgents !== undefined ? JSON.stringify(patch.activeAgents) : JSON.stringify(existing.activeAgents);
    const nextMuted = patch.mutedAgents !== undefined ? JSON.stringify(patch.mutedAgents) : JSON.stringify(existing.mutedAgents ?? []);
    const nextBoard = patch.board !== undefined ? patch.board : existing.board ?? null;
    const nextHb = patch.heartbeatEnabled !== undefined ? (patch.heartbeatEnabled ? 1 : 0) : existing.heartbeatEnabled ? 1 : 0;
    const nextLastHb = patch.lastHeartbeatAt !== undefined ? patch.lastHeartbeatAt : existing.lastHeartbeatAt ?? null;
    const nextMod = patch.moderatorConfig !== undefined
      ? patch.moderatorConfig ? JSON.stringify(patch.moderatorConfig) : null
      : existing.moderatorConfig ? JSON.stringify(existing.moderatorConfig) : null;
    const nextUpdated = patch.updatedAt ?? nowIso();

    this.db
      .prepare(
        `UPDATE conversations
         SET title = ?, is_pinned = ?, project_id = ?, work_dir = ?, active_agents_json = ?, muted_agents_json = ?, board = ?, heartbeat_enabled = ?, last_heartbeat_at = ?, moderator_config_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextTitle, nextPinned, nextProjectId, nextWorkDir, nextAgents, nextMuted, nextBoard, nextHb, nextLastHb, nextMod, nextUpdated, id);
    return this.getConversation(id);
  }

  getAgentSession(conversationId: string, agentId: AgentId): AgentSessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM agent_sessions WHERE conversation_id = ? AND agent_id = ?")
      .get(conversationId, agentId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      conversationId: String(row.conversation_id),
      agentId: String(row.agent_id) as AgentId,
      sessionId: row.session_id ? String(row.session_id) : null,
      lastMessageId: row.last_message_id ? String(row.last_message_id) : null,
      updatedAt: String(row.updated_at),
    };
  }

  upsertAgentSession(
    conversationId: string,
    agentId: AgentId,
    patch: { sessionId?: string | null; lastMessageId?: string | null }
  ): void {
    const existing = this.getAgentSession(conversationId, agentId);
    const sid = patch.sessionId !== undefined ? patch.sessionId : existing?.sessionId ?? null;
    const lastId = patch.lastMessageId !== undefined ? patch.lastMessageId : existing?.lastMessageId ?? null;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO agent_sessions (conversation_id, agent_id, session_id, last_message_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, agent_id)
         DO UPDATE SET session_id = excluded.session_id, last_message_id = excluded.last_message_id, updated_at = excluded.updated_at`
      )
      .run(conversationId, agentId, sid, lastId, ts);
  }

  clearAgentSessions(conversationId: string, agentId?: AgentId): void {
    if (agentId) {
      this.db.prepare("DELETE FROM agent_sessions WHERE conversation_id = ? AND agent_id = ?").run(conversationId, agentId);
    } else {
      this.db.prepare("DELETE FROM agent_sessions WHERE conversation_id = ?").run(conversationId);
    }
  }

  deleteConversation(id: string): void {
    if (id === HALL_ID) {
      throw new Error("日常协作大厅不可删除");
    }
    this.db.prepare("DELETE FROM memories WHERE scope = 'conversation' AND conversation_id = ?").run(id);
    this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }

  private mapMessage(row: Record<string, unknown>): Message {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      role: String(row.role) as MessageRole,
      agentId: row.agent_id ? (String(row.agent_id) as AgentId) : null,
      model: row.model ? String(row.model) : null,
      effort: row.effort ? String(row.effort) : null,
      capability: row.capability ? (String(row.capability) as AgentCapability) : null,
      status: String(row.status) as MessageStatus,
      content: String(row.content ?? ""),
      thinking: row.thinking ? String(row.thinking) : null,
      quoteMessageId: row.quote_message_id ? String(row.quote_message_id) : null,
      isInterject: Boolean(row.is_interject),
      isProactive: Boolean(row.is_proactive),
      usage: parseJson<MessageUsage | null>(row.usage_json, null),
      steps: parseJson<MessageStep[]>(row.steps_json, []),
      errorText: row.error_text ? String(row.error_text) : null,
      durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
      moderatorMeta: parseJson<ModeratorMessageMeta | null>(row.moderator_meta_json, null),
      sourceChannel: (row.source_channel ? String(row.source_channel) : "web") as SourceChannel,
      createdAt: String(row.created_at),
    };
  }

  listMessages(conversationId: string): Message[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(conversationId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMessage(r));
  }

  getMessage(id: string): Message | null {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMessage(row) : null;
  }

  insertMessage(input: InsertMessageInput): Message {
    const id = input.id ?? crypto.randomUUID();
    const ts = input.createdAt ?? nowIso();
    this.db
      .prepare(
        `INSERT INTO messages
         (id, conversation_id, role, agent_id, model, effort, capability, status, content, thinking, quote_message_id, is_interject, is_proactive, usage_json, steps_json, error_text, duration_ms, moderator_meta_json, source_channel, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.conversationId,
        input.role,
        input.agentId ?? null,
        input.model ?? null,
        input.effort ?? null,
        input.capability ?? null,
        input.status ?? "done",
        input.content ?? "",
        input.thinking ?? null,
        input.quoteMessageId ?? null,
        input.isInterject ? 1 : 0,
        input.isProactive ? 1 : 0,
        input.usage ? JSON.stringify(input.usage) : null,
        JSON.stringify(input.steps ?? []),
        input.errorText ?? null,
        input.durationMs ?? null,
        input.moderatorMeta ? JSON.stringify(input.moderatorMeta) : null,
        input.sourceChannel ?? "web",
        ts
      );
    this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(ts, input.conversationId);
    return this.getMessage(id)!;
  }

  updateMessage(
    id: string,
    patch: Partial<{
      model: string | null;
      status: MessageStatus;
      content: string;
      thinking: string | null;
      usage: MessageUsage | null;
      steps: MessageStep[];
      errorText: string | null;
      durationMs: number | null;
      moderatorMeta: ModeratorMessageMeta | null;
    }>
  ): Message | null {
    const cur = this.getMessage(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE messages
         SET model = ?, status = ?, content = ?, thinking = ?, usage_json = ?, steps_json = ?, error_text = ?, duration_ms = ?, moderator_meta_json = ?
         WHERE id = ?`
      )
      .run(
        patch.model !== undefined ? patch.model : cur.model ?? null,
        patch.status ?? cur.status,
        patch.content !== undefined ? patch.content : cur.content,
        patch.thinking !== undefined ? patch.thinking : cur.thinking ?? null,
        patch.usage !== undefined ? (patch.usage ? JSON.stringify(patch.usage) : null) : cur.usage ? JSON.stringify(cur.usage) : null,
        patch.steps !== undefined ? JSON.stringify(patch.steps) : JSON.stringify(cur.steps),
        patch.errorText !== undefined ? patch.errorText : cur.errorText ?? null,
        patch.durationMs !== undefined ? patch.durationMs : cur.durationMs ?? null,
        patch.moderatorMeta !== undefined ? (patch.moderatorMeta ? JSON.stringify(patch.moderatorMeta) : null) : cur.moderatorMeta ? JSON.stringify(cur.moderatorMeta) : null,
        id
      );
    this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(nowIso(), cur.conversationId);
    return this.getMessage(id);
  }

  private mapArtifact(row: Record<string, unknown>): Artifact {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      messageId: row.message_id ? String(row.message_id) : null,
      path: String(row.path),
      name: String(row.name),
      mime: String(row.mime),
      size: Number(row.size ?? 0),
      kind: String(row.kind) as ArtifactKind,
      createdAt: String(row.created_at),
    };
  }

  insertArtifact(input: InsertArtifactInput): Artifact {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO artifacts (id, conversation_id, message_id, path, name, mime, size, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.conversationId, input.messageId ?? null, input.path, input.name, input.mime, input.size, input.kind, ts);
    return this.getArtifact(id)!;
  }

  getArtifact(id: string): Artifact | null {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapArtifact(row) : null;
  }

  listArtifacts(conversationId: string): Artifact[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY created_at DESC")
      .all(conversationId) as Record<string, unknown>[];
    return rows.map((r) => this.mapArtifact(r));
  }

  attachArtifactsToMessage(artifactIds: string[], conversationId: string, messageId: string): Artifact[] {
    const out: Artifact[] = [];
    const stmt = this.db.prepare("UPDATE artifacts SET message_id = ? WHERE id = ? AND conversation_id = ?");
    for (const id of artifactIds) {
      stmt.run(messageId, id, conversationId);
      const art = this.getArtifact(id);
      if (art && art.conversationId === conversationId) {
        out.push(art);
      }
    }
    return out;
  }

  private mapMemory(row: Record<string, unknown>): Memory {
    return {
      id: String(row.id),
      scope: String(row.scope) as "global" | "conversation",
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      content: String(row.content),
      createdAt: String(row.created_at),
    };
  }

  insertMemory(input: InsertMemoryInput): Memory {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare("INSERT INTO memories (id, scope, conversation_id, content, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, input.scope, input.scope === "conversation" ? input.conversationId ?? null : null, input.content.trim(), ts);
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Record<string, unknown>;
    return this.mapMemory(row);
  }

  listMemories(conversationId?: string): Memory[] {
    const rows = conversationId
      ? (this.db
          .prepare("SELECT * FROM memories WHERE scope = 'global' OR conversation_id = ? ORDER BY scope ASC, created_at DESC")
          .all(conversationId) as Record<string, unknown>[])
      : (this.db.prepare("SELECT * FROM memories WHERE scope = 'global' ORDER BY created_at DESC").all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapMemory(r));
  }

  deleteMemory(id: string): void {
    this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
  }

  private mapTask(row: Record<string, unknown>): TaskRun {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      messageId: row.message_id ? String(row.message_id) : null,
      agentId: String(row.agent_id) as AgentId,
      title: String(row.title),
      status: String(row.status) as TaskRun["status"],
      logPath: row.log_path ? String(row.log_path) : null,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
    };
  }

  insertTask(input: InsertTaskInput): TaskRun {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO tasks (id, conversation_id, message_id, agent_id, title, status, log_path, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.conversationId, input.messageId ?? null, input.agentId, input.title, input.status, input.logPath ?? null, ts);
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown>;
    return this.mapTask(row);
  }

  updateTask(id: string, patch: Partial<{ status: TaskRun["status"]; finishedAt: string | null; title: string }>): TaskRun | null {
    const cur = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) return null;
    this.db
      .prepare("UPDATE tasks SET title = ?, status = ?, finished_at = ? WHERE id = ?")
      .run(
        patch.title ?? String(cur.title),
        patch.status ?? String(cur.status),
        patch.finishedAt !== undefined ? patch.finishedAt : cur.finished_at ? String(cur.finished_at) : null,
        id
      );
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown>;
    return this.mapTask(row);
  }

  listTasks(conversationId: string, limit = 30): TaskRun[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE conversation_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(conversationId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  insertHallArchive(boundaryMessageId: string, targetConversationId: string, title: string): HallArchive {
    const id = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        "INSERT INTO hall_archives (id, boundary_message_id, target_conversation_id, title, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, boundaryMessageId, targetConversationId, title, ts);
    return { id, boundaryMessageId, targetConversationId, title, createdAt: ts };
  }

  getLatestHallArchive(): HallArchive | null {
    const row = this.db
      .prepare("SELECT * FROM hall_archives ORDER BY created_at DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      boundaryMessageId: String(row.boundary_message_id),
      targetConversationId: String(row.target_conversation_id),
      title: String(row.title),
      createdAt: String(row.created_at),
    };
  }

  private mapOrchestration(row: Record<string, unknown>): OrchestrationRun {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      round: Number(row.round ?? 1),
      phase: String(row.phase) as OrchestrationPhase,
      intent: row.intent === "discuss" ? "discuss" : "work",
      facilitatorId: String(row.facilitator_id) as AgentId,
      facilitatorModel: row.facilitator_model ? String(row.facilitator_model) : null,
      goal: String(row.goal ?? ""),
      requireApproval: Boolean(row.require_approval),
      subtasks: parseJson<OrchestrationSubtask[]>(row.subtasks_json, []),
      verdict: parseJson<OrchestrationVerdict | null>(row.verdict_json, null),
      errorText: row.error_text ? String(row.error_text) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  insertOrchestration(input: {
    id?: string;
    conversationId: string;
    round?: number;
    phase: OrchestrationPhase;
    intent?: "work" | "discuss";
    facilitatorId: AgentId;
    facilitatorModel?: string | null;
    goal: string;
    requireApproval: boolean;
    subtasks?: OrchestrationSubtask[];
  }): OrchestrationRun {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO orchestrations
         (id, conversation_id, round, phase, intent, facilitator_id, facilitator_model, goal, require_approval, subtasks_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.conversationId,
        input.round ?? 1,
        input.phase,
        input.intent ?? "work",
        input.facilitatorId,
        input.facilitatorModel ?? null,
        input.goal,
        input.requireApproval ? 1 : 0,
        JSON.stringify(input.subtasks ?? []),
        ts,
        ts
      );
    return this.getOrchestration(id)!;
  }

  getOrchestration(id: string): OrchestrationRun | null {
    const row = this.db.prepare("SELECT * FROM orchestrations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapOrchestration(row) : null;
  }

  listOrchestrations(conversationId: string): OrchestrationRun[] {
    const rows = this.db
      .prepare("SELECT * FROM orchestrations WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId) as Record<string, unknown>[];
    return rows.map((r) => this.mapOrchestration(r));
  }

  updateOrchestration(
    id: string,
    patch: Partial<{
      round: number;
      phase: OrchestrationPhase;
      intent: "work" | "discuss";
      subtasks: OrchestrationSubtask[];
      verdict: OrchestrationVerdict | null;
      errorText: string | null;
    }>
  ): OrchestrationRun | null {
    const cur = this.getOrchestration(id);
    if (!cur) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE orchestrations
         SET round = ?, phase = ?, intent = ?, subtasks_json = ?, verdict_json = ?, error_text = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.round ?? cur.round,
        patch.phase ?? cur.phase,
        patch.intent ?? cur.intent ?? "work",
        JSON.stringify(patch.subtasks ?? cur.subtasks),
        patch.verdict !== undefined ? (patch.verdict ? JSON.stringify(patch.verdict) : null) : cur.verdict ? JSON.stringify(cur.verdict) : null,
        patch.errorText !== undefined ? patch.errorText : cur.errorText ?? null,
        ts,
        id
      );
    return this.getOrchestration(id);
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM kv_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, ts);
  }

  private mapLedgerTask(row: Record<string, unknown>): LedgerTask {
    const rawStatus = String(row.status || "todo");
    const status: LedgerTaskStatus =
      rawStatus === "doing" || rawStatus === "stuck" || rawStatus === "done" ? rawStatus : "todo";
    return {
      id: String(row.id),
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
      title: String(row.title),
      status,
      assignee: row.assignee ? (String(row.assignee) as AgentId | "user") : null,
      nextAction: row.next_action ? String(row.next_action) : null,
      blocker: row.blocker ? String(row.blocker) : null,
      snoozedUntil: row.snoozed_until ? String(row.snoozed_until) : null,
      staleAfterHours: typeof row.stale_after_hours === "number" && row.stale_after_hours > 0 ? row.stale_after_hours : 18,
      lastTouchedAt: String(row.last_touched_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  insertLedgerTask(input: InsertLedgerTaskInput): LedgerTask {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    const title = input.title.trim().slice(0, 160);
    if (!title) throw new Error("任务标题不能为空");
    const status: LedgerTaskStatus = input.status ?? "todo";
    const staleAfterHours =
      typeof input.staleAfterHours === "number" && Number.isFinite(input.staleAfterHours) && input.staleAfterHours > 0
        ? Math.min(720, Math.max(1, input.staleAfterHours))
        : 18;
    const touched = input.lastTouchedAt ?? ts;
    this.db
      .prepare(
        `INSERT INTO ledger_tasks
         (id, conversation_id, source_message_id, title, status, assignee, next_action, blocker, snoozed_until, stale_after_hours, last_touched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.conversationId ?? null,
        input.sourceMessageId ?? null,
        title,
        status,
        input.assignee ?? null,
        input.nextAction?.trim() || null,
        input.blocker?.trim() || null,
        input.snoozedUntil ?? null,
        staleAfterHours,
        touched,
        ts,
        ts
      );
    return this.getLedgerTask(id)!;
  }

  getLedgerTask(id: string): LedgerTask | null {
    const row = this.db.prepare("SELECT * FROM ledger_tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapLedgerTask(row) : null;
  }

  listLedgerTasks(filter: "all" | "open" | "done" = "all"): LedgerTask[] {
    let sql = "SELECT * FROM ledger_tasks";
    if (filter === "open") sql += " WHERE status != 'done'";
    else if (filter === "done") sql += " WHERE status = 'done'";
    sql += " ORDER BY CASE status WHEN 'stuck' THEN 0 WHEN 'doing' THEN 1 WHEN 'todo' THEN 2 ELSE 3 END, last_touched_at ASC";
    const rows = this.db.prepare(sql).all() as Record<string, unknown>[];
    return rows.map((r) => this.mapLedgerTask(r));
  }

  updateLedgerTask(
    id: string,
    patch: Partial<{
      title: string;
      status: LedgerTaskStatus;
      assignee: AgentId | "user" | null;
      nextAction: string | null;
      blocker: string | null;
      snoozedUntil: string | null;
      staleAfterHours: number;
      lastTouchedAt: string;
    }>
  ): LedgerTask | null {
    const cur = this.getLedgerTask(id);
    if (!cur) return null;
    const ts = nowIso();
    const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 160) || cur.title : cur.title;
    const nextStatus = patch.status ?? cur.status;
    const nextAssignee = patch.assignee !== undefined ? patch.assignee : cur.assignee ?? null;
    const nextAction = patch.nextAction !== undefined ? (patch.nextAction?.trim() || null) : cur.nextAction ?? null;
    const nextBlocker = patch.blocker !== undefined ? (patch.blocker?.trim() || null) : cur.blocker ?? null;
    const nextSnooze = patch.snoozedUntil !== undefined ? patch.snoozedUntil : cur.snoozedUntil ?? null;
    const nextStale =
      typeof patch.staleAfterHours === "number" && Number.isFinite(patch.staleAfterHours) && patch.staleAfterHours > 0
        ? Math.min(720, Math.max(1, patch.staleAfterHours))
        : cur.staleAfterHours;
    // Only snoozing alone should NOT falsely make a stalled task look recently worked on
    const meaningfulTouch =
      patch.lastTouchedAt !== undefined ||
      patch.status !== undefined ||
      patch.title !== undefined ||
      patch.nextAction !== undefined ||
      patch.blocker !== undefined;
    const nextTouched = patch.lastTouchedAt ?? (meaningfulTouch ? ts : cur.lastTouchedAt);

    this.db
      .prepare(
        `UPDATE ledger_tasks
         SET title = ?, status = ?, assignee = ?, next_action = ?, blocker = ?, snoozed_until = ?, stale_after_hours = ?, last_touched_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextTitle, nextStatus, nextAssignee, nextAction, nextBlocker, nextSnooze, nextStale, nextTouched, ts, id);
    return this.getLedgerTask(id);
  }

  deleteLedgerTask(id: string): void {
    this.db.prepare("DELETE FROM ledger_tasks WHERE id = ?").run(id);
  }

  private mapProject(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      workDir: String(row.work_dir),
      verifyCommand: row.verify_command ? String(row.verify_command) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare(`SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  findProjectByWorkDir(workDir: string): Project | null {
    const norm = path.resolve(workDir.trim()).toLowerCase();
    return this.listProjects().find((p) => path.resolve(p.workDir).toLowerCase() === norm) ?? null;
  }

  createProject(input: { id?: string; name?: string; workDir: string; verifyCommand?: string | null }): Project {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    const cleanDir = input.workDir.trim();
    const name = input.name?.trim() || path.basename(cleanDir) || cleanDir;
    const verifyCmd = input.verifyCommand?.trim() || null;
    this.db
      .prepare(`INSERT INTO projects (id, name, work_dir, verify_command, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, name, cleanDir, verifyCmd, ts, ts);
    return this.getProject(id)!;
  }

  updateProject(id: string, patch: { name?: string; workDir?: string; verifyCommand?: string | null }): Project | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
    const nextWorkDir = patch.workDir !== undefined ? patch.workDir.trim() || existing.workDir : existing.workDir;
    const nextVerify =
      patch.verifyCommand !== undefined ? (patch.verifyCommand?.trim() || null) : existing.verifyCommand ?? null;
    const ts = nowIso();
    this.db
      .prepare(`UPDATE projects SET name = ?, work_dir = ?, verify_command = ?, updated_at = ? WHERE id = ?`)
      .run(nextName, nextWorkDir, nextVerify, ts, id);
    if (nextWorkDir !== existing.workDir) {
      this.db
        .prepare(`UPDATE conversations SET work_dir = ?, updated_at = ? WHERE project_id = ?`)
        .run(nextWorkDir, ts, id);
    }
    return this.getProject(id);
  }

  deleteProject(id: string): void {
    this.db.prepare(`UPDATE conversations SET project_id = NULL WHERE project_id = ?`).run(id);
    this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
  }

  private mapWorktree(row: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      agentId: String(row.agent_id) as AgentId,
      title: String(row.title),
      repoDir: String(row.repo_dir),
      worktreePath: String(row.worktree_path),
      branch: String(row.branch),
      baseBranch: String(row.base_branch),
      status: String(row.status) as WorktreeRecord["status"],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  insertWorktree(input: {
    id?: string;
    conversationId: string;
    agentId: AgentId;
    title: string;
    repoDir: string;
    worktreePath: string;
    branch: string;
    baseBranch: string;
  }): WorktreeRecord {
    const id = input.id ?? crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO worktrees (id, conversation_id, agent_id, title, repo_dir, worktree_path, branch, base_branch, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      )
      .run(id, input.conversationId, input.agentId, input.title, input.repoDir, input.worktreePath, input.branch, input.baseBranch, ts, ts);
    return this.getWorktree(id)!;
  }

  getWorktree(id: string): WorktreeRecord | null {
    const row = this.db.prepare("SELECT * FROM worktrees WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorktree(row) : null;
  }

  listWorktrees(conversationId: string): WorktreeRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM worktrees WHERE conversation_id = ? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 30")
      .all(conversationId) as Record<string, unknown>[];
    return rows.map((r) => this.mapWorktree(r));
  }

  updateWorktreeStatus(id: string, status: WorktreeRecord["status"]): WorktreeRecord | null {
    const cur = this.getWorktree(id);
    if (!cur) return null;
    const ts = nowIso();
    this.db.prepare("UPDATE worktrees SET status = ?, updated_at = ? WHERE id = ?").run(status, ts, id);
    return this.getWorktree(id);
  }
}
