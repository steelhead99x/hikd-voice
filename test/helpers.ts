import { loadConfig, type Config } from "../src/config.ts";

export const SECRET = "x".repeat(40);

export async function ed25519Pair() {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const pub = Buffer.from(raw).toString("base64");
  const sign = async (ts: string, payload: string) =>
    Buffer.from(new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(`${ts}|${payload}`)))).toString("base64");
  return { pub, sign };
}

export function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PUBLIC_MEDIA_URL: "wss://voice.example.test/telnyx/media",
    TELNYX_API_KEY: "KEY_TEST",
    TELNYX_PUBLIC_KEY: "AAAA",
    STREAM_TOKEN_SECRET: SECRET,
    MEMORY_HASH_SECRET: SECRET,
    MEMORY_DB_URL: "file::memory:",
    STT_BASE_URL: "https://stt.example.test/v1",
    STT_MODEL: "whisper",
    TTS_BASE_URL: "https://tts.example.test/v1",
    TTS_MODEL: "kokoro",
    LLM_BASE_URL: "https://llm.example.test/v1",
    LLM_MODEL: "local-model",
    ...extra,
  };
}

export function testConfig(extra: Record<string, string> = {}): Config {
  return loadConfig(baseEnv(extra));
}
