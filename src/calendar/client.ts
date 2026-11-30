import { createPrivateKey, sign } from "node:crypto";

/**
 * Calendar booking over a small JSON contract (POST, JSON in and out):
 *
 *   slots: {}  →  { ok, timeZone, durationMin, slots: [{ slotId, startAt, iso, label, spoken, durationMin }] }
 *   book:  { slotId, startAt, name, email, phone, topic, notes }
 *          →  { ok, bookingId, startAt, iso, label, spoken, emailSent }   or   { ok: false, error }
 *
 * `startAt` is Unix seconds. URLs and the auth header come from env (CALENDAR_SLOTS_URL,
 * CALENDAR_BOOK_URL, CALENDAR_AUTH_HEADER, CALENDAR_AUTH_VALUE). HTTPS only.
 */
export interface Slot {
  slotId: number;
  startAt: number;
  iso?: string;
  label?: string;
  spoken?: string;
  durationMin?: number;
}

export interface BookRequest {
  slotId: number;
  startAt: number;
  name: string;
  email: string;
  phone: string;
  topic: string;
  notes?: string;
}

export type BookResult =
  | { ok: true; bookingId?: number | string; startAt?: number; spoken?: string; label?: string; emailSent?: boolean }
  | { ok: false; error: string };

export interface CalendarConfig {
  slotsUrl: string;
  bookUrl: string;
  authHeader?: string;
  authValue?: string;
  signedBearer?: () => string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class CalendarClient {
  constructor(private readonly cfg: CalendarConfig) {}

  async #post(url: string, body: unknown, operationId?: string): Promise<unknown> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (this.cfg.authHeader && this.cfg.authValue) headers[this.cfg.authHeader] = this.cfg.authValue;
    if (this.cfg.signedBearer) headers.authorization = `Bearer ${this.cfg.signedBearer()}`;
    if (operationId) headers["idempotency-key"] = operationId;
    const res = await (this.cfg.fetch ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 5000),
    });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && (res.status >= 500 || res.status === 408 || j?.ok !== false)) {
      throw new Error(`calendar HTTP ${res.status}`);
    }
    return j;
  }

  async slots(): Promise<{ timeZone?: string; slots: Slot[] }> {
    const j = (await this.#post(this.cfg.slotsUrl, {})) as { ok?: boolean; timeZone?: string; slots?: Slot[] };
    if (!j.ok) throw new Error("calendar slots unavailable");
    const slots = (j.slots ?? []).filter((s) => Number.isFinite(s.slotId) && Number.isFinite(s.startAt));
    return { timeZone: j.timeZone, slots };
  }

  async book(req: BookRequest, operationId?: string): Promise<BookResult> {
    const j = (await this.#post(this.cfg.bookUrl, req, operationId)) as Record<string, unknown>;
    if (j.ok === true) return j as BookResult;
    return { ok: false, error: typeof j.error === "string" ? j.error : "unknown" };
  }
}

export function signedCalendarBearer(privateJwk: string, clientId: string, audience: string): () => string {
  const key = createPrivateKey({ key: JSON.parse(privateJwk), format: "jwk" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 private JWK");
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "EdDSA", typ: "JWT", kid: clientId });
  return () => {
    const now = Math.floor(Date.now() / 1000);
    const body = encode({ iss: clientId, sub: clientId, aud: audience, iat: now, exp: now + 60 });
    const input = `${header}.${body}`;
    return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
  };
}

/** Format a slot for the caller's zone (and the business zone if different). */
export function describeSlot(s: Slot, callerTz: string | undefined, businessTz: string): string {
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(
      new Date(s.startAt * 1000),
    );
  if (callerTz && callerTz !== businessTz) return `${fmt(callerTz)} (${fmt(businessTz)})`;
  return fmt(businessTz);
}
