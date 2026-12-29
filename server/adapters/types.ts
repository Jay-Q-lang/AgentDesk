import type { AgentCapability, AgentId, MessageUsage, ModelListResult } from "../types.ts";

export type AdapterEvent =
  | { type: "model"; model: string }
  | { type: "session"; sessionId: string }
  | { type: "delta"; text: string }
  | { type: "thinking"; text: string }
  | { type: "step"; text: string }
  | { type: "usage"; usage: MessageUsage }
  | { type: "retrying"; attempt: number; reason: string }
  | { type: "done"; finalText?: string | null }
  | { type: "error"; message: string };

export interface AdapterRunOptions {
  prompt: string;
  cwd: string;
  capability: AgentCapability;
  model?: string;
  effort?: string;
  sessionKey?: string;
  resumeSessionId?: string | null;
  uploadDir?: string;
  logFile?: string;
  signal: AbortSignal;
  onEvent: (event: AdapterEvent) => void;
}

export interface WarmUpOptions {
  sessionKey: string;
  cwd: string;
  capability: AgentCapability;
  model?: string;
  effort?: string;
}

export interface CliAdapter {
  readonly id: AgentId;
  listModels(cwd: string, forceRefresh?: boolean): Promise<ModelListResult>;
  run(options: AdapterRunOptions): Promise<void>;
  warmUp?(options: WarmUpOptions): Promise<void>;
  hasWarmSession?(prefix: string): boolean;
  closeByPrefix?(prefix: string): void;
  closeAll?(): void;
}
