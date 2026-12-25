import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { createVoiceService } from "../src/service.ts";
import { TelnyxClient } from "../src/telnyx/client.ts";
import { baseEnv, ed25519Pair } from "./helpers.ts";
import { loadConfig } from "../src/config.ts";

const DID = "+15550001111";

async function setup(extra: Record<string, string> = {}) {
  const { pub, sign } = await ed25519Pair();
  const cfg = loadConfig(baseEnv({
    TELNYX_PUBLIC_KEY: pub,
    ALLOWED_NUMBERS: DID,
    PORT: "0",
    HOST: "127.0.0.1",
    MEMORY_DB_URL: "file::memory:",
    ...extra,
  }));
  const actions: { action: string; body: Record<string, unknown> }[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    actions.push({ action: String(url).split("/actions/")[1] ?? String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ data: {} });
  }) as typeof fetch;
  const logs: string[] = [];
  const svc = createVoiceService(cfg, {
    telnyx: new TelnyxClient("KEY", "https://telnyx.test/v2", fakeFetch),
    fetch: async () => new Response(null, { status: 503 }),
    log: (_l, msg, f) => logs.push(`${msg} ${JSON.stringify(f ?? {})}`),
  });
  const signed = async (body: object) => {
    const raw = JSON.stringify(body);
    const ts = String(Math.floor(Date.now() / 1000));
    return { raw, headers: { "telnyx-signature-ed25519": await sign(ts, raw), "telnyx-timestamp": ts } };
  };
  return { svc, cfg, actions, logs, signed };
}

const initiated = (id: string, to = DID, from = "+12125550100", eventId = crypto.randomUUID()) => ({
  data: { id: eventId, event_type: "call.initiated", payload: { call_control_id: id, direction: "incoming", from, to } },
});
const tick = () => new Promise((r) => setTimeout(r, 30));

test("configured MoQ mirroring fails at startup until a publisher is wired", () => {
  const cfg = loadConfig(baseEnv({ MOQ_MIRROR_URL: "https://relay.example.test/" }));
  assert.throws(() => createVoiceService(cfg), /MOQ_MIRROR_URL requires an encrypted media adapter/);
});

test("signed call destinations select each built-in persona independently", async (t) => {
  const templates = ["job-assistant", "moq-pro", "night-operator", "meeting-watch"];
  const numbers = templates.map((_, index) => `+1202555010${index}`);
  const run = await setup({
    ALLOWED_NUMBERS: numbers.join(","),
    NUMBER_TEMPLATES: templates.map((name, index) => `${numbers[index]}=${name}`).join(","),
  });
  t.after(() => run.svc.close());
  const server = await run.svc.listen();
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/telnyx/webhook`;
  for (const [index, name] of templates.entries()) {
    const { raw, headers } = await run.signed(initiated(`persona-${index}`, numbers[index], `+1202555011${index}`));
    const response = await fetch(endpoint, { method: "POST", body: raw, headers });
    assert.equal(response.status, 200);
    await t.waitFor(() => assert.ok(run.logs.some((line) => line.startsWith("answered ") && line.includes(`"template":"${name}"`))));
  }
  assert.equal(run.actions.filter(({ action }) => action === "answer").length, 4);
});

test("four signed numbers select two frameworks with a common assistant template", async (t) => {
  const numbers = ["+12025550101", "+12025550102", "+12025550103", "+12025550104"];
  const frameworks = ["mastra", "mastra", "pipecat", "pipecat"];
  const env = {
    ALLOWED_NUMBERS: numbers.join(","),
    PIPECAT_AGENT_URL: "ws://127.0.0.1:17865/agent",
    PIPECAT_AGENT_TOKEN: "test-credential-for-native-pipecat".repeat(2),
    NUMBER_FRAMEWORKS: numbers.map((number, index) => `${number}=${frameworks[index]}`).join(","),
    NUMBER_TEMPLATES: numbers.map(number => `${number}=job-assistant`).join(","),
  };
  const run = await setup(env);
  t.after(() => run.svc.close());
  for (const [index, framework] of frameworks.entries()) {
    const { raw, headers } = await run.signed(initiated(`paired-${index}`, numbers[index], `+1202555011${index}`));
    assert.equal((await run.svc.handleWebhook(raw, headers)).status, 200);
    await t.waitFor(() => assert.equal(run.actions.filter(({ action }) => action === "answer").length, index + 1));
    await t.waitFor(() => assert.match(run.logs.at(-1) ?? "", new RegExp(`"template":"job-assistant","framework":"${framework}"`)));
  }
  await assert.rejects(setup({ ...env, NUMBER_TEMPLATES: `${numbers[2]}=night-operator` }), /must share one assistant template/);
});

test("unsigned, tampered and replayed webhooks are rejected", async () => {
  const { svc, signed, actions } = await setup();
  const { raw, headers } = await signed(initiated("c1"));
  assert.equal((await svc.handleWebhook(raw, {})).status, 401);
  assert.equal((await svc.handleWebhook(raw.replace("c1", "c2"), headers)).status, 401);
  const old = { ...headers, "telnyx-timestamp": String(Math.floor(Date.now() / 1000) - 3600) };
  assert.equal((await svc.handleWebhook(raw, old)).status, 401);
  await tick();
  assert.equal(actions.length, 0);
});

test("calls to numbers off the allowlist are rejected, allowed ones answered with a per-call token", async () => {
  const { svc, signed, actions } = await setup();
  const bad = await signed(initiated("c-bad", "+15559999999"));
  assert.equal((await svc.handleWebhook(bad.raw, bad.headers)).status, 200);
  const good = await signed(initiated("c-good"));
  assert.equal((await svc.handleWebhook(good.raw, good.headers)).status, 200);
  assert.equal((await svc.handleWebhook(good.raw, good.headers)).body, "duplicate");
  const duplicateCall = await signed(initiated("c-good"));
  assert.equal((await svc.handleWebhook(duplicateCall.raw, duplicateCall.headers)).status, 200);
  await tick();
  assert.deepEqual(actions.map((a) => a.action), ["reject", "answer"]);
  const url = new URL(String(actions[1]!.body.stream_url));
  assert.equal(url.searchParams.get("call"), "c-good");
  assert.match(url.searchParams.get("token") ?? "", /^v1\.\d+\./);
  assert.equal(actions[1]!.body.stream_bidirectional_mode, "rtp");
});

test("per-caller rate limit and concurrency cap", async () => {
  const { svc, signed, actions } = await setup({ CALLS_PER_MINUTE_PER_CALLER: "1", MAX_CONCURRENT_CALLS: "2" });
  for (const id of ["a", "b"]) {
    const s = await signed(initiated(id));
    await svc.handleWebhook(s.raw, s.headers);
    await tick();
  }
  assert.deepEqual(actions.map((a) => a.action), ["answer", "reject"]);
  for (const [id, from] of [["c", "+13125550100"], ["d", "+14155550100"]] as const) {
    const s = await signed(initiated(id, DID, from));
    await svc.handleWebhook(s.raw, s.headers);
    await tick();
  }
  assert.equal(actions.at(-1)!.action, "reject", "third concurrent call is busy");
});

test("media socket needs a valid token for a live call", async () => {
  const { svc, signed, actions } = await setup();
  const server = await svc.listen();
  const port = (server.address() as AddressInfo).port;
  const s = await signed(initiated("c-ws"));
  await svc.handleWebhook(s.raw, s.headers);
  await tick();
  const good = new URL(String(actions[0]!.body.stream_url));
  const attempt = (q: string) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/telnyx/media${q}`);
      ws.on("open", () => {
        ws.close();
        resolve("open");
      });
      ws.on("error", () => resolve("rejected"));
      ws.on("unexpected-response", () => resolve("rejected"));
    });
  assert.equal(await attempt(""), "rejected");
  assert.equal(await attempt(`?call=c-ws&token=v1.1.x.y`), "rejected");
  assert.equal(await attempt(`?call=other&token=${good.searchParams.get("token")}`), "rejected");
  assert.equal(await attempt(good.search), "open");
  await tick();
  const hang = await signed({ data: { id: "h1", event_type: "call.hangup", payload: { call_control_id: "c-ws" } } });
  await svc.handleWebhook(hang.raw, hang.headers);
  await tick();
  assert.equal(await attempt(good.search), "rejected", "no reconnect after hangup");
  await svc.close();
});

test("a reconnected media socket can start a session and is closed on carrier hangup", async (t) => {
  const { svc, signed, actions, logs } = await setup();
  t.after(() => svc.close());
  const server = await svc.listen();
  const port = (server.address() as AddressInfo).port;
  const callId = "c-reconnect";
  const init = await signed(initiated(callId));
  await svc.handleWebhook(init.raw, init.headers);
  await tick();
  const url = new URL(String(actions[0]!.body.stream_url));
  const openMedia = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/telnyx/media${url.search}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ event: "start", start: {} }));
    return ws;
  };

  const first = await openMedia();
  await t.waitFor(() => assert.equal(logs.filter((log) => log.startsWith("session started")).length, 1));
  const closed = new Promise<void>((resolve) => first.once("close", () => resolve()));
  first.close();
  await closed;
  const second = await openMedia();
  await t.waitFor(() => assert.equal(logs.filter((log) => log.startsWith("session started")).length, 2));
  const hungUp = new Promise<void>((resolve) => second.once("close", () => resolve()));
  const hangup = await signed({ data: { id: "h2", event_type: "call.hangup", payload: { call_control_id: callId } } });
  await svc.handleWebhook(hangup.raw, hangup.headers);
  await hungUp;
  assert.equal(svc.activeCalls, 0);
});

test("malformed media frames are dropped and shutdown hangs up live calls", async (t) => {
  const { svc, signed, actions, logs } = await setup();
  const server = await svc.listen();
  const port = (server.address() as AddressInfo).port;
  const init = await signed(initiated("c-malformed"));
  await svc.handleWebhook(init.raw, init.headers);
  await t.waitFor(() => assert.equal(actions[0]?.action, "answer"));
  const ws = new WebSocket(`ws://127.0.0.1:${port}/telnyx/media${new URL(String(actions[0]!.body.stream_url)).search}`);
  t.after(() => ws.terminate());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ event: "start", start: {} }));
  await t.waitFor(() => assert.ok(logs.some((log) => log.startsWith("session started"))));
  await tick();
  ws.send("null");
  ws.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: "%%%" } }));
  await t.waitFor(() => assert.equal(logs.filter((log) => log.startsWith("media frame error")).length, 2));
  assert.equal(ws.readyState, ws.OPEN);
  await svc.close();
  assert.equal(actions.at(-1)!.action, "hangup");
});

test("a moq.pro offer uses the same number-to-persona map as Telnyx", async () => {
  const run = await setup({
    ALLOWED_NUMBERS: "+16285611999,+12138741086",
    NUMBER_TEMPLATES: "+16285611999=ranch-desk,+12138741086=job-assistant",
  });
  const ranch = JSON.parse(run.svc.handleMoqOffer({ callId: "m1", to: "+16285611999" }).body);
  assert.equal(ranch.ok, true);
  assert.equal(ranch.transport, "moq");
  assert.equal(ranch.templateId, "moq-pro");
  assert.ok(ranch.tools.includes("book_meeting"));
  assert.ok(ranch.tools.includes("feed_once"));
  assert.match(ranch.greeting, /Ranch Desk/);
  assert.match(ranch.greeting, /May I have your name/);
  assert.doesNotMatch(ranch.greeting, /\bKyle\b|\bKD\b/);
  const job = JSON.parse(run.svc.handleMoqOffer({ callId: "m2", to: "+12138741086" }).body);
  assert.equal(job.templateId, "job-assistant");
  assert.match(job.greeting, /May I have your name/);
  assert.doesNotMatch(job.greeting, /\bKyle\b|\bKD\b/);
  assert.equal(run.svc.handleMoqOffer({ callId: "m3", to: "+15550000000" }).status, 403);
});
