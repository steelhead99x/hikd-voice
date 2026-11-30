/**
 * Simulated Telnyx media WebSocket through the deployed vps.hikd.ai edge
 * to the real gaming-001 workers. Does not change Telnyx routing.
 *
 *   SIM_CALL_TOKEN_FILE=... node --import tsx scripts/sim-vps-edge.ts
 *
 * Never prints tokens, JWTs, or the sim secret.
 */
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import { loadAudioCore } from "../src/audio/core.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";
import { mediaOut, parseMediaFrame } from "../src/telnyx/events.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function simToken(): string {
  const file = process.env.SIM_CALL_TOKEN_FILE?.trim();
  const raw = file ? readFileSync(file, "utf8").trim() : process.env.SIM_CALL_TOKEN?.trim();
  if (!raw || raw.length < 32) throw new Error("set SIM_CALL_TOKEN_FILE or SIM_CALL_TOKEN");
  return raw;
}

function loadWavPcm(path: string): { pcm: Int16Array; sampleRate: number } {
  const buf = readFileSync(path);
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

async function one(opts: { edge: string; to: string; framework: string; wav: string; timeoutMs: number }) {
  const token = simToken();
  const t0 = performance.now();
  const res = await fetch(`${opts.edge}/sim/call`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ to: opts.to, framework: opts.framework }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`sim/call ${res.status} ${raw.slice(0, 80)}`);
  const body = JSON.parse(raw) as { ok?: boolean; callId?: string; framework?: string; gpu?: string; mediaUrl?: string };
  if (!body.mediaUrl) throw new Error("sim/call missing mediaUrl");
  const admitMs = performance.now() - t0;
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, "PCMU", 8000, true);
  const ws = new WebSocket(body.mediaUrl);
  let firstAudioAt: number | undefined;
  let audioBytes = 0;
  let lastAt = 0;
  let secondAt: number | undefined;
  let utteranceEnd: number | undefined;
  const tWs = performance.now();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws open timeout")), opts.timeoutMs);
    ws.once("open", () => { clearTimeout(timer); resolve(); });
    ws.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
  const wsOpenMs = performance.now() - tWs;
  ws.on("message", (data) => {
    const frame = parseMediaFrame(data.toString());
    if (frame.event !== "media") return;
    const pcm = codec.decode(frame.payload);
    audioBytes += pcm.byteLength;
    if (pcm.reduce((sum, sample) => sum + sample * sample, 0) <= pcm.length * 225 ** 2) return;
    const now = performance.now();
    if (firstAudioAt === undefined) firstAudioAt = now;
    else if (secondAt === undefined && utteranceEnd !== undefined && lastAt && now - lastAt > 350) secondAt = now;
    lastAt = now;
  });
  ws.send(JSON.stringify({ event: "start", start: {} }));
  const greetingDeadline = performance.now() + opts.timeoutMs;
  while (performance.now() < greetingDeadline && firstAudioAt === undefined) {
    await new Promise((r) => setTimeout(r, 40));
  }
  if (firstAudioAt === undefined) {
    ws.close();
    throw new Error("timeout waiting for greeting audio");
  }
  const greetingMs = firstAudioAt - t0;
  // Wait for greeting to go quiet, then send the fixture in realtime 20 ms frames.
  const quietDeadline = performance.now() + 8_000;
  while (performance.now() < quietDeadline) {
    if (lastAt && performance.now() - lastAt > 400) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const wav = loadWavPcm(opts.wav);
  // Decode path is 8 kHz PCMU; TelephonyCodec.encode expects 8 kHz PCM.
  // Simple downsample if needed.
  let pcm = wav.pcm;
  if (wav.sampleRate !== 8000) {
    const ratio = wav.sampleRate / 8000;
    const out = new Int16Array(Math.floor(pcm.length / ratio));
    for (let i = 0; i < out.length; i++) out[i] = pcm[Math.floor(i * ratio)]!;
    pcm = out;
  }
  const frame = 160; // 20 ms @ 8 kHz
  const sendPaced = async (slice: Int16Array) => {
    const started = performance.now();
    if (ws.readyState === ws.OPEN) ws.send(mediaOut(codec.encode(slice)));
    const wait = 20 - (performance.now() - started);
    if (wait > 1) await new Promise((r) => setTimeout(r, wait));
  };
  for (let i = 0; i < pcm.length; i += frame) await sendPaced(pcm.subarray(i, i + frame));
  utteranceEnd = performance.now();
  const silence = new Int16Array(frame);
  for (let i = 0; i < 30; i++) await sendPaced(silence);
  const turnDeadline = performance.now() + opts.timeoutMs;
  while (performance.now() < turnDeadline && secondAt === undefined) {
    await new Promise((r) => setTimeout(r, 40));
  }
  try { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ event: "stop" })); } catch { /* already */ }
  ws.close();
  return {
    ok: secondAt !== undefined,
    framework: body.framework,
    gpu: body.gpu,
    admitMs,
    wsOpenMs,
    greetingMs,
    turnMs: secondAt !== undefined ? secondAt - utteranceEnd : undefined,
    error: secondAt === undefined ? "timeout waiting for reply audio" : undefined,
    audioBytes,
  };
}

async function main() {
  const edge = arg("edge", "https://vps.hikd.ai").replace(/\/$/, "");
  const wav = arg("wav", "/workspace/hikd-alex.wav");
  const timeoutMs = Number(arg("timeout", "45000"));
  const concurrency = Number(arg("concurrency", "1"));
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new Error("concurrency must be between 1 and 4 per assistant");
  const routes = [["mastra", arg("mastra-to", "+16285611999")], ["pipecat", arg("pipecat-to", "+16615420572")]] as const;
  console.log(JSON.stringify({ starting: true, edge, wav, callsPerAssistant: concurrency }));
  const results = await Promise.all(routes.flatMap(([framework, to]) => Array.from({ length: concurrency }, (_, i) =>
    one({ edge, to, framework, wav, timeoutMs }).then(row => ({ ...row, attempt: i + 1 })).catch((err) => ({
      ok: false,
      framework,
      attempt: i + 1,
      error: err instanceof Error ? err.message : String(err),
    })),
  )));
  console.log(JSON.stringify({ done: true, results }));
  const failed = results.some((r) => !("ok" in r && r.ok));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
