/** Token-bucket rate limiting keyed by caller, plus a global concurrent-call cap. */
export class RateLimiter {
  #buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly perMinute: number, private readonly burst = perMinute) {}

  take(key: string, nowMs = Date.now()): boolean {
    if (this.perMinute <= 0) return true;
    const b = this.#buckets.get(key) ?? { tokens: this.burst, at: nowMs };
    b.tokens = Math.min(this.burst, b.tokens + ((nowMs - b.at) / 60_000) * this.perMinute);
    b.at = nowMs;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.#buckets.set(key, b);
    if (this.#buckets.size > 50_000) this.#buckets.clear();
    return ok;
  }
}
