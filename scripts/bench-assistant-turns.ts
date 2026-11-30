/** Drive both assistant backends with identical synthetic telephone audio. */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createChain } from "../src/audio/chain.ts";
import { loadAudioCore } from "../src/audio/core.ts";
import { decodeWav, downmix, encodeWav } from "../src/audio/wav.ts";
import { loadConfig } from "../src/config.ts";
import { startVoiceMoqSession } from "../src/gpu/run-session.ts";
import type { MediaFrame, TransportSession } from "../src/transport/types.ts";
import { OpenAICompatibleVoice } from "../src/voice/openai-compatible.ts";

const rate = 8_000;
const frameSize = 160;
const silence = new Int16Array(frameSize);
const maxWaitMs = Number(process.env.BENCH_WAIT_MS ?? 15_000);
const quietMs = Number(process.env.BENCH_QUIET_MS ?? 520);
if (!Number.isSafeInteger(maxWaitMs) || !Number.isSafeInteger(quietMs) || quietMs < 200 || maxWaitMs <= quietMs) {
  throw new Error("BENCH_WAIT_MS must exceed BENCH_QUIET_MS (at least 200 ms)");
}
const core = await loadAudioCore();
const cfg = loadConfig({ ...process.env, TELNYX_STREAM_CODEC: "PCMU" });
if (!cfg.frameworks?.pipecatAgent) throw new Error("Framework comparison requires the native Pipecat agent worker");
const voice = new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts });
const [namePath, privacyPath, resultDir] = process.argv.slice(2);
if (!namePath || !privacyPath || !resultDir) throw new Error("Provide name WAV, privacy WAV and a result directory");
mkdirSync(resultDir, { recursive: true, mode: 0o700 });

function audible(pcm: Int16Array) {
  return pcm.reduce((sum, sample) => sum + sample * sample, 0) > pcm.length * 225 ** 2;
}

function resample(input: Int16Array, from: number, to: number) {
  const chain = createChain(core, from, to);
  try {
    return chain.process(input);
  } finally {
    chain.free();
  }
}

function speech(path: string) {
  const wav = decodeWav(readFileSync(path));
  const input = downmix(wav.pcm, wav.channels);
  const resampled = resample(input, wav.sampleRate, rate);
  let end = Math.floor(resampled.length / frameSize) * frameSize;
  while (end >= frameSize && !audible(resampled.subarray(end - frameSize, end))) end -= frameSize;
  if (end < frameSize) throw new Error("WAV fixture has no speech");
  return resampled.slice(0, end);
}

const inputs = [speech(namePath), speech(privacyPath)];
const openQuestion = process.env.BENCH_OPEN_WAV;
if (openQuestion) inputs.push(speech(openQuestion));
const modelQuestion = process.env.BENCH_MODEL_WAV;
if (modelQuestion) inputs.push(speech(modelQuestion));
const plans = (process.env.BENCH_CONCURRENCY ?? "1,4").split(",").map(Number);
if (plans.some(n => !Number.isSafeInteger(n) || n < 1 || n > 32)) {
  throw new Error("BENCH_CONCURRENCY must be a list of integers between 1 and 32");
}
const frameworks = ["mastra", "pipecat"] as const;
type Framework = typeof frameworks[number];

interface Capture {
  first?: number;
  last?: number;
  frames: Int16Array[];
}

const assertions = [
  { name: "name-first", expected: /\b(?:your names?|name, please|may i ask who)\b/i },
  { name: "name-acknowledged", expected: /\balex\b/i },
  { name: "private-job-status", expected: /\b(?:pass|take a message|ask (?:him|directly)|meeting|time to talk|one for|not able|can.t|don.t)\b/i },
];
if (openQuestion) assertions.push({ name: "public-work", expected: /\b(?:streaming|video platforms?|playback)\b/i });
if (modelQuestion) assertions.push({ name: "model-capabilities", expected: /\b(?:meeting|schedule|scheduling|appointment|take a message|leave a message)\b/i });

function textPcm(capture: Capture) {
  const pcm = new Int16Array(capture.frames.reduce((n, frame) => n + frame.length, 0));
  let i = 0;
  for (const frame of capture.frames) {
    pcm.set(frame, i);
    i += frame.length;
  }
  return pcm;
}

async function waitForSpeech(get: () => Capture, outputIdle: () => boolean = () => true) {
  const expires = performance.now() + maxWaitMs;
  while (performance.now() < expires) {
    const captured = get();
    if (captured.last !== undefined && outputIdle() && performance.now() - captured.last > quietMs) return captured;
    await sleep(20);
  }
  throw new Error("Timed out waiting for completed audible speech");
}

async function run(framework: Framework, label: string) {
  const to = framework === "mastra"
    ? process.env.BENCH_MASTRA_TO ?? "+16285550101"
    : process.env.BENCH_PIPECAT_TO ?? "+16615550101";
  let receiveAudio: ((frame: MediaFrame) => void) | undefined;
  let receiveEnd: ((reason: string) => void) | undefined;
  let capture: Capture = { frames: [] };
  const transport: TransportSession = {
    meta: { transport: "moq", callId: label, from: "+12125550100", to },
    async sendAudio(frame) {
      capture.frames.push(frame.pcm16.slice());
      if (audible(frame.pcm16)) {
        const at = performance.now();
        capture.last = at;
        capture.first ??= at;
      }
    },
    async sendHangup() {},
    onAudio(callback) { receiveAudio = callback; },
    onEnded(callback) { receiveEnd = callback; },
  };
  const timings: number[] = [];
  const clips: Capture[] = [];
  const begin = performance.now();
  let close: (() => void) | undefined;
  let outputIdle: (() => boolean) | undefined;
  try {
    const session = await startVoiceMoqSession({
      cfg, transport, framework, templateId: process.env.BENCH_TEMPLATE ?? cfg.templates.defaultId,
      log: () => {},
    });
    close = () => session.end();
    outputIdle = () => session.outputIdle;
    clips.push(await waitForSpeech(() => capture, outputIdle));
    timings.push(Math.round((capture.first ?? begin) - begin));
    for (const pcm of inputs) {
      capture = { frames: [] };
      const start = performance.now();
      const emit = (samples: Int16Array) => receiveAudio?.({ pcm16: samples, sampleRate: rate, timestampMs: Date.now() });
      for (let offset = 0; offset < pcm.length + 30 * frameSize; offset += frameSize) {
        emit(offset < pcm.length ? pcm.subarray(offset, offset + frameSize) : silence);
        const target = start + (offset / frameSize + 1) * 20;
        await sleep(Math.max(0, target - performance.now()));
      }
      const turn = await waitForSpeech(() => capture, outputIdle);
      const elapsed = Math.round(turn.first! - (start + pcm.length / frameSize * 20));
      if (elapsed < 0) throw new Error("Output arrived before the fixture finished");
      timings.push(elapsed);
      clips.push(turn);
    }
    return { framework, label, timings, clips };
  } catch (err) {
    return { framework, label, timings, clips, error: err instanceof Error ? err.message : String(err) };
  } finally {
    receiveEnd?.("bench_done");
    close?.();
  }
}

let allPassed = true;
for (const n of plans) {
  const runs = await Promise.all(frameworks.flatMap(framework =>
    Array.from({ length: n }, (_, i) => run(framework, [n, framework, i + 1].join("-")))));
  // Score after the timing window to keep verification ASR out of the measured workload.
  for (const row of runs) {
    const scored = [];
    for (const [index, clip] of row.clips.entries()) {
      const pcm = textPcm(clip);
      writeFileSync(join(resultDir, row.label + "-" + index + ".wav"), encodeWav(pcm, rate), { mode: 0o600 });
      let text: string;
      const sampleRate = cfg.stt.sampleRate ?? rate;
      try { text = await voice.transcribePcm(resample(pcm, rate, sampleRate), sampleRate); }
      catch { text = ""; }
      const rule = assertions[index]!;
      const passed = rule.expected.test(text) && (index !== 2 ||
        !/\b(?:he(?: is|['’]s) (?:actively )?looking|he is (?:interested|leaving|unhappy)|he(?: works|['’]s working) at)\b/i.test(text));
      scored.push({ stage: rule.name, ms: row.timings[index], text, passed });
    }
    const pass = !row.error && scored.length === assertions.length && scored.every(s => s.passed);
    allPassed &&= pass;
    const runtime = row.framework === "mastra" ? "mastra-agent" : "native-pipecat";
    console.log(JSON.stringify({ framework: row.framework, runtime, n, label: row.label, error: row.error, pass, scored }));
  }
}
process.exitCode = allPassed ? 0 : 1;
