import type { ServerResponse } from "node:http";
import type { HubEvent } from "./types.ts";

export interface StoredEvent {
  id: number;
  event: HubEvent;
}

export class EventBus {
  private seq = 0;
  private readonly maxHistory: number;
  private readonly history: StoredEvent[] = [];
  private readonly clients = new Set<ServerResponse>();
  private readonly listeners = new Set<(event: HubEvent) => void>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(maxHistory = 500) {
    this.maxHistory = maxHistory;
    this.heartbeatTimer = setInterval(() => {
      for (const res of this.clients) {
        try {
          res.write(": ping\n\n");
        } catch {
          this.clients.delete(res);
        }
      }
    }, 20_000);
    this.heartbeatTimer.unref();
  }

  publish(event: HubEvent): number {
    this.seq += 1;
    const entry: StoredEvent = { id: this.seq, event };
    this.history.push(entry);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
    const payload = `id: ${entry.id}\ndata: ${JSON.stringify(entry.event)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        /* ignore listener error */
      }
    }
    return entry.id;
  }

  onEvent(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  historySince(lastEventId: number): StoredEvent[] {
    if (!Number.isFinite(lastEventId) || lastEventId <= 0) return [];
    return this.history.filter((e) => e.id > lastEventId);
  }

  subscribe(res: ServerResponse, lastEventId = 0): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`: connected ${this.seq}\n\n`);
    for (const missed of this.historySince(lastEventId)) {
      res.write(`id: ${missed.id}\ndata: ${JSON.stringify(missed.event)}\n\n`);
    }
    this.clients.add(res);
    res.on("close", () => {
      this.clients.delete(res);
    });
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.listeners.clear();
  }
}
