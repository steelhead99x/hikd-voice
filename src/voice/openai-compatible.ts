/**
 * A Mastra voice provider for any OpenAI-compatible speech server:
 * `POST {baseUrl}/audio/transcriptions` (speech-to-text) and `POST {baseUrl}/audio/speech`
 * (text-to-speech). Works with self-hosted servers such as speaches / faster-whisper for STT
 * and Kokoro-FastAPI for TTS, or with OpenAI itself.
 *
 * `@mastra/voice-openai` does not take a base URL or custom headers, so this extends
 * Mastra's documented `MastraVoice` base class instead. Extra headers (for example Cloudflare
 * Access service-token headers) go on every request. Besides the Mastra stream interface it
 * offers `transcribePcm` / `synthesizePcm`, which the phone pipeline uses to skip re-encoding.
 */
import { Readable } from "node:stream";
import { MastraVoice } from "@mastra/core/voice";
import { decodeWav, downmix, encodeWav, pcm16le } from "../audio/wav.ts";

export interface SpeechEndpoint {
  baseUrl: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface OpenAICompatibleVoiceConfig {
  listening: SpeechEndpoint & { language?: string };
  speech: SpeechEndpoint & { voice: string; format?: "wav" | "pcm"; pcmSampleRate?: number };
  timeoutMs?: number;
  /** Largest TTS response accepted, in bytes. */
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw new Error(`response too large (${len} bytes)`);
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

async function streamToBytes(s: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const c of s as AsyncIterable<Buffer | string>) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return new Uint8Array(Buffer.concat(chunks));
}

export class OpenAICompatibleVoice extends MastraVoice {
  readonly #cfg: OpenAICompatibleVoiceConfig;
  readonly #fetch: typeof fetch;

  constructor(cfg: OpenAICompatibleVoiceConfig) {
    super({
      name: "openai-compatible",
      listeningModel: { name: cfg.listening.model, apiKey: cfg.listening.apiKey },
      speechModel: { name: cfg.speech.model, apiKey: cfg.speech.apiKey },
      speaker: cfg.speech.voice,
    });
    this.#cfg = cfg;
    this.#fetch = cfg.fetch ?? fetch;
  }

  #headers(ep: SpeechEndpoint): Record<string, string> {
    return { ...(ep.headers ?? {}), ...(ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {}) };
  }

  #signal(signal?: AbortSignal): AbortSignal {
    const t = AbortSignal.timeout(this.#cfg.timeoutMs ?? 15_000);
    return signal ? AbortSignal.any([t, signal]) : t;
  }

  /** Speech-to-text on raw mono PCM16. */
  async transcribePcm(pcm: Int16Array, sampleRate: number, signal?: AbortSignal): Promise<string> {
    return this.#transcribe(encodeWav(pcm, sampleRate), "audio.wav", signal);
  }

  async #transcribe(file: Uint8Array, filename: string, signal?: AbortSignal): Promise<string> {
    const ep = this.#cfg.listening;
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(file)], { type: "audio/wav" }), filename);
    form.set("model", ep.model);
    form.set("response_format", "json");
    if (ep.language) form.set("language", ep.language);
    const res = await this.#fetch(`${ep.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: this.#headers(ep),
      body: form,
      signal: this.#signal(signal),
    });
    if (!res.ok) throw new Error(`stt failed: HTTP ${res.status}`);
    const j = (await res.json()) as { text?: unknown };
    return typeof j.text === "string" ? j.text.trim() : "";
  }

  /** Text-to-speech to raw mono PCM16 at the server's rate. */
  async synthesizePcm(text: string, signal?: AbortSignal, speaker?: string): Promise<{ pcm: Int16Array; sampleRate: number }> {
    const ep = this.#cfg.speech;
    const format = ep.format ?? "wav";
    const res = await this.#fetch(`${ep.baseUrl}/audio/speech`, {
      method: "POST",
      headers: { ...this.#headers(ep), "content-type": "application/json" },
      body: JSON.stringify({ model: ep.model, input: text, voice: speaker ?? ep.voice, response_format: format }),
      signal: this.#signal(signal),
    });
    if (!res.ok) throw new Error(`tts failed: HTTP ${res.status}`);
    const bytes = await readCapped(res, this.#cfg.maxResponseBytes ?? 20 * 1024 * 1024);
    if (format === "pcm") return { pcm: pcm16le(bytes), sampleRate: ep.pcmSampleRate ?? 24000 };
    const wav = decodeWav(bytes);
    return { pcm: downmix(wav.pcm, wav.channels), sampleRate: wav.sampleRate };
  }

  // ---- MastraVoice interface ----

  async speak(input: string | NodeJS.ReadableStream, options?: { speaker?: string }): Promise<NodeJS.ReadableStream> {
    const text = typeof input === "string" ? input : new TextDecoder().decode(await streamToBytes(input));
    const { pcm, sampleRate } = await this.synthesizePcm(text, undefined, options?.speaker);
    return Readable.from([Buffer.from(encodeWav(pcm, sampleRate))]);
  }

  async listen(audioStream: NodeJS.ReadableStream | unknown, options?: { filetype?: string }): Promise<string> {
    const bytes = await streamToBytes(audioStream as NodeJS.ReadableStream);
    return this.#transcribe(bytes, `audio.${options?.filetype ?? "wav"}`);
  }

  async getSpeakers(): Promise<Array<{ voiceId: string }>> {
    return [{ voiceId: this.#cfg.speech.voice }];
  }
}
