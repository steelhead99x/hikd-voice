async function authorized(request, expected) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  let difference = 0;
  for (let i = 0; i < digest.length; i++) difference |= digest[i] ^ Number.parseInt(expected.slice(i * 2, i * 2 + 2), 16);
  return difference === 0;
}

function reject(error, status) {
  return Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store" } });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || (path !== "/slots" && path !== "/book")) return reject("not_found", 404);
    if (!await authorized(request, env.AUTH_SHA256)) return reject("unauthorized", 401);
    let body = "{}";
    if (path === "/book") {
      const length = Number(request.headers.get("content-length"));
      if (!Number.isSafeInteger(length) || length < 2 || length > 4096) return reject("invalid_size", 400);
      body = await request.text();
      try {
        const input = JSON.parse(body);
        if (!Number.isSafeInteger(input.slotId) || input.slotId < 1 ||
            !Number.isSafeInteger(input.startAt) || input.startAt < 1 ||
            typeof input.name !== "string" || typeof input.email !== "string") return reject("invalid_details", 400);
      } catch {
        return reject("bad_request", 400);
      }
    }
    const headers = new Headers({ "content-type": "application/json" });
    const operationId = request.headers.get("idempotency-key");
    if (operationId && /^[a-f0-9-]{36}$/i.test(operationId)) headers.set("idempotency-key", operationId);
    return env.CALENDAR.fetch(new Request("https://uc.hikd.ai/assistant" + path, {
      method: "POST", headers, body, redirect: "manual",
    }));
  },
};
