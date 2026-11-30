/** Optional HTTP sinks: callback notes (NOTES_WEBHOOK_URL) and a contacts/CRM lookup (CONTACTS_LOOKUP_URL). */

export interface HttpSink {
  url: string;
  authHeader?: string;
  authValue?: string;
  fetch?: typeof fetch;
}

async function postJson(sink: HttpSink, body: unknown, timeoutMs: number): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sink.authHeader && sink.authValue) headers[sink.authHeader] = sink.authValue;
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
}

export async function sendNote(sink: HttpSink | undefined, note: CallbackNote): Promise<boolean> {
  if (!sink) return false;
  const res = await postJson(sink, { type: "callback_note", ...note }, 4000);
  return res.ok;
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
