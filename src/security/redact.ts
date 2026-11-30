/** Logging that never prints phone numbers, tokens or keys. */

const E164 = /\+?\d[\d\s().-]{6,}\d/g;
const SECRETISH = /\b(?:jwt|token|key|secret|authorization|password|cf-access-client-secret)\b\s*[=:]\s*["']?[^\s"'&,}]+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/g;

/** Keep the last two digits so calls stay distinguishable in logs: +1•••••••86. */
export function redactPhone(s: string): string {
  return s.replace(E164, (m) => {
    const digits = m.replace(/\D/g, "");
    if (digits.length < 7) return m;
    return `${m.startsWith("+") ? "+" : ""}${"•".repeat(Math.max(0, digits.length - 2))}${digits.slice(-2)}`;
  });
}

export function redact(s: string): string {
  return redactPhone(s.replace(BEARER, "Bearer …").replace(SECRETISH, (m) => m.replace(/([=:]\s*["']?).*/, "$1…")));
}

/** Shorten a call_control_id for logs (it is a capability for Call Control commands). */
export function shortCallId(id: string): string {
  return id.length <= 10 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`;
}

export type Logger = (level: "debug" | "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

const SENSITIVE_FIELDS = new Set(["from", "to", "caller", "callee", "token", "apiKey", "secret", "authorization", "transcript", "text"]);

export function redactFields(fields: Record<string, unknown> = {}, opts: { logTranscripts?: boolean } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (SENSITIVE_FIELDS.has(k) && !(opts.logTranscripts && (k === "transcript" || k === "text"))) {
      out[k] = typeof v === "string" ? (k === "from" || k === "to" ? redactPhone(v) : `[${v.length} chars]`) : "[redacted]";
    } else if (k === "operationId" && typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v)) {
      out[k] = v;
    } else if (k === "callControlId" && typeof v === "string") {
      out[k] = shortCallId(v);
    } else {
      out[k] = typeof v === "string" ? redact(v) : v;
    }
  }
  return out;
}

export function jsonLogger(opts: { level?: "debug" | "info" | "warn" | "error"; logTranscripts?: boolean } = {}): Logger {
  const order = { debug: 10, info: 20, warn: 30, error: 40 } as const;
  const min = order[opts.level ?? "info"];
  return (level, msg, fields) => {
    if (order[level] < min) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level, msg: redact(msg), ...redactFields(fields, opts) });
    (level === "error" || level === "warn" ? console.error : console.log)(line);
  };
}
