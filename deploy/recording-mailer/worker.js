const maximumBytes = 16 * 1024 * 1024;

async function authorized(request, expectedHash) {
  const secret = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!secret || !/^[a-f0-9]{64}$/.test(expectedHash)) return false;
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
  let difference = 0;
  for (let index = 0; index < actual.length; index++) {
    difference |= actual[index] ^ Number.parseInt(expectedHash.slice(index * 2, index * 2 + 2), 16);
  }
  return difference === 0;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/send") return new Response(null, { status: 404 });
    if (!await authorized(request, env.AUTH_SHA256)) return new Response(null, { status: 401 });
    if (request.headers.get("x-recording-from") !== env.SENDER || request.headers.get("x-recording-to") !== env.RECIPIENT) {
      return new Response(null, { status: 403 });
    }
    const id = request.headers.get("x-recording-id");
    if (!id || !/^[a-z0-9-]{10,90}$/i.test(id) || request.headers.get("content-type") !== "audio/ogg") {
      return new Response(null, { status: 400 });
    }
    const size = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(size) || size < 44 || size > maximumBytes) return new Response(null, { status: 413 });
    const opus = await request.arrayBuffer();
    if (opus.byteLength !== size) return new Response(null, { status: 400 });
    const header = new TextDecoder().decode(opus.slice(0, 128));
    if (!header.startsWith("OggS") || !header.includes("OpusHead")) return new Response(null, { status: 400 });
    try {
      const result = await env.RECORDING_EMAIL.send({
        from: env.SENDER,
        to: env.RECIPIENT,
        subject: "Voice assistant call recording",
        text: "The attached Opus recording contains call audio after the caller gave recording consent. The caller is on the left channel and the assistant is on the right.",
        headers: { "X-Recording-ID": id },
        attachments: [{ content: opus, filename: "call-" + id + ".opus", type: "audio/ogg", disposition: "attachment" }],
      });
      console.log(JSON.stringify({ event: "recording_accepted", id, messageId: result.messageId }));
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "unknown";
      console.error(JSON.stringify({ event: "recording_mail_error", id, code }));
      const status = code === "E_RATE_LIMIT_EXCEEDED" ? 429
        : /(?:NOT_ALLOWED|NOT_VERIFIED|NOT_AVAILABLE|SUPPRESSED|INVALID)/.test(code) ? 422 : 502;
      return new Response(null, { status });
    }
  },
};
