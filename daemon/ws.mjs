// A small RFC 6455 WebSocket server and client.
//
// The relay and its clients are both ours, so only what Nostr needs is here:
// text frames, fragmentation, ping/pong, close, and masking in the client
// direction. Frames are capped so a LAN peer cannot make the shell's helper
// allocate without bound.

import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 1_500_000;
const MAX_BUFFER = 4_000_000;

export class WebSocketConnection extends EventEmitter {
  constructor(socket, { masked, deferData = false }) {
    super();
    this.socket = socket;
    this.masked = masked;
    // Peers must mask when we are the server, and must not when we are the
    // client. `masked` describes our outgoing frames, not theirs.
    this.requiresMask = !masked;
    this.deferred = deferData;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    this.lastSeen = Date.now();
    // A socket can fail before the owner has attached its listener; without a
    // listener EventEmitter would throw that error into the daemon.
    this.on("error", () => {});

    socket.setNoDelay(true);
    if (!deferData) socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => this.finish());
    socket.on("error", (error) => this.fail(error));
    socket.on("end", () => this.finish());
  }

  // The client cannot parse the HTTP upgrade response as frames, so its
  // connection starts paused and resumes once the handshake completes.
  resume() {
    this.deferred = false;
    this.socket.on("data", (chunk) => this.onData(chunk));
  }

  onData(chunk) {
    if (this.deferred) return;
    this.lastSeen = Date.now();
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_BUFFER) {
      this.close(1009, "message too large");
      return;
    }
    while (this.parseFrame()) {
      // parseFrame consumes what it can and returns whether it made progress.
    }
  }

  parseFrame() {
    const buffer = this.buffer;
    if (buffer.length < 2) return false;
    const first = buffer[0];
    const second = buffer[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (opcode >= 0x8 && !fin) {
      this.close(1002, "invalid control frame");
      return false;
    }

    if (length === 126) {
      if (buffer.length < offset + 2) return false;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return false;
      const high = buffer.readUInt32BE(offset);
      const low = buffer.readUInt32BE(offset + 4);
      if (high !== 0) {
        this.close(1009, "message too large");
        return false;
      }
      length = low;
      offset += 8;
    }

    if (length > MAX_FRAME) {
      this.close(1009, "message too large");
      return false;
    }

    // A client must mask, a server must not.
    if (this.requiresMask && !masked) {
      this.close(1002, "client frames must be masked");
      return false;
    }

    let mask = null;
    if (masked) {
      if (buffer.length < offset + 4) return false;
      mask = buffer.subarray(offset, offset + 4);
      offset += 4;
    }

    if (buffer.length < offset + length) return false;
    let payload = Buffer.from(buffer.subarray(offset, offset + length));
    this.buffer = buffer.subarray(offset + length);

    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }

    switch (opcode) {
      case 0x0: // continuation
        if (this.fragments.length === 0) {
          this.close(1002, "unexpected continuation");
          return false;
        }
        this.pushFragment(payload);
        if (fin) this.flushFragments();
        break;
      case 0x1: // text
        if (this.fragments.length > 0) {
          this.close(1002, "interleaved fragments");
          return false;
        }
        if (fin) this.emit("message", payload.toString("utf8"));
        else this.pushFragment(payload);
        break;
      case 0x2: // binary is not part of Nostr
        this.close(1003, "binary frames are not supported");
        return false;
      case 0x8: // close
        this.close(1000, "");
        return false;
      case 0x9: // ping
        this.writeFrame(0xa, payload);
        break;
      case 0xa: // pong
        break;
      default:
        this.close(1002, "unknown opcode");
        return false;
    }
    return this.buffer.length >= 2;
  }

  pushFragment(payload) {
    this.fragmentBytes += payload.length;
    if (this.fragmentBytes > MAX_FRAME) {
      this.close(1009, "message too large");
      return;
    }
    this.fragments.push(payload);
  }

  flushFragments() {
    const message = Buffer.concat(this.fragments).toString("utf8");
    this.fragments = [];
    this.fragmentBytes = 0;
    this.emit("message", message);
  }

  writeFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(length, 6);
    }
    header[0] = 0x80 | opcode;

    if (this.masked) {
      header[1] |= 0x80;
      const mask = randomBytes(4);
      const body = Buffer.from(payload);
      for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      this.socket.write(Buffer.concat([header, mask, body]));
    } else {
      this.socket.write(Buffer.concat([header, payload]));
    }
    return true;
  }

  send(text) {
    return this.writeFrame(0x1, Buffer.from(String(text), "utf8"));
  }

  ping() {
    this.writeFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    this.writeFrame(0x8, payload);
    this.closed = true;
    const socket = this.socket;
    socket.end();
    // `end()` waits for the peer to finish; a peer that never answers would
    // leave the relay counting a dead client. Tear the socket down shortly
    // after the close frame has had a chance to leave.
    const timer = setTimeout(() => {
      try {
        if (!socket.destroyed) socket.destroy();
      } catch {
        // already gone
      }
    }, 1000);
    timer.unref?.();
    this.emit("close", code, reason);
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.emit("error", error);
    this.emit("close", 1006, String(error && error.message ? error.message : error));
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", 1006, "connection closed");
  }
}

export function createWebSocketServer({ port, host = "0.0.0.0", onConnection, onRequest = null }) {
  const server = http.createServer((request, response) => {
    if (typeof onRequest === "function") {
      Promise.resolve(onRequest(request, response)).catch((error) => {
        if (!response.headersSent) {
          response.writeHead(500, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: String(error && error.message ? error.message : error) }));
        } else {
          response.destroy();
        }
      });
      return;
    }
    response.writeHead(426, { "Content-Type": "text/plain", Upgrade: "websocket" });
    response.end("This endpoint speaks the Nostr WebSocket protocol.\n");
  });
  const connections = new Set();

  server.on("upgrade", (request, socket, head) => {
    const key = request.headers["sec-websocket-key"];
    const upgrade = String(request.headers.upgrade || "").toLowerCase();
    if (upgrade !== "websocket" || typeof key !== "string") {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const connection = new WebSocketConnection(socket, { masked: false });
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
    if (head && head.length > 0) connection.onData(head);
    onConnection(connection, request);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve({
        server,
        port: server.address().port,
        close: () =>
          new Promise((done) => {
            for (const connection of connections) connection.close(1001, "relay stopping");
            server.close(() => done());
          }),
      });
    });
  });
}

export function connectWebSocket(url, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error("invalid relay URL"));
      return;
    }
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      reject(new Error("only ws:// or wss:// relay URLs are supported"));
      return;
    }
    const isTls = parsed.protocol === "wss:";
    const port = Number(parsed.port || (isTls ? 443 : 80));
    const host = parsed.hostname;
    const key = randomBytes(16).toString("base64");
    const socket = isTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    const connectEvent = isTls ? "secureConnect" : "connect";
    const connection = new WebSocketConnection(socket, { masked: true, deferData: true });
    const timer = setTimeout(() => {
      socket.destroy();
      const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
      const message = isLocal
        ? `relay connection timed out (${host}:${port})`
        : `relay connection timed out (${host}:${port} — allow ${port}/tcp in host firewall, e.g. sudo ufw allow ${port}/tcp)`;
      cleanup(new Error(message));
    }, timeoutMs);

    let handshake = Buffer.alloc(0);
    function onInitialData(chunk) {
      handshake = Buffer.concat([handshake, chunk]);
      const end = handshake.indexOf("\r\n\r\n");
      if (end === -1) {
        if (handshake.length > 16384) {
          cleanup(new Error("relay handshake too large"));
        }
        return;
      }
      const headers = handshake.subarray(0, end).toString("latin1");
      const rest = handshake.subarray(end + 4);
      cleanup(null);
      const lines = headers.split("\r\n");
      if (!/^HTTP\/1\.1 101/i.test(lines[0] || "")) {
        reject(new Error("relay refused the WebSocket upgrade"));
        socket.destroy();
        return;
      }
      const expected = createHash("sha1").update(key + GUID).digest("base64");
      const acceptLine = lines.find((line) => /^sec-websocket-accept:/i.test(line));
      const accept = acceptLine ? acceptLine.slice(acceptLine.indexOf(":") + 1).trim() : "";
      if (accept !== expected) {
        reject(new Error("relay handshake failed"));
        socket.destroy();
        return;
      }
      connection.resume();
      resolve(connection);
      if (rest.length > 0) connection.onData(rest);
    }

    let settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onInitialData);
      socket.off("error", onInitialError);
      socket.off(connectEvent, onConnect);
      if (error) reject(error);
    }

    function cleanup(error) {
      finish(error);
    }

    function onInitialError(error) {
      finish(error);
    }

    function onConnect() {
      socket.write(
        `GET ${parsed.pathname || "/"}${parsed.search || ""} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\n` +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      socket.on("data", onInitialData);
    }

    socket.once(connectEvent, onConnect);
    socket.once("error", onInitialError);
  });
}
