/**
 * hikd-rind-track-01: per-call, per-track, per-epoch AES-128-GCM over MoQ object payloads,
 * implemented entirely with rind (HKDF-SHA256 + AES-128-GCM + X25519 + Ed25519).
 *
 * This is an application profile for hikd-voice, not draft-lcurley-moq-e2ee (encrypted
 * track names). Keys are derived locally from a root secret that never touches the relay,
 * or from an X25519 handshake whose public values may travel on a handshake track but
 * whose shared secret does not.
 *
 * Wire: magic "HKVE" | version=1 | epoch u32le | nonce 12 | ciphertext||tag16
 * AAD:  "hikd-rind-track-01" | 0x00 | broadcast | 0x00 | track | 0x00 | epoch | 0x00 | seq
 */
import type { E2eeProvider, TrackCipher } from "./e2ee.ts";
import { loadRind, type RindCrypto, RIND_KEY_LEN, RIND_NONCE_LEN } from "../crypto/rind.ts";

export const PROFILE_ID = "hikd-rind-track-01";
const MAGIC = Buffer.from("HKVE");
const VERSION = 1;
/** Frames older than this many sequence numbers are refused, whether or not they were seen. */
const REPLAY_WINDOW = 4096;

export class RindTamperError extends Error {
  constructor(message = "rind ciphertext failed authentication") {
    super(message);
    this.name = "RindTamperError";
  }
}

export function encodeAad(broadcast: string, track: string, epoch: number, seq: number): Uint8Array {
  return new TextEncoder().encode(`${PROFILE_ID}\0${broadcast}\0${track}\0${epoch}\0${seq}`);
}

export function deriveCallKey(rind: RindCrypto, rootSecret: Uint8Array, callId: string): Uint8Array {
  return rind.hkdfSha256(rootSecret, new TextEncoder().encode(callId), new TextEncoder().encode(`${PROFILE_ID}/call`), 32);
}

export function deriveTrackKey(rind: RindCrypto, callKey: Uint8Array, track: string, epoch: number): Uint8Array {
  const info = new TextEncoder().encode(`${PROFILE_ID}/track/${track}/epoch/${epoch}`);
  return rind.hkdfSha256(callKey, new Uint8Array(0), info, RIND_KEY_LEN);
}

/** Derive a call key from an X25519 shared secret (browser or enrolled peer). The shared secret never goes on the wire. */
export function deriveCallKeyFromAgreement(rind: RindCrypto, sharedSecret: Uint8Array, callId: string): Uint8Array {
  return rind.hkdfSha256(sharedSecret, new TextEncoder().encode(callId), new TextEncoder().encode(`${PROFILE_ID}/x25519-call`), 32);
}

export function packSealed(epoch: number, nonce: Uint8Array, ciphertextAndTag: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + 1 + 4 + RIND_NONCE_LEN + ciphertextAndTag.length);
  out.set(MAGIC, 0);
  out[4] = VERSION;
  new DataView(out.buffer, out.byteOffset).setUint32(5, epoch, true);
  out.set(nonce, 9);
  out.set(ciphertextAndTag, 21);
  return out;
}

export function unpackSealed(payload: Uint8Array): { epoch: number; nonce: Uint8Array; ciphertextAndTag: Uint8Array } {
  if (payload.length < 21 + 16) throw new RindTamperError("sealed frame too short");
  if (payload[0] !== MAGIC[0] || payload[1] !== MAGIC[1] || payload[2] !== MAGIC[2] || payload[3] !== MAGIC[3]) {
    throw new RindTamperError("not a hikd-rind-track-01 frame");
  }
  if (payload[4] !== VERSION) throw new RindTamperError(`unsupported rind profile version ${payload[4]}`);
  const epoch = new DataView(payload.buffer, payload.byteOffset).getUint32(5, true);
  return { epoch, nonce: payload.slice(9, 21), ciphertextAndTag: payload.slice(21) };
}

export function looksLikePlaintextEnvelope(payload: Uint8Array): boolean {
  return payload.length >= 4 && payload[0] === 0x48 && payload[1] === 0x4b && payload[2] === 0x56 && payload[3] === 0x31; // HKV1
}

export class RindTrackCipher implements TrackCipher {
  #epoch: number;
  #seq = 0;
  #seen = new Set<number>();
  #highest = -1;
  #openEpoch: number;
  #key?: { epoch: number; value: Uint8Array };
  constructor(
    private readonly rind: RindCrypto,
    private readonly callKey: Uint8Array,
    private readonly broadcast: string,
    private readonly track: string,
    epoch = 0,
  ) {
    this.#epoch = epoch;
    this.#openEpoch = epoch;
  }

  get epoch(): number {
    return this.#epoch;
  }

  rotate(): number {
    this.#epoch += 1;
    this.#seq = 0;
    return this.#epoch;
  }

  #trackKey(epoch: number): Uint8Array {
    if (this.#key?.epoch !== epoch) this.#key = { epoch, value: deriveTrackKey(this.rind, this.callKey, this.track, epoch) };
    return this.#key.value;
  }

  seal(plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
    const seq = this.#seq++;
    const key = this.#trackKey(this.#epoch);
    const nonce = this.rind.randomBytes(RIND_NONCE_LEN);
    const bound = aad.length ? aad : encodeAad(this.broadcast, this.track, this.#epoch, seq);
    const ct = this.rind.seal(key, nonce, bound, plaintext);
    // prepend seq so the opener can rebuild AAD when the caller didn't pass a custom one
    const packed = packSealed(this.#epoch, nonce, ct);
    const withSeq = new Uint8Array(4 + packed.length);
    new DataView(withSeq.buffer).setUint32(0, seq, true);
    withSeq.set(packed, 4);
    return withSeq;
  }

  open(ciphertext: Uint8Array, aad: Uint8Array): Uint8Array {
    if (ciphertext.length < 4) throw new RindTamperError("sealed frame too short");
    if (looksLikePlaintextEnvelope(ciphertext)) throw new RindTamperError("refusing plaintext MoQ payload");
    const seq = new DataView(ciphertext.buffer, ciphertext.byteOffset).getUint32(0, true);
    const { epoch, nonce, ciphertextAndTag } = unpackSealed(ciphertext.slice(4));
    if (epoch < this.#openEpoch) throw new RindTamperError("rind frame from a retired epoch");
    if (epoch === this.#openEpoch && (this.#seen.has(seq) || seq <= this.#highest - REPLAY_WINDOW)) throw new RindTamperError("replayed rind frame");
    const key = this.#trackKey(epoch);
    const bound = aad.length ? aad : encodeAad(this.broadcast, this.track, epoch, seq);
    let plaintext: Uint8Array;
    try {
      plaintext = this.rind.open(key, nonce, bound, ciphertextAndTag);
    } catch (err) {
      throw new RindTamperError(err instanceof Error ? err.message : "authentication failed");
    }
    // Only an authentic frame may use up a sequence number or move us to the sender's new epoch.
    if (epoch > this.#openEpoch) {
      this.#openEpoch = epoch;
      this.#seen.clear();
      this.#highest = -1;
    }
    this.#seen.add(seq);
    this.#highest = Math.max(this.#highest, seq);
    if (this.#seen.size > REPLAY_WINDOW) this.#seen.delete(this.#seen.values().next().value!);
    return plaintext;
  }
}

export class RindE2eeProvider implements E2eeProvider {
  readonly name = "rind";
  constructor(
    private readonly rind: RindCrypto,
    private readonly callKey: Uint8Array,
    private readonly broadcast: string,
  ) {}

  async trackCipher(_broadcast: string, track: string): Promise<TrackCipher> {
    return new RindTrackCipher(this.rind, this.callKey, this.broadcast || _broadcast, track);
  }
}

export async function rindProviderFromRoot(opts: { rootSecret: Uint8Array; callId: string; broadcast: string }): Promise<RindE2eeProvider> {
  const rind = await loadRind();
  const callKey = deriveCallKey(rind, opts.rootSecret, opts.callId);
  return new RindE2eeProvider(rind, callKey, opts.broadcast);
}

export function parseRootSecret(value: string | undefined): Uint8Array {
  const raw = value?.trim();
  if (!raw) throw new Error("E2EE_ROOT_SECRET is required for MoQ media; it must never be committed or sent to moq.pro");
  if (raw.startsWith("hex:")) {
    const hex = raw.slice(4).replace(/\s+/g, "");
    if (hex.length < 64 || hex.length % 2 || !/^[0-9a-f]+$/i.test(hex)) throw new Error("E2EE_ROOT_SECRET hex: value must be at least 32 bytes of hexadecimal");
    return Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  }
  const buf = Buffer.from(raw, "utf8");
  if (buf.length < 32) throw new Error("E2EE_ROOT_SECRET must be at least 32 characters (or hex: plus 32 bytes)");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Request and response track ciphers for one call. The root secret never goes to the relay. */
export function callTrackCiphers(rind: RindCrypto, rootSecret: Uint8Array, callId: string): { request: RindTrackCipher; response: RindTrackCipher } {
  const callKey = deriveCallKey(rind, rootSecret, callId);
  return {
    request: new RindTrackCipher(rind, callKey, `hikd-voice/session/${callId}/request`, "media"),
    response: new RindTrackCipher(rind, callKey, `hikd-voice/session/${callId}/response`, "media"),
  };
}
