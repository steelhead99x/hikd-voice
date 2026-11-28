/** Stable, non-reversible caller keys for memory: HMAC-SHA256(secret, E.164). */
const enc = new TextEncoder();

export async function hashCaller(secret: string, e164: string): Promise<string> {
  if (secret.length < 32) throw new Error("MEMORY_HASH_SECRET must be at least 32 characters");
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(e164.trim())));
  return `caller_${[...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
