import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createChain } from "../audio/chain.ts";
import type { AudioCore } from "../audio/core.ts";
import type { Logger } from "../security/redact.ts";

export interface RecordingConfig {
  spoolDir: string;
  accountId?: string;
  gatewayUrl?: string;
  token: string;
  ffmpeg?: string;
  from: string;
  to: string;
}

export const recordingNotice = "May I record this call for quality review and email the audio to the owner? Say yes to agree, or no to continue without recording.";

export function recordingConsent(text: string): "accept" | "decline" | undefined {
  const answer = text.trim().toLowerCase().replace(/[.!?]+$/, "").trim();
  if (/^(?:yes(?:[,.]? (?:please|i agree|i consent|i do|you can record))?|i (?:agree|consent))$/.test(answer)) return "accept";
  if (/^(?:no(?:,? (?:thanks|thank you|i do not consent))?|i (?:do not|don't) consent|continue without recording)$/.test(answer)) return "decline";
}

export function stopRecordingRequested(text: string): boolean {
  return /^(?:please )?(?:stop (?:the )?recording|stop recording (?:me|this call)|i (?:withdraw|revoke) my consent)(?: please)?[.!?]?$/i.test(text.trim());
}

const rate = 8_000;
const WAV_HEADER_BYTES = 58;

/** G.711 mu-law, stereo. Caller is left, assistant is right. */
function stereoWav(channels: [Uint8Array, Uint8Array], samples: number): Buffer {
  const size = samples * 2;
  const wav = Buffer.alloc(WAV_HEADER_BYTES + size);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(18, 16);
  wav.writeUInt16LE(7, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("fact", 38);
  wav.writeUInt32LE(4, 42);
  wav.writeUInt32LE(samples, 46);
  wav.write("data", 50);
  wav.writeUInt32LE(size, 54);
  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < samples; i++) {
    wav[offset++] = channels[0][i]!;
    wav[offset++] = channels[1][i]!;
  }
  return wav;
}

type SendOutcome = "accepted" | "retry" | "rejected" | "uncertain";

export function encodeRecordingOpus(wav: Buffer, ffmpeg = "ffmpeg"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const encoder = spawn(ffmpeg, ["-nostdin", "-loglevel", "error", "-i", "pipe:0", "-map_metadata", "-1",
      "-c:a", "libopus", "-application", "voip", "-b:a", "32k", "-f", "opus", "pipe:1"],
    { stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.timeout(30_000) });
    const chunks: Buffer[] = [];
    let length = 0;
    encoder.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 8 * 1024 * 1024) {
        encoder.kill();
        return;
      }
      chunks.push(chunk);
    });
    encoder.once("error", reject);
    encoder.stdin.on("error", reject);
    encoder.once("close", (code) => {
      const bytes = Buffer.concat(chunks);
      if (code !== 0 || bytes.toString("ascii", 0, 4) !== "OggS" || !bytes.subarray(0, 128).includes("OpusHead")) {
        reject(new Error("Opus recording encoding failed"));
      } else resolve(bytes);
    });
    encoder.stdin.end(wav);
  });
}

export async function sendRecordingEmail(cfg: RecordingConfig, id: string, opus: Buffer, fetchImpl = fetch): Promise<SendOutcome> {
  try {
    if (cfg.gatewayUrl) {
      const response = await fetchImpl(cfg.gatewayUrl, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: "Bearer " + cfg.token, "content-type": "audio/ogg",
          "x-recording-id": id, "x-recording-from": cfg.from, "x-recording-to": cfg.to,
        },
        body: new Uint8Array(opus),
      });
      if (response.status === 202) return "accepted";
      if (response.status === 429) return "retry";
      return response.status >= 500 || response.status === 408 ? "uncertain" : "rejected";
    }
    const res = await fetchImpl("https://api.cloudflare.com/client/v4/accounts/" + cfg.accountId + "/email/sending/send", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: "Bearer " + cfg.token, "content-type": "application/json" },
      body: JSON.stringify({
        from: cfg.from,
        to: cfg.to,
        subject: "Voice assistant call recording",
        text: "The attached Opus recording contains the call audio after the caller gave recording consent. The caller is on the left channel and the assistant is on the right.",
        headers: { "X-Recording-ID": id },
        attachments: [{ type: "audio/ogg", disposition: "attachment", filename: "call-" + id + ".opus", content: opus.toString("base64") }],
      }),
    });
    if (res.status === 429) return "retry";
    if (res.status >= 500 || res.status === 408) return "uncertain";
    if (!res.ok) return "rejected";
    const json = await res.json() as { success?: boolean; result?: { delivered?: string[]; queued?: string[] } };
    const accepted = [...(json.result?.delivered ?? []), ...(json.result?.queued ?? [])];
    return json.success && accepted.some(email => email.toLowerCase() === cfg.to.toLowerCase()) ? "accepted" : "rejected";
  } catch {
    return "uncertain";
  }
}

/** The outbox is private and can be shared by workers on one filesystem. */
export class RecordingOutbox {
  #timer?: ReturnType<typeof setTimeout>;
  #running?: Promise<void>;
  #closing = false;
  readonly #pending = new Set<Promise<void>>();
  readonly #dir: string;

  constructor(private readonly cfg: RecordingConfig, private readonly log: Logger, private readonly fetchImpl = fetch,
    private readonly encode = encodeRecordingOpus) {
    const mailbox = createHash("sha256").update(JSON.stringify([cfg.accountId, cfg.gatewayUrl, cfg.from, cfg.to])).digest("hex");
    this.#dir = join(cfg.spoolDir, mailbox);
    this.#schedule(1_000);
  }

  enqueue(wav: Buffer): Promise<void> {
    const pending = this.#write(wav).finally(() => this.#pending.delete(pending));
    this.#pending.add(pending);
    return pending;
  }

  async #write(wav: Buffer): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const id = new Date().toISOString().replace(/[:.]/g, "-") + "-" + crypto.randomUUID();
    await writeFile(join(this.#dir, id + ".tmp"), wav, { mode: 0o600, flag: "wx" });
    await rename(join(this.#dir, id + ".tmp"), join(this.#dir, id + ".wav"));
    this.#schedule(500);
  }

  #schedule(ms: number) {
    if (this.#closing) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (!this.#running) {
        this.#running = this.drain().catch(() => this.log("error", "recording outbox error"))
          .finally(() => { this.#running = undefined; });
      }
      this.#schedule(30_000);
    }, ms).unref();
  }

  async drain() {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.#dir, { withFileTypes: true });
    for (const file of entries.filter(entry => entry.isFile() && entry.name.endsWith(".wav"))) {
      const id = file.name.slice(0, -4);
      const source = join(this.#dir, file.name);
      const claim = join(this.#dir, id + ".sending");
      try {
        await rename(source, claim);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      let opus: Buffer;
      try {
        opus = await this.encode(await readFile(claim), this.cfg.ffmpeg);
      } catch {
        await rename(claim, join(this.#dir, id + ".wav"));
        this.log("error", "recording Opus encoding failed", { id });
        continue; // one unreadable file must not hold back the recordings after it
      }
      const result = await sendRecordingEmail(this.cfg, id, opus, this.fetchImpl);
      if (result === "accepted") {
        await unlink(claim);
        this.log("info", "recording email accepted", { id });
        continue;
      }
      const suffix = result === "retry" ? ".wav" : "." + result;
      await rename(claim, join(this.#dir, id + suffix));
      this.log(result === "retry" ? "warn" : "error", "recording email delivery", { id, result });
      if (result === "retry") break;
    }
  }

  async close() {
    this.#closing = true;
    clearTimeout(this.#timer);
    await Promise.allSettled(this.#pending);
    await this.#running;
  }
}

const outboxes = new WeakMap<RecordingConfig, RecordingOutbox>();

export function recordingOutbox(cfg: RecordingConfig, log: Logger): RecordingOutbox {
  let box = outboxes.get(cfg);
  if (!box) outboxes.set(cfg, box = new RecordingOutbox(cfg, log));
  return box;
}

/** Keep only post-consent PCM. Relative placement preserves pauses and overlaps. */
export class CallRecording {
  readonly #started = performance.now();
  readonly #channels: [Uint8Array, Uint8Array];
  readonly #at = [0, 0];
  readonly #convert: [ReturnType<typeof createChain>, ReturnType<typeof createChain>];
  #finished = false;

  constructor(private readonly core: AudioCore, inputRate: number, seconds: number, private readonly outbox: RecordingOutbox) {
    const samples = rate * (seconds + 12);
    this.#channels = [new Uint8Array(samples).fill(0xff), new Uint8Array(samples).fill(0xff)];
    this.#convert = [createChain(core, inputRate, rate), createChain(core, inputRate, rate)];
  }

  capture(channel: 0 | 1, pcm: Int16Array) {
    if (this.#finished || !pcm.length) return;
    const track = this.#channels[channel];
    const data = this.core.ulawEncode(this.#convert[channel].process(pcm));
    const now = Math.round((performance.now() - this.#started) * rate / 1000);
    const at = Math.max(this.#at[channel]!, now - (channel === 0 ? data.length : 0));
    if (at >= track.length) return;
    const part = data.subarray(0, track.length - at);
    track.set(part, at);
    this.#at[channel] = at + part.length;
  }

  async finish() {
    if (this.#finished) return;
    this.#finished = true;
    for (const convert of this.#convert) convert.free();
    const samples = Math.max(...this.#at);
    if (samples) await this.outbox.enqueue(stereoWav(this.#channels, samples));
  }
}
