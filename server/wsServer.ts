import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export interface SimpleWsSocket {
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
  readonly isOpen: boolean;
}

export interface SimpleWsHandlers {
  onMessage(text: string): void;
  onClose(): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: SimpleWsHandlers
): SimpleWsSocket | null {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key.trim()) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  let open = true;
  let recvBuf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragChunks: Buffer[] = [];
  let fragOpcode: number | null = null;

  let closedNotified = false;
  const notifyClosed = () => {
    if (closedNotified) return;
    closedNotified = true;
    open = false;
    handlers.onClose();
  };

  const api: SimpleWsSocket = {
    get isOpen() {
      return open && !socket.destroyed;
    },
    sendText(text: string) {
      if (!open || socket.destroyed) return;
      try {
        socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
      } catch {
        /* ignore write error */
      }
    },
    close(code = 1000, reason = "") {
      if (open) {
        open = false;
        try {
          const reasonBuf = Buffer.from(reason, "utf8");
          const payload = Buffer.alloc(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          socket.write(encodeFrame(0x8, payload));
        } catch {
          /* ignore */
        }
        socket.end();
      }
      notifyClosed();
    },
  };

  const finish = () => {
    notifyClosed();
  };

  const parseFrames = () => {
    while (recvBuf.length >= 2) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuf.length < offset + 2) return;
        payloadLen = recvBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (recvBuf.length < offset + 8) return;
        const big = recvBuf.readBigUInt64BE(offset);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          api.close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(big);
        offset += 8;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        api.close(1009, "Frame too large");
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (recvBuf.length < offset + maskBytes + payloadLen) return;

      const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
      offset += maskBytes;
      const rawPayload = Buffer.from(recvBuf.subarray(offset, offset + payloadLen));
      recvBuf = recvBuf.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        api.close(1000);
        finish();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!socket.destroyed) socket.write(encodeFrame(0xa, rawPayload));
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) handlers.onMessage(rawPayload.toString("utf8"));
        } else {
          fragOpcode = opcode;
          fragChunks = [rawPayload];
        }
      } else if (opcode === 0x0 && fragOpcode !== null) {
        fragChunks.push(rawPayload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const wasText = fragOpcode === 0x1;
          fragOpcode = null;
          fragChunks = [];
          if (wasText) handlers.onMessage(full.toString("utf8"));
        }
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    recvBuf = recvBuf.length > 0 ? Buffer.concat([recvBuf, chunk]) : chunk;
    parseFrames();
  });
  socket.on("close", finish);
  socket.on("end", finish);
  socket.on("error", finish);

  if (recvBuf.length > 0) parseFrames();
  return api;
}
