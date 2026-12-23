import { CONFIG } from "./config.js";

const ALARM_NAME = "agy-bridge-keepalive";
const MAX_LOGS_PER_TAB = 30;
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent || "");

let ws = null;
let connected = false;
let paused = false;
let profileId = null;
let profileName = "";
let controlledTabId = null;
let keepaliveTimer = null;
let reconnectTimer = null;
let stateReadyPromise = null;
let connecting = false;
let lastPongAt = 0;

const attachedTabs = new Set();
const logsByTab = new Map(); // tabId -> { console: [], network: [] }

function getTabLogs(tabId) {
  let entry = logsByTab.get(tabId);
  if (!entry) {
    entry = { console: [], network: [] };
    logsByTab.set(tabId, entry);
  }
  return entry;
}

function pushLog(arr, item) {
  arr.push(item);
  if (arr.length > MAX_LOGS_PER_TAB) {
    arr.splice(0, arr.length - MAX_LOGS_PER_TAB);
  }
}

function updateBadge() {
  if (paused) {
    chrome.action.setBadgeText({ text: "||" });
    chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else if (connected) {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#4f46e5" });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

function ensureStateLoaded() {
  if (!stateReadyPromise) {
    stateReadyPromise = loadState();
  }
  return stateReadyPromise;
}

async function loadState() {
  try {
    const data = await chrome.storage.local.get(["paused", "profileId", "profileName"]);
    paused = Boolean(data.paused);
    profileName = typeof data.profileName === "string" ? data.profileName.trim().slice(0, 40) : "";
    if (data.profileId) {
      profileId = data.profileId;
    } else {
      const bytes = new Uint8Array(4);
      crypto.getRandomValues(bytes);
      profileId = "p_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
      await chrome.storage.local.set({ profileId });
    }
  } catch {
    paused = false;
    if (!profileId) {
      const bytes = new Uint8Array(4);
      crypto.getRandomValues(bytes);
      profileId = "p_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
  }
  updateBadge();
}

function scheduleReconnect(delayMs = 2500) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delayMs);
}

async function connectWs() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  connecting = true;
  try {
    await ensureStateLoaded();
  } finally {
    connecting = false;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const params = new URLSearchParams({
    role: "extension",
    token: CONFIG.token,
    profileId,
  });
  if (profileName) params.set("profileName", profileName);

  const url = `ws://${CONFIG.host}:${CONFIG.port}/?${params.toString()}`;
  let sock;
  try {
    sock = new WebSocket(url);
  } catch {
    scheduleReconnect(3000);
    return;
  }
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock) return;
    connected = true;
    lastPongAt = Date.now();
    updateBadge();
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = setInterval(() => {
      if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastPongAt > 50000) {
        try {
          sock.close();
        } catch {
          // ignore
        }
        return;
      }
      try {
        sock.send(JSON.stringify({ type: "ping" }));
      } catch {
        // ignore
      }
    }, 20000);
  };

  sock.onmessage = async (ev) => {
    if (ws !== sock) return;
    lastPongAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!msg || msg.type === "hello" || msg.type === "pong") return;
    if (msg.type === "ping") {
      if (ws === sock && sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ type: "pong" }));
      }
      return;
    }

    const { id, method, params: cmdParams } = msg;
    if (!id || !method) return;

    try {
      if (paused && method !== "tabs") {
        throw new Error("Control is paused by the user in Antigravity Chrome Bridge popup.");
      }
      const result = await dispatchCommand(method, cmdParams || {});
      if (ws === sock && sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ id, result }));
      }
    } catch (err) {
      if (ws === sock && sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ id, error: err?.message || String(err) }));
      }
    }
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    connected = false;
    ws = null;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    updateBadge();
    scheduleReconnect(2500);
  };

  sock.onerror = () => {
    try {
      sock.close();
    } catch {
      // ignore
    }
  };
}

function isRestrictedUrl(url = "") {
  return (
    !url ||
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("https://chromewebstore.google.com") ||
    url.startsWith("https://chrome.google.com/webstore")
  );
}

async function resolveTab(requestedTabId) {
  if (typeof requestedTabId === "number") {
    const tab = await chrome.tabs.get(requestedTabId);
    controlledTabId = tab.id;
    return tab;
  }
  if (controlledTabId !== null) {
    try {
      const tab = await chrome.tabs.get(controlledTabId);
      if (tab) return tab;
    } catch {
      controlledTabId = null;
    }
  }
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tabs.length > 0) {
    controlledTabId = tabs[0].id;
    return tabs[0];
  }
  const all = await chrome.tabs.query({});
  if (all.length === 0) throw new Error("No open Chrome tabs found.");
  controlledTabId = all[0].id;
  return all[0];
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "AGY_PING" });
    return;
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
  }
}

async function sendToContent(tabId, payload) {
  await ensureContentScript(tabId);
  return await chrome.tabs.sendMessage(tabId, payload);
}

async function ensureDebugger(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (isRestrictedUrl(tab.url)) {
    throw new Error(
      `Cannot control restricted browser page (${tab.url || "empty"}). Navigate to a normal http(s) URL or select another tab.`
    );
  }
  if (!attachedTabs.has(tabId)) {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
      await chrome.debugger.sendCommand({ tabId }, "Network.enable");
    } catch {
      // non-fatal
    }
    // Wait for Chrome's top debugger banner animation (~70px shift) to settle before measuring coordinates
    await sleep(220);
  }
  try {
    await sendToContent(tabId, { type: "AGY_OVERLAY_SET", active: true });
  } catch {
    // non-fatal if page is mid-navigation
  }
}

async function detachDebugger(tabId) {
  if (attachedTabs.has(tabId)) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // already detached
    }
    attachedTabs.delete(tabId);
  }
  try {
    await chrome.tabs.sendMessage(tabId, { type: "AGY_OVERLAY_SET", active: false });
  } catch {
    // ignore
  }
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitForTabLoad(tabId, timeoutMs = 12000, expectedUrl = "") {
  return new Promise((resolve) => {
    let done = false;
    let sawLoading = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdate);
      clearTimeout(timer);
      clearTimeout(settleCheck);
      resolve();
    };
    const onUpdate = (updatedId, info) => {
      if (updatedId !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (info.status === "complete") {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    // For SPA / instant cached loads where no 'complete' transition fires
    const settleCheck = setTimeout(async () => {
      if (done || sawLoading) return;
      try {
        const cur = await chrome.tabs.get(tabId);
        if (cur.status === "complete" && (!expectedUrl || cur.url === expectedUrl || cur.url?.startsWith(expectedUrl))) {
          finish();
        }
      } catch {
        finish();
      }
    }, 1500);
    chrome.tabs.onUpdated.addListener(onUpdate);
  });
}

const SPECIAL_KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

async function dispatchKeyCombo(tabId, combo) {
  const parts = String(combo || "").split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error("Missing key parameter.");

  let modifiers = 0;
  let mainPart = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i].toLowerCase();
    if (mod === "alt") modifiers |= 1;
    else if (mod === "control" || mod === "ctrl") modifiers |= 2;
    else if (mod === "meta" || mod === "cmd" || mod === "command") modifiers |= 4;
    else if (mod === "shift") modifiers |= 8;
  }

  let def = SPECIAL_KEYS[mainPart];
  if (!def) {
    if (mainPart.length === 1) {
      const upper = mainPart.toUpperCase();
      const codeNum = upper.charCodeAt(0);
      def = {
        key: mainPart,
        code: /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(upper) ? `Digit${upper}` : "",
        keyCode: codeNum,
        text: modifiers & (2 | 4) ? undefined : mainPart,
      };
    } else {
      def = { key: mainPart, code: mainPart, keyCode: 0 };
    }
  }

  const downParams = {
    type: def.text && !(modifiers & (2 | 4)) ? "keyDown" : "rawKeyDown",
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
  };
  if (def.text && !(modifiers & (2 | 4))) {
    downParams.text = def.text;
    downParams.unmodifiedText = def.text;
  }

  await cdp(tabId, "Input.dispatchKeyEvent", downParams);
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
  });
}

async function handleTabs(params) {
  const action = params.action || "list";

  if (action === "list") {
    const tabs = await chrome.tabs.query({});
    const lines = tabs.map((t) => {
      const marks = [];
      if (t.id === controlledTabId) marks.push("controlled");
      if (attachedTabs.has(t.id)) marks.push("attached");
      if (t.active) marks.push("active");
      const tag = marks.length ? ` [${marks.join(",")}]` : "";
      const title = (t.title || "").replace(/\s+/g, " ").slice(0, 70);
      return `${t.id}${tag} | ${title} | ${t.url || ""}`;
    });
    return {
      tabs: tabs.map((t) => ({ id: t.id, active: t.active, url: t.url || "" })),
      text: `Tabs (${tabs.length}):\n${lines.join("\n")}`,
    };
  }

  if (action === "select") {
    if (typeof params.tabId !== "number") throw new Error("tabId is required for select.");
    const tab = await chrome.tabs.update(params.tabId, { active: true });
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    controlledTabId = tab.id;
    return { tabId: tab.id, text: `Selected tab ${tab.id} | ${tab.title || ""} | ${tab.url || ""}` };
  }

  if (action === "open") {
    const url = params.url || "about:blank";
    const tab = await chrome.tabs.create({ url, active: true });
    controlledTabId = tab.id;
    if (url !== "about:blank") {
      await waitForTabLoad(tab.id, 12000);
    }
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: fresh.id, text: `Opened tab ${fresh.id} | ${fresh.title || ""} | ${fresh.url || ""}` };
  }

  if (action === "close") {
    const tab = await resolveTab(params.tabId);
    await detachDebugger(tab.id);
    await chrome.tabs.remove(tab.id);
    if (controlledTabId === tab.id) controlledTabId = null;
    return { text: `Closed tab ${tab.id}` };
  }

  if (action === "detach") {
    if (typeof params.tabId === "number") {
      await detachDebugger(params.tabId);
      return { text: `Detached tab ${params.tabId}` };
    }
    for (const id of [...attachedTabs]) {
      await detachDebugger(id);
    }
    return { text: "Detached all controlled tabs." };
  }

  throw new Error(`Unknown tabs action: ${action}`);
}

async function handleNavigate(params) {
  const tab = await resolveTab(params.tabId);
  const action = params.action || (params.url ? "goto" : "reload");

  if (action === "goto") {
    if (!params.url) throw new Error("url is required for goto.");
    const loadPromise = waitForTabLoad(tab.id, 15000, params.url);
    await chrome.tabs.update(tab.id, { url: params.url });
    await loadPromise;
  } else if (action === "back") {
    const loadPromise = waitForTabLoad(tab.id, 10000);
    await chrome.tabs.goBack(tab.id);
    await loadPromise;
  } else if (action === "forward") {
    const loadPromise = waitForTabLoad(tab.id, 10000);
    await chrome.tabs.goForward(tab.id);
    await loadPromise;
  } else if (action === "reload") {
    const loadPromise = waitForTabLoad(tab.id, 15000);
    await chrome.tabs.reload(tab.id);
    await loadPromise;
  } else {
    throw new Error(`Unknown navigate action: ${action}`);
  }

  const fresh = await chrome.tabs.get(tab.id);
  if (attachedTabs.has(tab.id) && !isRestrictedUrl(fresh.url)) {
    try {
      await sendToContent(tab.id, { type: "AGY_OVERLAY_SET", active: true });
    } catch {
      // ignore
    }
  }
  return { tabId: fresh.id, text: `Navigated (${action}) tab ${fresh.id} | ${fresh.title || ""} | ${fresh.url || ""}` };
}

async function handleRead(params) {
  const tab = await resolveTab(params.tabId);
  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot read restricted page (${tab.url}).`);
  }
  const res = await sendToContent(tab.id, {
    type: "AGY_READ_PAGE",
    mode: params.mode || "interactive",
    query: params.query || "",
    selector: params.selector || "",
    viewportOnly: params.viewportOnly !== false,
    maxChars: Number(params.maxChars || 6000),
  });
  return { text: res.text || "" };
}

async function resolvePoint(tabId, params) {
  if (params.ref) {
    const target = await sendToContent(tabId, { type: "AGY_RESOLVE_REF", ref: params.ref });
    if (!target || !target.ok) {
      throw new Error(target?.error || `Ref '${params.ref}' not found. Run chrome_read to refresh refs.`);
    }
    return target;
  }
  if (typeof params.x === "number" && typeof params.y === "number") {
    return { ok: true, x: params.x, y: params.y, label: `(${Math.round(params.x)}, ${Math.round(params.y)})` };
  }
  return null;
}

async function moveCursorVisual(tabId, x, y, rect = null, ripple = false) {
  try {
    await sendToContent(tabId, { type: "AGY_CURSOR_MOVE", x, y, rect, ripple });
  } catch {
    // non-fatal
  }
}

async function setBadgePassthrough(tabId, passthrough) {
  try {
    await sendToContent(tabId, { type: "AGY_BADGE_PASSTHROUGH", passthrough });
  } catch {
    // non-fatal
  }
}

async function handleAct(params) {
  const action = params.action;
  if (action === "wait") {
    const ms = Math.min(Math.max(Number(params.ms || 500), 50), 10000);
    await sleep(ms);
    return { text: `Waited ${ms}ms` };
  }

  const tab = await resolveTab(params.tabId);
  await ensureDebugger(tab.id);

  if (action === "select") {
    if (!params.ref) throw new Error("ref is required for select.");
    const target = await resolvePoint(tab.id, params);
    await moveCursorVisual(tab.id, target.x, target.y, target.rect, true);
    await sleep(180);
    const res = await sendToContent(tab.id, {
      type: "AGY_SELECT_OPTION",
      ref: params.ref,
      text: params.text ?? "",
    });
    if (!res.ok) throw new Error(res.error || "Failed to select option.");
    return { text: `Selected "${res.selected}" on ${params.ref}` };
  }

  if (action === "scroll") {
    const deltaY = Number(params.deltaY ?? 500);
    let x = typeof params.x === "number" ? params.x : 500;
    let y = typeof params.y === "number" ? params.y : 350;
    if (params.ref) {
      const target = await resolvePoint(tab.id, params);
      x = target.x;
      y = target.y;
    }
    await moveCursorVisual(tab.id, x, y, null, false);
    await cdp(tab.id, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX: 0,
      deltaY,
    });
    await sleep(120);
    return { text: `Scrolled deltaY=${deltaY} at (${Math.round(x)}, ${Math.round(y)})` };
  }

  if (action === "press") {
    await dispatchKeyCombo(tab.id, params.key);
    return { text: `Pressed ${params.key}` };
  }

  if (action === "hover") {
    const target = await resolvePoint(tab.id, params);
    if (!target) throw new Error("Provide ref or x,y for hover.");
    await moveCursorVisual(tab.id, target.x, target.y, target.rect, false);
    await sleep(180);
    await setBadgePassthrough(tab.id, true);
    try {
      await cdp(tab.id, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: target.x,
        y: target.y,
      });
    } finally {
      await setBadgePassthrough(tab.id, false);
    }
    return { text: `Hovered ${params.ref || ""} ${target.label || ""}`.trim() };
  }

  if (action === "click" || action === "double_click" || action === "right_click") {
    const target = await resolvePoint(tab.id, params);
    if (!target) throw new Error(`Provide ref or x,y for ${action}.`);
    const button = action === "right_click" ? "right" : "left";
    const clicks = action === "double_click" ? 2 : 1;

    await moveCursorVisual(tab.id, target.x, target.y, target.rect, false);
    await sleep(220);

    await setBadgePassthrough(tab.id, true);
    try {
      await cdp(tab.id, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: target.x,
        y: target.y,
      });

      for (let i = 1; i <= clicks; i++) {
        await cdp(tab.id, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: target.x,
          y: target.y,
          button,
          clickCount: i,
        });
        await cdp(tab.id, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: target.x,
          y: target.y,
          button,
          clickCount: i,
        });
      }
    } finally {
      await setBadgePassthrough(tab.id, false);
    }

    await moveCursorVisual(tab.id, target.x, target.y, target.rect, true);
    const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
    return {
      text: `${action} ${params.ref || ""} ${target.label || ""} (${Math.round(target.x)},${Math.round(target.y)}) | URL: ${fresh.url || ""}`.replace(/\s+/g, " "),
    };
  }

  if (action === "type") {
    const text = String(params.text ?? "");
    const target = await resolvePoint(tab.id, params);
    if (target) {
      await moveCursorVisual(tab.id, target.x, target.y, target.rect, true);
      await sleep(200);
      await setBadgePassthrough(tab.id, true);
      try {
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y });
        await cdp(tab.id, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: target.x,
          y: target.y,
          button: "left",
          clickCount: 1,
        });
        await cdp(tab.id, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: target.x,
          y: target.y,
          button: "left",
          clickCount: 1,
        });
      } finally {
        await setBadgePassthrough(tab.id, false);
      }
      await sleep(60);
    }

    if (params.clear) {
      await dispatchKeyCombo(tab.id, IS_MAC ? "Meta+a" : "Control+a");
      await dispatchKeyCombo(tab.id, "Backspace");
    }

    if (text.length > 0) {
      await cdp(tab.id, "Input.insertText", { text });
    }
    return { text: `Typed ${text.length} chars${params.ref ? ` into ${params.ref}` : ""}` };
  }

  throw new Error(`Unknown act action: ${action}`);
}

async function handleEval(params) {
  const tab = await resolveTab(params.tabId);
  await ensureDebugger(tab.id);
  const maxChars = Number(params.maxChars || 4000);
  const expr = String(params.expression || "");
  const wrapped = `(async () => { return (${expr}); })()`;

  const res = await cdp(tab.id, "Runtime.evaluate", {
    expression: wrapped,
    awaitPromise: true,
    returnByValue: true,
  });

  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      "Evaluation error";
    throw new Error(desc);
  }

  const val = res.result?.value;
  let out =
    val === undefined
      ? "undefined"
      : typeof val === "string"
        ? val
        : JSON.stringify(val, null, 2);

  if (out.length > maxChars) {
    out = out.slice(0, maxChars) + `\n... (truncated, total ${out.length} chars)`;
  }
  return { text: out };
}

async function downscaleJpegBase64(base64, maxWidth, quality) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: "image/jpeg" });
  const bmp = await createImageBitmap(blob);
  try {
    if (bmp.width <= maxWidth) {
      return { data: base64, width: bmp.width, height: bmp.height };
    }
    const ratio = maxWidth / bmp.width;
    const outW = Math.round(bmp.width * ratio);
    const outH = Math.round(bmp.height * ratio);
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bmp, 0, 0, outW, outH);
    const outBlob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: Math.min(0.95, Math.max(0.2, quality / 100)),
    });
    const outBuf = new Uint8Array(await outBlob.arrayBuffer());
    let s = "";
    const chunk = 0x8000;
    for (let i = 0; i < outBuf.length; i += chunk) {
      s += String.fromCharCode(...outBuf.subarray(i, i + chunk));
    }
    return { data: btoa(s), width: outW, height: outH };
  } finally {
    bmp.close();
  }
}

async function handleScreenshot(params) {
  const tab = await resolveTab(params.tabId);
  await ensureDebugger(tab.id);

  const maxWidth = Math.min(Math.max(Number(params.maxWidth || 1024), 320), 1920);
  const quality = Math.min(Math.max(Number(params.quality || 65), 20), 95);
  const fullPage = Boolean(params.fullPage);

  let clipRect = null;
  if (params.ref) {
    const target = await resolvePoint(tab.id, params);
    if (target?.rect) clipRect = target.rect;
  }

  try {
    await sendToContent(tab.id, { type: "AGY_OVERLAY_HIDE_TEMP", hide: true });
    await sleep(35);
  } catch {
    // ignore
  }

  let captured = false;
  try {
    const captureParams = {
      format: "jpeg",
      quality,
      captureBeyondViewport: fullPage,
    };

    let fallbackW = maxWidth;
    let fallbackH = 0;

    if (clipRect || fullPage) {
      const metrics = await cdp(tab.id, "Page.getLayoutMetrics");
      const layoutVp = metrics.cssLayoutViewport || metrics.layoutViewport;
      const contentSize = metrics.cssContentSize || metrics.contentSize;

      if (clipRect) {
        const w = Math.max(20, clipRect.width);
        const h = Math.max(20, clipRect.height);
        captureParams.clip = {
          x: clipRect.x + (layoutVp.pageX || 0),
          y: clipRect.y + (layoutVp.pageY || 0),
          width: w,
          height: h,
          scale: 1,
        };
        fallbackW = Math.round(w);
        fallbackH = Math.round(h);
      } else {
        const w = contentSize.width;
        const h = Math.min(contentSize.height, 8000);
        captureParams.clip = { x: 0, y: 0, width: w, height: h, scale: 1 };
        fallbackW = Math.round(w);
        fallbackH = Math.round(h);
      }
    }

    const shot = await cdp(tab.id, "Page.captureScreenshot", captureParams);
    captured = true;

    let outData = shot.data;
    let outW = fallbackW;
    let outH = fallbackH;
    try {
      const resized = await downscaleJpegBase64(shot.data, maxWidth, quality);
      outData = resized.data;
      outW = resized.width;
      outH = resized.height;
    } catch {
      // fallback to raw CDP JPEG if OffscreenCanvas is unavailable
    }

    return {
      text: `Screenshot ${outW}x${outH} JPEG (q=${quality}) | tab ${tab.id} | ${tab.url || ""}`,
      data: outData,
      mimeType: "image/jpeg",
    };
  } finally {
    try {
      await sendToContent(tab.id, { type: "AGY_OVERLAY_HIDE_TEMP", hide: false });
      if (captured) {
        await sendToContent(tab.id, { type: "AGY_SCREENSHOT_FLASH" });
      }
    } catch {
      // ignore
    }
  }
}

async function handleLogs(params) {
  const tab = await resolveTab(params.tabId);
  const logs = getTabLogs(tab.id);
  const kind = params.kind || "all";
  const parts = [];

  if (kind === "all" || kind === "console") {
    if (logs.console.length) parts.push("Console errors:\n" + logs.console.join("\n"));
  }
  if (kind === "all" || kind === "network") {
    if (logs.network.length) parts.push("Failed network:\n" + logs.network.join("\n"));
  }
  if (params.clear) {
    if (kind === "all" || kind === "console") logs.console.length = 0;
    if (kind === "all" || kind === "network") logs.network.length = 0;
  }

  return { text: parts.length ? parts.join("\n\n") : `No ${kind} errors recorded on tab ${tab.id}.` };
}

async function dispatchCommand(method, params) {
  switch (method) {
    case "tabs":
      return handleTabs(params);
    case "navigate":
      return handleNavigate(params);
    case "read":
      return handleRead(params);
    case "act":
      return handleAct(params);
    case "eval":
      return handleEval(params);
    case "screenshot":
      return handleScreenshot(params);
    case "logs":
      return handleLogs(params);
    default:
      throw new Error(`Unknown command: ${method}`);
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (typeof tabId !== "number") return;
  const logs = getTabLogs(tabId);

  if (method === "Runtime.consoleAPICalled" && params.type === "error") {
    const text = (params.args || [])
      .map((a) => a.value ?? a.description ?? a.type)
      .join(" ")
      .slice(0, 300);
    pushLog(logs.console, `[console.error] ${text}`);
  } else if (method === "Runtime.exceptionThrown") {
    const desc =
      params.exceptionDetails?.exception?.description ||
      params.exceptionDetails?.text ||
      "Uncaught exception";
    pushLog(logs.console, `[exception] ${String(desc).slice(0, 300)}`);
  } else if (method === "Network.responseReceived" && params.response?.status >= 400) {
    pushLog(logs.network, `[${params.response.status}] ${params.response.url?.slice(0, 200) || ""}`);
  } else if (method === "Network.loadingFailed") {
    pushLog(logs.network, `[FAIL ${params.errorText || ""}] ${params.type || ""}`);
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") {
    attachedTabs.delete(source.tabId);
    chrome.tabs.sendMessage(source.tabId, { type: "AGY_OVERLAY_SET", active: false }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  logsByTab.delete(tabId);
  if (controlledTabId === tabId) controlledTabId = null;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "AGY_USER_STOP") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      detachDebugger(tabId).then(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "AGY_GET_STATUS") {
    ensureStateLoaded().then(() => {
      connectWs();
      sendResponse({
        connected,
        paused,
        profileId,
        profileName,
        controlledTabId,
        attachedTabs: [...attachedTabs],
        port: CONFIG.port,
      });
    });
    return true;
  }

  if (msg.type === "AGY_SET_PROFILE_NAME") {
    profileName = String(msg.profileName || "").trim().slice(0, 40);
    chrome.storage.local.set({ profileName }).then(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "profile_update", profileName }));
      }
      sendResponse({ ok: true, profileName });
    });
    return true;
  }

  if (msg.type === "AGY_SET_PAUSED") {
    paused = Boolean(msg.paused);
    chrome.storage.local.set({ paused });
    updateBadge();
    sendResponse({ ok: true, paused });
    return;
  }

  if (msg.type === "AGY_DETACH_ALL") {
    Promise.all([...attachedTabs].map((id) => detachDebugger(id))).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "AGY_RECONNECT") {
    const old = ws;
    ws = null;
    connected = false;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    try {
      old?.close();
    } catch {
      // ignore
    }
    connectWs();
    sendResponse({ ok: true });
    return;
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    connectWs();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectWs();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectWs();
});

chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
connectWs();
