import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { flushPendingOffer } from "../src/edge/bridge.ts";
import { attachTelnyxMoqBridge } from "../src/edge/media.ts";
import { parseMediaFrame } from "../src/telnyx/events.ts";

test("flushPendingOffer publishes once and is idempotent", () => {
  const calls: number[] = [];
  const call = { offer: () => calls.push(1) };
  assert.equal(flushPendingOffer(call), true);
  assert.equal(flushPendingOffer(call), false);
  assert.deepEqual(calls, [1]);
  assert.equal(call.offer, undefined);
});

test("flushPendingOffer is a no-op when nothing is queued", () => {
  assert.equal(flushPendingOffer({}), false);
});

test("parseMediaFrame recognizes Telnyx start, connected, and media events", () => {
  assert.equal(parseMediaFrame(JSON.stringify({ event: "connected" })).event, "connected");
  const start = parseMediaFrame(JSON.stringify({
    event: "start",
    start: { call_control_id: "v3:example", media_format: { encoding: "PCMU", sample_rate: 8000 } },
  }));
  assert.equal(start.event, "start");
  if (start.event === "start") {
    assert.equal(start.callControlId, "v3:example");
    assert.equal(start.encoding, "PCMU");
    assert.equal(start.sampleRate, 8000);
  }
  const media = parseMediaFrame(JSON.stringify({ event: "media", media: { track: "inbound", payload: "AAAA" } }));
  assert.equal(media.event, "media");
});

test("Telnyx start still flushes a queued offer, and a second start does not republish", () => {
  const published: number[] = [];
  const call = { offer: () => published.push(1) };
  const ws = new EventEmitter() as EventEmitter & { OPEN: number; readyState: number; close: () => void };
  Object.assign(ws, { OPEN: 1, readyState: 1, close() {} });
  const moq = {
    onAudio() {},
    onEnded() {},
    sendAudio: async () => {},
    sendHangup: async () => {},
    close() {},
  };
  attachTelnyxMoqBridge({
    ws: ws as unknown as import("ws").WebSocket,
    codec: { sampleRate: 8000, encode: () => "", decode: () => new Int16Array() } as import("../src/telnyx/codec.ts").TelephonyCodec,
    moq,
    onStart: () => { flushPendingOffer(call); },
  });
  ws.emit("message", JSON.stringify({ event: "start", start: {} }), false);
  ws.emit("message", JSON.stringify({ event: "start", start: {} }), false);
  assert.deepEqual(published, [1]);
});
