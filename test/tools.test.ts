import { test } from "node:test";
import assert from "node:assert/strict";
import { CalendarClient } from "../src/calendar/client.ts";
import { loadTemplates } from "../src/templates/index.ts";
import { buildTools, voiceTurnContext, type CallToolContext } from "../src/tools/index.ts";
import { areaCodeInfo, normalizeNanp } from "../src/lookup/area-code.ts";
import { hashCaller } from "../src/lookup/caller-id.ts";
import { SECRET } from "./helpers.ts";

const now = Math.floor(Date.now() / 1000);
const slots = [
  { slotId: 11, startAt: now + 86400, iso: "", label: "", spoken: "", durationMin: 30 },
  { slotId: 12, startAt: now + 90000, iso: "", label: "", spoken: "", durationMin: 30 },
];

function fakeFetch(log: { url: string; body: unknown; headers: Record<string, string> }[]): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    log.push({ url: String(url), body, headers: init?.headers as Record<string, string> });
    if (String(url).endsWith("/slots")) return Response.json({ ok: true, timeZone: "America/Los_Angeles", durationMin: 30, slots });
    if (String(url).endsWith("/book")) {
      if (body.slotId === 12) return Response.json({ ok: false, error: "unavailable" }, { status: 409 });
      return Response.json({ ok: true, bookingId: 7, startAt: body.startAt, emailSent: true });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
}

function ctx(log: Parameters<typeof fakeFetch>[0], over: Partial<CallToolContext> = {}): CallToolContext {
  return {
    template: loadTemplates().get("job-assistant")!,
    callerE164: "+12125550100",
    callerKey: "caller_x",
    calendar: new CalendarClient({ slotsUrl: "https://cal.test/slots", bookUrl: "https://cal.test/book", authHeader: "X-Key", authValue: "s3cret", fetch: fakeFetch(log) }),
    profile: async () => "",
    endCall: () => {},
    readBookingProposal: (_turn, _text, played) => played(),
    ...over,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, input: unknown, transcript = "Yes.", turn = 2) => tool.execute(input, { requestContext: voiceTurnContext(transcript, turn) });

async function book(tool: Parameters<typeof run>[0], input: Record<string, unknown>) {
  await run(tool, { ...input, confirmedWithCaller: false }, "Read it back", 1);
  return run(tool, input);
}

test("only allowlisted tools exist", () => {
  const tools = buildTools(ctx([]), new Set(["get_available_times", "end_call"]));
  assert.deepEqual(Object.keys(tools).sort(), ["end_call", "get_available_times"]);
});

test("booking flow: list, book offered slot with caller's number, auth header sent", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const tools = buildTools(ctx(log), new Set(["get_available_times", "book_meeting"]));
  const listed = await run(tools.get_available_times, {});
  assert.equal(listed.ok, true);
  assert.equal(listed.times.length, 2);
  assert.match(listed.times[0].say, /E[SD]T/, "caller's time zone (212 = New York) shown");
  const booked = await book(tools.book_meeting, { slotId: 11, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.com", topic: "Intro", confirmedWithCaller: true });
  assert.equal(booked.ok, true);
  const req = log.find((l) => l.url.endsWith("/book"))!;
  assert.equal((req.body as { phone: string }).phone, "+12125550100");
  assert.equal(req.headers["X-Key"], "s3cret");
});

test("booking guards: unoffered time, taken slot, limit", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const tools = buildTools(ctx(log), new Set(["get_available_times", "book_meeting"]));
  const notOffered = await book(tools.book_meeting, { slotId: 99, startAt: 1, name: "A", email: "a@example.com", topic: "x", confirmedWithCaller: true });
  assert.deepEqual(notOffered, { ok: false, reason: "time_not_offered" });
  await run(tools.get_available_times, {});
  const taken = await book(tools.book_meeting, { slotId: 12, startAt: slots[1]!.startAt, name: "A", email: "a@example.com", topic: "x", confirmedWithCaller: true });
  assert.deepEqual(taken, { ok: false, reason: "time_just_taken" });
  await book(tools.book_meeting, { slotId: 11, startAt: slots[0]!.startAt, name: "A", email: "a@example.com", topic: "x", confirmedWithCaller: true });
  const third = await book(tools.book_meeting, { slotId: 11, startAt: slots[0]!.startAt, name: "A", email: "a@example.com", topic: "x", confirmedWithCaller: true });
  assert.deepEqual(third, { ok: false, reason: "booking_limit_reached" });
  assert.equal(log.filter((l) => l.url.endsWith("/book")).length, 2);
});

test("book_meeting schema permits preparing a proposal and requires a valid email", () => {
  const tools = buildTools(ctx([]), new Set(["book_meeting"]));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const schema = (tools.book_meeting as any).inputSchema;
  assert.equal(schema.safeParse({ slotId: 1, startAt: 1, name: "A", email: "a@example.com", topic: "x", confirmedWithCaller: false }).success, true);
  assert.equal(schema.safeParse({ slotId: 1, startAt: 1, name: "A", email: "not-an-email", topic: "x", confirmedWithCaller: true }).success, false);
});

test("end_call asks the session to hang up", async () => {
  let reason = "";
  const tools = buildTools(ctx([], { endCall: (r) => (reason = r) }), new Set(["end_call"]));
  await run(tools.end_call, { reason: "spam" });
  assert.equal(reason, "spam");
});

test("area code lookup and caller hashing", async () => {
  assert.equal(normalizeNanp("(212) 555-0100"), "+12125550100");
  assert.equal(normalizeNanp("123"), undefined);
  assert.equal(areaCodeInfo("+12125550100")?.timeZone, "America/New_York");
  assert.equal(areaCodeInfo("+14155550100")?.region, "CA");
  const a = await hashCaller(SECRET, "+12125550100");
  assert.equal(a, await hashCaller(SECRET, "+12125550100"));
  assert.notEqual(a, await hashCaller("z".repeat(40), "+12125550100"));
  assert.doesNotMatch(a, /2125550100/);
});

test("a callback rejected by the note sink is reported as a delivery failure", async () => {
  const note = { name: "Jordan Lee", reason: "Project proposal" };
  const tools = buildTools(ctx([], {
    notes: { url: "https://notes.test/callback", fetch: async () => new Response(null, { status: 503 }) },
  }), new Set(["take_message"]));
  assert.deepEqual(await run(tools.take_message, note), { ok: false, reason: "message_delivery_failed" });
});

test("callback notes reject malformed numbers without consuming the attempt limit", async () => {
  const captured: string[] = [];
  const tools = buildTools(ctx([], {
    notes: {
      url: "https://notes.test/callback",
      fetch: async (_url, init) => {
        captured.push(JSON.parse(String(init?.body)).callbackNumber);
        return new Response(null, { status: 204 });
      },
    },
  }), new Set(["take_message"]));
  const note = { name: "Jordan Lee", reason: "Project proposal" };
  for (const callbackNumber of ["+", "letters2125550102", "555-0102"]) {
    assert.deepEqual(await run(tools.take_message, { ...note, callbackNumber }), { ok: false, reason: "need_callback_number" });
  }
  assert.deepEqual(await run(tools.take_message, { ...note, callbackNumber: "(212) 555-0102" }), { ok: true, delivered: true });
  assert.deepEqual(captured, ["+12125550102"]);
});

test("the model cannot authorize booking without a separate caller yes", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  let finishReadback: (() => void) | undefined;
  const tools = buildTools(ctx(log, { readBookingProposal: (_turn, _text, played) => { finishReadback = played; } }), new Set(["get_available_times", "book_meeting"]));
  await run(tools.get_available_times, {});
  const request = { slotId: 11, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.com", topic: "Intro", confirmedWithCaller: true };
  const context = { requestContext: voiceTurnContext("Yes.", 2) };
  const prepared = await run(tools.book_meeting, { ...request, confirmedWithCaller: false }, "Read it back", 1);
  assert.equal(prepared.status, "awaiting_confirmation");
  assert.deepEqual(await tools.book_meeting!.execute!(request, context), { ok: false, reason: "need_explicit_confirmation" });
  finishReadback?.();
  assert.deepEqual(await tools.book_meeting!.execute!({ ...request, email: "other@example.com" }, context), { ok: false, reason: "need_explicit_confirmation" });
  assert.deepEqual(await run(tools.book_meeting, request, "Yes.", 3), { ok: false, reason: "need_explicit_confirmation" });
  for (const transcript of ["Please read back the details", "Yes, but don't book it"]) {
    assert.deepEqual(await run(tools.book_meeting, request, transcript), { ok: false, reason: "need_explicit_confirmation" });
  }
  assert.equal((await tools.book_meeting!.execute!(request, context)).ok, true);
  assert.deepEqual(await tools.book_meeting!.execute!(request, context), { ok: false, reason: "need_explicit_confirmation" });
  assert.equal(log.filter(({ url }) => url.endsWith("/book")).length, 1);
});
