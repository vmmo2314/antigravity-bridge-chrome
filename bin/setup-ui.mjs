import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { WsLiteServer } from "../server/ws-lite.mjs";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  getDoctorStatus,
  getPaths,
  performInstall,
  performRotateToken,
  performUninstall,
} from "./core.mjs";

function safeMatch(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function openInBrowser(url) {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    }
  } catch {
    // non-fatal; URL is also printed in terminal
  }
}

function openFolderInOs(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  try {
    if (process.platform === "win32") {
      const child = spawn("explorer.exe", [dirPath], { detached: true, stdio: "ignore" });
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [dirPath], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [dirPath], { detached: true, stdio: "ignore" });
      child.unref();
    }
    return true;
  } catch {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Temporary verification WebSocket listener so the wizard detects Chrome extension
 * connections live even before Antigravity itself is restarted.
 * Automatically backs off if Antigravity's own bridge already holds the port.
 */
class LiveProbe {
  constructor() {
    this.server = null;
    this.profiles = new Map(); // profileId -> { id, name }
    this.activePort = null;
    this.activeToken = null;
  }

  async sync() {
    const p = getPaths();
    if (!fs.existsSync(p.runtimeConfigPath)) {
      await this.stop();
      return;
    }
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(p.runtimeConfigPath, "utf8"));
    } catch {
      return;
    }
    const host = cfg.host || DEFAULT_HOST;
    const port = Number(cfg.port || DEFAULT_PORT);
    const token = cfg.token || "";
    if (!token) return;

    if (this.server && this.activePort === port && this.activeToken === token) return;
    await this.stop();

    const wsServer = new WsLiteServer({
      verifyClient: (req) => {
        try {
          const url = new URL(req.url, `http://${host}:${port}`);
          if (url.searchParams.get("role") !== "extension") return { ok: false, status: 400 };
          if (!safeMatch(url.searchParams.get("token"), token)) return { ok: false, status: 401 };
          const origin = req.headers["origin"];
          if (typeof origin !== "string" || !origin.startsWith("chrome-extension://")) {
            return { ok: false, status: 403 };
          }
          return { ok: true };
        } catch {
          return { ok: false, status: 400 };
        }
      },
      healthProvider: () => ({
        ok: true,
        mode: "setup-probe",
        profiles: [...this.profiles.values()],
      }),
    });

    wsServer.on("connection", (ws, req) => {
      const url = new URL(req.url, `http://${host}:${port}`);
      const id = url.searchParams.get("profileId") || "p_ext";
      const name = (url.searchParams.get("profileName") || "").trim().slice(0, 40);
      this.profiles.set(id, { id, name });
      ws.send(JSON.stringify({ type: "hello", role: "setup-probe", profileId: id }));
      ws.on("message", (raw) => {
        try {
          const m = JSON.parse(String(raw));
          if (m.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
          else if (m.type === "profile_update") {
            const cur = this.profiles.get(id);
            if (cur) cur.name = String(m.profileName || "").trim().slice(0, 40);
          }
        } catch {
          // ignore
        }
      });
      ws.on("close", () => this.profiles.delete(id));
    });

    try {
      await wsServer.listen(port, host);
      this.server = wsServer;
      this.activePort = port;
      this.activeToken = token;
    } catch {
      // Port already held by live Antigravity MCP server — checkHealth() will read it directly
      await wsServer.close().catch(() => {});
    }
  }

  async stop() {
    this.profiles.clear();
    this.activePort = null;
    this.activeToken = null;
    if (this.server) {
      await this.server.close().catch(() => {});
      this.server = null;
    }
  }
}

function renderHtml(sessionToken) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Antigravity Bridge Chrome — Instalador</title>
  <style>
    :root {
      --bg: #0b0d10;
      --surface: #12161c;
      --surface-2: #181d26;
      --surface-hover: #1e2430;
      --border: rgba(255, 255, 255, 0.085);
      --border-strong: rgba(255, 255, 255, 0.16);
      --text: #f3f5f8;
      --text-2: #9ba6b8;
      --text-3: #6c7789;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --accent-tint: rgba(59, 130, 246, 0.14);
      --ok: #10b981;
      --ok-tint: rgba(16, 185, 129, 0.14);
      --warn: #f59e0b;
      --warn-tint: rgba(245, 158, 11, 0.14);
      --danger: #ef4444;
      --danger-tint: rgba(239, 68, 68, 0.14);
      --radius: 14px;
      --radius-sm: 10px;
      --mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
      --sans: "Segoe UI Variable", "Inter", system-ui, -apple-system, sans-serif;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    ::selection { background: rgba(59, 130, 246, 0.35); color: #fff; }

    html, body {
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }

    .shell {
      max-width: 980px;
      margin: 0 auto;
      padding: 36px 24px 48px;
      display: grid;
      grid-template-columns: 270px 1fr;
      gap: 24px;
      align-items: start;
    }

    @media (max-width: 820px) {
      .shell { grid-template-columns: 1fr; padding: 20px 16px 36px; }
    }

    /* Left Rail */
    .rail {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 22px;
      position: sticky;
      top: 24px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 18px;
    }

    .brand-mark {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      background: #1d4ed8;
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }

    .brand-title {
      font-size: 15px;
      font-weight: 650;
      letter-spacing: -0.02em;
      color: var(--text);
    }

    .brand-ver {
      font-size: 12px;
      color: var(--text-3);
      font-variant-numeric: tabular-nums;
    }

    .stepper {
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 20px;
    }

    .step-btn {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 11px;
      padding: 9px 10px;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-2);
      font: 500 13px/1.3 var(--sans);
      text-align: left;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease, border-color 150ms ease;
    }

    .step-btn:hover { background: var(--surface-2); color: var(--text); }
    .step-btn.active {
      background: var(--surface-2);
      border-color: var(--border-strong);
      color: var(--text);
    }

    .step-dot {
      width: 22px;
      height: 22px;
      border-radius: 999px;
      border: 1px solid var(--border-strong);
      display: grid;
      place-items: center;
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--text-2);
      flex-shrink: 0;
    }

    .step-btn.active .step-dot {
      border-color: var(--accent);
      background: var(--accent-tint);
      color: #93c5fd;
    }

    .step-btn.done .step-dot {
      border-color: rgba(16, 185, 129, 0.5);
      background: var(--ok-tint);
      color: var(--ok);
    }

    .live-box {
      padding-top: 16px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .status-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: var(--text-2);
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      background: var(--surface-2);
      color: var(--text-2);
    }

    .pill.ok { background: var(--ok-tint); color: #34d399; }
    .pill.warn { background: var(--warn-tint); color: #fbbf24; }
    .pill-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

    .profiles-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .profile-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 7px;
      background: var(--ok-tint);
      color: #6ee7b7;
      font-size: 11.5px;
      font-weight: 500;
    }

    /* Main Workspace */
    .main {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 28px 30px;
      min-height: 500px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 24px;
    }

    .panel { display: none; }
    .panel.active { display: block; animation: fadeIn 180ms cubic-bezier(0.22, 1, 0.36, 1); }

    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }

    h1 {
      font-size: 22px;
      font-weight: 650;
      letter-spacing: -0.025em;
      color: var(--text);
      margin-bottom: 8px;
    }

    .lead {
      color: var(--text-2);
      font-size: 14px;
      max-width: 60ch;
      margin-bottom: 24px;
    }

    .field-label {
      display: block;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
      margin-bottom: 10px;
    }

    .options {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 22px;
    }

    .opt {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 13px 15px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface-2);
      cursor: pointer;
      transition: border-color 140ms ease, background 140ms ease;
    }

    .opt:hover { background: var(--surface-hover); border-color: var(--border-strong); }
    .opt.selected {
      border-color: var(--accent);
      background: rgba(59, 130, 246, 0.08);
    }

    .opt input {
      margin-top: 3px;
      accent-color: var(--accent);
      width: 15px;
      height: 15px;
      cursor: pointer;
    }

    .opt-title {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--text);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .opt-tag {
      font-size: 11px;
      font-weight: 600;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--accent-tint);
      color: #93c5fd;
    }

    .opt-desc {
      font-size: 12.5px;
      color: var(--text-2);
      margin-top: 2px;
    }

    .port-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding-top: 4px;
    }

    .port-input {
      width: 110px;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--bg);
      color: var(--text);
      font: 500 13px var(--mono);
      font-variant-numeric: tabular-nums;
      outline: none;
    }

    .port-input:focus { border-color: var(--accent); }

    .path-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--bg);
      margin: 14px 0 18px;
    }

    .path-text {
      flex: 1;
      font: 500 12.5px/1.4 var(--mono);
      color: #cbd5e1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .steps-list {
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 12px;
      margin: 16px 0 22px;
    }

    .steps-list li {
      display: flex;
      align-items: baseline;
      gap: 12px;
      color: var(--text-2);
      font-size: 13.5px;
    }

    .num {
      width: 20px;
      height: 20px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-size: 11px;
      font-weight: 600;
      display: inline-grid;
      place-items: center;
      flex-shrink: 0;
    }

    code {
      font-family: var(--mono);
      font-size: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      padding: 1px 6px;
      border-radius: 6px;
      color: #e2e8f0;
    }

    .banner {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 13px 15px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 13px;
      color: var(--text-2);
    }

    .banner.ok {
      border-color: rgba(16, 185, 129, 0.35);
      background: var(--ok-tint);
      color: #a7f3d0;
    }

    .banner.error {
      border-color: rgba(239, 68, 68, 0.4);
      background: var(--danger-tint);
      color: #fca5a5;
    }

    .kv-list {
      display: flex;
      flex-direction: column;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow: hidden;
      margin-bottom: 18px;
    }

    .kv-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
    }

    .kv-row:last-child { border-bottom: none; }
    .kv-key { color: var(--text-2); flex-shrink: 0; }
    .kv-val {
      color: var(--text);
      font-weight: 500;
      text-align: right;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .kv-val.mono { font-family: var(--mono); font-size: 12px; color: #cbd5e1; }

    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-top: 18px;
      border-top: 1px solid var(--border);
      flex-wrap: wrap;
    }

    .btn-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    button.btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 9px 15px;
      border-radius: 9px;
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      color: var(--text);
      font: 550 13px/1 var(--sans);
      cursor: pointer;
      transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
    }

    button.btn:hover:not(:disabled) { background: var(--surface-hover); }
    button.btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button.btn:disabled { opacity: 0.5; cursor: not-allowed; }

    button.btn.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }

    button.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }

    button.btn.danger {
      border-color: rgba(239, 68, 68, 0.4);
      color: #fca5a5;
    }
    button.btn.danger:hover:not(:disabled) { background: var(--danger-tint); }

    button.btn.sm { padding: 6px 11px; font-size: 12px; border-radius: 7px; }

    .toast {
      font-size: 12.5px;
      color: var(--text-2);
    }

    .closed-screen {
      display: none;
      max-width: 460px;
      margin: 120px auto;
      text-align: center;
      padding: 28px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }
  </style>
</head>
<body>
  <div id="app" class="shell">
    <aside class="rail">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <path d="M5 3.5L19.5 11.4L12.7 13.2L9.8 20L5 3.5Z" fill="#FFFFFF"/>
          </svg>
        </div>
        <div>
          <div class="brand-title">Antigravity Bridge</div>
          <div class="brand-ver">Chrome MV3 · MCP v1.0</div>
        </div>
      </div>

      <ul class="stepper" role="tablist">
        <li>
          <button class="step-btn active" data-step="1" type="button">
            <span class="step-dot" id="dot1">1</span>
            <span>Instalar y permisos</span>
          </button>
        </li>
        <li>
          <button class="step-btn" data-step="2" type="button">
            <span class="step-dot" id="dot2">2</span>
            <span>Extensión en Chrome</span>
          </button>
        </li>
        <li>
          <button class="step-btn" data-step="3" type="button">
            <span class="step-dot" id="dot3">3</span>
            <span>Estado y diagnóstico</span>
          </button>
        </li>
      </ul>

      <div class="live-box">
        <div class="status-row">
          <span>Instalación</span>
          <span id="railInstalled" class="pill">Comprobando</span>
        </div>
        <div class="status-row">
          <span>Extensión</span>
          <span id="railExt" class="pill">Sin detectar</span>
        </div>
        <div id="railProfiles" class="profiles-list"></div>
      </div>
    </aside>

    <main class="main">
      <div>
        <!-- Step 1 -->
        <section id="panel1" class="panel active">
          <h1>Configurar Antigravity Bridge</h1>
          <p class="lead">
            Instala el servidor MCP, la skill <code>agy-chrome</code> y genera un token local exclusivo para tu equipo sin editar archivos JSON manualmente.
          </p>

          <span class="field-label">Política de permisos en Antigravity</span>
          <div class="options" id="permOptions">
            <label class="opt selected" data-val="safe">
              <input type="radio" name="perm" value="safe" checked />
              <div>
                <div class="opt-title">Seguro <span class="opt-tag">Recomendado</span></div>
                <div class="opt-desc">Aprueba navegación, lectura y clics automáticamente; pide confirmación solo antes de ejecutar JavaScript libre (<code>chrome_eval</code>).</div>
              </div>
            </label>
            <label class="opt" data-val="all">
              <input type="radio" name="perm" value="all" />
              <div>
                <div class="opt-title">Fluido</div>
                <div class="opt-desc">Aprueba todas las herramientas de <code>agy-chrome</code> sin interrupciones en la terminal.</div>
              </div>
            </label>
            <label class="opt" data-val="ask">
              <input type="radio" name="perm" value="ask" />
              <div>
                <div class="opt-title">Manual</div>
                <div class="opt-desc">Antigravity solicitará confirmación en cada acción del navegador. Retira los permisos previos de agy-chrome.</div>
              </div>
            </label>
          </div>

          <div class="port-row">
            <label class="field-label" for="portInput" style="margin:0;">Puerto local (127.0.0.1)</label>
            <input id="portInput" class="port-input" type="number" min="1024" max="65535" value="18765" />
          </div>

          <div id="step1Msg" style="margin-top:16px;"></div>
        </section>

        <!-- Step 2 -->
        <section id="panel2" class="panel">
          <h1>Cargar la extensión en Chrome</h1>
          <p class="lead">
            Carga la carpeta de la extensión en tu perfil de Chrome. Si usas varios perfiles (por ejemplo Personal y Trabajo), puedes repetir el paso en ambos.
          </p>

          <span class="field-label">Carpeta de la extensión instalada</span>
          <div class="path-bar">
            <span id="extPathText" class="path-text">...</span>
            <button id="copyPathBtn" class="btn sm" type="button">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              <span>Copiar</span>
            </button>
            <button id="openFolderBtn" class="btn sm" type="button">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
              <span>Abrir carpeta</span>
            </button>
          </div>

          <ol class="steps-list">
            <li><span class="num">1</span><span>Abre <code>chrome://extensions</code> en Google Chrome y activa <strong>Modo de desarrollador</strong> (esquina superior derecha).</span></li>
            <li><span class="num">2</span><span>Haz clic en <strong>Cargar sin empaquetar</strong> y selecciona la carpeta de arriba.</span></li>
            <li><span class="num">3</span><span>Opcional: abre el popup de la extensión y asígnale un nombre al perfil (ej. <em>Personal</em> o <em>Trabajo</em>).</span></li>
          </ol>

          <div id="liveDetectBanner" class="banner">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
            <span>Esperando conexión desde la extensión de Chrome… esta pantalla se actualiza automáticamente.</span>
          </div>
        </section>

        <!-- Step 3 -->
        <section id="panel3" class="panel">
          <h1>Estado y diagnóstico</h1>
          <p class="lead">
            Resumen en vivo de tu instalación local. Al cerrar este asistente, abre o reinicia Antigravity para empezar a controlar Chrome.
          </p>

          <div class="kv-list" id="diagList"></div>

          <div class="btn-group">
            <button id="rotateBtn" class="btn sm" type="button">Rotar token local</button>
            <button id="uninstallBtn" class="btn sm danger" type="button">Desinstalar todo</button>
          </div>
          <div id="step3Msg" style="margin-top:14px;"></div>
        </section>
      </div>

      <footer class="footer">
        <span id="footerToast" class="toast">Sesión local segura en 127.0.0.1</span>
        <div class="btn-group">
          <button id="backBtn" class="btn" type="button" style="display:none;">Atrás</button>
          <button id="primaryActionBtn" class="btn primary" type="button">Instalar ahora</button>
          <button id="closeBtn" class="btn" type="button">Cerrar asistente</button>
        </div>
      </footer>
    </main>
  </div>

  <div id="closedScreen" class="closed-screen">
    <h1 style="margin-bottom:10px;">Asistente cerrado</h1>
    <p class="lead" style="margin:0 auto;">El servidor temporal del instalador se detuvo correctamente. Ya puedes cerrar esta pestaña y abrir Antigravity.</p>
  </div>

  <script>
    const SESSION = ${JSON.stringify(sessionToken)};
    let currentStep = 1;
    let state = null;
    let pollHandle = null;

    const api = async (path, method = "GET", body = null) => {
      const res = await fetch(path, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Agy-Session": SESSION,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Error HTTP " + res.status);
      return data;
    };

    const $ = (id) => document.getElementById(id);

    function setStep(n) {
      currentStep = n;
      for (let i = 1; i <= 3; i++) {
        $("panel" + i).classList.toggle("active", i === n);
        document.querySelector('.step-btn[data-step="' + i + '"]').classList.toggle("active", i === n);
      }
      $("backBtn").style.display = n > 1 ? "inline-flex" : "none";

      const pBtn = $("primaryActionBtn");
      if (n === 1) {
        pBtn.style.display = "inline-flex";
        pBtn.textContent = state?.installed ? "Actualizar instalación" : "Instalar ahora";
      } else if (n === 2) {
        pBtn.style.display = "inline-flex";
        pBtn.textContent = "Ver diagnóstico";
      } else {
        pBtn.style.display = "none";
      }
    }

    function renderState(s) {
      state = s;
      const installed = Boolean(s.installed && s.pluginInstalled);
      const profiles = Array.isArray(s.profiles) ? s.profiles : [];
      const extConnected = profiles.length > 0;

      // Rail pills
      const rInst = $("railInstalled");
      rInst.className = "pill " + (installed ? "ok" : "warn");
      rInst.innerHTML = '<span class="pill-dot"></span>' + (installed ? "Lista" : "Pendiente");

      const rExt = $("railExt");
      rExt.className = "pill " + (extConnected ? "ok" : "");
      rExt.innerHTML = '<span class="pill-dot"></span>' + (extConnected ? profiles.length + " perfil(es)" : "Esperando");

      $("railProfiles").innerHTML = profiles
        .map((p) => '<span class="profile-chip">' + escapeHtml(p.name ? p.name + " · " + p.id : p.id) + "</span>")
        .join("");

      // Stepper checkmarks
      markDone("dot1", 1, installed);
      markDone("dot2", 2, extConnected);
      markDone("dot3", 3, installed && extConnected);

      if (s.port && document.activeElement !== $("portInput")) {
        $("portInput").value = s.port;
      }

      $("extPathText").textContent = s.paths?.extensionDir || "";

      // Step 2 live banner
      const banner = $("liveDetectBanner");
      if (extConnected) {
        banner.className = "banner ok";
        const names = profiles.map((p) => (p.name ? p.name + " (" + p.id + ")" : p.id)).join(", ");
        banner.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' +
          "<span><strong>Extensión conectada en vivo:</strong> " + escapeHtml(names) + "</span>";
      } else {
        banner.className = "banner";
        banner.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>' +
          "<span>Esperando conexión desde la extensión de Chrome… esta pantalla se actualiza automáticamente.</span>";
      }

      // Step 3 diagnostics table
      const permLabels = {
        safe: "Seguro (auto excepto chrome_eval)",
        all: "Fluido (todo mcp(agy-chrome/*))",
        ask: "Manual (preguntar siempre)",
      };
      const rows = [
        ["Node.js", s.nodeVersion || "—", true],
        ["Runtime y token", s.installed ? (s.tokenSynced ? "Sincronizado (" + s.tokenFingerprint + ")" : "Desincronizado") : "No instalado", false],
        ["Plugin Antigravity", s.pluginInstalled ? s.paths.pluginDir : "No instalado", true],
        ["Permisos CLI", permLabels[s.permissionMode] || s.permissionMode, false],
        ["Puerto local", s.host + ":" + s.port, true],
        ["Perfiles conectados", extConnected ? profiles.map((p) => (p.name ? p.name + " (" + p.id + ")" : p.id)).join(", ") : "Ninguno conectado aún", false],
      ];
      $("diagList").innerHTML = rows
        .map(([k, v, mono]) =>
          '<div class="kv-row"><span class="kv-key">' + escapeHtml(k) + '</span><span class="kv-val' + (mono ? " mono" : "") + '">' + escapeHtml(v) + "</span></div>"
        )
        .join("");

      if (currentStep === 1) {
        $("primaryActionBtn").textContent = installed ? "Actualizar instalación" : "Instalar ahora";
      }
    }

    function markDone(dotId, stepNum, done) {
      const btn = document.querySelector('.step-btn[data-step="' + stepNum + '"]');
      btn.classList.toggle("done", done);
      $(dotId).innerHTML = done
        ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
        : String(stepNum);
    }

    function escapeHtml(s) {
      return String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
    }

    async function refreshStatus() {
      try {
        const s = await api("/api/status");
        renderState(s);
      } catch {
        // server closed
      }
    }

    // Wire radio cards
    document.querySelectorAll("#permOptions .opt").forEach((el) => {
      el.addEventListener("click", () => {
        document.querySelectorAll("#permOptions .opt").forEach((o) => o.classList.remove("selected"));
        el.classList.add("selected");
        el.querySelector("input").checked = true;
      });
    });

    // Stepper clicks
    document.querySelectorAll(".step-btn").forEach((btn) => {
      btn.addEventListener("click", () => setStep(Number(btn.dataset.step)));
    });

    $("backBtn").addEventListener("click", () => setStep(Math.max(1, currentStep - 1)));

    $("primaryActionBtn").addEventListener("click", async () => {
      if (currentStep === 2) {
        setStep(3);
        return;
      }
      const perm = document.querySelector('input[name="perm"]:checked')?.value || "safe";
      const port = Number($("portInput").value || 18765);
      const btn = $("primaryActionBtn");
      btn.disabled = true;
      btn.textContent = "Instalando…";
      $("step1Msg").innerHTML = "";
      try {
        await api("/api/install", "POST", { permissions: perm, port });
        await refreshStatus();
        $("footerToast").textContent = "Instalación completada. Carga la extensión en Chrome.";
        setStep(2);
      } catch (err) {
        $("step1Msg").innerHTML = '<div class="banner error">' + escapeHtml(err.message) + "</div>";
      } finally {
        btn.disabled = false;
        if (currentStep === 1) btn.textContent = "Instalar ahora";
      }
    });

    $("copyPathBtn").addEventListener("click", async () => {
      const txt = $("extPathText").textContent;
      try {
        await navigator.clipboard.writeText(txt);
        const span = $("copyPathBtn").querySelector("span");
        span.textContent = "Copiado";
        setTimeout(() => { span.textContent = "Copiar"; }, 1400);
      } catch {
        $("footerToast").textContent = "Copia la ruta manualmente.";
      }
    });

    $("openFolderBtn").addEventListener("click", async () => {
      try {
        await api("/api/open-folder", "POST");
        $("footerToast").textContent = "Carpeta abierta en el explorador de archivos.";
      } catch (err) {
        $("footerToast").textContent = err.message;
      }
    });

    $("rotateBtn").addEventListener("click", async () => {
      try {
        const r = await api("/api/rotate-token", "POST");
        await refreshStatus();
        $("step3Msg").innerHTML = '<div class="banner ok">Nuevo token generado (' + escapeHtml(r.tokenFingerprint) + '). Recarga la extensión en Chrome.</div>';
      } catch (err) {
        $("step3Msg").innerHTML = '<div class="banner error">' + escapeHtml(err.message) + "</div>";
      }
    });

    $("uninstallBtn").addEventListener("click", async () => {
      if (!confirm("¿Eliminar el plugin, los archivos locales y las reglas de permisos de Antigravity?")) return;
      try {
        const res = await api("/api/uninstall", "POST");
        await refreshStatus();
        const extra = (res.warnings || []).length ? "<br>" + escapeHtml(res.warnings.join(" ")) : "";
        $("step3Msg").innerHTML = '<div class="banner">Instalación eliminada. Quita también la extensión en chrome://extensions si ya no la usas.' + extra + "</div>";
      } catch (err) {
        $("step3Msg").innerHTML = '<div class="banner error">' + escapeHtml(err.message) + "</div>";
      }
    });

    $("closeBtn").addEventListener("click", async () => {
      if (pollHandle) clearInterval(pollHandle);
      try { await api("/api/shutdown", "POST"); } catch {}
      $("app").style.display = "none";
      $("closedScreen").style.display = "block";
    });

    // Init
    refreshStatus().then(() => {
      if (state?.permissionMode && ["safe", "all", "ask"].includes(state.permissionMode)) {
        const opt = document.querySelector('#permOptions .opt[data-val="' + state.permissionMode + '"]');
        if (opt) opt.click();
      }
      pollHandle = setInterval(refreshStatus, 1500);
    });
  </script>
</body>
</html>`;
}

export async function startWebWizard({ openBrowser = true, onReady } = {}) {
  const sessionToken = crypto.randomBytes(16).toString("hex");
  const probe = new LiveProbe();
  await probe.sync();

  let resolveDone;
  const donePromise = new Promise((r) => (resolveDone = r));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    const sendJson = (status, data) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && url.pathname === "/") {
      const provided = url.searchParams.get("session");
      if (!safeMatch(provided, sessionToken)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid session token. Launch the wizard via `node bin/cli.mjs install`.");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:;",
      });
      res.end(renderHtml(sessionToken));
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      const hdr = req.headers["x-agy-session"];
      if (!safeMatch(hdr, sessionToken)) {
        sendJson(403, { error: "Unauthorized session" });
        return;
      }

      try {
        if (req.method === "GET" && url.pathname === "/api/status") {
          const status = await getDoctorStatus();
          // Merge live probe profiles if probe holds the port
          if (probe.profiles.size > 0 && status.profiles.length === 0) {
            status.profiles = [...probe.profiles.values()];
            status.bridgeUp = true;
          }
          sendJson(200, status);
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/install") {
          const body = await readJsonBody(req);
          const result = performInstall({
            permissions: body.permissions || "safe",
            port: body.port,
            rotateToken: Boolean(body.rotateToken),
          });
          await probe.sync();
          sendJson(200, result);
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/rotate-token") {
          const result = performRotateToken();
          await probe.sync();
          sendJson(200, result);
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/uninstall") {
          await probe.stop();
          const result = performUninstall();
          sendJson(200, result);
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/open-folder") {
          const ok = openFolderInOs(getPaths().installExtDir);
          if (!ok) {
            sendJson(404, { error: "Carpeta de extensión aún no creada. Instala primero." });
            return;
          }
          sendJson(200, { ok: true });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/shutdown") {
          sendJson(200, { ok: true });
          setTimeout(() => shutdown(), 120);
          return;
        }

        sendJson(404, { error: "Not found" });
      } catch (err) {
        sendJson(400, { error: err?.message || String(err) });
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await probe.stop();
    await new Promise((r) => server.close(() => r()));
    resolveDone();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const wizardUrl = `http://127.0.0.1:${addr.port}/?session=${sessionToken}`;

  if (onReady) onReady({ url: wizardUrl, port: addr.port, sessionToken });
  if (openBrowser) openInBrowser(wizardUrl);

  return {
    url: wizardUrl,
    port: addr.port,
    sessionToken,
    close: shutdown,
    done: donePromise,
  };
}
