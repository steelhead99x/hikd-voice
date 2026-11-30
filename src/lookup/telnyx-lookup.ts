/**
 * Telnyx Number Lookup (GET /v2/number_lookup/{phone}?type=caller-name&type=carrier):
 * CNAM caller name, carrier and line type. Each lookup is billed, so it is off by default,
 * cached per number with a TTL, and only ever called for the current caller.
 */
export interface CallerLookup {
  callerName?: string;
  carrier?: string;
  lineType?: string;
}

export class TelnyxNumberLookup {
  #cache = new Map<string, { at: number; value: CallerLookup }>();

  constructor(
    private readonly apiKey: string,
    private readonly opts: { ttlMs?: number; apiBase?: string; fetch?: typeof fetch; timeoutMs?: number } = {},
  ) {}

  async lookup(e164: string): Promise<CallerLookup> {
    if (!/^\+\d{6,15}$/.test(e164)) throw new Error("lookup needs an E.164 number");
    const hit = this.#cache.get(e164);
    const ttl = this.opts.ttlMs ?? 7 * 24 * 3600_000;
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const url = `${this.opts.apiBase ?? "https://api.telnyx.com/v2"}/number_lookup/${encodeURIComponent(e164)}?type=caller-name&type=carrier`;
    const res = await (this.opts.fetch ?? fetch)(url, {
      redirect: "error",
      headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 2500),
    });
    if (!res.ok) throw new Error(`number lookup failed: HTTP ${res.status}`);
    const j = (await res.json()) as {
      data?: { caller_name?: { caller_name?: string }; carrier?: { name?: string; type?: string } };
    };
    const value: CallerLookup = {
      callerName: j.data?.caller_name?.caller_name || undefined,
      carrier: j.data?.carrier?.name || undefined,
      lineType: j.data?.carrier?.type || undefined,
    };
    this.#cache.set(e164, { at: Date.now(), value });
    if (this.#cache.size > 10_000) this.#cache.delete(this.#cache.keys().next().value!);
    return value;
  }
}
