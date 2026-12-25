/**
 * Keep STT, LLM and TTS hot on the always-on GPU (gaming-001, with Alienware as backup).
 * Preload at startup and ping on an interval so the first real call is not a 10s cold start.
 */
import type { Config } from "../config.ts";
import { OpenAICompatibleVoice } from "../voice/openai-compatible.ts";
import { createCallAgent, llmProviderOptions } from "../agent/index.ts";

export interface WarmStatus {
  stt: boolean;
  llm: boolean;
  tts: boolean;
  warm: boolean;
  lastMs?: number;
  error?: string;
}

const PING_TEXT = "ready";
/** A model that hangs must turn the heartbeat unhealthy, not leave the last good status in place. */
const LLM_TIMEOUT_MS = 60_000;

export async function warmupModels(cfg: Config): Promise<WarmStatus> {
  const started = performance.now();
  const status: WarmStatus = { stt: false, llm: false, tts: false, warm: false };
  try {
    const voice = new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts });
    const tts = await voice.synthesizePcm(PING_TEXT);
    status.tts = tts.pcm.length > 0;
    const sttRate = cfg.stt.sampleRate ?? 16000;
    const said = await voice.transcribePcm(tts.pcm, tts.sampleRate || sttRate);
    status.stt = typeof said === "string"; // even empty is a live endpoint
    const agent = createCallAgent({ cfg, name: "warmup", instructions: "Reply with the single word ready.", tools: {} });
    const stream = await agent.stream("Say ready.", { abortSignal: AbortSignal.timeout(LLM_TIMEOUT_MS), ...(llmProviderOptions(cfg) ? { providerOptions: llmProviderOptions(cfg) } : {}) });
    let got = false;
    for await (const tok of stream.textStream as unknown as AsyncIterable<string>) {
      if (tok) {
        got = true;
        break;
      }
    }
    status.llm = got;
    status.warm = status.stt && status.llm && status.tts;
    status.lastMs = Math.round(performance.now() - started);
    return status;
  } catch (err) {
    status.error = err instanceof Error ? err.message : String(err);
    status.lastMs = Math.round(performance.now() - started);
    return status;
  }
}

export function startKeepWarm(cfg: Config, onStatus: (status: WarmStatus) => void, intervalMs = cfg.gpu?.keepWarmMs ?? 30_000): { stop: () => void; latest: () => WarmStatus } {
  let latest: WarmStatus = { stt: false, llm: false, tts: false, warm: false };
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    latest = await warmupModels(cfg);
    onStatus(latest);
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    latest: () => latest,
  };
}
