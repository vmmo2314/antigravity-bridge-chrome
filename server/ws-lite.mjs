import http from "node:http";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024; // 20 MB

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

export class WsSocket extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.readyState = 1; // OPEN
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = null;
    this.lastSeen = Date.now();

    socket.setNoDelay(true);
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._cleanup());
    socket.on("error", (err) => {
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
      this._cleanup();
    });
  }

  send(text) {
    if (this.readyState !== 1) return false;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(String(text), "utf8")));
      return true;
    } catch {
      return false;
    }
  }

  ping(data = "") {
    if (this.readyState !== 1) return false;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.from(data)));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = "") {
    if (this.readyState !== 1) return;
    this.readyState = 2; // CLOSING
    try {
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(encodeFrame(0x8, payload));
    } catch {
      // ignore write errors during close
    }
    this.socket.end();
  }

  _cleanup() {
    if (this.readyState === 3) return;
    this.readyState = 3; // CLOSED
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    if (!this.socket.destroyed) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.emit("close");
  }

  _onData(chunk) {
    this.lastSeen = Date.now();
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < offset + 2) return;
        payloadLen = this._buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._buffer.length < offset + 8) return;
        const bigLen = this._buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, "Message too big");
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Message too big");
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (this._buffer.length < frameLen) return;

      let payload;
      if (masked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        const raw = this._buffer.subarray(offset + 4, frameLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = raw[i] ^ mask[i & 3];
        }
      } else {
        payload = Buffer.from(this._buffer.subarray(offset, frameLen));
      }

      this._buffer = this._buffer.subarray(frameLen);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.close(1000);
      return;
    }
    if (opcode === 0x9) {
      if (this.readyState === 1) {
        try {
          this.socket.write(encodeFrame(0xA, payload));
        } catch {
          // ignore
        }
      }
      return;
    }
    if (opcode === 0xA) {
      this.emit("pong", payload);
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.emit("message", opcode === 0x1 ? payload.toString("utf8") : payload);
      } else {
        this._fragmentOpcode = opcode;
        this._fragments = [payload];
      }
    } else if (opcode === 0x0 && this._fragmentOpcode !== null) {
      this._fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragments);
        const origOpcode = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;
        this.emit("message", origOpcode === 0x1 ? full.toString("utf8") : full);
      }
    }
  }
}

export class WsLiteServer extends EventEmitter {
  constructor({ verifyClient, healthProvider } = {}) {
    super();
    this.verifyClient = verifyClient;
    this.healthProvider = healthProvider;
    this.clients = new Set();
    this.httpServer = http.createServer((req, res) => {
      if (req.url === "/health") {
        const info = this.healthProvider ? this.healthProvider() : { ok: true, clients: this.clients.size };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(info));
        return;
      }
      res.writeHead(426, { "Content-Type": "text/plain" });
      res.end("WebSocket upgrade required");
    });

    this.httpServer.on("clientError", (_err, socket) => {
      try {
        if (socket.writable) {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        }
      } catch {
        // ignore
      }
      socket.destroy();
    });

    this.httpServer.on("upgrade", (req, socket) => {
      const onEarlyError = () => {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      };
      socket.on("error", onEarlyError);

      const key = req.headers["sec-websocket-key"];
      const upgrade = (req.headers["upgrade"] || "").toLowerCase();
      if (!key || upgrade !== "websocket") {
        try {
          socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        } catch {
          // ignore
        }
        socket.destroy();
        return;
      }

      if (this.verifyClient) {
        const verdict = this.verifyClient(req);
        if (!verdict || verdict.ok === false) {
          const status = verdict?.status || 403;
          try {
            socket.write(`HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\n\r\n`);
          } catch {
            // ignore
          }
          socket.destroy();
          return;
        }
      }

      const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
      try {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
      } catch {
        socket.destroy();
        return;
      }

      socket.off("error", onEarlyError);
      const ws = new WsSocket(socket, req);
      this.clients.add(ws);
      ws.on("close", () => this.clients.delete(ws));
      this.emit("connection", ws, req);
    });
  }

  listen(port, host = "127.0.0.1") {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off("error", onError);
        this.httpServer.on("error", (err) => {
          if (this.listenerCount("error") > 0) {
            this.emit("error", err);
          }
        });
        resolve(this.httpServer.address());
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
      this.httpServer.listen(port, host);
    });
  }

  close() {
    for (const c of this.clients) {
      c.close(1001, "Server closing");
      try {
        c.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 500);
      timer.unref?.();
      try {
        this.httpServer.close(done);
        if (typeof this.httpServer.closeAllConnections === "function") {
          this.httpServer.closeAllConnections();
        }
      } catch {
        done();
      }
    });
  }
}
