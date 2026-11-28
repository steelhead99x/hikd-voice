/** Ed25519 signature checks for Telnyx webhooks and media-stream connections (WebCrypto). */

const enc = new TextEncoder();

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const keyCache = new Map<string, Promise<CryptoKey>>();

/** Import a Telnyx public key: base64 of the raw 32-byte Ed25519 key (as shown in the portal). */
export function importEd25519PublicKey(b64: string): Promise<CryptoKey> {
  let k = keyCache.get(b64);
  if (!k) {
    const raw = base64ToBytes(b64);
    if (raw.length !== 32) return Promise.reject(new Error("Ed25519 public key must be 32 bytes"));
    k = crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "Ed25519" }, false, ["verify"]);
    keyCache.set(b64, k);
  }
  return k;
}

export type SignatureResult = { ok: true } | { ok: false; reason: string };

/**
 * Verify `signature` over `${timestamp}|${payload}` and reject timestamps outside the replay
 * window. Telnyx signs webhooks over the raw body and media WebSockets over the stream URL.
 */
export async function verifyTelnyxSignature(opts: {
  publicKey: string;
  signature: string | null | undefined;
  timestamp: string | null | undefined;
  payload: string;
  toleranceSec?: number;
  nowSec?: number;
}): Promise<SignatureResult> {
  const { signature, timestamp } = opts;
  if (!signature || !timestamp) return { ok: false, reason: "missing signature headers" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "malformed timestamp" };
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = opts.toleranceSec ?? 300;
  if (Math.abs(now - Number(timestamp)) > tolerance) return { ok: false, reason: "timestamp outside replay window" };
  let sig: Uint8Array;
  try {
    sig = base64ToBytes(signature);
  } catch {
    return { ok: false, reason: "malformed signature" };
  }
  if (sig.length !== 64) return { ok: false, reason: "malformed signature" };
  const key = await importEd25519PublicKey(opts.publicKey);
  const ok = await crypto.subtle.verify("Ed25519", key, new Uint8Array(sig), enc.encode(`${timestamp}|${opts.payload}`));
  return ok ? { ok: true } : { ok: false, reason: "bad signature" };
}
