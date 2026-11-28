/**
 * Short-lived, per-call media tokens.
 *
 * When the agent answers a call it puts a token in the media `stream_url`. The token is an
 * HMAC-SHA256 over `v1.<callControlId>.<expiresAt>.<nonce>` with a server secret, so it is
 * bound to one call and expires within seconds. The server also tracks it:
 *
 * - First connection must arrive before `expiresAt` (default TTL 30 s).
 * - After the first connection the token is consumed. Telnyx reconnects reuse the exact same
 *   stream URL, so a consumed token is accepted again only while that call is still live and
 *   no other socket holds it. `strictSingleUse` turns reconnects off entirely.
 */

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg))));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export interface StreamToken {
  callControlId: string;
  expiresAt: number;
  nonce: string;
  sig: string;
}

export async function mintStreamToken(secret: string, callControlId: string, ttlSec = 30, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  if (secret.length < 32) throw new Error("stream token secret must be at least 32 characters");
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const expiresAt = nowSec + ttlSec;
  const sig = await hmac(secret, `v1.${callControlId}.${expiresAt}.${nonce}`);
  return `v1.${expiresAt}.${nonce}.${sig}`;
}

export type TokenCheck = { ok: true; token: StreamToken } | { ok: false; reason: string };

export async function checkStreamToken(secret: string, callControlId: string, token: string | null): Promise<TokenCheck> {
  if (!token) return { ok: false, reason: "missing token" };
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return { ok: false, reason: "malformed token" };
  const [, exp, nonce, sig] = parts as [string, string, string, string];
  if (!/^\d{1,12}$/.test(exp)) return { ok: false, reason: "malformed token" };
  const expected = await hmac(secret, `v1.${callControlId}.${exp}.${nonce}`);
  if (!timingSafeEqual(expected, sig)) return { ok: false, reason: "bad token signature" };
  return { ok: true, token: { callControlId, expiresAt: Number(exp), nonce, sig } };
}

/** Tracks token use so a token works once, plus Telnyx reconnects for the same live call. */
export class StreamTokenLedger {
  #used = new Map<string, { callControlId: string; live: boolean; connected: boolean; usedAt: number }>();

  constructor(private readonly opts: { strictSingleUse?: boolean; maxEntries?: number } = {}) {}

  /** Decide whether a verified token may open a socket now. Call `release` when it closes. */
  admit(token: StreamToken, nowSec = Math.floor(Date.now() / 1000)): { ok: true; reconnect: boolean } | { ok: false; reason: string } {
    const entry = this.#used.get(token.nonce);
    if (!entry) {
      if (nowSec > token.expiresAt) return { ok: false, reason: "token expired" };
      this.#gc();
      this.#used.set(token.nonce, { callControlId: token.callControlId, live: true, connected: true, usedAt: nowSec });
      return { ok: true, reconnect: false };
    }
    if (this.opts.strictSingleUse) return { ok: false, reason: "token already used" };
    if (!entry.live) return { ok: false, reason: "call ended" };
    if (entry.connected) return { ok: false, reason: "token in use" };
    entry.connected = true;
    return { ok: true, reconnect: true };
  }

  release(nonce: string): void {
    const e = this.#used.get(nonce);
    if (e) e.connected = false;
  }

  /** The call hung up: no more reconnects with any of its tokens. */
  endCall(callControlId: string): void {
    for (const e of this.#used.values()) if (e.callControlId === callControlId) e.live = false;
  }

  #gc() {
    const max = this.opts.maxEntries ?? 10_000;
    if (this.#used.size < max) return;
    for (const [k, e] of this.#used) {
      if (!e.live) this.#used.delete(k);
      if (this.#used.size < max / 2) break;
    }
  }
}
