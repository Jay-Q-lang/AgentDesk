import type { AgentId } from "../types.ts";
import { DoubaoAdapter } from "./doubao.ts";
import type { CliAdapter } from "./types.ts";
import { WorkbuddyAdapter } from "./workbuddy.ts";

const defaultAdapters: Partial<Record<AgentId, CliAdapter>> = {
  doubao: new DoubaoAdapter(),
  workbuddy: new WorkbuddyAdapter(),
};

/**
 * Only domestic CLI worker adapters (doubao / workbuddy) are registered here.
 * Foreign locked agents (claude / chatgpt / gemini / grok) intentionally have NO CLI adapter.
 */
export function getAdapter(agentId: AgentId): CliAdapter | null {
  return defaultAdapters[agentId] ?? null;
}
