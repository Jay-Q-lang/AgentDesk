import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_WORK_DIR } from "./config.ts";
import { ProjectMemoryStore } from "./projectMemory.ts";
import type {
  AgentCapability,
  AgentId,
  Artifact,
  ArtifactKind,
  Conversation,
  ConversationKind,
  DomesticAgentId,
  Message,
  MessageRole,
  MessageStatus,
  MessageStep,
  MessageUsage,
  MessageVerifyGate,
  Project,
  SourceChannel,
  TaskRun,
  WorktreeRecord,
} from "./types.ts";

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

function normalizeDomesticWorker(raw: unknown): DomesticAgentId {
  return raw === "workbuddy" ? "workbuddy" : "doubao";
}

export interface CreateConversationInput {
  id?: string;
  title: string;
  kind?: ConversationKind;
  primaryWorker?: DomesticAgentId;
  projectId?: string | null;
  workDir?: string;
  isPinned?: boolean;
  activeAgents?: AgentId[];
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
  usage?: MessageUsage | null;
  steps?: MessageStep[];
  verifyGate?: MessageVerifyGate | null;
  errorText?: string | null;
  durationMs?: number | null;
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

export interface InsertTaskInput {
  id?: string;
  conversationId: string;
  messageId?: string | null;
  agentId: AgentId;
  title: string;
  status: TaskRun["status"];
  logPath?: string | null;
}

export class HubDb {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly defaultWorkDir: string;
  private readonly projectMemory?: ProjectMemoryStore;

  constructor(
    dbPath: string,
    defaultWorkDir: string = DEFAULT_WORK_DIR,
    projectMemory?: ProjectMemoryStore
  ) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.defaultWorkDir = defaultWorkDir;
    this.projectMemory = projectMemory;
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
    this.recoverStaleRunningRecords();
  }

  private recoverStaleRunningRecords(): void {
    const recoveredAt = nowIso();
    const msgCols = this.tableColumns("messages");
    if (msgCols.includes("status")) {
      if (msgCols.includes("error_text")) {
        this.db
          .prepare(
            `UPDATE messages
             SET status = 'stopped',
                 error_text = COALESCE(error_text, '服务已重启，上次生成已中断')
             WHERE status = 'running'`
          )
          .run();
      } else {
        this.db.prepare(`UPDATE messages SET status = 'stopped' WHERE status = 'running'`).run();
      }
    }
    const taskCols = this.tableColumns("tasks");
    if (taskCols.includes("status")) {
      if (taskCols.includes("finished_at")) {
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'stopped',
                 finished_at = COALESCE(finished_at, ?)
             WHERE status = 'running'`
          )
          .run(recoveredAt);
      } else {
        this.db.prepare(`UPDATE tasks SET status = 'stopped' WHERE status = 'running'`).run();
      }
    }
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { name?: string } | undefined;
    return Boolean(row?.name);
  }

  private tableColumns(name: string): string[] {
    if (!this.tableExists(name)) return [];
    return (this.db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map(
      (c) => c.name
    );
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'quick',
        primary_worker TEXT NOT NULL DEFAULT 'doubao',
        project_id TEXT,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        work_dir TEXT NOT NULL,
        active_agents_json TEXT NOT NULL DEFAULT '["doubao","workbuddy"]',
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
        verify_gate_json TEXT,
        error_text TEXT,
        duration_ms INTEGER,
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

      CREATE TABLE IF NOT EXISTS agent_sessions (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        session_id TEXT,
        last_message_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        work_dir TEXT NOT NULL,
        verify_command TEXT,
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

    // Ensure new V2 columns exist on upgraded V1 tables
    const convCols = this.tableColumns("conversations");
    if (!convCols.includes("kind")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'quick';");
    }
    if (!convCols.includes("primary_worker")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN primary_worker TEXT NOT NULL DEFAULT 'doubao';");
    }
    if (!convCols.includes("project_id")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN project_id TEXT;");
    }

    const projCols = this.tableColumns("projects");
    if (!projCols.includes("verify_command")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN verify_command TEXT;");
    }

    const msgCols = this.tableColumns("messages");
    if (!msgCols.includes("verify_gate_json")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN verify_gate_json TEXT;");
    }

    // One-time idempotent V2 data migration (guarded by kv_meta 'v2_migrated')
    if (this.getMeta("v2_migrated") !== "1") {
      this.runV2Migration(convCols);
      this.setMeta("v2_migrated", "1");
    }
  }

  private runV2Migration(convCols: string[]): void {
    // 1. Migrate legacy memories rows into unified PROJECT_MEMORY.md BEFORE dropping table
    if (this.tableExists("memories")) {
      const memRows = this.db
        .prepare("SELECT scope, conversation_id, content FROM memories ORDER BY created_at ASC")
        .all() as Array<{ scope?: string; conversation_id?: string | null; content?: string }>;

      if (memRows.length > 0) {
        const pmStore =
          this.projectMemory ?? new ProjectMemoryStore(path.join(path.dirname(this.dbPath), "project-memories"));
        const byWorkDir = new Map<string, { workDir: string; notes: string[] }>();

        for (const row of memRows) {
          const clean = typeof row.content === "string" ? row.content.trim() : "";
          if (!clean) continue;
          let targetDir = this.defaultWorkDir;
          if (row.scope === "conversation" && row.conversation_id) {
            const convRow = this.db
              .prepare("SELECT work_dir FROM conversations WHERE id = ?")
              .get(row.conversation_id) as { work_dir?: string } | undefined;
            if (convRow?.work_dir && convRow.work_dir.trim()) {
              targetDir = convRow.work_dir.trim();
            }
          }
          const key = path.resolve(targetDir).toLowerCase();
          let bucket = byWorkDir.get(key);
          if (!bucket) {
            bucket = { workDir: targetDir, notes: [] };
            byWorkDir.set(key, bucket);
          }
          if (!bucket.notes.includes(clean)) {
            bucket.notes.push(clean);
          }
        }

        for (const { workDir, notes } of byWorkDir.values()) {
          const existing = pmStore.read(workDir);
          const toAdd = notes.filter((n) => !existing.includes(n));
          if (toAdd.length === 0) continue;
          const header = existing.trim()
            ? `${existing.trimEnd()}\n\n<!-- migrated from v1 memories -->\n`
            : `# 项目共享规则与经验（${path.basename(workDir) || workDir}）\n\n<!-- migrated from v1 memories -->\n`;
          const lines = toAdd.map((n) => `- ${n.replace(/\r?\n/g, " / ")}`).join("\n");
          pmStore.write(workDir, `${header}${lines}\n`);
        }
      }
    }

    // 2. Convert legacy id='hall': keep as quick conv '历史协作记录' if it has user messages; else delete it
    const hallRow = this.db.prepare("SELECT id FROM conversations WHERE id = 'hall'").get();
    if (hallRow) {
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = 'hall' AND role = 'user'")
        .get() as { cnt?: number } | undefined;
      if (Number(countRow?.cnt ?? 0) > 0) {
        if (convCols.includes("is_hall")) {
          this.db
            .prepare(
              "UPDATE conversations SET is_hall = 0, is_pinned = 0, kind = 'quick', title = '历史协作记录' WHERE id = 'hall'"
            )
            .run();
        } else {
          this.db
            .prepare(
              "UPDATE conversations SET is_pinned = 0, kind = 'quick', title = '历史协作记录' WHERE id = 'hall'"
            )
            .run();
        }
      } else {
        this.db.prepare("DELETE FROM conversations WHERE id = 'hall'").run();
      }
    }

    // 3. Migrate legacy dm_agent_id (if doubao/workbuddy) -> primary_worker, and normalize kind -> 'task' | 'quick'
    if (convCols.includes("dm_agent_id")) {
      this.db
        .prepare(
          "UPDATE conversations SET primary_worker = dm_agent_id WHERE dm_agent_id IN ('doubao', 'workbuddy')"
        )
        .run();
    }
    this.db
      .prepare(
        "UPDATE conversations SET primary_worker = 'doubao' WHERE primary_worker IS NULL OR primary_worker NOT IN ('doubao', 'workbuddy')"
      )
      .run();
    this.db
      .prepare(
        "UPDATE conversations SET kind = CASE WHEN project_id IS NOT NULL AND trim(project_id) != '' THEN 'task' ELSE 'quick' END"
      )
      .run();

    // Strip removed 'trae' agent from stored active_agents_json
    const convRows = this.db.prepare("SELECT id, active_agents_json FROM conversations").all() as Array<{
      id: string;
      active_agents_json?: string;
    }>;
    const updAgents = this.db.prepare("UPDATE conversations SET active_agents_json = ? WHERE id = ?");
    for (const row of convRows) {
      const parsed = parseJson<string[]>(row.active_agents_json, ["doubao", "workbuddy"]);
      if (parsed.includes("trae")) {
        const cleaned = parsed.filter((a) => a !== "trae");
        updAgents.run(JSON.stringify(cleaned.length > 0 ? cleaned : ["doubao", "workbuddy"]), row.id);
      }
    }

    // 4. Drop obsolete V1 tables
    this.db.exec(`
      DROP TABLE IF EXISTS ledger_tasks;
      DROP TABLE IF EXISTS orchestrations;
      DROP TABLE IF EXISTS hall_archives;
      DROP TABLE IF EXISTS memories;
    `);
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
    const projectId = row.project_id ? String(row.project_id) : null;
    const rawKind = typeof row.kind === "string" ? row.kind : "";
    const kind: ConversationKind = rawKind === "task" || rawKind === "quick" ? rawKind : projectId ? "task" : "quick";
    const activeRaw = parseJson<string[]>(row.active_agents_json, ["doubao", "workbuddy"]);
    const activeAgents = activeRaw.filter((a): a is AgentId => a !== "trae") as AgentId[];
    return {
      id: String(row.id),
      title: String(row.title),
      kind,
      primaryWorker: normalizeDomesticWorker(row.primary_worker),
      projectId,
      isPinned: Boolean(row.is_pinned),
      workDir: String(row.work_dir),
      activeAgents: activeAgents.length > 0 ? activeAgents : ["doubao", "workbuddy"],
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
         ORDER BY c.is_pinned DESC, c.updated_at DESC`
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
    const title = input.title.trim() || "新任务";
    const projectId = input.projectId ?? null;
    const kind: ConversationKind = input.kind ?? (projectId ? "task" : "quick");
    const primaryWorker: DomesticAgentId = normalizeDomesticWorker(input.primaryWorker);
    const workDir = input.workDir || this.defaultWorkDir;
    const isPinned = input.isPinned ? 1 : 0;
    const activeAgents = JSON.stringify(input.activeAgents ?? ["doubao", "workbuddy"]);

    this.db
      .prepare(
        `INSERT INTO conversations
         (id, title, kind, primary_worker, project_id, is_pinned, work_dir, active_agents_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, title, kind, primaryWorker, projectId, isPinned, workDir, activeAgents, ts, ts);
    return this.getConversation(id)!;
  }

  updateConversation(
    id: string,
    patch: Partial<{
      title: string;
      kind: ConversationKind;
      primaryWorker: DomesticAgentId;
      isPinned: boolean;
      projectId: string | null;
      workDir: string;
      activeAgents: AgentId[];
      updatedAt: string;
    }>
  ): Conversation | null {
    const existing = this.getConversation(id);
    if (!existing) return null;
    const nextTitle = patch.title !== undefined ? patch.title.trim() || existing.title : existing.title;
    const nextProjectId = patch.projectId !== undefined ? patch.projectId : existing.projectId ?? null;
    const nextKind: ConversationKind =
      patch.kind === "task" || patch.kind === "quick"
        ? patch.kind
        : patch.projectId !== undefined
          ? nextProjectId
            ? "task"
            : "quick"
          : existing.kind;
    const nextWorker: DomesticAgentId =
      patch.primaryWorker !== undefined ? normalizeDomesticWorker(patch.primaryWorker) : existing.primaryWorker;
    const nextPinned = patch.isPinned !== undefined ? (patch.isPinned ? 1 : 0) : existing.isPinned ? 1 : 0;
    const nextWorkDir = patch.workDir !== undefined ? patch.workDir : existing.workDir;
    const nextAgents =
      patch.activeAgents !== undefined ? JSON.stringify(patch.activeAgents) : JSON.stringify(existing.activeAgents);
    const nextUpdated = patch.updatedAt ?? nowIso();

    this.db
      .prepare(
        `UPDATE conversations
         SET title = ?, kind = ?, primary_worker = ?, is_pinned = ?, project_id = ?, work_dir = ?, active_agents_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextTitle, nextKind, nextWorker, nextPinned, nextProjectId, nextWorkDir, nextAgents, nextUpdated, id);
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
      usage: parseJson<MessageUsage | null>(row.usage_json, null),
      steps: parseJson<MessageStep[]>(row.steps_json, []),
      verifyGate: parseJson<MessageVerifyGate | null>(row.verify_gate_json, null),
      errorText: row.error_text ? String(row.error_text) : null,
      durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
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
         (id, conversation_id, role, agent_id, model, effort, capability, status, content, thinking, quote_message_id, is_interject, usage_json, steps_json, verify_gate_json, error_text, duration_ms, source_channel, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        input.usage ? JSON.stringify(input.usage) : null,
        JSON.stringify(input.steps ?? []),
        input.verifyGate ? JSON.stringify(input.verifyGate) : null,
        input.errorText ?? null,
        input.durationMs ?? null,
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
      verifyGate: MessageVerifyGate | null;
      errorText: string | null;
      durationMs: number | null;
    }>
  ): Message | null {
    const cur = this.getMessage(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE messages
         SET model = ?, status = ?, content = ?, thinking = ?, usage_json = ?, steps_json = ?, verify_gate_json = ?, error_text = ?, duration_ms = ?
         WHERE id = ?`
      )
      .run(
        patch.model !== undefined ? patch.model : cur.model ?? null,
        patch.status ?? cur.status,
        patch.content !== undefined ? patch.content : cur.content,
        patch.thinking !== undefined ? patch.thinking : cur.thinking ?? null,
        patch.usage !== undefined
          ? patch.usage
            ? JSON.stringify(patch.usage)
            : null
          : cur.usage
            ? JSON.stringify(cur.usage)
            : null,
        patch.steps !== undefined ? JSON.stringify(patch.steps) : JSON.stringify(cur.steps),
        patch.verifyGate !== undefined
          ? patch.verifyGate
            ? JSON.stringify(patch.verifyGate)
            : null
          : cur.verifyGate
            ? JSON.stringify(cur.verifyGate)
            : null,
        patch.errorText !== undefined ? patch.errorText : cur.errorText ?? null,
        patch.durationMs !== undefined ? patch.durationMs : cur.durationMs ?? null,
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
    this.db.prepare(`UPDATE conversations SET project_id = NULL, kind = 'quick' WHERE project_id = ?`).run(id);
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
