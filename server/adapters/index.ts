import type { AgentId } from "../types.ts";
import { DoubaoAdapter } from "./doubao.ts";
import { TraeAdapter } from "./trae.ts";
import type { CliAdapter } from "./types.ts";
import { WorkbuddyAdapter } from "./workbuddy.ts";

const defaultAdapters: Partial<Record<AgentId, CliAdapter>> = {
  doubao: new DoubaoAdapter(),
  workbuddy: new WorkbuddyAdapter(),
  trae: new TraeAdapter(),
};

/**
 * Only domestic Phase 1 adapters are registered.
 * Foreign locked agents (claude / chatgpt / gemini) intentionally have NO adapter implementation.
 */
export function getAdapter(agentId: AgentId): CliAdapter | null {
  return defaultAdapters[agentId] ?? null;
}
