import { DurableObject } from "cloudflare:workers";

export interface Env {
  HIKD_VOICE_EDGE: DurableObjectNamespace;
  MOQ_RELAY_JWT: string;
  E2EE_ROOT_SECRET: string;
  TELNYX_API_KEY: string;
  TELNYX_PUBLIC_KEY: string;
  STREAM_TOKEN_SECRET: string;
  MEMORY_HASH_SECRET: string;
  SIM_CALL_TOKEN: string;
}

function containerEnv(env: Env): Record<string, string> {
  return {
    HOST: "0.0.0.0",
    PORT: "8080",
    NODE_ENV: "production",
    PUBLIC_MEDIA_URL: "wss://vps.hikd.ai/telnyx/media",
    MOQ_RELAY_URL: "https://cdn.moq.pro/hikd",
    MOQ_PRO_PROJECT: "hikd",
    MOQ_RELAY_JWT: env.MOQ_RELAY_JWT,
    E2EE_ROOT_SECRET: env.E2EE_ROOT_SECRET,
    TELNYX_API_KEY: env.TELNYX_API_KEY,
    TELNYX_PUBLIC_KEY: env.TELNYX_PUBLIC_KEY,
    TELNYX_STREAM_CODEC: "PCMU",
    STREAM_TOKEN_SECRET: env.STREAM_TOKEN_SECRET,
    MEMORY_HASH_SECRET: env.MEMORY_HASH_SECRET,
    MEMORY_DB_URL: "file:/tmp/hikd-edge-memory.db",
    STT_BASE_URL: "https://stt.invalid.hikd.ai/v1",
    STT_MODEL: "whisper-1",
    TTS_BASE_URL: "https://tts.invalid.hikd.ai/v1",
    TTS_MODEL: "kokoro",
    LLM_BASE_URL: "https://llm.invalid.hikd.ai/v1",
    LLM_MODEL: "qwen3-4b-instruct-2507",
    ALLOWED_NUMBERS: "+16285611999,+12138741086,+16615420572,+17472917012",
    NUMBER_TEMPLATES: "+16285611999=kds-assistant,+12138741086=kds-assistant,+16615420572=kds-assistant,+17472917012=kds-assistant",
    NUMBER_FRAMEWORKS: "+16285611999=mastra,+12138741086=mastra,+16615420572=pipecat,+17472917012=pipecat",
    ALLOW_SIMULATED_CALLS: "true",
    SIM_CALL_TOKEN: env.SIM_CALL_TOKEN,
  };
}

const INACTIVITY_MS = 6 * 60 * 60 * 1000; // API max is 6 hours

export class HikdVoiceEdge extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private async startAndWait(): Promise<NonNullable<DurableObject["ctx"]["container"]>> {
    const container = this.ctx.container;
    if (!container) throw new Error("container binding missing");
    if (!container.running) {
      container.start({
        image: container.images.base,
        enableInternet: true,
        instance: "basic",
        env: containerEnv(this.env),
      });
    }
    try {
      await container.setInactivityTimeout(INACTIVITY_MS);
    } catch {
      /* already set or not yet running */
    }
    const port = container.getTcpPort(8080);
    let last: unknown;
    for (let i = 0; i < 80; i++) {
      try {
        const res = await port.fetch("http://container/healthz", { signal: AbortSignal.timeout(1500) });
        await res.body?.cancel();
        if (res.ok) return container;
        last = new Error(`healthz ${res.status}`);
      } catch (err) {
        last = err;
      }
      await scheduler.wait(250);
    }
    throw new Error(`container did not become ready: ${String(last)}`);
  }

  async fetch(request: Request): Promise<Response> {
    const container = await this.startAndWait();
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return container.getTcpPort(8080).fetch(forwarded);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = env.HIKD_VOICE_EDGE.idFromName("vps");
    return env.HIKD_VOICE_EDGE.get(id).fetch(request);
  },
};
