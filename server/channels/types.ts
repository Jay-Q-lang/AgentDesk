import type { Artifact, Message, SourceChannel } from "../types.ts";

export interface InboundChannelMessage {
  channel: Exclude<SourceChannel, "web" | "mobile">;
  externalChatId: string;
  senderName: string;
  text: string;
  attachments?: Array<{ name: string; bytes: Buffer }>;
}

/**
 * Phase 2 Mobile IM bridge contract (Feishu / QQ Bot / WeChat).
 * All inbound IM messages route into the same ChatEngine + SQLite + SSE EventBus
 * so Web, Mobile PWA, and Mobile IM stay in real-time sync.
 */
export interface ChannelAdapter {
  readonly channel: Exclude<SourceChannel, "web" | "mobile">;
  start(onInbound: (msg: InboundChannelMessage) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  sendReply(externalChatId: string, message: Message): Promise<void>;
  sendArtifact(externalChatId: string, artifact: Artifact): Promise<void>;
}
