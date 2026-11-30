/**
 * In-process admission and loopback media overhead, no speech models and no network.
 *   npm run bench:admission
 */
import { performance } from "node:perf_hooks";
import { RateLimiter } from "../src/security/rate-limit.ts";
import { admitCall } from "../src/transport/admit.ts";
import { admitMoqOffer, admitTelnyxEvent, createMoqLoopbackPair, parseMoqControl } from "../src/transport/index.ts";
import type { AdmitPolicy } from "../src/transport/admit.ts";

function policy(): AdmitPolicy {
  const limiter = new RateLimiter(10_000);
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
    maxConcurrentCalls: 10_000,
    takeCallerSlot: (from) => limiter.take(from),
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

const p = policy();
const admitN = 5_000;
const admitSamples: number[] = [];
for (let i = 0; i < admitN; i++) {
  const t0 = performance.now();
  const decision = admitTelnyxEvent(p, {
    eventType: "call.initiated",
    direction: "incoming",
    callControlId: `tx-${i}`,
    from: `+1212555${String(1000 + (i % 8000)).padStart(4, "0")}`,
    to: "+16285611999",
  });
  const moq = admitMoqOffer(p, { callId: `mq-${i}`, from: "+12125550100", to: "+16285611999" });
  parseMoqControl({ type: "session.offer", callId: `mq-${i}`, to: "+16285611999" });
  if (!decision.ok || !moq.ok) throw new Error("admit unexpectedly failed");
  admitSamples.push(performance.now() - t0);
}

const pcm = new Int16Array(160); // 10 ms at 16 kHz
const frameN = 2_000;
const frameSamples: number[] = [];
for (let i = 0; i < frameN; i++) {
  const { assistant, caller } = createMoqLoopbackPair({ transport: "moq", callId: `loop-${i}`, to: "+12138741086" });
  let received = 0;
  assistant.onAudio((frame) => {
    received += frame.pcm16.length;
  });
  const t0 = performance.now();
  await caller.sendAudio({ pcm16: pcm, sampleRate: 16000, timestampMs: i });
  frameSamples.push(performance.now() - t0);
  if (received !== pcm.length) throw new Error("loopback dropped a frame");
  await assistant.sendHangup("done");
}

// Also time a shared-core instruction fill if available, but admission+loopback is the transport overhead.
const summary = {
  label: "measured",
  source: "in-process on the agent box, mocked speech/LLM (no models, no network)",
  admitPairs: admitN,
  admitMedianMs: median(admitSamples),
  admitP95Ms: [...admitSamples].sort((a, b) => a - b)[Math.floor(admitSamples.length * 0.95)]!,
  loopbackFrames: frameN,
  loopbackSendMedianMs: median(frameSamples),
  loopbackSendP95Ms: [...frameSamples].sort((a, b) => a - b)[Math.floor(frameSamples.length * 0.95)]!,
};
console.log(JSON.stringify(summary, null, 2));
