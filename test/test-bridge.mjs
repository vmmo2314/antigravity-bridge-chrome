import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverScript = path.resolve(repoRoot, "server", "mcp-server.mjs");
const cliScript = path.resolve(repoRoot, "bin", "cli.mjs");

const TEST_PORT = 18798;
const TEST_TOKEN = "test-secret-token-public-pkg-1234";

function spawnMcp() {
  const proc = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      AGY_CHROME_PORT: String(TEST_PORT),
      AGY_CHROME_TOKEN: TEST_TOKEN,
      AGY_CHROME_ALLOW_TEST_ORIGIN: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  const waiters = new Map();
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  function rpc(id, method, params = {}) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 8000);
      waiters.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  return { proc, rpc };
}

async function testBridgeAndMcp() {
  const leader = spawnMcp();
  await new Promise((r) => setTimeout(r, 350));

  try {
    const initRes = await leader.rpc(1, "initialize", { protocolVersion: "2025-03-26" });
    assert.equal(initRes.result.serverInfo.name, "agy-chrome");

    const listRes = await leader.rpc(2, "tools/list");
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      ["chrome_tabs", "chrome_navigate", "chrome_read", "chrome_act", "chrome_eval", "chrome_screenshot", "chrome_logs"]
    );

    // Bad token must be rejected
    await new Promise((resolve) => {
      const badWs = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/?role=extension&token=wrong`);
      badWs.addEventListener("error", () => resolve());
      badWs.addEventListener("close", () => resolve());
      badWs.addEventListener("open", () => {
        badWs.close();
        throw new Error("Bad token should have been rejected!");
      });
    });

    // Connect two named Chrome profiles simultaneously
    const extPersonal = new WebSocket(
      `ws://127.0.0.1:${TEST_PORT}/?role=extension&token=${TEST_TOKEN}&profileId=p_1111&profileName=Personal`
    );
    const extWork = new WebSocket(
      `ws://127.0.0.1:${TEST_PORT}/?role=extension&token=${TEST_TOKEN}&profileId=p_2222&profileName=Trabajo`
    );
    await Promise.all([
      new Promise((res, rej) => { extPersonal.addEventListener("open", res); extPersonal.addEventListener("error", rej); }),
      new Promise((res, rej) => { extWork.addEventListener("open", res); extWork.addEventListener("error", rej); }),
    ]);

    const bigBase64 = "B".repeat(150_000);
    let lastShot;
    extPersonal.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") return;
      if (msg.method === "tabs") {
        extPersonal.send(JSON.stringify({ id: msg.id, result: { tabs: [{ id: 101 }], text: "Tabs (1):\n101 | Gmail" } }));
      } else if (msg.method === "screenshot") {
        lastShot = msg.params;
        extPersonal.send(JSON.stringify({ id: msg.id, result: { text: "Shot", data: bigBase64, mimeType: "image/jpeg" } }));
      }
    });
    extWork.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "hello") return;
      if (msg.method === "tabs" && (!msg.params.action || msg.params.action === "list")) {
        extWork.send(JSON.stringify({ id: msg.id, result: { tabs: [{ id: 202 }], text: "Tabs (1):\n202 | Work App" } }));
      } else if (msg.method === "tabs" && msg.params.action === "open") {
        extWork.send(JSON.stringify({ id: msg.id, result: { tabId: 203, text: "Opened tab 203 in Trabajo" } }));
      } else if (msg.method === "read") {
        extWork.send(JSON.stringify({ id: msg.id, result: { text: "WORK_PAGE_202" } }));
      }
    });

    const tabsRes = await leader.rpc(3, "tools/call", { name: "chrome_tabs", arguments: { action: "list" } });
    const txt = tabsRes.result.content[0].text;
    assert.ok(txt.includes("Personal (p_1111)"), "Should show friendly profile name Personal");
    assert.ok(txt.includes("Trabajo (p_2222)"), "Should show friendly profile name Trabajo");

    // Match profile by friendly name on open
    const openWork = await leader.rpc(4, "tools/call", {
      name: "chrome_tabs",
      arguments: { action: "open", url: "https://example.org", profile: "Trabajo" },
    });
    assert.ok(openWork.result.content[0].text.includes("Opened tab 203"));

    // Route read by tabId to Trabajo
    const readWork = await leader.rpc(5, "tools/call", { name: "chrome_read", arguments: { tabId: 202 } });
    assert.equal(readWork.result.content[0].text, "WORK_PAGE_202");

    // Verify 150KB screenshot framing
    const shotRes = await leader.rpc(6, "tools/call", { name: "chrome_screenshot", arguments: { tabId: 101 } });
    assert.equal(shotRes.result.content[1].data.length, 150_000);
    assert.equal(lastShot.maxWidth, undefined);

    // savePath overwrites the file and returns text only
    const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-chrome-shot-"));
    try {
      const savePath = path.join(shotDir, "img", "paso-01.jpg");
      fs.mkdirSync(path.dirname(savePath));
      fs.writeFileSync(savePath, "old");
      const saved = await leader.rpc(7, "tools/call", { name: "chrome_screenshot", arguments: { tabId: 101, savePath } });
      assert.equal(saved.result.content.length, 1);
      assert.deepEqual([lastShot.maxWidth, lastShot.quality], [1920, 92]);
      assert.ok(saved.result.content[0].text.startsWith("Saved "));
      assert.deepEqual(fs.readFileSync(savePath), Buffer.from(bigBase64, "base64"));
      const badPath = await leader.rpc(8, "tools/call", { name: "chrome_screenshot", arguments: { tabId: 101, savePath: "x.jpg" } });
      assert.ok(badPath.result.isError);
    } finally {
      fs.rmSync(shotDir, { recursive: true, force: true });
    }

    // Wrong parameter names fail with a clear message
    const badArg = await leader.rpc(9, "tools/call", { name: "chrome_eval", arguments: { script: "document.title" } });
    assert.ok(badArg.result.isError);
    assert.match(badArg.result.content[0].text, /unknown parameter: script; missing parameter: expression/);

    // Follower MCP session
    const follower = spawnMcp();
    await new Promise((r) => setTimeout(r, 350));
    try {
      const fRead = await follower.rpc(10, "tools/call", { name: "chrome_read", arguments: { tabId: 202 } });
      assert.equal(fRead.result.content[0].text, "WORK_PAGE_202");
    } finally {
      follower.proc.kill();
    }

    extPersonal.close();
    extWork.close();
  } finally {
    leader.proc.kill();
  }
}

function testCliInstallerInSandboxHome() {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-chrome-cli-test-"));
  const agyCfgDir = path.join(fakeHome, ".gemini", "config");
  fs.mkdirSync(agyCfgDir, { recursive: true });
  const existingCfg = {
    plugins: { other: { enabled: true } },
    userSettings: {
      themeMode: "THEME_MODE_DARK",
      globalPermissionGrants: { allow: ["execute_url(localhost)"] },
    },
  };
  fs.writeFileSync(path.join(agyCfgDir, "config.json"), JSON.stringify(existingCfg, null, 2));

  try {
    const env = { ...process.env, AGY_TEST_HOME: fakeHome };
    execFileSync(process.execPath, [cliScript, "install", "--yes", "--permissions=safe"], { env, stdio: "pipe" });

    // Verify runtime config & synced extension token
    const runtimeCfg = JSON.parse(fs.readFileSync(path.join(fakeHome, ".agy-chrome-bridge", "config.json"), "utf8"));
    const extCfg = fs.readFileSync(path.join(fakeHome, ".agy-chrome-bridge", "extension", "config.js"), "utf8");
    assert.equal(runtimeCfg.token.length, 48);
    assert.ok(extCfg.includes(runtimeCfg.token), "Extension config.js must contain generated token");

    // Verify plugin installed (plugin.json + mcp_config.json + SKILL.md)
    const pluginDir = path.join(agyCfgDir, "plugins", "agy-chrome");
    assert.ok(fs.existsSync(path.join(pluginDir, "plugin.json")));
    assert.ok(fs.existsSync(path.join(pluginDir, "mcp_config.json")));
    assert.ok(fs.existsSync(path.join(pluginDir, "skills", "agy-chrome", "SKILL.md")));

    // Verify config.json preserved existing settings and added safe permissions
    const updatedCfg = JSON.parse(fs.readFileSync(path.join(agyCfgDir, "config.json"), "utf8"));
    assert.equal(updatedCfg.plugins.other.enabled, true);
    assert.ok(updatedCfg.userSettings.globalPermissionGrants.allow.includes("execute_url(localhost)"));
    for (const server of ["agy-chrome_agy-chrome", "agy-chrome"]) {
      assert.ok(updatedCfg.userSettings.globalPermissionGrants.allow.includes(`mcp(${server}/*)`));
      assert.ok(updatedCfg.userSettings.globalPermissionGrants.ask.includes(`mcp(${server}/chrome_eval)`));
    }

    // Verify doctor & uninstall
    const doctorOut = execFileSync(process.execPath, [cliScript, "doctor"], { env, encoding: "utf8" });
    assert.ok(doctorOut.includes("Token sincronizado"));
    assert.ok(doctorOut.includes("Plugin de Antigravity"));

    execFileSync(process.execPath, [cliScript, "uninstall"], { env, stdio: "pipe" });
    assert.ok(!fs.existsSync(pluginDir));
    const cleanedCfg = JSON.parse(fs.readFileSync(path.join(agyCfgDir, "config.json"), "utf8"));
    assert.ok(!JSON.stringify(cleanedCfg.userSettings.globalPermissionGrants).includes("mcp(agy-chrome"));
    assert.ok(cleanedCfg.userSettings.globalPermissionGrants.allow.includes("execute_url(localhost)"));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

async function testWebWizardApi() {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-chrome-web-test-"));
  const prevTestHome = process.env.AGY_TEST_HOME;
  process.env.AGY_TEST_HOME = fakeHome;

  const { startWebWizard } = await import("../bin/setup-ui.mjs");
  const wizard = await startWebWizard({ openBrowser: false });
  const base = `http://127.0.0.1:${wizard.port}`;

  try {
    // 1. Unauthorized GET / and POST /api/install must be rejected
    const badPage = await fetch(`${base}/`);
    assert.equal(badPage.status, 403);
    const badApi = await fetch(`${base}/api/install`, { method: "POST" });
    assert.equal(badApi.status, 403);

    // 2. Authorized GET / serves wizard HTML
    const okPage = await fetch(wizard.url);
    assert.equal(okPage.status, 200);
    const html = await okPage.text();
    assert.ok(html.includes("Antigravity Bridge"));

    // 3. Authorized POST /api/install + GET /api/status + rotate + uninstall
    const headers = { "Content-Type": "application/json", "X-Agy-Session": wizard.sessionToken };
    const instRes = await fetch(`${base}/api/install`, {
      method: "POST",
      headers,
      body: JSON.stringify({ permissions: "all", port: 18797 }),
    });
    assert.equal(instRes.status, 200);
    const instData = await instRes.json();
    assert.equal(instData.port, 18797);

    const statusRes = await fetch(`${base}/api/status`, { headers });
    const status = await statusRes.json();
    assert.equal(status.installed, true);
    assert.equal(status.pluginInstalled, true);
    assert.equal(status.permissionMode, "all");

    // Switching to manual must revoke the rules granted by the previous install
    const askRes = await fetch(`${base}/api/install`, {
      method: "POST",
      headers,
      body: JSON.stringify({ permissions: "ask", port: 18797 }),
    });
    assert.equal(askRes.status, 200);
    const askStatus = await (await fetch(`${base}/api/status`, { headers })).json();
    assert.equal(askStatus.permissionMode, "ask");
    const askCfg = fs.readFileSync(path.join(fakeHome, ".gemini", "config", "config.json"), "utf8");
    assert.ok(!askCfg.includes("mcp(agy-chrome"));

    const rotRes = await fetch(`${base}/api/rotate-token`, { method: "POST", headers });
    assert.equal(rotRes.status, 200);

    const uninstRes = await fetch(`${base}/api/uninstall`, { method: "POST", headers });
    assert.equal(uninstRes.status, 200);

    const shutRes = await fetch(`${base}/api/shutdown`, { method: "POST", headers });
    assert.equal(shutRes.status, 200);
    await wizard.done;
  } finally {
    await wizard.close();
    if (prevTestHome === undefined) delete process.env.AGY_TEST_HOME;
    else process.env.AGY_TEST_HOME = prevTestHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

await testBridgeAndMcp();
testCliInstallerInSandboxHome();
await testWebWizardApi();
console.log("ALL PUBLIC PACKAGE TESTS PASSED: MCP, multi-profile friendly names, 150KB framing, leader/follower, CLI TUI, and Web Setup Wizard API.");
