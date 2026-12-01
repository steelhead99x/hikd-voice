import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { createPipecatTurnAgent } from "../src/agent/pipecat.ts";
import { CalendarClient } from "../src/calendar/client.ts";
import { loadTemplates } from "../src/templates/index.ts";
import { createScreening, parseNameBlacklistText, BLACKLIST_DEFLECTION } from "../src/assistant/screening.ts";
import { buildTools, callerContactInstructions, type CallToolContext } from "../src/tools/index.ts";
import { blockedVoiceTurnTools, toolReply, voiceTurnContext } from "../src/agent/turn.ts";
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
    readMessageProposal: (_turn, _text, played) => played(),
    ...over,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, input: unknown, transcript = "Yes.", turn = 2) => tool.execute(input, { requestContext: voiceTurnContext(transcript, turn) });

async function confirm(workflow: ReturnType<typeof buildTools>, transcript = "Yes.", turn = 2) {
  const context = voiceTurnContext(transcript, turn);
  await workflow.completeConfirmation(context, transcript, new AbortController().signal);
  return toolReply(context);
}

async function book(workflow: ReturnType<typeof buildTools>, input: Record<string, unknown>) {
  const readback = await run(workflow.tools.book_meeting, input, "Read it back", 1);
  return readback.ok ? confirm(workflow) : readback;
}

test("only allowlisted tools exist", () => {
  const { tools } = buildTools(ctx([]), new Set(["get_available_times", "end_call"]));
  assert.deepEqual(Object.keys(tools).sort(), ["end_call", "get_available_times"]);
});

test("booking flow: list, book offered slot with caller's number, auth header sent", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const workflow = buildTools(ctx(log), new Set(["get_available_times", "book_meeting"]));
  const { tools } = workflow;
  const listed = await run(tools.get_available_times, {});
  assert.equal(listed.ok, true);
  assert.equal(listed.times.length, 2);
  assert.match(listed.times[0].say, /E[SD]T/, "caller's time zone (212 = New York) shown");
  const booked = await book(workflow, { slotId: 11, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.com", topic: "Intro" });
  assert.match(String(booked), /booked your meeting/);
  const req = log.find((l) => l.url.endsWith("/book"))!;
  assert.equal((req.body as { phone: string }).phone, "+12125550100");
  assert.equal(req.headers["X-Key"], "s3cret");
});

test("booking guards: unoffered time, taken slot, limit", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const workflow = buildTools(ctx(log), new Set(["get_available_times", "book_meeting"]));
  const { tools } = workflow;
  const notOffered = await book(workflow, { slotId: 99, startAt: 1, name: "A", email: "a@example.com", topic: "x" });
  assert.deepEqual(notOffered, { ok: false, reason: "time_not_offered" });
  await run(tools.get_available_times, {});
  const taken = await book(workflow, { slotId: 12, startAt: slots[1]!.startAt, name: "A", email: "a@example.com", topic: "x" });
  assert.match(String(taken), /just taken/);
  await book(workflow, { slotId: 11, startAt: slots[0]!.startAt, name: "A", email: "a@example.com", topic: "x" });
  const third = await book(workflow, { slotId: 11, startAt: slots[0]!.startAt, name: "A", email: "a@example.com", topic: "x" });
  assert.deepEqual(third, { ok: false, reason: "booking_limit_reached" });
  assert.equal(log.filter((l) => l.url.endsWith("/book")).length, 2);
});

test("calendar auth failures log only the operation, status and safe reason", async () => {
  const events: unknown[] = [];
  const denied = (status: number) => Response.json({ ok: false, error: "private response content" }, { status });
  let allowSlots = false;
  const calendar = new CalendarClient({
    slotsUrl: "https://cal.test/slots", bookUrl: "https://cal.test/book",
    fetch: async (url) => String(url).endsWith("/slots")
      ? allowSlots ? Response.json({ ok: true, slots }) : denied(401)
      : denied(403),
  });
  const workflow = buildTools(ctx([], { calendar, log: (msg, fields) => events.push({ msg, ...fields }) }),
    new Set(["get_available_times", "book_meeting"]));
  assert.deepEqual(await run(workflow.tools.get_available_times, {}), { ok: false, reason: "calendar_unavailable" });
  assert.deepEqual(events.shift(), {
    msg: "calendar request failed", operation: "slots", reason: "auth_rejected", status: 401,
  });
  allowSlots = true;
  await run(workflow.tools.get_available_times, {});
  const reply = await book(workflow, { slotId: 11, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.com", topic: "Intro" });
  assert.match(String(reply), /couldn’t complete the booking/);
  assert.equal(events.length, 1);
  const [{ operationId, ...log }] = events as [{ operationId: string; [key: string]: unknown }];
  assert.match(operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(log, { msg: "calendar request failed", operation: "book", reason: "auth_rejected", status: 403 });
});

test("book_meeting schema permits preparing a proposal and requires a valid email", () => {
  const { tools } = buildTools(ctx([]), new Set(["book_meeting"]));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const schema = (tools.book_meeting as any).inputSchema;
  assert.equal(schema.safeParse({ slotId: 1, startAt: 1, name: "A", email: "a@example.com", topic: "x" }).success, true);
  assert.equal(schema.safeParse({ slotId: 1, startAt: 1, name: "A", email: "not-an-email", topic: "x" }).success, false);
});

test("end_call asks the session to hang up", async () => {
  let reason = "";
  const { tools } = buildTools(ctx([], { endCall: (r) => (reason = r) }), new Set(["end_call"]));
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
  const note = { name: "Jordan Lee", callbackNumber: "212-555-0102", reason: "Project proposal" };
  const workflow = buildTools(ctx([], {
    notes: { url: "https://notes.test/callback", fetch: async () => new Response(null, { status: 422 }) },
  }), new Set(["take_message"]));
  assert.equal((await run(workflow.tools.take_message, note, "Read it back", 1)).status, "awaiting_confirmation");
  assert.match((await confirm(workflow)) ?? "", /couldn’t save your message/);
});

test("callback notes reject malformed numbers without consuming the attempt limit", async () => {
  const captured: string[] = [];
  const workflow = buildTools(ctx([], {
    notes: {
      url: "https://notes.test/callback",
      fetch: async (_url, init) => {
        captured.push(JSON.parse(String(init?.body)).callbackNumber);
        return new Response(null, { status: 204 });
      },
    },
  }), new Set(["take_message"]));
  const note = { name: "Jordan Lee", reason: "Project proposal" };
  assert.deepEqual(await run(workflow.tools.take_message, note), { ok: false, reason: "need_callback_number" });
  assert.match((await confirm(workflow, "Please leave a message. The number I'm calling from is shared.")) ?? "", /May I have your name/);
  for (const callbackNumber of ["+", "letters2125550102", "555-0102"]) {
    assert.deepEqual(await run(workflow.tools.take_message, { ...note, callbackNumber }), { ok: false, reason: "need_callback_number" });
  }
  assert.equal((await run(workflow.tools.take_message, { ...note, callbackNumber: "(212) 555-0102" }, "Read it back", 1)).status, "awaiting_confirmation");
  assert.deepEqual(captured, []);
  assert.match((await confirm(workflow)) ?? "", /saved your message/);
  assert.deepEqual(captured, ["+12125550102"]);
});

test("an interrupted callback request keeps the announced name and asks for the missing number", async () => {
  const screening = createScreening([]);
  screening.recordName("Jordan Lee");
  const captured: string[] = [];
  const workflow = buildTools(ctx([], {
    screening,
    notes: { url: "https://notes.test/callback", fetch: async (_url, init) => {
      captured.push(JSON.parse(String(init?.body)).callbackNumber);
      return new Response(null, { status: 204 });
    } },
  }), new Set(["take_message"]));
  assert.match((await confirm(workflow, "Please call me about an urgent outage.", 1)) ?? "", /What number/);
  await confirm(workflow, "2 1 2, 5 5 5, 0 1 0 2.", 2);
  assert.deepEqual(captured, []);
  assert.match((await confirm(workflow, "Yeah.", 3)) ?? "", /saved your message/);
  assert.deepEqual(captured, ["+12125550102"]);
});

test("natural callback reuses contact details from earlier turns and sends one confirmed note", async () => {
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const captured: Record<string, unknown>[] = [];
  let readback = "";
  const workflow = buildTools(ctx([], {
    template, screening: createScreening([]),
    readMessageProposal: (_turn, text, played) => { readback = text; played(); },
    notes: { url: "https://notes.test/callback", fetch: async (_url, init) => {
      captured.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    } },
  }), new Set(["take_message"]));
  assert.equal(await confirm(workflow, "My name is Alex Morgan.", 1), undefined);
  assert.equal(await confirm(workflow, "My callback number is 202-555-0147.", 2), "Thanks, I have your callback number.");
  const transcript = "Thanks for your help.";
  const context = voiceTurnContext(transcript, 3);
  await workflow.completeConfirmation(context, transcript, new AbortController().signal);
  assert.match(callerContactInstructions(context) ?? "", /number is already available/);
  assert.doesNotMatch(callerContactInstructions(context) ?? "", /0147|0100/);
  assert.equal(await confirm(workflow, "Please call me Mac about the project meeting.", 4), undefined);
  assert.match(readback, /Alex Morgan at 2 0 2, 5 5 5, 0 1 4 7/);
  assert.deepEqual(captured, []);
  assert.equal(await confirm(workflow, "No, my name is Alexis Morgan.", 5), undefined);
  assert.match(readback, /Alexis Morgan at 2 0 2, 5 5 5, 0 1 4 7/);
  assert.deepEqual(captured, []);
  assert.match(await confirm(workflow, "Yes.", 6) ?? "", /saved your message/);
  assert.equal(await confirm(workflow, "Yes.", 7), undefined);
  assert.deepEqual(captured.map(({ name, callbackNumber, reason }) => ({ name, callbackNumber, reason })), [
    { name: "Alexis Morgan", callbackNumber: "+12025550147", reason: "the project meeting" },
  ]);
});

test("callback spelling clarification carries forward the confirmed digits and reason", async () => {
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const posts: unknown[] = [];
  let readback: string | undefined;
  const workflow = buildTools(ctx([], {
    template, screening: createScreening([]),
    notes: { url: "https://notes.test/callback", fetch: async (_url, init) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    } },
    readMessageProposal: (_turn, text, played) => { readback = text; played(); },
  }), new Set(["take_message"]));
  assert.equal(await confirm(workflow, "My name is Zoe Patel.", 1), undefined);
  assert.equal(await confirm(workflow, "My callback number is three o three five five five o one eight five.", 2), "Thanks, I have your callback number.");
  assert.equal(await confirm(workflow, "Please call me back about tomorrow’s project.", 3), undefined);
  assert.match(readback ?? "", /Zoe Patel at 3 0 3, 5 5 5, 0 1 8 5/);
  assert.match(await confirm(workflow, "No, my first name is spelled C as in Zebra. O E Y.", 4) ?? "", /spell your first name/);
  assert.deepEqual(posts, []);
  assert.equal(await confirm(workflow, "Z as in Zebra, O as in Oscar, E as in Echo, Y as in Yankee.", 5), undefined);
  assert.match(readback ?? "", /Zoey Patel at 3 0 3, 5 5 5, 0 1 8 5/);
  assert.match(readback ?? "", /first name is spelled Z O E Y/);
  assert.deepEqual(posts, []);
  assert.match(await confirm(workflow, "Yes.", 6) ?? "", /saved your message/);
  assert.equal(posts.length, 1);
  assert.partialDeepStrictEqual(posts[0], { name: "Zoey Patel", callbackNumber: "+13035550185", reason: "tomorrow’s project" });
});

test("natural callback requires explicit permission to use the incoming number", async () => {
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const captured: string[] = [];
  const workflow = buildTools(ctx([], {
    template,
    notes: { url: "https://notes.test/callback", fetch: async (_url, init) => {
      captured.push(JSON.parse(String(init?.body)).callbackNumber);
      return new Response(null, { status: 204 });
    } },
  }), new Set(["take_message"]));
  assert.equal(await confirm(workflow, "I’m Alex Morgan.", 1), undefined);
  assert.match(await confirm(workflow, "Please call me about the project meeting.", 2) ?? "", /What number/);
  assert.deepEqual(await run(workflow.tools.take_message, {
    callbackNumber: "+12125550100", reason: "the project meeting",
  }, "Please call me about the project meeting.", 2), { ok: false, reason: "need_callback_number" });
  assert.equal(await confirm(workflow, "Use this number.", 3), undefined);
  assert.match(await confirm(workflow, "Yes.", 4) ?? "", /saved your message/);
  assert.deepEqual(captured, ["+12125550100"]);
});

test("an unconfigured natural callback declines before requesting contact details", async () => {
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx([], {
    template, readMessageProposal: () => assert.fail("no callback should be proposed"),
  }), new Set(["take_message"]));
  assert.match(await confirm(workflow, "Please call me back about the project meeting.", 1) ?? "", /can’t send a callback/);
  assert.deepEqual(await run(workflow.tools.take_message, { reason: "Project meeting" }),
    { ok: false, reason: "notes_not_configured" });
});

test("a number shared with a different request does not replace that request with an acknowledgment", async () => {
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx([], { template }), new Set(["take_message"]));
  const transcript = "My callback number is 202-555-0147. What kind of work does the owner do?";
  const turn = voiceTurnContext(transcript, 1);
  await workflow.completeConfirmation(turn, transcript, new AbortController().signal);
  assert.equal(toolReply(turn), undefined);
  assert.match(callerContactInstructions(turn) ?? "", /number is already available/);
});

test("a number acknowledgment keeps openings available for the caller's next turn", async () => {
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx([], { template }), new Set(["get_available_times", "book_meeting"]));
  assert.match(await confirm(workflow, "I'd like to book an appointment.", 1) ?? "", /Which opening works/);
  assert.equal(await confirm(workflow, "My callback number is 202-555-0147.", 2), "Thanks, I have your callback number.");
  assert.match(await confirm(workflow, "The first one.", 3) ?? "", /What name should I put/);
});

test("a contact-only turn blocks unrelated calendar and callback calls from the model", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx(log, {
    template, readMessageProposal: () => assert.fail("no callback should be proposed"),
    readBookingProposal: () => assert.fail("no booking should be proposed"),
    notes: { url: "https://notes.test/callback", fetch: async () => assert.fail("no callback should be sent") },
  }), new Set(["get_available_times", "book_meeting", "take_message"]));
  await confirm(workflow, "I’m Alex Morgan.", 1);
  assert.match(await confirm(workflow, "Please check the calendar.", 2) ?? "", /Which opening works/);
  const transcript = "My callback number is 202-555-0147.";
  const requestContext = voiceTurnContext(transcript, 3);
  await workflow.completeConfirmation(requestContext, transcript, new AbortController().signal);
  assert.deepEqual(blockedVoiceTurnTools(requestContext), ["get_available_times", "take_message", "book_meeting"]);
  assert.deepEqual(await workflow.tools.get_available_times!.execute!({}, { requestContext }),
    { ok: false, reason: "calendar_intent_required" });
  assert.deepEqual(await workflow.tools.take_message!.execute!({ reason: "The project" }, { requestContext }),
    { ok: false, reason: "callback_intent_required" });
  assert.deepEqual(await workflow.tools.book_meeting!.execute!({
    slotId: 11, startAt: slots[0]!.startAt, name: "Alex Morgan", email: "guessed@example.com", topic: "Meeting",
  }, { requestContext }), { ok: false, reason: "appointment_intent_required" });
  assert.equal(log.length, 1, "no additional calendar request");
  assert.equal(toolReply(requestContext), "Thanks, I have your callback number.");
});

test("native Pipecat ignores a disallowed calendar attempt without issuing a lookup", async (t) => {
  const worker = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(worker, "listening");
  t.after(() => worker.close());
  const log: Parameters<typeof fakeFetch>[0] = [];
  const workflow = buildTools(ctx(log), new Set(["get_available_times", "take_message", "end_call"]));
  const transcript = "My callback number is 202-555-0147.";
  const requestContext = voiceTurnContext(transcript, 1);
  await workflow.completeConfirmation(requestContext, transcript, new AbortController().signal);
  let requests = 0;
  worker.on("connection", socket => socket.once("message", data => {
    const request = JSON.parse(data.toString());
    assert.deepEqual(request.tools.map((tool: { name: string }) => tool.name), ["end_call"]);
    if (++requests === 1) {
      socket.send(JSON.stringify({ type: "done", calls: [{ id: "call-1", name: "get_available_times", arguments: {} }] }));
    } else {
      assert.match(request.messages.at(-1).content, /action_not_requested/);
      socket.send(JSON.stringify({ type: "text", text: "Got it." }));
      socket.send(JSON.stringify({ type: "done", calls: [] }));
    }
  }));
  const agent = createPipecatTurnAgent({ url: `ws://127.0.0.1:${(worker.address() as AddressInfo).port}`,
    token: "test-token", model: "test-model" }, "Answer the caller.", workflow.tools);
  const { textStream } = await agent.stream(transcript, { requestContext, maxSteps: 2 });
  const reader = textStream.getReader();
  assert.deepEqual(await reader.read(), { value: "Got it.", done: false });
  assert.equal((await reader.read()).done, true);
  assert.equal(requests, 2);
  assert.deepEqual(log, []);
  assert.equal(toolReply(requestContext), undefined);
});

test("natural availability questions and follow-ups allow a grounded calendar lookup", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const workflow = buildTools(ctx(log), new Set(["get_available_times", "take_message"]));
  const signal = new AbortController().signal;
  for (const [index, transcript] of ["When is the owner free?", "What about next Thursday?"].entries()) {
    const requestContext = voiceTurnContext(transcript, index + 1);
    await workflow.completeConfirmation(requestContext, transcript, signal);
    assert.deepEqual(blockedVoiceTurnTools(requestContext), ["take_message", "book_meeting"]);
    assert.equal((await workflow.tools.get_available_times!.execute!({}, { requestContext })).ok, true);
    assert.match(toolReply(requestContext) ?? "", /Which opening works/);
  }
  assert.equal(log.length, 2);
});

test("a callback request collects the caller's missing fields before playing a proposal", async () => {
  const notes: { name: string; callbackNumber: string; reason: string }[] = [];
  const proposals: string[] = [];
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx([], {
    template, readMessageProposal: (_turn, text, played) => { proposals.push(text); played(); },
    notes: { url: "https://notes.test/callback", fetch: async (_url, init) => {
      notes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    } },
  }), new Set(["take_message"]));
  const missing = [
    ["Could you ask the owner to get back to me?", /your name/, "need_callback_name"],
    ["Alex Morgan.", /What number/, "need_callback_number"],
    ["202-555-0147.", /What should I pass along/, "need_callback_reason"],
  ] as const;
  for (const [index, [transcript, question, reason]] of missing.entries()) {
    const requestContext = voiceTurnContext(transcript, index + 1);
    await workflow.completeConfirmation(requestContext, transcript, new AbortController().signal);
    assert.match(toolReply(requestContext) ?? "", question);
    assert.deepEqual(await workflow.tools.take_message!.execute!({
      name: "Model Invented", callbackNumber: "+12025550199", reason: "Guessed reason",
    }, { requestContext }), { ok: false, reason });
    assert.deepEqual(proposals, []);
    assert.deepEqual(notes, []);
  }
  assert.equal(await confirm(workflow, "The maintenance window moved.", 4), undefined);
  assert.match(proposals[0] ?? "", /Alex Morgan at 2 0 2, 5 5 5, 0 1 4 7/);
  assert.deepEqual(notes, []);
  assert.match(await confirm(workflow, "Yes.", 5) ?? "", /saved your message/);
  assert.deepEqual(notes.map(({ name, callbackNumber, reason }) => ({ name, callbackNumber, reason })), [
    { name: "Alex Morgan", callbackNumber: "+12025550147", reason: "The maintenance window moved." },
  ]);
});

test("booking requires completed readback and a separate caller yes", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  let finishReadback: (() => void) | undefined;
  const workflow = buildTools(ctx(log, { readBookingProposal: (_turn, _text, played) => { finishReadback = played; } }), new Set(["get_available_times", "book_meeting"]));
  await run(workflow.tools.get_available_times, {});
  const request = { slotId: 11, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.com", topic: "Intro" };
  for (const [transcript, turn, played] of [
    ["Yes.", 2, false], ["Yes.", 3, true], ["Yes, but don't book it", 2, true], ["No, I changed my mind.", 2, true],
  ] as const) {
    assert.equal((await run(workflow.tools.book_meeting, request, "Read it back", 1)).status, "awaiting_confirmation");
    if (played) finishReadback?.();
    assert.equal(await confirm(workflow, transcript, turn), undefined);
  }
  assert.equal(log.filter(({ url }) => url.endsWith("/book")).length, 0);
  await run(workflow.tools.book_meeting, request, "Read it back", 1);
  finishReadback?.();
  assert.match((await confirm(workflow)) ?? "", /booked your meeting/);
  assert.equal(await confirm(workflow), undefined);
  const bookings = log.filter(({ url }) => url.endsWith("/book"));
  assert.equal(bookings.length, 1);
  assert.equal((bookings[0]!.body as { email: string }).email, request.email);
});

test("a callback proposal is consumed once and declines changed or unplayed confirmations", async () => {
  let saved = 0;
  let finishReadback: (() => void) | undefined;
  const workflow = buildTools(ctx([], {
    readMessageProposal: (_turn, _text, played) => { finishReadback = played; },
    notes: { url: "https://notes.test/callback", fetch: async () => { saved++; return new Response(null, { status: 204 }); } },
  }), new Set(["take_message"]));
  const note = { name: "Jordan Lee", reason: "Project proposal", callbackNumber: "212-555-0102" };
  for (const [transcript, played] of [
    ["Yes.", false], ["Yes, but use another number.", true], ["Jordan Lee and 212-555-0103 are both correct.", true],
  ] as const) {
    await run(workflow.tools.take_message, note, "Read it back", 1);
    if (played) finishReadback?.();
    const reply = await confirm(workflow, transcript);
    if (transcript === "Yes, but use another number.") assert.match(reply ?? "", /What number/);
    else assert.equal(reply, undefined);
  }
  assert.equal(saved, 0);
  await run(workflow.tools.take_message, note, "Read it back", 1);
  finishReadback?.();
  const message = "Jordan Lee and 212-555-0102 are both correct. Go ahead and save that.";
  assert.match((await confirm(workflow, message)) ?? "", /saved your message/);
  assert.equal(await confirm(workflow, message), undefined);
  assert.equal(saved, 1);
});

test("a named earlier opening uses saved contact details and still needs confirmation", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const workflow = buildTools(ctx(log), new Set(["get_available_times", "book_meeting"]));
  await confirm(workflow, "I'm Pat Lee. My email is pat at example dot com.", 1);
  assert.equal(workflow.preferredTool("Could you check the calendar?"), "get_available_times");
  assert.match((await confirm(workflow, "Please check for the next available meeting time.", 1)) ?? "", /Which opening works/);
  assert.equal(workflow.preferredTool("Please do not check for available meeting times."), undefined);
  assert.equal(workflow.preferredTool("I already checked your calendar. Skip the check."), undefined);
  await run(workflow.tools.get_available_times, {}, "Check the calendar", 1);
  await confirm(workflow, "I prefer the earlier time.", 2);
  assert.equal(log.filter(({ url }) => url.endsWith("/book")).length, 0);
  assert.match((await confirm(workflow, "Yes.", 3)) ?? "", /booked your meeting/);
  assert.equal(log.filter(({ url }) => url.endsWith("/book")).length, 1);
  const restricted = buildTools(ctx([]), new Set([]));
  assert.equal(restricted.preferredTool("Could you check the calendar?"), undefined);
});

test("an appointment request without a date keeps the offered slot while collecting details", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  let readback = "";
  const workflow = buildTools(ctx(log, {
    template, screening: createScreening([]),
    readBookingProposal: (_turn, text, played) => { readback = text; played(); },
  }), new Set(["get_available_times", "book_meeting", "end_call"]));
  assert.match((await confirm(workflow, "I’d like to book an appointment.", 1)) ?? "", /Which opening works/);
  assert.match((await confirm(workflow, "The first one.", 2)) ?? "", /What name/);
  assert.match((await confirm(workflow, "My name is Pat Lee.", 3)) ?? "", /What email address/);
  assert.match((await confirm(workflow, "My email is pat.", 4)) ?? "", /after the at sign/);
  await confirm(workflow, "Example dot co dot uk.", 5);
  assert.match(readback, /Pat Lee.*pat at example dot co dot uk.*Say yes/);
  assert.equal(log.filter(({ url }) => url.endsWith("/book")).length, 0);
  assert.match((await confirm(workflow, "Yes, book it.", 6)) ?? "", /booked your meeting/);
  assert.equal(await confirm(workflow, "Yes, book it.", 7), undefined);
  const bookings = log.filter(({ url }) => url.endsWith("/book"));
  assert.equal(bookings.length, 1);
  assert.deepEqual(bookings[0]!.body, {
    slotId: 11, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.co.uk",
    phone: "+12125550100", topic: "Meeting",
  });
  assert.match(bookings[0]!.headers["idempotency-key"] ?? "", /^[a-f0-9-]{36}$/);
});

test("switching from a callback to booking retains the name and collects the invite email separately", async () => {
  const log: Parameters<typeof fakeFetch>[0] = [];
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx(log, {
    template, screening: createScreening([]),
    notes: { url: "https://notes.test/callback", fetch: async () => assert.fail("no callback should be sent") },
  }), new Set(["get_available_times", "book_meeting", "take_message"]));
  assert.equal(await confirm(workflow, "My name is Alex Morgan.", 1), undefined);
  assert.match(await confirm(workflow, "Please call me about the project meeting.", 2) ?? "", /What number/);
  assert.match(await confirm(workflow, "I’d like to book an appointment.", 3) ?? "", /Which opening works/);
  assert.match(await confirm(workflow, "The first one.", 4) ?? "", /What email address/);
  assert.match(await confirm(workflow, "2025550147.", 5) ?? "", /I have your name and number. What email address/);
  assert.equal(await confirm(workflow, "Alex at example dot com.", 6), undefined);
  assert.match(await confirm(workflow, "Yes, book it.", 7) ?? "", /booked your meeting/);
  const bookings = log.filter(({ url }) => url.endsWith("/book"));
  assert.equal(bookings.length, 1);
  assert.deepEqual(bookings[0]!.body, {
    slotId: 11, startAt: slots[0]!.startAt, name: "Alex Morgan", email: "alex@example.com",
    phone: "+12125550100", topic: "Meeting",
  });
});

test("natural conversation refuses a model hangup while the caller is asking to book", async () => {
  let closed = false;
  const template = { ...loadTemplates().get("job-assistant")!, naturalConversation: true };
  const workflow = buildTools(ctx([], { template, endCall: () => { closed = true; } }), new Set(["end_call"]));
  assert.deepEqual(await run(workflow.tools.end_call, { reason: "done" }, "I'd like to book an appointment."),
    { ok: false, reason: "caller_still_engaged" });
  assert.equal(closed, false);
  assert.equal((await run(workflow.tools.end_call, { reason: "done" }, "Goodbye.")).ok, true);
  assert.equal(closed, true);
});

test("feeder writes require an allowed caller, an allowed target, completed readback and separate confirmation", async () => {
  const template = loadTemplates().get("moq-pro")!;
  const allowed = new Set(["feed_once"]);
  const input = { target: "demo-pen" };
  const unavailable = buildTools(ctx([], { template }), allowed);
  assert.deepEqual(await run(unavailable.tools.feed_once, input), { ok: false, reason: "feeder_not_configured" });
  const posts: unknown[] = [];
  let finishReadback: (() => void) | undefined;
  const feeder = {
    url: "https://feeder.example.test/control",
    targets: new Set(["demo-pen"]),
    allowedCallers: new Set(["+12125550100"]),
    fetch: (async (_url, init) => {
      assert.equal(init?.redirect, "error");
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }) as typeof fetch,
  };
  const stranger = buildTools(ctx([], { template, feeder, callerE164: "+12125550199" }), allowed);
  assert.deepEqual(await run(stranger.tools.feed_once, input), { ok: false, reason: "feeder_caller_not_allowed" });
  const workflow = buildTools(ctx([], { template, feeder, readFeederProposal: (_turn, _text, played) => { finishReadback = played; } }), allowed);
  assert.deepEqual(await run(workflow.tools.feed_once, { target: "unknown" }), { ok: false, reason: "unknown_feed_target" });
  assert.equal((await run(workflow.tools.feed_once, input, "Feed once.", 1)).status, "awaiting_confirmation");
  assert.deepEqual(posts, []);
  assert.equal(await confirm(workflow), undefined);
  await run(workflow.tools.feed_once, input, "Feed once.", 1);
  finishReadback?.();
  assert.match((await confirm(workflow)) ?? "", /feeder accepted/);
  assert.equal(await confirm(workflow), undefined);
  assert.deepEqual(posts, [{ version: 1, action: "feed_once", target: "demo-pen" }]);
});

test("yard availability uses the same caller allowlist as feeder changes", async () => {
  let calls = 0;
  const feeder = {
    url: "https://feeder.example.test/control",
    targets: new Set<string>(),
    allowedCallers: new Set(["+12125550100"]),
    fetch: async () => { calls++; return Response.json({ ok: true }); },
  };
  const yard = (callerE164?: string) => buildTools(ctx([], {
    template: loadTemplates().get("moq-pro")!, callerE164, feeder,
  }), new Set(["watch_yard"])).tools.watch_yard;
  for (const caller of [undefined, "+12125550199"]) {
    assert.deepEqual(await run(yard(caller), {}), { ok: false, reason: "feeder_caller_not_allowed" });
  }
  assert.equal(calls, 0);
  assert.deepEqual(await run(yard("+12125550100"), {}), { ok: true });
  assert.equal(calls, 1);
});

test("Night Operator submits urgent notes and reports a dropped reply as uncertain", async (t) => {
  const received: { key: string | undefined; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received.push({ key: req.headers["idempotency-key"] as string | undefined, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (received.length === 2) req.socket.destroy();
    else res.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  const template = loadTemplates().get("night-operator")!;
  const workflow = buildTools(ctx([], { template, notes: { url } }), new Set(["take_message"]));
  const note = { name: "Jordan Lee", reason: "Please call about the service outage", priority: "urgent" };
  await confirm(workflow, "Use the number I'm calling from.", 1);
  await run(workflow.tools.take_message, note, "Read it back", 1);
  assert.equal(received.length, 0);
  assert.match((await confirm(workflow)) ?? "", /saved your message/);
  await run(workflow.tools.take_message, note, "Read it back", 3);
  assert.match((await confirm(workflow, "Yes.", 4)) ?? "", /couldn’t verify whether your message was saved/);
  assert.equal(await confirm(workflow, "Yes.", 4), undefined);
  assert.equal(received.length, 2);
  assert.equal(received[0]?.body.priority, "urgent");
  assert.equal(received[0]?.body.template, "night-operator");
  assert.equal(received[0]?.body.callbackNumber, "+12125550100");
  assert.match(received[0]?.key ?? "", /^[a-f0-9-]{36}$/);
  assert.match(received[1]?.key ?? "", /^[a-f0-9-]{36}$/);
  assert.notEqual(received[0]?.key, received[1]?.key);
});

test("two Job Assistant calls receive distinct write IDs and one conflict for the same slot", async () => {
  const writes: string[] = [];
  const calendar = new CalendarClient({
    slotsUrl: "https://cal.test/slots", bookUrl: "https://cal.test/book",
    fetch: async (url, init) => {
      if (String(url).endsWith("/slots")) return Response.json({ ok: true, slots });
      writes.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
      return writes.length === 1 ? Response.json({ ok: true, bookingId: 1 })
        : Response.json({ ok: false, error: "unavailable" }, { status: 409 });
    },
  });
  const workflows = ["+12125550100", "+12125550101"].map((callerE164) =>
    buildTools(ctx([], { calendar, callerE164 }), new Set(["get_available_times", "book_meeting"])));
  for (const workflow of workflows) {
    await run(workflow.tools.get_available_times, {});
    await run(workflow.tools.book_meeting, {
      slotId: slots[0]!.slotId, startAt: slots[0]!.startAt, name: "Pat Lee", email: "pat@example.com", topic: "Intro",
    }, "Read it back", 1);
  }
  assert.deepEqual(writes, []);
  const replies = await Promise.all(workflows.map((workflow) => confirm(workflow)));
  assert.equal(replies.filter((reply) => /booked your meeting/.test(reply ?? "")).length, 1);
  assert.equal(replies.filter((reply) => /just taken/.test(reply ?? "")).length, 1);
  assert.equal(writes.length, 2);
  writes.forEach((id) => assert.match(id, /^[a-f0-9-]{36}$/));
  assert.notEqual(writes[0], writes[1]);
});

test("Ranch Desk confirms a recurring feeder request and a later cancellation separately", async () => {
  const template = loadTemplates().get("moq-pro")!;
  const posts: unknown[] = [];
  const workflow = buildTools(ctx([], {
    template,
    readFeederProposal: (_turn, _text, played) => played(),
    feeder: {
      url: "https://feeder.example.test/control",
      targets: new Set(["demo-pen"]),
      allowedCallers: new Set(["+12125550100"]),
      fetch: async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      },
    },
  }), new Set(["feed_every", "feed_cancel"]));
  const target = "demo-pen";
  assert.equal((await run(workflow.tools.feed_every, { target, intervalMinutes: 120 }, "Feed every two hours.", 1)).status, "awaiting_confirmation");
  assert.equal(posts.length, 0);
  assert.match((await confirm(workflow)) ?? "", /feeder accepted/);
  assert.equal((await run(workflow.tools.feed_cancel, { target }, "Cancel scheduled feeding.", 3)).status, "awaiting_confirmation");
  assert.equal(posts.length, 1);
  assert.match((await confirm(workflow, "Yes.", 4)) ?? "", /feeder accepted/);
  assert.deepEqual(posts, [
    { version: 1, action: "feed_every", target, intervalMinutes: 120 },
    { version: 1, action: "feed_cancel", target },
  ]);
});

test("Meeting Watch submits confirmed meeting support intake through the note sink", async () => {
  const template = loadTemplates().get("meeting-watch")!;
  const posts: unknown[] = [];
  const workflow = buildTools(ctx([], {
    template,
    notes: {
      url: "https://notes.example.test/callback",
      fetch: async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      },
    },
  }), new Set(["take_message", "end_call", "book_meeting"]));
  assert.ok(workflow.tools.book_meeting);
  assert.match((await confirm(workflow, "I cannot join my meeting. Can you help me live a message?", 1)) ?? "", /take a message about the meeting/);
  await run(workflow.tools.take_message, {
    name: "Jordan Lee", reason: "The attendee could not join the meeting", callbackNumber: "212-555-0102",
  }, "Read it back", 1);
  assert.deepEqual(posts, []);
  assert.match((await confirm(workflow)) ?? "", /saved your message/);
  assert.equal(posts.length, 1);
  assert.partialDeepStrictEqual(posts[0], {
    type: "callback_note", template: "meeting-watch", reason: "The attendee could not join the meeting",
    callbackNumber: "+12125550102",
  });
});

test("Meeting Watch keeps a name and number from the first meeting-support turn", async () => {
  const template = loadTemplates().get("meeting-watch")!;
  const posts: unknown[] = [];
  const workflow = buildTools(ctx([], {
    template, notes: { url: "https://notes.test/callback", fetch: async (_url, init) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    } },
  }), new Set(["take_message"]));
  const transcript = "I’m Alex Morgan. I cannot join my meeting. My callback number is 202-555-0147.";
  assert.match(await confirm(workflow, transcript, 1) ?? "", /What is the meeting name\?/);
  assert.equal((await run(workflow.tools.take_message, { reason: "Could not join the planning meeting" }, "The planning meeting.", 2)).status,
    "awaiting_confirmation");
  assert.match(await confirm(workflow, "Yes.", 3) ?? "", /saved your message/);
  assert.equal(posts.length, 1);
  assert.partialDeepStrictEqual(posts[0], { name: "Alex Morgan", callbackNumber: "+12025550147" });
});

test("calendar and feeder requests offer intake when their backends are absent", async () => {
  const calendar = buildTools(ctx([], { calendar: undefined }), new Set(["get_available_times", "take_message"]));
  assert.match((await confirm(calendar, "Can you check the calendar?")) ?? "", /calendar is unavailable.*leave a message/);
  const ranch = buildTools(ctx([], { template: loadTemplates().get("moq-pro")! }), new Set(["feed_once", "take_message"]));
  assert.match((await confirm(ranch, "Please feed the demo pen once.")) ?? "", /feeder is unavailable.*leave a message/);
  assert.match((await confirm(ranch, "Can you check whether the yard camera is available?")) ?? "", /can’t check the yard camera.*leave a message/);
});


test("a fake blacklisted name cannot book, and a message is flagged without saying the owner name", async () => {
  const screening = createScreening(parseNameBlacklistText("Mabel Testblock, Zed Fakeblocked"));
  const calendarLog: Parameters<typeof fakeFetch>[0] = [];
  const notes: { body: Record<string, unknown> }[] = [];
  const booked = buildTools(ctx(calendarLog, { screening }), new Set(["get_available_times", "book_meeting"]));
  const listed = await run(booked.tools.get_available_times, {});
  assert.deepEqual(listed, { ok: false, reason: "caller_name_required" });
  assert.deepEqual(calendarLog, []);
  screening.recordName("Pat Lee");
  assert.equal((await run(booked.tools.get_available_times, {})).ok, true);
  const context = voiceTurnContext("Read it back", 1);
  const attempt = await booked.tools.book_meeting.execute(
    { slotId: 11, startAt: slots[0]!.startAt, name: "Mabel Testblock", email: "mabel@example.test", topic: "Intro" },
    { requestContext: context },
  );
  assert.equal(attempt.ok, false);
  assert.equal(attempt.reason, "caller_not_eligible");
  assert.equal(toolReply(context), BLACKLIST_DEFLECTION);
  assert.equal(calendarLog.some((l) => l.url.endsWith("/book")), false);

  const noteWorkflow = buildTools(ctx([], {
    screening: createScreening(parseNameBlacklistText("Zed Fakeblocked")),
    notes: {
      url: "https://notes.test/callback",
      fetch: async (_url: string | URL, init?: RequestInit) => {
        notes.push({ body: init?.body ? JSON.parse(String(init.body)) : {} });
        return new Response(null, { status: 204 });
      },
    },
  }), new Set(["take_message"]));
  const note = { name: "Zed Fakeblocked", reason: "Calling about a meeting", callbackNumber: "+12125550102" };
  await run(noteWorkflow.tools.take_message, note, "Read it back", 1);
  const saved = await confirm(noteWorkflow);
  assert.match(String(saved), /office/);
  assert.doesNotMatch(String(saved), /Kyle|KD/);
  assert.equal(notes[0]?.body.flagged, true);
  assert.equal(notes[0]?.body.flagReason, "name_blacklist");
});
