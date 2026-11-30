const limit = 4096;
const noStore = { "cache-control": "no-store" };

async function authorized(request, expectedHash) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || !/^[a-f0-9]{64}$/.test(expectedHash ?? "")) return false;
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual[i] ^ Number.parseInt(expectedHash.slice(i * 2, i * 2 + 2), 16);
  return difference === 0;
}

function reply(status) {
  return new Response(null, { status, headers: noStore });
}

function boundedText(value, maximum) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/send") return reply(404);
    if (!await authorized(request, env.AUTH_SHA256)) return reply(401);
    const id = request.headers.get("idempotency-key") ?? "";
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return reply(400);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reply(415);
    const size = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(size) || size < 2 || size > limit) return reply(413);
    let note;
    try {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength !== size) return reply(400);
      note = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return reply(400);
    }
    if (note?.type !== "callback_note" || !boundedText(note.name, 100) ||
        !/^\+[1-9]\d{5,14}$/.test(note.callbackNumber ?? "") || !boundedText(note.reason, 500) ||
        !/^[a-z0-9][a-z0-9-]{0,39}$/.test(note.template ?? "") ||
        (note.bestTime !== undefined && !boundedText(note.bestTime, 100)) ||
        (note.priority !== undefined && note.priority !== "normal" && note.priority !== "urgent")) return reply(400);
    const text = [
      `Assistant: ${note.template}`,
      `Caller: ${note.name}`,
      `Callback: ${note.callbackNumber}`,
      `Message: ${note.reason}`,
      note.bestTime ? `Best time: ${note.bestTime}` : undefined,
      note.flagged === true ? "This callback needs review." : undefined,
      `Reference: ${id}`,
    ].filter(Boolean).join("\n");
    try {
      const sent = await env.CALLBACK_EMAIL.send({
        from: env.SENDER,
        to: env.RECIPIENT,
        subject: note.priority === "urgent" ? "Urgent voice assistant callback" : "Voice assistant callback",
        text,
        headers: { "X-Callback-ID": id },
      });
      console.log(JSON.stringify({ event: "callback_accepted", id, messageId: sent.messageId }));
      return reply(202);
    } catch (cause) {
      const code = typeof cause?.code === "string" ? cause.code : "unknown";
      console.error(JSON.stringify({ event: "callback_mail_error", id, code }));
      if (code === "E_RATE_LIMIT_EXCEEDED") return reply(429);
      return reply(/(?:NOT_ALLOWED|NOT_VERIFIED|NOT_AVAILABLE|SUPPRESSED|INVALID)/.test(code) ? 422 : 502);
    }
  },
};
