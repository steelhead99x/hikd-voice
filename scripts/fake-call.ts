// The local carrier emulator uses a generated signing key and never contacts Telnyx.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { createChain } from "../src/audio/chain.ts";
import { loadAudioCore } from "../src/audio/core.ts";
import { decodeWav, downmix, encodeWav } from "../src/audio/wav.ts";
import { loadConfig } from "../src/config.ts";
import { createVoiceService } from "../src/service.ts";
import { TelnyxClient } from "../src/telnyx/client.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";
import { OpenAICompatibleVoice } from "../src/voice/openai-compatible.ts";

const destination = "+15550100100";
const expectedTemplate = process.env.FAKE_CALL_TEMPLATE;
const cfg = loadConfig({
  ...process.env,
  HOST: "127.0.0.1", PORT: "0", ALLOW_INSECURE_LOOPBACK: "true",
  PUBLIC_MEDIA_URL: "ws://127.0.0.1/telnyx/media",
  TELNYX_API_KEY: "local-carrier", TELNYX_PUBLIC_KEY: "generated", TELNYX_STREAM_CODEC: "PCMU",
  TELNYX_VERIFY_STREAM_SIGNATURE: "false", ALLOWED_NUMBERS: destination,
  STREAM_TOKEN_SECRET: randomBytes(32).toString("hex"), MEMORY_HASH_SECRET: randomBytes(32).toString("hex"),
  MEMORY_DB_URL: "file::memory:", MEMORY_DB_AUTH_TOKEN: undefined, CALENDAR_SLOTS_URL: undefined, CALENDAR_BOOK_URL: undefined,
  NOTES_WEBHOOK_URL: undefined, CONTACTS_LOOKUP_URL: undefined, MOQ_MIRROR_URL: undefined, FEEDER_URL: undefined,
  ...(expectedTemplate ? { NUMBER_TEMPLATES: `${destination}=${expectedTemplate}` } : {}),
});
cfg.calendar = undefined;
cfg.notes = undefined;
cfg.contacts = undefined;
cfg.numberLookup.enabled = false;
const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
cfg.telnyx.publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64");
const voice = new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts });
const fixturePath = process.env.FAKE_CALL_INPUT_WAV;
const fixtureWav = fixturePath ? decodeWav(await readFile(fixturePath)) : undefined;
const fixture = fixtureWav
  ? { pcm: downmix(fixtureWav.pcm, fixtureWav.channels), sampleRate: fixtureWav.sampleRate }
  : await voice.synthesizePcm("Please take a message for me.");
const core = await loadAudioCore();
const codec = new TelephonyCodec(core, "PCMU", 8000);
const resampler = createChain(core, fixture.sampleRate, codec.sampleRate);
const caller = resampler.process(fixture.pcm);
resampler.free();

const { promise: mediaUrl, resolve: answer } = Promise.withResolvers<string>();
const { promise: started, resolve: sessionStarted } = Promise.withResolvers<void>();
const { promise: greeting, resolve: greetingOnWire } = Promise.withResolvers<void>();
const { promise: reply, resolve: replyReceived } = Promise.withResolvers<void>();
let lastCallerFrame: number | undefined;
let callerTranscript = "";
let assistantTranscript = "";
let template: string | undefined;
const { promise: turn, resolve: turnFinished, reject: turnFailed } = Promise.withResolvers<void>();
const service = createVoiceService(cfg, {
  core,
  log(_level, message, fields) {
    if (message === "session started") {
      if (typeof fields?.template === "string") template = fields.template;
      sessionStarted();
    }
    if (typeof fields?.transcript !== "string") return;
    if (message === "caller said") callerTranscript = fields.transcript;
    if (message === "agent said") assistantTranscript = fields.transcript;
  },
  onTurn(_id, metrics) {
    if (lastCallerFrame === undefined) return;
    console.log(JSON.stringify(metrics));
    if (metrics.endOfSpeechToFirstAudioMs === undefined) turnFailed(new Error("expected spoken reply"));
    else turnFinished();
  },
  telnyx: new TelnyxClient("demo", "https://telnyx.invalid/v2", async (_url, init) => {
    const data = JSON.parse(String(init?.body ?? "{}")) as { stream_url?: string };
    if (data.stream_url) answer(data.stream_url);
    return Response.json({ data: {} });
  }),
});

const deadline = AbortSignal.timeout(25000);
function wait<T>(promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (deadline.aborted) return reject(deadline.reason);
    const aborted = () => reject(deadline.reason);
    deadline.addEventListener("abort", aborted, { once: true });
    void promise.then(resolve, reject).finally(() => deadline.removeEventListener("abort", aborted));
  });
}
let ws: WebSocket | undefined;
try {
  const server = await service.listen();
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const raw = JSON.stringify({ data: {
    id: crypto.randomUUID(), event_type: "call.initiated",
    payload: { call_control_id: "local-demo", direction: "incoming", from: "+15550100200", to: destination },
  } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, Buffer.from(`${timestamp}|${raw}`))).toString("base64");
  const headers = { "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": signature };
  const unsigned = await fetch(`${origin}/telnyx/webhook`, { method: "POST", body: raw, signal: deadline });
  assert.equal(unsigned.status, 401);
  assert.equal((await fetch(`${origin}/telnyx/webhook`, { method: "POST", body: raw, headers, signal: deadline })).status, 200);
  const url = new URL(await wait(mediaUrl));
  url.port = new URL(origin).port;
  ws = new WebSocket(url);
  const agent: Int16Array[] = [];
  let lastFrame = 0;
  let replyOnWire: number | undefined;
  let clears = 0;
  ws.on("message", (rawFrame) => {
    const frame = JSON.parse(String(rawFrame)) as { event: string; media?: { payload: string } };
    if (frame.event === "clear") {
      clears++;
      agent.length = 0;
      replyOnWire = undefined;
    }
    if (frame.event !== "media" || !frame.media) return;
    agent.push(codec.decode(frame.media.payload));
    lastFrame = performance.now();
    greetingOnWire();
    if (lastCallerFrame !== undefined) {
      replyOnWire ??= lastFrame - lastCallerFrame;
      replyReceived();
    }
  });
  await wait(once(ws, "open"));
  const send = (pcm: Int16Array) => ws!.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: codec.encode(pcm) } }));
  ws.send(JSON.stringify({ event: "start", start: { call_control_id: "local-demo" } }));
  await wait(started);
  await wait(greeting);
  // Interrupt the greeting with actual synthesized caller audio.
  for (let offset = 0; offset < caller.length; offset += codec.frameSamples) {
    const pcm = new Int16Array(codec.frameSamples);
    pcm.set(caller.subarray(offset, offset + codec.frameSamples));
    send(pcm);
    await delay(20, undefined, { signal: deadline });
  }
  lastCallerFrame = performance.now();
  const silence = new Int16Array(codec.frameSamples);
  for (let ms = 0; ms <= cfg.turn.endSilenceMs + 120; ms += 20) {
    send(silence);
    await delay(20, undefined, { signal: deadline });
  }
  await wait(turn);
  await wait(reply);
  // Synthesis can finish after the first clause played, while later frames are still queued.
  const synthesisDone = performance.now();
  while (performance.now() - Math.max(synthesisDone, lastFrame) < 200) {
    await delay(40, undefined, { signal: deadline });
  }
  if (expectedTemplate) assert.equal(template, expectedTemplate);
  assert.ok(clears > 0, "caller interruption must clear the greeting");
  assert.ok(replyOnWire !== undefined && agent.length > 0, "expected audible agent media");
  const pcm = new Int16Array(agent.length * codec.frameSamples);
  agent.forEach((frame, i) => pcm.set(frame, i * codec.frameSamples));
  assert.ok(pcm.some((sample) => sample !== 0), "expected a reply containing non-silent PCM");
  const path = process.argv[2] ?? "voice-demo.wav";
  await writeFile(path, encodeWav(pcm, codec.sampleRate), { mode: 0o600 });
  console.log(JSON.stringify({
    wav: path, template, replyAfterLastCallerFrameMs: Math.round(replyOnWire), frames: agent.length, clears,
    ...(fixturePath ? { callerTranscript, assistantTranscript } : {}),
  }));
} finally {
  ws?.terminate();
  await service.close();
}
