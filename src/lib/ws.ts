import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * Minimal RFC 6455 WebSocket server connection (text frames only). Authentication and
 * authorization happen in the realtime hub; this class only speaks the wire protocol.
 */
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 64 * 1024;

export class WsConnection extends EventEmitter {
  private socket: Duplex;
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentSize = 0;
  alive = true;
  closed = false;

  constructor(socket: Duplex) {
    super();
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
  }

  private finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0], b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (!masked) return this.close(1002, "Client frames must be masked");
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009, "Message too big");
        len = Number(big); offset = 10;
      }
      if (len > MAX_MESSAGE) return this.close(1009, "Message too big");
      if (this.buffer.length < offset + 4 + len) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = this.buffer.subarray(offset + 4 + len);
      this.handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer) {
    switch (opcode) {
      case 0x0: // continuation
      case 0x1: // text
        if (opcode === 0x1 && this.fragments.length) return this.close(1002, "Unexpected new message");
        if (opcode === 0x0 && !this.fragments.length) return this.close(1002, "Unexpected continuation");
        this.fragmentSize += payload.length;
        if (this.fragmentSize > MAX_MESSAGE) return this.close(1009, "Message too big");
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString("utf8");
          this.fragments = []; this.fragmentSize = 0;
          this.emit("message", text);
        }
        return;
      case 0x2: return this.close(1003, "Binary frames not supported");
      case 0x8: return this.close(1000, "");
      case 0x9: return this.writeFrame(0xa, payload);
      case 0xa: this.alive = true; return;
      default: return this.close(1002, "Unknown opcode");
    }
  }

  private writeFrame(opcode: number, payload: Buffer) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    this.socket.write(Buffer.concat([header, payload]));
  }

  send(data: unknown) { this.writeFrame(0x1, Buffer.from(JSON.stringify(data))); }
  ping() { this.writeFrame(0x9, Buffer.alloc(0)); }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const r = Buffer.from(reason).subarray(0, 120);
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0); r.copy(payload, 2);
    this.writeFrame(0x8, payload);
    this.socket.end();
    this.finish();
  }

  terminate() { this.socket.destroy(); this.finish(); }
}

/** Completes the HTTP upgrade handshake. Returns null (and rejects) for invalid requests. */
export function acceptUpgrade(req: IncomingMessage, socket: Duplex): WsConnection | null {
  const key = req.headers["sec-websocket-key"];
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || typeof key !== "string" || req.headers["sec-websocket-version"] !== "13") {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return null;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new WsConnection(socket);
}

export function rejectUpgrade(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
}
