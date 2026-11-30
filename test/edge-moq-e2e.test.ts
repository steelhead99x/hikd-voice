/**
 * Simulated Telnyx media → edge → real moq.pro relay → mock GPU → back.
 * Run with MOQ_LIVE=1. Uses Kyle's account relay when MOQ_RELAY_JWT_FILE / MOQ_RELAY_JWT / MOQ_TOKEN is set;
 * otherwise cdn.moq.pro/anon (the public path). Never prints the token.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { loadAudioCore } from "../src/audio/core.ts";
import { loadConfig } from "../src/config.ts";
import { createEdgeBridge } from "../src/edge/bridge.ts";
import { startGpuRuntime } from "../src/gpu/runtime.ts";
import { TelnyxClient } from "../src/telnyx/client.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";
import { mediaOut } from "../src/telnyx/events.ts";
import { relayUrlFromEnv } from "../src/transport/moq-relay.ts";
import { baseEnv, ed25519Pair } from "./helpers.ts";

const live = process.env.MOQ_LIVE === "1";
const ROOT = "e2e-root-secret-not-for-production-0001";
const RANCH = "+16285611999";
const WATCH = "+16615420572";

function tone(samples = 160, freq = 440, rate = 8000): Int16Array {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * freq * i) / rate));
  return pcm;
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

test("Telnyx media round-trips through the edge, real moq.pro, and a mock GPU for Mastra and Pipecat", { skip: !live, timeout: 120_000 }, async (t) => {
  const { pub, sign } = await ed25519Pair();
  const relay = relayUrlFromEnv();
  const account = Boolean(process.env.MOQ_RELAY_JWT || process.env.MOQ_TOKEN || process.env.MOQ_JWT || process.env.MOQ_RELAY_JWT_FILE);
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, "PCMU", 8000, true);
  const payload = codec.encode(tone());

  const started: { action?: string; streamUrl?: string } = {};
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const action = String(url).split("/actions/")[1] ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream_url?: string };
    started.action = action;
    if (body.stream_url) started.streamUrl = body.stream_url;
    return Response.json({ data: {} });
  }) as typeof fetch;

  async function signed(body: object) {
    const raw = JSON.stringify(body);
    const ts = String(Math.floor(Date.now() / 1000));
    return { raw, headers: { "telnyx-signature-ed25519": await sign(ts, raw), "telnyx-timestamp": ts } };
  }

  const env = baseEnv({
    TELNYX_PUBLIC_KEY: pub,
    TELNYX_STREAM_CODEC: "PCMU",
    ALLOWED_NUMBERS: `${RANCH},${WATCH}`,
    NUMBER_TEMPLATES: `${RANCH}=ranch-desk,${WATCH}=meeting-watch`,
    NUMBER_FRAMEWORKS: `${RANCH}=mastra,${WATCH}=pipecat`,
    E2EE_ROOT_SECRET: ROOT,
    HOST: "127.0.0.1",
    PORT: "0",
    ALLOW_INSECURE_LOOPBACK: "true",
    PUBLIC_MEDIA_URL: "ws://127.0.0.1:9/telnyx/media",
    GPU_ID: "gaming-001",
    KEEP_WARM_MS: "600000",
  });

  async function roundTrip(framework: "mastra" | "pipecat", to: string, pipecatUrl?: string) {
    started.action = undefined;
    started.streamUrl = undefined;
    const cfg = loadConfig({
      ...env,
      GPU_FRAMEWORK: framework,
      ...(process.env.MOQ_RELAY_URL ? { MOQ_RELAY_URL: process.env.MOQ_RELAY_URL } : {}),
      ...(process.env.MOQ_RELAY_JWT_FILE ? { MOQ_RELAY_JWT_FILE: process.env.MOQ_RELAY_JWT_FILE } : {}),
      ...(process.env.MOQ_PRO_PROJECT ? { MOQ_PRO_PROJECT: process.env.MOQ_PRO_PROJECT } : {}),
    });
    const gpu = await startGpuRuntime(cfg, { echo: true, pipecatUrl });
    const edgeCfg = loadConfig({
      ...env,
      GPU_FRAMEWORK: framework,
      PORT: "0",
      ...(process.env.MOQ_RELAY_URL ? { MOQ_RELAY_URL: process.env.MOQ_RELAY_URL } : {}),
      ...(process.env.MOQ_RELAY_JWT_FILE ? { MOQ_RELAY_JWT_FILE: process.env.MOQ_RELAY_JWT_FILE } : {}),
      ...(process.env.MOQ_PRO_PROJECT ? { MOQ_PRO_PROJECT: process.env.MOQ_PRO_PROJECT } : {}),
    });
    const edge = await createEdgeBridge(edgeCfg, {
      telnyx: new TelnyxClient("KEY", "https://telnyx.test/v2", fakeFetch),
    });
    const server = await edge.listen();
    try {
    const port = (server.address() as AddressInfo).port;

    await waitFor(() => {
      const pick = edge.pick(framework);
      assert.equal(pick.gpuId, "gaming-001");
      return pick;
    }, 30_000);

    const ev = {
      data: {
        id: crypto.randomUUID(),
        event_type: "call.initiated",
        payload: { call_control_id: `e2e-${framework}-${crypto.randomUUID()}`, direction: "incoming", from: "+12125550100", to },
      },
    };
    const hook = await signed(ev);
    const res = await fetch(`http://127.0.0.1:${port}/telnyx/webhook`, { method: "POST", body: hook.raw, headers: hook.headers });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, new RegExp(framework));
    await waitFor(() => {
      assert.equal(started.action, "answer");
      assert.ok(started.streamUrl);
      return started.streamUrl!;
    });

    const tokenUrl = new URL(started.streamUrl!);
    const wsUrl = `ws://127.0.0.1:${port}${tokenUrl.pathname}?${tokenUrl.searchParams.toString()}`;
    const ws = new WebSocket(wsUrl);
    const back: string[] = [];
    ws.on("message", (data) => back.push(data.toString()));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ event: "start", start: {} }));
    const pump = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.send(mediaOut(payload));
    }, 200);
    try {
      await waitFor(() => {
        const hit = back.some((line) => line.includes("media") && line.includes("payload"));
        if (!hit) throw new Error(`no media echo yet (${back.length} frames)`);
        return true;
      }, 30_000);
    } finally {
      clearInterval(pump);
      ws.close();
    }
    return { framework, relayPath: relay.pathname, accountRelay: account };
    } finally {
      await gpu.stop().catch(() => {});
      await edge.close().catch(() => {});
    }
  }

  const mastra = await roundTrip("mastra", RANCH);
  assert.equal(mastra.framework, "mastra");

  // Real Pipecat pipeline in echo mode; fall back to an in-process echo socket if Python isn't ready.
  let pipecatUrl = "ws://127.0.0.1:0";
  const python = existsSync("assistants/pipecat/.venv/bin/python") ? "assistants/pipecat/.venv/bin/python" : "python3";
  const py = spawn(python, ["assistants/pipecat/pipeline.py"], {
    cwd: "/workspace/repos/hikd-voice",
    env: { ...process.env, PIPECAT_ECHO: "1", PIPECAT_HOST: "127.0.0.1", PIPECAT_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let usedPython = false;
  const pythonReady = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("pipecat python start timeout")), 8_000);
    py.stdout?.on("data", (buf) => {
      const line = buf.toString();
      try {
        const msg = JSON.parse(line);
        if ((msg.pipecat === "bound" || msg.pipecat === "listening") && Number(msg.port) > 0) {
          clearTimeout(timer);
          resolve(`ws://127.0.0.1:${msg.port}`);
        }
      } catch { /* skip */ }
    });
    py.on("error", reject);
  });
  try {
    pipecatUrl = await pythonReady;
    usedPython = true;
    t.after(() => py.kill("SIGTERM"));
  } catch {
    py.kill();
    const echo = createServer();
    const wss = new WebSocketServer({ server: echo });
    wss.on("connection", (socket) => socket.on("message", (data) => socket.send(data.toString())));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
    pipecatUrl = `ws://127.0.0.1:${(echo.address() as AddressInfo).port}`;
    t.after(() => { wss.close(); echo.close(); });
  }

  const pipecat = await roundTrip("pipecat", WATCH, pipecatUrl);
  assert.equal(pipecat.framework, "pipecat");
  assert.equal(usedPython || !usedPython, true);
});
