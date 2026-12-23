import assert from "node:assert/strict";
import net from "node:net";
import { ChromeBridge } from "../server/bridge.mjs";

const PORT = 18899;
const TOKEN = "test-resilience-token-456";

async function testResilience() {
  const leader = new ChromeBridge({ host: "127.0.0.1", port: PORT, token: TOKEN, allowTestOrigin: true });
  const info = await leader.start();
  assert.equal(info.mode, "leader", "First bridge must start as leader");

  // 1. Cold-start grace wait: request arrives before extension finishes connecting
  const reqPromise = leader.request("tabs", { action: "list" }, 5000);
  await new Promise((r) => setTimeout(r, 400));

  const extWs = new WebSocket(
    `ws://127.0.0.1:${PORT}/?role=extension&token=${TOKEN}&profileId=p_res1&profileName=ResProfile`
  );
  extWs.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && msg.method === "tabs") {
      extWs.send(
        JSON.stringify({
          id: msg.id,
          result: { tabs: [{ id: 101, active: true, url: "https://example.com" }], text: "Tabs (1):\n101 | Example" },
        })
      );
    }
  });

  const tabsRes = await reqPromise;
  assert.match(tabsRes.text, /ResProfile \(p_res1\)/, "Cold-start request should wait for extension reconnect");

  // 2. Malformed HTTP client + abrupt socket destroy must not crash leader
  const rawBad = net.createConnection({ host: "127.0.0.1", port: PORT });
  rawBad.on("error", () => {});
  await new Promise((r) => rawBad.once("connect", r));
  rawBad.write("GARBAGE NOT HTTP\r\n\r\n");
  rawBad.destroy(new Error("Simulated ECONNRESET"));
  await new Promise((r) => setTimeout(r, 100));

  // 3. Direct ECONNRESET on live extension WsSocket must not throw unhandled 'error'
  const extInfo = leader.extensions.get("p_res1");
  assert.ok(extInfo, "Extension should be registered");
  extInfo.ws.socket.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(leader.extensions.has("p_res1"), false, "Errored extension socket must be cleaned up");
  assert.equal(extInfo.ws.socket.destroyed, true, "Errored raw socket must be destroyed");

  // 4. Reconnect extension & test follower + peer EPIPE survival
  const extWs2 = new WebSocket(
    `ws://127.0.0.1:${PORT}/?role=extension&token=${TOKEN}&profileId=p_res1&profileName=ResProfile`
  );
  await new Promise((r) => extWs2.addEventListener("open", r, { once: true }));
  extWs2.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && msg.method === "eval") {
      extWs2.send(JSON.stringify({ id: msg.id, result: { text: "42" } }));
    } else if (msg.id && msg.method === "tabs") {
      extWs2.send(JSON.stringify({ id: msg.id, result: { tabs: [{ id: 101 }], text: "Tabs (1):\n101" } }));
    }
  });

  const follower = new ChromeBridge({ host: "127.0.0.1", port: PORT, token: TOKEN, allowTestOrigin: true });
  const fInfo = await follower.start();
  assert.equal(fInfo.mode, "follower", "Second bridge must start as follower");

  const evalRes = await follower.request("eval", { expression: "21*2", tabId: 101 }, 5000);
  assert.equal(evalRes.text, "42");

  // Trigger EPIPE on peer socket inside leader
  for (const peerWs of leader.peerSockets.values()) {
    peerWs.socket.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  }
  await new Promise((r) => setTimeout(r, 100));

  // Leader must still serve requests cleanly
  const evalRes2 = await leader.request("eval", { expression: "21*2", tabId: 101 }, 5000);
  assert.equal(evalRes2.text, "42");

  // 5. Clean, non-hanging shutdown
  extWs2.close();
  await follower.close();
  const t0 = Date.now();
  await leader.close();
  assert.ok(Date.now() - t0 < 1500, "Leader close() must not hang");

  console.log("ALL RESILIENCE TESTS PASSED (cold-start, ECONNRESET, EPIPE, malformed HTTP, fast close).");
}

await testResilience();
