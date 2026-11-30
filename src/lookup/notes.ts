/** Optional HTTP sinks: callback notes (NOTES_WEBHOOK_URL) and a contacts/CRM lookup (CONTACTS_LOOKUP_URL). */

export interface HttpSink {
  url: string;
  authHeader?: string;
  authValue?: string;
  fetch?: typeof fetch;
}

async function postJson(sink: HttpSink, body: unknown, timeoutMs: number, operationId?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sink.authHeader && sink.authValue) headers[sink.authHeader] = sink.authValue;
  if (operationId) headers["idempotency-key"] = operationId;
  return (sink.fetch ?? fetch)(sink.url, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export interface CallbackNote {
  name: string;
  callbackNumber: string;
  reason: string;
  bestTime?: string;
  priority?: "normal" | "urgent";
  template: string;
  callerId?: string;
  at: string;
  /** True when the caller's name matched the configured blacklist. Never include the list itself. */
  flagged?: boolean;
  flagReason?: "name_blacklist";
}

export type NoteSubmission = "accepted" | "rejected" | "unknown";

export async function sendNote(sink: HttpSink | undefined, note: CallbackNote, operationId: string): Promise<NoteSubmission> {
  if (!sink) return "rejected";
  try {
    const res = await postJson(sink, { type: "callback_note", ...note }, 4000, operationId);
    if (res.ok) return "accepted";
    if (res.status >= 400 && res.status < 500 && res.status !== 408) return "rejected";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export interface Contact {
  name?: string;
  company?: string;
  notes?: string;
}

export async function lookupContact(sink: HttpSink | undefined, e164: string): Promise<Contact | undefined> {
  if (!sink) return undefined;
  const res = await postJson(sink, { phone: e164 }, 2000);
  if (!res.ok) return undefined;
  const j = (await res.json().catch(() => ({}))) as { contact?: Contact };
  return j.contact;
}
