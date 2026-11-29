/**
 * Latency benchmark against the configured STT, LLM and TTS endpoints.
 *   npm run bench            # 5 rounds
 * Reports per stage: STT on a 2 s utterance, LLM time to first token, TTS time to first
 * sentence audio, plus the estimated mouth-to-ear figure:
 *   end-of-speech detection (TURN_END_SILENCE_MS) + STT + LLM first clause + TTS first chunk + ~60 ms network/jitter buffer.
 */
import { createChain } from "../src/audio/chain.ts";
import { loadAudioCore } from "../src/audio/core.ts";
import { loadConfig } from "../src/config.ts";
import { createCallAgent, llmProviderOptions } from "../src/agent/index.ts";
import { OpenAICompatibleVoice } from "../src/voice/openai-compatible.ts";
import { SentenceChunker } from "../src/session/sentences.ts";

const env = { PUBLIC_MEDIA_URL: "wss://bench.invalid/m", TELNYX_API_KEY: "bench", TELNYX_PUBLIC_KEY: "bench", STREAM_TOKEN_SECRET: "b".repeat(32), MEMORY_HASH_SECRET: "b".repeat(32), ...process.env };
const cfg = loadConfig(env);
const rounds = Number(process.argv[2] ?? 5);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) throw new Error("expected 1–100 rounds");
const voice = new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts });
const agent = createCallAgent({ cfg, name: "Sam", instructions: "You are a phone receptionist. Answer in one short sentence.", tools: {} });

const med = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
};
const assumedCarrierBufferMs = 60;

async function main() {
  // Prime: synthesize a phrase and use it as the STT input so the test needs no fixtures.
  const prompt = await voice.synthesizePcm("Hi, I'd like to book a meeting for next Tuesday afternoon.");
  const core = await loadAudioCore();
  const sttRate = cfg.stt.sampleRate ?? 16000;
  const convert = createChain(core, prompt.sampleRate, sttRate);
  const audio = convert.process(prompt.pcm);
  convert.free();
  const stt: number[] = [], ttft: number[] = [], clause: number[] = [], tts: number[] = [], estimatedTurns: number[] = [];
  for (let i = 0; i < rounds; i++) {
    let t = performance.now();
    const text = await voice.transcribePcm(audio, sttRate);
    if (!text) throw new Error("transcription returned no text");
    const sttMs = performance.now() - t;
    stt.push(sttMs);
    t = performance.now();
    const s = await agent.stream(text, { ...(llmProviderOptions(cfg) ? { providerOptions: llmProviderOptions(cfg) } : {}) });
    const ch = new SentenceChunker();
    let first: string | undefined;
    let gotToken = false;
    for await (const tok of s.textStream as unknown as AsyncIterable<string>) {
      if (!gotToken) {
        ttft.push(performance.now() - t);
        gotToken = true;
      }
      first ??= ch.push(tok)[0];
      if (first) break;
    }
    first ??= ch.flush()[0];
    if (!first || !gotToken) throw new Error("model returned no speakable text");
    const clauseMs = performance.now() - t;
    clause.push(clauseMs);
    t = performance.now();
    let received = false;
    for await (const chunk of voice.streamPcm(first)) {
      if (!received && chunk.pcm.length) {
        const ttsMs = performance.now() - t;
        tts.push(ttsMs);
        estimatedTurns.push(cfg.turn.endSilenceMs + sttMs + clauseMs + ttsMs + assumedCarrierBufferMs);
        received = true;
      }
    }
    if (!received) throw new Error("synthesis returned no samples");
  }
  const r = (n: number) => `${Math.round(n)} ms`;
  console.log(JSON.stringify({ rounds, sttMedian: r(med(stt)), llmFirstTokenMedian: r(med(ttft)), llmFirstClauseMedian: r(med(clause)), ttsFirstChunkMedian: r(med(tts)), endSilenceMs: cfg.turn.endSilenceMs, assumedCarrierBufferMs, estimatedMouthToEar: r(med(estimatedTurns)), target: "800 ms" }, null, 2));
}

main().catch((e) => {
  console.error(String(e?.message ?? e));
  process.exit(1);
});
