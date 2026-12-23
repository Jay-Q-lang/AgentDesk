import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../server/events.ts";

test("EventBus assigns monotonic IDs and replays missed events from Last-Event-ID", () => {
  const bus = new EventBus(50);
  const id1 = bus.publish({ type: "memory.changed", conversationId: "hall" });
  const id2 = bus.publish({ type: "conversation.delete", conversationId: "c1" });
  const id3 = bus.publish({ type: "memory.changed", conversationId: "c2" });

  assert.equal(id1 < id2 && id2 < id3, true);
  const missed = bus.historySince(id1);
  assert.equal(missed.length, 2);
  assert.equal(missed[0].id, id2);
  assert.equal(missed[1].id, id3);
});
