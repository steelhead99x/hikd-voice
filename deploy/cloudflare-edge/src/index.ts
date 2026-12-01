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
const ENV_GEN_KEY = "container_env_generation";
/**
 * Live Durable Object name. Keep this off the retired name "vps": that instance
 * was SIGKILL'd after a stale offer-publisher conflict, but the object record
 * cannot be deleted via the API (405) and must never be start()ed again.
 */
const LIVE_DO_NAME = "vps-20261130-telnyx";

/** Hash the immutable image reference and the runtime environment. Never log this value. */
async function containerFingerprint(image: string, env: Record<string, string>): Promise<string> {
  const canonical = JSON.stringify([image, Object.keys(env).sort().map((key) => [key, env[key]])]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type EdgeContainer = NonNullable<DurableObject["ctx"]["container"]>;

export class HikdVoiceEdge extends DurableObject<Env> {
  private startup?: Promise<EdgeContainer>;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private ready(): Promise<EdgeContainer> {
    return this.startup ??= this.startAndWait().finally(() => { this.startup = undefined; });
  }

  private async startAndWait(): Promise<EdgeContainer> {
    const container = this.ctx.container;
    if (!container) throw new Error("container binding missing");
    const image = container.images.base;
    const env = containerEnv(this.env);
    const gen = await containerFingerprint(image, env);
    const prev = await this.ctx.storage.get<string>(ENV_GEN_KEY);
    if (container.running && prev !== gen) {
      const c = container as typeof container & { destroy?: () => Promise<void> };
      try {
        if (typeof c.destroy === "function") await c.destroy();
        else await container.setInactivityTimeout(1000);
      } catch {
        /* still wait for running to clear */
      }
      for (let i = 0; i < 40 && container.running; i++) await scheduler.wait(250);
      if (container.running) throw new Error("container did not recycle after image or env change");
    }
    if (!container.running) {
      container.start({
        image,
        enableInternet: true,
        instance: "basic",
        env,
      });
      await this.ctx.storage.put(ENV_GEN_KEY, gen);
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
    const container = await this.ready();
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
    const id = env.HIKD_VOICE_EDGE.idFromName(LIVE_DO_NAME);
    return env.HIKD_VOICE_EDGE.get(id).fetch(request);
  },
};
