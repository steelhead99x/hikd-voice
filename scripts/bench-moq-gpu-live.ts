/**
 * Live TTFA through cdn.moq.pro/hikd + rind to real gaming-001 workers.
 * Measures greeting and post-utterance time-to-first-audio for Mastra and Pipecat.
 *
 *   MOQ_RELAY_URL=https://cdn.moq.pro/hikd \
 *   MOQ_RELAY_JWT_FILE=... E2EE_ROOT_SECRET_FILE=... \
 *   node --import tsx scripts/bench-moq-gpu-live.ts --concurrency 1 --rounds 3
 *
 * Never prints tokens or the root secret.
 */
import { readFileSync } from "node:fs";
import { parseRootSecret } from "../src/transport/rind-e2ee.ts";
import { loadRind } from "../src/crypto/rind.ts";
import { createHostedMoqTransport, publicRelayUrl, relayUrlFromEnv } from "../src/transport/moq-relay.ts";
import { callTrackCiphers } from "../src/transport/rind-e2ee.ts";
import { encodeOffer, startTrackPublisher } from "../src/gpu/control.ts";
import { offerBroadcastPath } from "../src/transport/moq-relay.ts";
import type { AssistantFramework } from "../src/assistant/frameworks.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function pct(values: number[], p: number): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i]!;
}

function median(values: number[]): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)]! + s[Math.floor(s.length / 2)]!) / 2;
}

function rootSecret(): Uint8Array {
  const file = process.env.E2EE_ROOT_SECRET_FILE?.trim();
  const raw = file ? readFileSync(file, "utf8").trim() : process.env.E2EE_ROOT_SECRET?.trim();
  if (!raw) throw new Error("set E2EE_ROOT_SECRET_FILE or E2EE_ROOT_SECRET");
  return parseRootSecret(raw);
}

/** 16-bit LE PCM tone used only when --wav is omitted (not a speech fixture). */
function tonePcm(seconds = 1.2, rate = 16000): Int16Array {
  const n = Math.floor(seconds * rate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return out;
}

function loadWavPcm(path: string): { pcm: Int16Array; sampleRate: number } {
  const buf = readFileSync(path);
  if (buf.toString("ascii", 0, 4) !== "RIFF") throw new Error(`not a wav: ${path}`);
  const rate = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  const ch = buf.readUInt16LE(22);
  const dataAt = buf.indexOf(Buffer.from("data"));
  const payload = buf.subarray(dataAt + 8);
  if (bits !== 16) throw new Error("wav must be 16-bit PCM");
  const samples = new Int16Array(payload.buffer, payload.byteOffset, Math.floor(payload.byteLength / 2));
  if (ch === 1) return { pcm: samples, sampleRate: rate };
  const mono = new Int16Array(Math.floor(samples.length / ch));
  for (let i = 0; i < mono.length; i++) mono[i] = samples[i * ch]!;
  return { pcm: mono, sampleRate: rate };
}

async function oneCall(opts: {
  framework: AssistantFramework;
  to: string;
  pcm: Int16Array;
  sampleRate: number;
  timeoutMs: number;
  offerPub: Awaited<ReturnType<typeof startTrackPublisher>>;
}): Promise<{ ok: boolean; greetingMs?: number; turnMs?: number; error?: string; audioBytes: number }> {
  const rind = await loadRind();
  const root = rootSecret();
  const url = relayUrlFromEnv();
  const callId = `bench-${opts.framework}-${crypto.randomUUID()}`;
  const offerPub = opts.offerPub;
  const caller = await createHostedMoqTransport({
    url,
    call: { transport: "moq", callId, from: "+12125550100", to: opts.to },
    role: "caller",
    ciphers: callTrackCiphers(rind, root, callId),
  });
  const tOffer = performance.now();
  let firstAudioAt: number | undefined;
  let secondBurstAt: number | undefined;
  let audioBytes = 0;
  let lastAudioAt = 0;
  let utteranceEnd: number | undefined;
  caller.onAudio((frame) => {
    audioBytes += frame.pcm16.byteLength;
    if (frame.pcm16.reduce((sum, sample) => sum + sample * sample, 0) <= frame.pcm16.length * 225 ** 2) return;
    const now = performance.now();
    if (firstAudioAt === undefined) firstAudioAt = now;
    else if (secondBurstAt === undefined && utteranceEnd !== undefined && lastAudioAt && now - lastAudioAt > 350) secondBurstAt = now;
    lastAudioAt = now;
  });
  offerPub.write(encodeOffer(rind, root, {
    callId,
    from: "+12125550100",
    to: opts.to,
    framework: opts.framework,
    gpuId: "gaming-001",
  }));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      clearInterval(tick);
      reject(new Error("timeout waiting for greeting audio"));
    }, opts.timeoutMs);
    const tick = setInterval(() => {
      if (firstAudioAt !== undefined) {
        clearInterval(tick);
        clearTimeout(timer);
        resolve();
      }
    }, 20);
  }).catch((err) => {
    caller.close();
    throw err;
  });

  // Wait until the greeting stream goes quiet so the turn burst is distinct, and so
  // the GPU has subscribed to the request track before we dump caller audio.
  const quietDeadline = performance.now() + 8_000;
  while (performance.now() < quietDeadline) {
    if (lastAudioAt && performance.now() - lastAudioAt > 400) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const rate = opts.sampleRate;
  const frame = Math.floor(rate * 0.02) || 1;
  const frameMs = 20;
  const sendPaced = async (pcm: Int16Array) => {
    const tStart = performance.now();
    await caller.sendAudio({ pcm16: pcm, sampleRate: rate, timestampMs: Date.now() });
    const wait = frameMs - (performance.now() - tStart);
    if (wait > 1) await new Promise((r) => setTimeout(r, wait));
  };
  for (let i = 0; i < opts.pcm.length; i += frame) {
    await sendPaced(opts.pcm.subarray(i, i + frame));
  }
  utteranceEnd = performance.now();
  const silenceFrame = new Int16Array(frame);
  for (let i = 0; i < 30; i++) await sendPaced(silenceFrame);

  const turnDeadline = performance.now() + opts.timeoutMs;
  while (performance.now() < turnDeadline) {
    if (secondBurstAt !== undefined) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  await caller.sendHangup("bench_done").catch(() => {});
  caller.close();
  return {
    ok: secondBurstAt !== undefined,
    greetingMs: firstAudioAt !== undefined ? firstAudioAt - tOffer : undefined,
    turnMs: secondBurstAt !== undefined ? secondBurstAt - utteranceEnd : undefined,
    error: secondBurstAt === undefined ? "timeout waiting for reply audio" : undefined,
    audioBytes,
  };
}

async function runGroup(framework: AssistantFramework, to: string, n: number, pcm: Int16Array, sampleRate: number, timeoutMs: number) {
  const started = Date.now();
  const url = relayUrlFromEnv();
  // One publisher per offers broadcast. Opening a publisher per call evicts the others.
  const offerPub = await startTrackPublisher({ url, path: offerBroadcastPath("gaming-001", framework) });
  try {
  const results = await Promise.all(Array.from({ length: n }, (_, i) =>
    (async () => {
      if (i > 0) await new Promise((r) => setTimeout(r, 40 * i));
      return oneCall({ framework, to, pcm, sampleRate, timeoutMs, offerPub });
    })().catch((err) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      audioBytes: 0,
    })),
  ));
  const greet = results.map((r) => r.greetingMs).filter((v): v is number => typeof v === "number");
  const turn = results.map((r) => r.turnMs).filter((v): v is number => typeof v === "number");
  const fails = results.filter((r) => !r.ok || r.error);
  return {
    framework,
    concurrency: n,
    ok: results.length - fails.length,
    fail: fails.length,
    errors: fails.map((f) => f.error).filter(Boolean).slice(0, 4),
    elapsedMs: Date.now() - started,
    greeting: greet.length ? { n: greet.length, p50: median(greet), p95: pct(greet, 95) } : undefined,
    turn: turn.length ? { n: turn.length, p50: median(turn), p95: pct(turn, 95) } : undefined,
  };
  } finally {
    offerPub.close();
  }
}

async function main() {
  const concurrency = Number(arg("concurrency", "1"));
  const rounds = Number(arg("rounds", "1"));
  const timeoutMs = Number(arg("timeout", "45000"));
  const wav = arg("wav", "");
  const audio = wav ? loadWavPcm(wav) : { pcm: tonePcm(), sampleRate: 16000 };
  const url = relayUrlFromEnv();
  const report: unknown[] = [];
  let failures = 0;
  console.log(JSON.stringify({
    starting: true,
    relay: publicRelayUrl(url),
    concurrency,
    rounds,
    wav: wav || "tone",
    sampleRate: audio.sampleRate,
  }));
  for (let r = 0; r < rounds; r++) {
    // Both assistants at the same time, N concurrent calls each.
    const [mastra, pipecat] = await Promise.all([
      runGroup("mastra", "+16285611999", concurrency, audio.pcm, audio.sampleRate, timeoutMs),
      runGroup("pipecat", "+16615420572", concurrency, audio.pcm, audio.sampleRate, timeoutMs),
    ]);
    report.push({ round: r + 1, mastra, pipecat });
    failures += mastra.fail + pipecat.fail;
    console.log(JSON.stringify({ round: r + 1, mastra, pipecat }));
  }
  console.log(JSON.stringify({ done: true, rounds: report }, null, 2));
  return failures === 0;
}

main().then((ok) => process.exit(ok ? 0 : 1)).catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
