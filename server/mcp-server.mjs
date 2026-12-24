import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChromeBridge } from "./bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadConfig() {
  const candidates = [
    process.env.AGY_CHROME_CONFIG,
    path.resolve(__dirname, "..", "config.json"),
    path.join(os.homedir(), ".agy-chrome-bridge", "config.json"),
  ].filter(Boolean);

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }
  }
  return {};
}

const config = loadConfig();
const PORT = Number(process.env.AGY_CHROME_PORT || config.port || 18765);
const HOST = process.env.AGY_CHROME_HOST || config.host || "127.0.0.1";
const TOKEN = process.env.AGY_CHROME_TOKEN || config.token || "";

if (!TOKEN) {
  process.stderr.write(
    "[agy-chrome] Missing auth token. Run `node bin/cli.mjs install` to generate your local config.\n"
  );
  process.exit(1);
}

const TOOLS = [
  {
    name: "chrome_tabs",
    description:
      "List, select, open, close, or detach tabs in the user's real Chrome browser (with existing sessions/cookies).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "select", "open", "close", "detach"],
          description: "Operation (default: list).",
        },
        tabId: { type: "number", description: "Target tab ID (for select/close/detach)." },
        url: { type: "string", description: "URL to open (for open)." },
        profile: {
          type: "string",
          description: "Optional Chrome profile name or ID (when multiple Chrome profiles are connected).",
        },
      },
    },
  },
  {
    name: "chrome_navigate",
    description: "Navigate a Chrome tab to a URL, or go back/forward/reload. Returns 1-line status.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Destination URL (implies action=goto)." },
        action: { type: "string", enum: ["goto", "back", "forward", "reload"] },
        tabId: { type: "number", description: "Optional tab ID (defaults to active/controlled tab)." },
      },
    },
  },
  {
    name: "chrome_read",
    description:
      "Token-efficient page reader. Default mode='interactive' returns visible clickable/editable elements with short refs (r1, r2...) for chrome_act.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["interactive", "text", "focused"],
          description: "interactive (default, compact refs), text (readable page text), focused (active element).",
        },
        query: { type: "string", description: "Optional case-insensitive filter to find specific elements." },
        selector: { type: "string", description: "Optional CSS selector to scope reading." },
        viewportOnly: { type: "boolean", description: "Only visible viewport elements (default: true)." },
        maxChars: { type: "number", description: "Output budget in chars (default: 6000)." },
        tabId: { type: "number", description: "Optional tab ID." },
      },
    },
  },
  {
    name: "chrome_act",
    description:
      "Perform real browser input via CDP with visual cursor animation. Returns 1-line confirmation without dumping the page.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "double_click", "right_click", "hover", "type", "press", "scroll", "select", "wait"],
        },
        ref: { type: "string", description: "Element ref from chrome_read (e.g. 'r12')." },
        x: { type: "number", description: "Viewport X coordinate (alternative to ref)." },
        y: { type: "number", description: "Viewport Y coordinate (alternative to ref)." },
        text: { type: "string", description: "Text to type, or option value/label for select." },
        key: { type: "string", description: "Key or combo for press (e.g. Enter, Tab, Escape, Control+a)." },
        clear: { type: "boolean", description: "For type: select all and clear field first." },
        deltaY: { type: "number", description: "For scroll: vertical pixels (default 500, negative=up)." },
        ms: { type: "number", description: "For wait: milliseconds (default 500, max 10000)." },
        tabId: { type: "number", description: "Optional tab ID." },
      },
      required: ["action"],
    },
  },
  {
    name: "chrome_eval",
    description: "Evaluate a JS expression in the active tab to extract specific data cheaply.",
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "JS expression (supports await)." },
        maxChars: { type: "number", description: "Max response chars (default: 4000)." },
        tabId: { type: "number", description: "Optional tab ID." },
      },
      required: ["expression"],
    },
  },
  {
    name: "chrome_screenshot",
    description:
      "Capture a compressed JPEG screenshot (auto-scaled) only when visual inspection is needed. With savePath, writes the file (overwriting it) and returns 1 line of text instead of the image.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Optional ref to crop around a specific element." },
        fullPage: { type: "boolean", description: "Capture full scrollable page (default: false)." },
        maxWidth: { type: "number", description: "Max image width in px (default: 1024; 1920 with savePath)." },
        quality: { type: "number", description: "JPEG quality 1-100 (default: 65; 92 with savePath)." },
        savePath: { type: "string", description: "Absolute .jpg path to save to. Creates folders and overwrites." },
        tabId: { type: "number", description: "Optional tab ID." },
      },
    },
  },
  {
    name: "chrome_logs",
    description: "Read recent console errors and failed network requests from the controlled tab.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["all", "console", "network"] },
        clear: { type: "boolean", description: "Clear buffer after reading." },
        tabId: { type: "number", description: "Optional tab ID." },
      },
    },
  },
];

const bridge = new ChromeBridge({
  host: HOST,
  port: PORT,
  token: TOKEN,
  allowTestOrigin: process.env.AGY_CHROME_ALLOW_TEST_ORIGIN === "1",
});

function writeRpc(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\n");
  } catch (err) {
    process.stderr.write(`[agy-chrome] stdout write error: ${err?.message || err}\n`);
  }
}

function sendResult(id, result) {
  writeRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

function checkArgs(name, args) {
  const schema = TOOLS.find((t) => t.name === name)?.inputSchema;
  if (!schema) return;
  const valid = Object.keys(schema.properties);
  const unknown = Object.keys(args).filter((k) => !valid.includes(k));
  const missing = (schema.required || []).filter((k) => args[k] === undefined || args[k] === "");
  if (!unknown.length && !missing.length) return;
  const problems = [];
  if (unknown.length) problems.push(`unknown parameter: ${unknown.join(", ")}`);
  if (missing.length) problems.push(`missing parameter: ${missing.join(", ")}`);
  throw new Error(`${name}: ${problems.join("; ")}. Valid parameters: ${valid.join(", ")}`);
}

async function handleToolCall(name, args = {}) {
  checkArgs(name, args);
  switch (name) {
    case "chrome_tabs": {
      const res = await bridge.request("tabs", args, 15000);
      return { content: [{ type: "text", text: res.text || JSON.stringify(res) }] };
    }
    case "chrome_navigate": {
      const res = await bridge.request("navigate", args, 30000);
      return { content: [{ type: "text", text: res.text || JSON.stringify(res) }] };
    }
    case "chrome_read": {
      const res = await bridge.request("read", args, 15000);
      return { content: [{ type: "text", text: res.text || "" }] };
    }
    case "chrome_act": {
      const timeout = args.action === "wait" ? Math.min(Number(args.ms || 500), 10000) + 10000 : 25000;
      const res = await bridge.request("act", args, timeout);
      return { content: [{ type: "text", text: res.text || "OK" }] };
    }
    case "chrome_eval": {
      const res = await bridge.request("eval", args, 20000);
      return { content: [{ type: "text", text: res.text ?? "undefined" }] };
    }
    case "chrome_screenshot": {
      const { savePath, ...shotArgs } = args;
      if (savePath !== undefined && !(path.isAbsolute(String(savePath)) && /\.jpe?g$/i.test(savePath))) {
        throw new Error("savePath must be an absolute path ending in .jpg");
      }
      // Saved files are for documents, not for the model: size costs no tokens.
      if (savePath !== undefined) {
        shotArgs.maxWidth ??= 1920;
        shotArgs.quality ??= 92;
      }
      const res = await bridge.request("screenshot", shotArgs, 25000);
      if (savePath !== undefined) {
        if (!res.data) throw new Error("No image received; nothing was saved.");
        const bytes = Buffer.from(res.data, "base64");
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        fs.writeFileSync(savePath, bytes);
        return { content: [{ type: "text", text: `Saved ${savePath} (${Math.round(bytes.length / 1024)} KB)` }] };
      }
      const content = [];
      if (res.text) content.push({ type: "text", text: res.text });
      if (res.data) {
        content.push({
          type: "image",
          data: res.data,
          mimeType: res.mimeType || "image/jpeg",
        });
      }
      return { content };
    }
    case "chrome_logs": {
      const res = await bridge.request("logs", args, 10000);
      return { content: [{ type: "text", text: res.text || "No errors recorded." }] };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agy-chrome", version: "1.0.0" },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, result);
      } catch (err) {
        sendResult(id, {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err.message || "Internal error");
  }
}

async function main() {
  const info = await bridge.start();
  process.stderr.write(`[agy-chrome] bridge started in ${info.mode} mode on ${HOST}:${PORT}\n`);

  let inputBuf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    inputBuf += chunk;
    let newlineIdx;
    while ((newlineIdx = inputBuf.indexOf("\n")) !== -1) {
      const line = inputBuf.slice(0, newlineIdx).trim();
      inputBuf = inputBuf.slice(newlineIdx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        handleRpcMessage(msg).catch((err) => {
          process.stderr.write(`[agy-chrome] rpc error: ${err?.stack || err?.message || err}\n`);
        });
      } catch (err) {
        process.stderr.write(`[agy-chrome] invalid JSON: ${err.message}\n`);
      }
    }
  });

  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };

  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[agy-chrome] unhandledRejection: ${reason?.stack || reason}\n`);
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[agy-chrome] uncaughtException: ${err?.stack || err?.message || err}\n`);
});

main().catch((err) => {
  process.stderr.write(`[agy-chrome] fatal: ${err.stack || err.message}\n`);
  process.exit(1);
});
