/** Edge ↔ GPU over an in-process relay: call teardown, relay loss, and hostile input. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { connect, type AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.ts";
import { createEdgeBridge } from "../src/edge/bridge.ts";
import { startGpuRuntime } from "../src/gpu/runtime.ts";
import { TelnyxClient } from "../src/telnyx/client.ts";
import { baseEnv, ed25519Pair } from "./helpers.ts";
import { startLocalRelay } from "./local-relay.ts";

const DID = "+15550001111";
const slow = { timeout: 15_000, interval: 25 };

async function setup(t: TestContext) {
  // The relay client traces every subscription to console.debug.
  t.mock.method(console, "debug", () => {});
  t.mock.method(console, "error", () => {});
  const { pub, sign } = await ed25519Pair();
  const relay = await startLocalRelay();
  const cfg = () => loadConfig(baseEnv({
    TELNYX_PUBLIC_KEY: pub,
    ALLOWED_NUMBERS: DID,
    NUMBER_FRAMEWORKS: `${DID}=mastra`,
    E2EE_ROOT_SECRET: "relay-test-root-secret-not-for-production",
    MOQ_RELAY_URL: relay.url,
    GPU_ID: "gaming-001",
    HOST: "127.0.0.1",
    PORT: "0",
  }));
  const actions: { callId: string; action: string; url?: string }[] = [];
  const telnyx = new TelnyxClient("KEY", "https://telnyx.test/v2", (async (url: string, init?: RequestInit) => {
    const [, callId, action] = /calls\/([^/]+)\/actions\/(\w+)$/.exec(String(url))!;
    actions.push({ callId: decodeURIComponent(callId!), action: action!, url: JSON.parse(String(init?.body)).stream_url });
    return Response.json({ data: {} });
  }) as typeof fetch);
  const log = () => {};
  const gpu = await startGpuRuntime(cfg(), { echo: true, log });
  const edge = await createEdgeBridge(cfg(), { telnyx, log });
  const server = await edge.listen();
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    await edge.close();
    await gpu.stop();
    await relay.close();
  });
  const webhook = async (type: string, callId: string, eventId: string = crypto.randomUUID()) => {
    const raw = JSON.stringify({ data: { id: eventId, event_type: type, payload: { call_control_id: callId, direction: "incoming", from: "+12125550100", to: DID } } });
    const ts = String(Math.floor(Date.now() / 1000));
    return edge.handleWebhook(raw, { "telnyx-signature-ed25519": await sign(ts, raw), "telnyx-timestamp": ts });
  };
  /** Answer a call, attach the media socket and wait for the GPU to echo audio. */
  const talk = async (callId: string) => {
    await webhook("call.initiated", callId);
    const answered = actions.find((a) => a.callId === callId && a.action === "answer");
    assert.ok(answered?.url);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/telnyx/media${new URL(answered.url).search}`);
    let echoed = 0;
    ws.on("error", () => {});
    ws.on("message", () => echoed++);
    const media = JSON.stringify({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0x55).toString("base64") } });
    const pump = setInterval(() => { if (ws.readyState === ws.OPEN) ws.send(media); }, 20);
    t.after(() => { clearInterval(pump); ws.terminate(); });
    await t.waitFor(() => assert.ok(echoed > 0, "no audio from the GPU"), slow);
    return ws;
  };
  const did = (callId: string, action: string) => actions.filter((a) => a.callId === callId && a.action === action).length;
  await t.waitFor(() => assert.equal(edge.pick("mastra").gpuId, "gaming-001"), slow);
  return { relay, gpu, edge, port, webhook, talk, did };
}

test("the edge hangs up the phone call when the GPU ends the session", async (t) => {
  const { gpu, talk, did } = await setup(t);
  await talk("gpu-ends");
  assert.equal(did("gpu-ends", "hangup"), 0);
  await gpu.stop();
  await t.waitFor(() => assert.equal(did("gpu-ends", "hangup"), 1), slow);
});

test("a carrier hangup ends the session without a redundant hangup command", async (t) => {
  const { webhook, talk, did } = await setup(t);
  const ws = await talk("caller-ends");
  const closed = new Promise((resolve) => ws.once("close", resolve));
  await webhook("call.hangup", "caller-ends");
  await closed;
  assert.equal(did("caller-ends", "hangup"), 0);
});

test("the edge and GPU take calls again after the relay connection drops", async (t) => {
  const { relay, edge, talk } = await setup(t);
  await talk("before-drop");
  const droppedAt = Date.now();
  relay.drop();
  await t.waitFor(() => {
    const pick = edge.pick("mastra");
    assert.ok(pick.gpuId && pick.health.ts > droppedAt + 100, "no heartbeat since the drop");
  }, slow);
  await talk("after-drop");
});

test("redelivered call.initiated webhooks answer the call once", async (t) => {
  const { webhook, did } = await setup(t);
  const eventId = crypto.randomUUID();
  await Promise.all([
    webhook("call.initiated", "retried", eventId),
    webhook("call.initiated", "retried", eventId),
    webhook("call.initiated", "retried"),
  ]);
  assert.equal(did("retried", "answer"), 1);
});

test("a call that ends while it is being set up is not answered", async (t) => {
  const { relay, webhook, did } = await setup(t);
  const idle = relay.connections;
  const setupDone = webhook("call.initiated", "gave-up");
  await t.waitFor(() => assert.ok(relay.connections > idle), { timeout: 5_000, interval: 1 });
  await webhook("call.hangup", "gave-up");
  await setupDone;
  assert.equal(did("gave-up", "answer"), 0);
});

test("malformed and aborted requests do not take the edge down", async (t) => {
  const { port } = await setup(t);
  const send = (text: string, abortAfterMs?: number) => new Promise<void>((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(text);
      if (abortAfterMs !== undefined) setTimeout(() => socket.destroy(), abortAfterMs);
    });
    socket.on("error", () => {});
    socket.on("data", () => socket.end());
    socket.on("close", () => resolve());
  });
  await send("GET // HTTP/1.1\r\nhost: x\r\n\r\n");
  await send("POST /telnyx/webhook HTTP/1.1\r\nhost: x\r\ncontent-length: 50\r\n\r\nabc", 50);
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(await res.text(), "ok");
});
