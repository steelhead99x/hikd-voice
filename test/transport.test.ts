import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { loadAudioCore } from "../src/audio/core.ts";
import { attachTelnyxMoqBridge } from "../src/edge/media.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";
import type { MediaFrame } from "../src/transport/types.ts";
import { FrameOrder } from "../src/transport/frame-order.ts";
import { RateLimiter } from "../src/security/rate-limit.ts";
import { admitCall } from "../src/transport/admit.ts";
import {
  admitMoqOffer,
  createMoqLoopbackPair,
  parseMoqControl,
  pcmFromBase64,
  pcmToBase64,
} from "../src/transport/moq.ts";
import { admitTelnyxEvent, incomingFromTelnyxEvent } from "../src/transport/telnyx.ts";
import type { AdmitPolicy } from "../src/transport/admit.ts";
import {
  decodeEnvelope,
  encodeEnvelope,
  mediaSubscribeOptions,
  offerSubscribeOptions,
  probeBroadcastPath,
  relayUrlFromEnv,
  sessionBroadcastPath,
} from "../src/transport/moq-relay.ts";

function policy(extra: Partial<AdmitPolicy> = {}): AdmitPolicy {
  const limiter = new RateLimiter(3);
  const bindings = new Map([
    ["+16285611999", "moq-pro"],
    ["+12138741086", "job-assistant"],
    ["+16615420572", "meeting-watch"],
    ["+17472917012", "night-operator"],
  ]);
  return {
    allowedDestinations: new Set(),
    allowedNumbers: new Set(bindings.keys()),
    templateFor: (to) => (to && bindings.get(to)) || "job-assistant",
    activeCalls: 0,
    maxConcurrentCalls: 4,
    takeCallerSlot: (from) => limiter.take(from),
    ...extra,
  };
}

test("Telnyx and moq.pro admit the same persona for the same destination", () => {
  const p = policy();
  const telnyx = admitTelnyxEvent(p, {
    eventType: "call.initiated",
    direction: "incoming",
    callControlId: "tx-1",
    from: "+12125550100",
    to: "+16285611999",
  });
  const moq = admitMoqOffer(p, { callId: "mq-1", from: "+12125550100", to: "+16285611999" });
  assert.equal(telnyx.ok, true);
  assert.equal(moq.ok, true);
  if (telnyx.ok && moq.ok) {
    assert.equal(telnyx.templateId, "moq-pro");
    assert.equal(moq.templateId, "moq-pro");
    assert.equal(telnyx.call.transport, "telnyx");
    assert.equal(moq.call.transport, "moq");
  }

  assert.equal(admitMoqOffer(p, { callId: "x", to: "+15550000000" }).ok, false);
  assert.equal(incomingFromTelnyxEvent({ eventType: "call.hangup", callControlId: "tx-1" } as never), undefined);
});

test("shared admission rejects allowlisted, busy, and rate-limited callers on both transports", () => {
  const limited = policy({ maxConcurrentCalls: 0 });
  assert.equal(admitCall(limited, { transport: "telnyx", callId: "1", to: "+12138741086" }).reason, "busy");

  const p = policy();
  for (let i = 0; i < 3; i++) assert.equal(admitMoqOffer(p, { callId: `c${i}`, from: "+12125550999", to: "+12138741086" }).ok, true);
  assert.deepEqual(admitMoqOffer(p, { callId: "c3", from: "+12125550999", to: "+12138741086" }), { ok: false, reason: "rate_limited" });
});

test("the moq.pro loopback carries audio and hangup without a hosted relay", async () => {
  const frames: number[] = [];
  const ended: string[] = [];
  const { assistant, caller } = createMoqLoopbackPair({
    transport: "moq",
    callId: "loop-1",
    to: "+12138741086",
  });
  assistant.onAudio((frame) => frames.push(frame.pcm16[0]!));
  caller.onEnded((reason) => ended.push(reason));
  const pcm = new Int16Array([12, 24, 36]);
  await caller.sendAudio({ pcm16: pcm, sampleRate: 16000, timestampMs: 1 });
  await assistant.sendHangup("done");
  assert.deepEqual(frames, [12]);
  assert.deepEqual(ended, ["done"]);

  const msg = parseMoqControl({
    type: "session.offer",
    callId: "loop-1",
    to: "+12138741086",
  });
  assert.equal(msg?.type, "session.offer");
  assert.deepEqual(pcmFromBase64(pcmToBase64(pcm)), pcm);
});

test("moq relay envelope round-trips audio, hangup, and ping", () => {
  const pcm = new Int16Array([1, -2, 3, -4]);
  const audio = decodeEnvelope(encodeEnvelope({ type: "audio", sampleRate: 8000, timestampMs: 42, pcm16: pcm }));
  assert.equal(audio.type, "audio");
  if (audio.type === "audio") {
    assert.equal(audio.sampleRate, 8000);
    assert.equal(audio.timestampMs, 42);
    assert.deepEqual(Array.from(audio.pcm16), [1, -2, 3, -4]);
  }
  assert.deepEqual(decodeEnvelope(encodeEnvelope({ type: "end", reason: "done" })), { type: "end", reason: "done" });
  assert.deepEqual(decodeEnvelope(encodeEnvelope({ type: "ping", t0: 1.5 })), { type: "ping", t0: 1.5 });
  assert.throws(() => decodeEnvelope(new Uint8Array([0, 1, 2, 3, 4, 5])));
});

test("moq relay paths and URL helpers stay under hikd-voice and keep a JWT query", () => {
  assert.equal(sessionBroadcastPath("call-1", "request"), "hikd-voice/session/call-1/request");
  assert.equal(sessionBroadcastPath("call-1", "response"), "hikd-voice/session/call-1/response");
  assert.equal(probeBroadcastPath("p1", "down"), "hikd-voice/probe/p1/down");
  assert.throws(() => sessionBroadcastPath("  ", "request"));
  const url = relayUrlFromEnv({ MOQ_RELAY_URL: "https://cdn.moq.pro/anon", MOQ_RELAY_JWT: "token-for-tests" });
  assert.equal(url.origin, "https://cdn.moq.pro");
  assert.equal(url.pathname, "/anon");
  assert.equal(url.searchParams.get("jwt"), "token-for-tests");
});

test("media and offer subscriptions retain recent groups instead of latest-only", () => {
  const media = mediaSubscribeOptions();
  const offer = offerSubscribeOptions();
  assert.ok(media.maxAge > 0, "maxAge 0 would drop every audio group but the last");
  assert.ok(offer.maxAge >= media.maxAge);
  assert.equal(media.priority, 0);
});

test("media ordering restores delayed chunks and continues past a missing chunk", async (t) => {
  const output: number[] = [];
  const order = new FrameOrder<number>(0, 40, (frame) => output.push(frame));
  t.after(() => order.close());
  order.push(1, 1);
  order.push(0, 0);
  order.push(3, 3);
  assert.deepEqual(output, [0, 1]);
  await t.waitFor(() => assert.deepEqual(output, [0, 1, 3]), { interval: 5 });
  order.push(2, 2);
  order.push(4, 4);
  assert.deepEqual(output, [0, 1, 3, 4]);
  assert.deepEqual(order.stats, { received: 5, reordered: 1, missing: 1, late: 1 });
});

test("Telnyx bridge orders inbound chunks and paces a burst of outgoing frames", async (t) => {
  const codec = new TelephonyCodec(await loadAudioCore(), "PCMU", 8000);
  const incoming: number[] = [];
  const outgoing: { pcm: number; at: number }[] = [];
  let onReply!: (frame: MediaFrame) => void;
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, OPEN: 1, close() {},
    send(raw: string, done?: () => void) {
      outgoing.push({ pcm: codec.decode(JSON.parse(raw).media.payload)[0]!, at: performance.now() });
      done?.();
    },
  });
  const bridge = attachTelnyxMoqBridge({
    ws: ws as unknown as WebSocket, codec,
    moq: {
      meta: { callId: "test", transport: "moq" },
      async sendAudio(frame) { incoming.push(frame.pcm16[0]!); },
      async sendHangup() {},
      onAudio(cb) { onReply = cb; },
      onEnded() {},
    },
  });
  t.after(bridge.close);
  const samples = (value: number) => new Int16Array(160).fill(value);
  for (const chunk of [2, 1, 3]) {
    const payload = codec.encode(samples(chunk * 1000));
    ws.emit("message", JSON.stringify({ event: "media", media: { chunk, track: "inbound", payload } }), false);
  }
  assert.deepEqual(incoming.map((value) => Math.round(value / 1000)), [1, 2, 3]);
  const receivedAt = performance.now();
  for (const value of [1, 2, 3]) {
    onReply({ sampleRate: 8000, pcm16: samples(value * 1000), timestampMs: 0 });
  }
  assert.equal(outgoing.length, 0);
  await t.waitFor(() => assert.equal(outgoing.length, 3), { interval: 5 });
  assert.deepEqual(outgoing.map(({ pcm }) => Math.round(pcm / 1000)), [1, 2, 3]);
  assert.ok(outgoing[0]!.at - receivedAt >= 120);
  assert.ok(outgoing[2]!.at - outgoing[0]!.at >= 30);
});

