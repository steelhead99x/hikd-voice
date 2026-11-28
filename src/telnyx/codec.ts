/** Telnyx media payloads (base64 RTP payload, no header) ⇄ 16-bit PCM, via the Rust core. */
import type { AudioCore } from "../audio/core.ts";
import type { TelephonyEncoding } from "../config.ts";
import { base64ToBytes, bytesToBase64 } from "../security/ed25519.ts";

export class TelephonyCodec {
  constructor(
    private readonly core: AudioCore,
    readonly encoding: TelephonyEncoding,
    readonly sampleRate: number,
    private readonly l16BigEndian = true,
  ) {}

  /** Samples per 20 ms frame at the telephony rate. */
  get frameSamples(): number {
    return (this.sampleRate / 1000) * 20;
  }

  decode(payloadB64: string): Int16Array {
    const bytes = base64ToBytes(payloadB64);
    switch (this.encoding) {
      case "PCMU":
        return this.core.ulawDecode(bytes);
      case "PCMA":
        return this.core.alawDecode(bytes);
      case "L16":
        return this.core.l16Decode(bytes, this.l16BigEndian);
    }
  }

  encode(pcm: Int16Array): string {
    switch (this.encoding) {
      case "PCMU":
        return bytesToBase64(this.core.ulawEncode(pcm));
      case "PCMA":
        return bytesToBase64(this.core.alawEncode(pcm));
      case "L16":
        return bytesToBase64(this.core.l16Encode(pcm, this.l16BigEndian));
    }
  }
}
