import crypto from "node:crypto";
import { WsLiteServer } from "./ws-lite.mjs";

function safeTokenMatch(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Multi-profile, multi-session leader-election WebSocket bridge.
 * - First MCP process binds 127.0.0.1:<port> as the WS hub (leader).
 * - Additional MCP processes connect as peer WS clients (follower).
 * - Multiple Chrome profiles (e.g. Personal + Work) can connect simultaneously.
 */
export class ChromeBridge {
  constructor({ host = "127.0.0.1", port = 18765, token, allowTestOrigin = false } = {}) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.allowTestOrigin = allowTestOrigin;

    this.mode = "idle"; // "leader" | "follower" | "closed"
    this.wsServer = null;
    this.extensions = new Map(); // profileId -> { ws, name }
    this.tabToProfile = new Map(); // tabId -> profileId
    this.activeProfileId = null;
    this.peerSockets = new Map(); // peerId -> ws
    this.leaderClient = null;
    this.pending = new Map(); // reqId -> { resolve, reject, timer, profileId }
    this._seq = 1;
    this._peerSeq = 1;
    this._extSeq = 1;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._startedAt = Date.now();
  }

  async start() {
    if (this.mode === "closed") return;
    const server = new WsLiteServer({
      verifyClient: (req) => this._verifyClient(req),
      healthProvider: () => ({
        ok: true,
        mode: this.mode,
        profiles: [...this.extensions.entries()].map(([id, info]) => ({
          id,
          name: info.name || "",
        })),
        peers: this.peerSockets.size,
      }),
    });

    try {
      await server.listen(this.port, this.host);
      this.wsServer = server;
      this.mode = "leader";
      this._setupLeader(server);
      return { mode: "leader", port: this.port };
    } catch (err) {
      if (err && err.code === "EADDRINUSE") {
        await server.close().catch(() => {});
        this.mode = "follower";
        await this._connectAsFollower();
        return { mode: "follower", port: this.port };
      }
      throw err;
    }
  }

  _verifyClient(req) {
    try {
      const url = new URL(req.url, `http://${this.host}:${this.port}`);
      const role = url.searchParams.get("role");
      const token = url.searchParams.get("token");
      if (!safeTokenMatch(token, this.token)) {
        return { ok: false, status: 401 };
      }

      const origin = req.headers["origin"];
      if (role === "extension") {
        const validOrigin =
          (typeof origin === "string" && origin.startsWith("chrome-extension://")) ||
          (this.allowTestOrigin && !origin);
        if (!validOrigin) return { ok: false, status: 403 };
        return { ok: true };
      }
      if (role === "mcp") {
        if (origin) return { ok: false, status: 403 };
        return { ok: true };
      }
      return { ok: false, status: 400 };
    } catch {
      return { ok: false, status: 400 };
    }
  }

  _formatProfileLabel(profileId) {
    const info = this.extensions.get(profileId);
    const name = info?.name?.trim();
    return name ? `${name} (${profileId})` : profileId;
  }

  _setupLeader(server) {
    server.on("connection", (ws, req) => {
      const url = new URL(req.url, `http://${this.host}:${this.port}`);
      const role = url.searchParams.get("role");

      if (role === "extension") {
        const profileId = url.searchParams.get("profileId") || `profile_${this._extSeq++}`;
        const profileName = (url.searchParams.get("profileName") || "").trim().slice(0, 40);
        const prev = this.extensions.get(profileId);
        if (prev && prev.ws !== ws) {
          prev.ws.close(1000, "Replaced by newer connection for same profile");
        }
        this.extensions.set(profileId, { ws, name: profileName });
        if (!this.activeProfileId) this.activeProfileId = profileId;
        ws.send(JSON.stringify({ type: "hello", role: "bridge", version: "1.0.0", profileId }));

        ws.on("error", () => {});
        ws.on("message", (raw) => this._onExtensionMessage(profileId, ws, raw));
        ws.on("close", () => {
          if (this.extensions.get(profileId)?.ws === ws) {
            this.extensions.delete(profileId);
            for (const [tid, pid] of this.tabToProfile.entries()) {
              if (pid === profileId) this.tabToProfile.delete(tid);
            }
            if (this.activeProfileId === profileId) {
              this.activeProfileId = this.extensions.keys().next().value || null;
            }
            this._failPendingForProfile(profileId, `Chrome profile '${profileId}' disconnected`);
          }
        });
      } else if (role === "mcp") {
        const peerId = `p${this._peerSeq++}`;
        this.peerSockets.set(peerId, ws);

        ws.on("error", () => {});
        ws.on("message", (raw) => this._onPeerMessage(peerId, ws, raw));
        ws.on("close", () => {
          this.peerSockets.delete(peerId);
        });
      }
    });

    this._pingTimer = setInterval(() => {
      const now = Date.now();
      for (const info of this.extensions.values()) {
        if (info.ws.readyState !== 1) continue;
        if (now - (info.ws.lastSeen || now) > 65000) {
          info.ws.close(1001, "Heartbeat timeout");
        } else {
          info.ws.ping("k");
        }
      }
      for (const peer of this.peerSockets.values()) {
        if (peer.readyState === 1) peer.ping("k");
      }
    }, 20000);
    this._pingTimer.unref();
  }

  _onExtensionMessage(profileId, ws, raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type === "pong" || msg.type === "ping") {
      if (msg.type === "ping" && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "pong" }));
      }
      return;
    }
    if (msg.type === "profile_update") {
      const info = this.extensions.get(profileId);
      if (info) info.name = String(msg.profileName || "").trim().slice(0, 40);
      return;
    }

    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);

    if (msg.error) {
      entry.reject(new Error(typeof msg.error === "string" ? msg.error : msg.error.message || "Extension error"));
    } else {
      entry.resolve(msg.result);
    }
  }

  _onPeerMessage(_peerId, peerSocket, raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || !msg.id || !msg.method) return;

    this._dispatchLeader(msg.method, msg.params || {}, msg.timeoutMs || 25000)
      .then((result) => {
        if (peerSocket.readyState === 1) {
          peerSocket.send(JSON.stringify({ id: msg.id, result }));
        }
      })
      .catch((err) => {
        if (peerSocket.readyState === 1) {
          peerSocket.send(JSON.stringify({ id: msg.id, error: err?.message || String(err) }));
        }
      });
  }

  _sendToProfile(profileId, method, params, timeoutMs = 25000) {
    const info = this.extensions.get(profileId);
    if (!info || info.ws.readyState !== 1) {
      return Promise.reject(new Error(`Chrome profile '${profileId}' is not connected.`));
    }
    const id = `r${this._seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chrome command '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, profileId });
      info.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  _matchProfile(query) {
    if (!query) return null;
    if (this.extensions.has(query)) return query;
    const needle = String(query).toLowerCase();
    for (const [pid, info] of this.extensions.entries()) {
      if (pid.toLowerCase().includes(needle)) return pid;
      if (info.name && info.name.toLowerCase().includes(needle)) return pid;
    }
    return null;
  }

  async _refreshTabIndex(timeoutMs = 10000) {
    const profileIds = [...this.extensions.keys()].filter((pid) => this.extensions.get(pid)?.ws?.readyState === 1);
    const results = await Promise.allSettled(
      profileIds.map(async (pid) => {
        const res = await this._sendToProfile(pid, "tabs", { action: "list" }, timeoutMs);
        return { pid, res };
      })
    );

    this.tabToProfile.clear();
    const collected = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      const { pid, res } = r.value;
      if (Array.isArray(res?.tabs)) {
        for (const t of res.tabs) {
          if (typeof t.id === "number") this.tabToProfile.set(t.id, pid);
        }
      }
      collected.push({ pid, res });
    }
    return collected;
  }

  async _waitForExtension(maxWaitMs = 3500) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline && this.mode === "leader") {
      const live = [...this.extensions.keys()].filter((pid) => this.extensions.get(pid)?.ws?.readyState === 1);
      if (live.length > 0) return live;
      await new Promise((r) => setTimeout(r, 150));
    }
    return [...this.extensions.keys()].filter((pid) => this.extensions.get(pid)?.ws?.readyState === 1);
  }

  async _dispatchLeader(method, params = {}, timeoutMs = 25000) {
    let liveProfiles = [...this.extensions.keys()].filter((pid) => this.extensions.get(pid)?.ws?.readyState === 1);
    if (liveProfiles.length === 0) {
      liveProfiles = await this._waitForExtension(3500);
    }
    if (liveProfiles.length === 0) {
      throw new Error(
        "Chrome extension not connected. Open Chrome and verify 'Antigravity Chrome Bridge' is enabled in chrome://extensions."
      );
    }

    if (method === "tabs" && (!params.action || params.action === "list")) {
      const collected = await this._refreshTabIndex(Math.min(timeoutMs, 8000));
      if (collected.length === 1) {
        const { pid, res } = collected[0];
        const label = this._formatProfileLabel(pid);
        return { text: `[Profile ${label}]\n${res?.text || ""}` };
      }
      const sections = collected.map(({ pid, res }) => {
        const label = this._formatProfileLabel(pid);
        return `[Profile ${label}]\n${res?.text || ""}`;
      });
      return { text: `Connected Chrome profiles (${collected.length}):\n\n${sections.join("\n\n")}` };
    }

    if (method === "tabs" && params.action === "detach" && typeof params.tabId !== "number" && !params.profile) {
      await Promise.allSettled(liveProfiles.map((pid) => this._sendToProfile(pid, "tabs", { action: "detach" }, 10000)));
      return { text: "Detached all controlled tabs across connected Chrome profiles." };
    }

    let targetProfile = null;
    if (params.profile) {
      targetProfile = this._matchProfile(params.profile);
      if (!targetProfile) {
        const names = liveProfiles.map((p) => this._formatProfileLabel(p)).join(", ");
        throw new Error(`Profile '${params.profile}' not found. Connected: ${names}`);
      }
    } else if (typeof params.tabId === "number") {
      targetProfile = this.tabToProfile.get(params.tabId);
      if (!targetProfile || !this.extensions.has(targetProfile)) {
        await this._refreshTabIndex(8000);
        targetProfile = this.tabToProfile.get(params.tabId);
      }
      if (!targetProfile) {
        throw new Error(`Tab ${params.tabId} not found in any connected Chrome profile. Run chrome_tabs(action="list").`);
      }
    } else {
      targetProfile =
        this.activeProfileId && this.extensions.get(this.activeProfileId)?.ws?.readyState === 1
          ? this.activeProfileId
          : liveProfiles[liveProfiles.length - 1];
    }

    this.activeProfileId = targetProfile;
    const res = await this._sendToProfile(targetProfile, method, params, timeoutMs);
    if (typeof res?.tabId === "number") {
      this.tabToProfile.set(res.tabId, targetProfile);
    }
    return res;
  }

  _connectAsFollower() {
    return new Promise((resolve) => {
      const wsUrl = `ws://${this.host}:${this.port}/?role=mcp&token=${encodeURIComponent(this.token)}`;
      const ws = new WebSocket(wsUrl);
      this.leaderClient = ws;
      let settled = false;

      ws.addEventListener("open", () => {
        if (!settled) {
          settled = true;
          resolve(true);
        }
      });

      ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(typeof msg.error === "string" ? msg.error : msg.error.message || "Bridge error"));
        } else {
          entry.resolve(msg.result);
        }
      });

      const handleDisconnect = () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
        this._failAllPending("Lost connection to local Chrome bridge leader");
        if (this.mode !== "closed") {
          this._scheduleReelection();
        }
      };

      ws.addEventListener("close", handleDisconnect);
      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    });
  }

  _scheduleReelection() {
    if (this._reconnectTimer || this.mode === "closed") return;
    const delay = 150 + Math.floor(Math.random() * 250);
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (this.mode === "closed") return;
      try {
        await this.start();
      } catch {
        this._scheduleReelection();
      }
    }, delay);
    this._reconnectTimer.unref();
  }

  _failPendingForProfile(profileId, reason) {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.profileId !== profileId) continue;
      clearTimeout(entry.timer);
      if (entry.reject) entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  _failAllPending(reason) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      if (entry.reject) entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  async request(method, params = {}, timeoutMs = 25000) {
    if (this.mode === "follower" && (!this.leaderClient || this.leaderClient.readyState !== WebSocket.OPEN)) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && this.mode === "follower") {
        if (this.leaderClient && this.leaderClient.readyState === WebSocket.OPEN) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    if (this.mode === "leader") {
      return this._dispatchLeader(method, params, timeoutMs);
    }

    const id = `r${this._seq++}`;
    if (this.mode === "follower") {
      if (!this.leaderClient || this.leaderClient.readyState !== WebSocket.OPEN) {
        throw new Error("Local Chrome bridge is reconnecting; retry in a moment.");
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Chrome command '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        this.leaderClient.send(JSON.stringify({ id, method, params, timeoutMs }));
      });
    }

    throw new Error("Chrome bridge is not running");
  }

  async close() {
    this.mode = "closed";
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this._pingTimer) clearInterval(this._pingTimer);
    this._failAllPending("Bridge shutting down");
    if (this.leaderClient) {
      try {
        this.leaderClient.close();
      } catch {
        // ignore
      }
    }
    if (this.wsServer) {
      await this.wsServer.close();
      this.wsServer = null;
    }
  }
}
