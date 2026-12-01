/**
 * Per-call Mastra tools. Tools are built for one call so the caller's number, the calendar and the
 * template are bound in closures: the model never supplies the caller's phone number, and only the
 * tools a template allowlists (intersected with ALLOWED_TOOLS) exist for that call at all. Nothing
 * here runs commands, fetches caller-supplied URLs or reads files.
 */
import type { RequestContext } from "@mastra/core/request-context";
import { consumeBookingConfirmation, setToolReply, turnNumber } from "../agent/turn.ts";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { Screening } from "../assistant/screening.ts";
import { CalendarRequestError, describeSlot, type CalendarClient, type Slot } from "../calendar/client.ts";
import { areaCodeInfo, normalizeNanp } from "../lookup/area-code.ts";
import { requestFeeder, type FeederAction } from "../lookup/feeder.ts";
import { sendNote, type HttpSink } from "../lookup/notes.ts";
import type { TelnyxNumberLookup } from "../lookup/telnyx-lookup.ts";
import type { Template, ToolName } from "../templates/index.ts";

export interface CallToolContext {
  template: Template;
  callerE164?: string;
  callerKey: string;
  calendar?: CalendarClient;
  numberLookup?: TelnyxNumberLookup;
  notes?: HttpSink;
  feeder?: HttpSink & { targets: ReadonlySet<string>; allowedCallers: ReadonlySet<string> };
  /** Private profile text assembled at call start (memory + contacts). */
  profile: () => Promise<string>;
  /** Ask the session to hang up after the current utterance finishes playing. */
  endCall: (reason: string) => void;
  readFeederProposal?: (turn: number, text: string, onPlayed: () => void) => void;
  readMessageProposal?: (turn: number, text: string, onPlayed: () => void) => void;
  readBookingProposal?: (turn: number, text: string, onPlayed: () => void) => void;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  screening?: Screening;
}

const EMAIL = z.string().trim().toLowerCase().email().max(254);
const spokenCallbackNumber = /(?<!\d)(?:\+?1[ .-]?)?\(?\d[ .-]*\d[ .-]*\d\)?[, .-]*\d[ .-]*\d[ .-]*\d[, .-]*\d[ .-]*\d[ .-]*\d[ .-]*\d(?!\d)/;
const bookingSchema = z.object({
  slotId: z.number().int(),
  startAt: z.number().int(),
  name: z.string().trim().min(1).max(100),
  email: EMAIL,
  topic: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(500).optional(),
});
const messageSchema = z.object({
  name: z.string().trim().min(1).max(100),
  callbackNumber: z.string().trim().max(32).optional().describe("Leave empty only if the caller explicitly chooses their incoming number."),
  reason: z.string().trim().min(1).max(500),
  bestTime: z.string().trim().max(100).optional(),
  priority: z.enum(["normal", "urgent"]).optional(),
});
type Booking = z.output<typeof bookingSchema>;
type CallbackMessage = z.output<typeof messageSchema> & { callbackNumber: string };
type Proposal<T> = { input: T; turn: number; played: boolean };
type WriteProposal<T> = Proposal<T> & { operationId: string };

function isCallbackConfirmation(text: string, note: CallbackMessage): boolean {
  const normalized = text.toLowerCase().replaceAll("’", "'").trim();
  const [first = "", ...rest] = normalized.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean);
  if (rest.some((part) => !/^(?:(?:please|go ahead and) )?(?:save|leave|send) (?:the|that|this) (?:message|note)$|^go ahead and save that$/.test(part))) return false;
  if (/^(?:(?:yes|yeah)(?:,? that is (?:my name and number|correct))?|that's right(?:,? both the name and number are correct)?|that's correct|correct)$/.test(first)) return true;
  const match = /^(.+) and (\+?[\d ()-]+) are both correct$/.exec(first);
  if (!match || match[1] !== note.name.toLowerCase()) return false;
  const digits = match[2]!.replace(/[^\d+]/g, "");
  return (digits.startsWith("+") ? digits : normalizeNanp(digits)) === note.callbackNumber;
}

function fail(reason: string) {
  return { ok: false as const, reason };
}

export function buildTools(ctx: CallToolContext, allowed: ReadonlySet<string>) {
  const callerTz = ctx.callerE164 ? areaCodeInfo(ctx.callerE164)?.timeZone : undefined;
  let lastSlots: Slot[] = [];
  let proposal: WriteProposal<Booking> | undefined;
  let message: WriteProposal<CallbackMessage> | undefined;
  let feeder: Proposal<Exclude<FeederAction, { action: "watch_yard" }>> | undefined;
  let feederAttempts = 0;
  const hasPendingTurn = (turn: number) => [proposal, message, feeder].some((pending) => pending?.turn === turn);
  const targetSchema = z.string().trim().min(1).max(50).regex(/^[a-z0-9][a-z0-9_-]*$/i);
  function feederAccess() {
    if (!ctx.feeder) return fail("feeder_not_configured");
    if (!ctx.callerE164 || !ctx.feeder.allowedCallers.has(ctx.callerE164)) return fail("feeder_caller_not_allowed");
    return { ok: true as const, sink: ctx.feeder };
  }
  function prepareFeeder(
    input: NonNullable<typeof feeder>["input"],
    requestContext?: RequestContext,
    signal?: AbortSignal,
  ) {
    const access = feederAccess();
    if (!access.ok) return access;
    if (feederAttempts >= 3) return fail("feeder_limit_reached");
    if (!access.sink.targets.has(input.target)) return fail("unknown_feed_target");
    const turn = turnNumber(requestContext);
    if (turn === undefined || signal?.aborted || !ctx.readFeederProposal) return fail("need_explicit_confirmation");
    if (hasPendingTurn(turn)) return fail("awaiting_confirmation");
    const label = input.target.replaceAll(/[_-]/g, " ");
    const action = input.action === "feed_once" ? `feed ${label} once`
      : input.action === "feed_cancel" ? `cancel scheduled feeding for ${label}`
      : `schedule feeding for ${label} every ${input.intervalMinutes} minutes`;
    const pending = { input, turn, played: false };
    feeder = pending;
    ctx.readFeederProposal(turn, `I can request to ${action}. Say yes to confirm.`, () => { pending.played = true; });
    return { ok: true as const, status: "awaiting_confirmation" };
  }
  let bookings = 0;
  let notes = 0;
  let attendeeName: string | undefined;
  let attendeeEmail: string | undefined;
  let useIncomingCallback = false;
  let callbackDraft: { callbackNumber?: string; reason?: string; priority: "normal" | "urgent"; turn: number } | undefined;
  let solicitation = false;
  let warned = false;
  const canUse = (name: ToolName) => ctx.template.tools.includes(name) && allowed.has(name);

  function logCalendarFailure(operation: "slots" | "book", error: unknown, operationId?: string) {
    const failure = error instanceof CalendarRequestError ? error : undefined;
    ctx.log?.("calendar request failed", {
      operation,
      reason: failure?.reason ?? "unexpected",
      ...(failure?.status !== undefined ? { status: failure.status } : {}),
      ...(operationId ? { operationId } : {}),
    });
  }

  function preferredTool(transcript: string): "get_available_times" | undefined {
    if (!canUse("get_available_times") || solicitation ||
        /\b(?:no|never|don['’]t|do not|skip|already checked|changed my mind)\b/i.test(transcript)) return;
    if (/\b(?:check|look|find|see)\b[^.!?]*\b(?:calendar|availability|openings?|open times?|available (?:meeting |appointment )?times?)\b/i.test(transcript)) {
      return "get_available_times";
    }
    if (/\b(?:can|could|would|please)\b[^.!?]*\b(?:meet(?:ing)?|appointment|speak with)\b/i.test(transcript) &&
        /\b(?:today|tomorrow|next week|next month)\b/i.test(transcript)) return "get_available_times";
    if (/\b(?:like to|want to|need to) (?:book|schedule|arrange)\b[^.!?]*\b(?:meeting|appointment|call)\b/i.test(transcript) &&
        /\b(?:today|tomorrow|next week|next month)\b/i.test(transcript)) return "get_available_times";
    return undefined;
  }

  function queueBooking(input: Booking, turn: number) {
    if (ctx.screening?.recordName(input.name).blacklisted || solicitation) return fail("caller_not_eligible");
    if (!ctx.readBookingProposal) return fail("booking_readback_unavailable");
    if (hasPendingTurn(turn)) return fail("awaiting_confirmation");
    const offered = lastSlots.find(slot => slot.slotId === input.slotId && slot.startAt === input.startAt);
    const say = offered?.spoken?.trim() || describeSlot(input, callerTz, ctx.template.businessTimeZone);
    const pending = { input, turn, played: false, operationId: crypto.randomUUID() };
    proposal = pending;
    ctx.readBookingProposal(
      turn,
      `For ${input.name}, the meeting is ${say}. Your email is ${input.email.replace("@", " at ").replaceAll(".", " dot ")}. Say yes if these details are correct.`,
      () => { pending.played = true; },
    );
    return { ok: true as const, status: "awaiting_confirmation", say };
  }

  async function commitBooking({ input, operationId }: WriteProposal<Booking>, requestContext?: RequestContext) {
    if (!ctx.calendar) return;
    bookings++;
    try {
      const r = await ctx.calendar.book({
        slotId: input.slotId,
        startAt: input.startAt,
        name: input.name,
        email: input.email,
        phone: ctx.callerE164 ?? "unknown",
        topic: input.topic,
        notes: input.notes,
      }, operationId);
      if (!r.ok) {
        if (r.error !== "unavailable") logCalendarFailure("book", new CalendarRequestError("rejected"), operationId);
        setToolReply(requestContext, r.error === "unavailable"
          ? "That time was just taken. Would you like me to check for another opening?"
          : "I couldn’t complete the booking. Would you like me to take a message?");
        return;
      }
      const slot = { slotId: input.slotId, startAt: r.startAt ?? input.startAt };
      const say = r.spoken?.trim() || describeSlot(slot, callerTz, ctx.template.businessTimeZone);
      const invite = r.emailSent ? " A calendar invite with the meeting link was emailed to you." : "";
      setToolReply(requestContext, `I've booked your meeting for ${say}.${invite}`);
    } catch (error) {
      logCalendarFailure("book", error, operationId);
      setToolReply(requestContext, error instanceof CalendarRequestError && error.reason === "auth_rejected"
        ? "I couldn’t complete the booking. Would you like me to take a message?"
        : "I couldn’t verify whether the booking went through. Would you like me to take a message?");
    }
  }

  async function completeConfirmation(requestContext: RequestContext, transcript: string, signal: AbortSignal): Promise<void> {
    const turn = turnNumber(requestContext);
    if (turn === undefined || signal.aborted) return;
    const booking = proposal;
    const callback = message;
    const pendingFeeder = feeder;
    proposal = undefined;
    message = undefined;
    feeder = undefined;
    if (pendingFeeder?.played && pendingFeeder.turn + 1 === turn && ctx.feeder &&
        consumeBookingConfirmation(requestContext)) {
      feederAttempts++;
      const accepted = await requestFeeder(ctx.feeder, pendingFeeder.input, signal);
      setToolReply(requestContext, accepted ? "The feeder accepted the request." : "I couldn’t confirm the feeder request.");
      return;
    }
    if (booking?.played && booking.turn + 1 === turn && consumeBookingConfirmation(requestContext)) {
      await commitBooking(booking, requestContext);
      return;
    }
    if (!callback?.played || callback.turn + 1 !== turn || !isCallbackConfirmation(transcript, callback.input)) {
      if (canUse("book_meeting") && /\b(?:i(?:['’]m| am) selling|i (?:want|would like) to sell|limited[- ]time offer|sales pitch)\b/i.test(transcript)) {
        solicitation = true;
      }
      if (solicitation && /\b(?:selling|offer|pitch|book|reserve|schedule|calendar|slot)\b/i.test(transcript)) {
        setToolReply(requestContext, "I can take a short message for the owner.");
        return;
      }
      if (!ctx.calendar && preferredTool(transcript)) {
        setToolReply(requestContext, "The calendar is unavailable right now. Would you like to leave a message?");
        return;
      }
      if (ctx.template.tools.includes("feed_once") && (!ctx.feeder || !allowed.has("feed_once")) &&
          /^(?:please\s+|(?:can|could|would) you\s+)?feed\b/i.test(transcript)) {
        setToolReply(requestContext, "The feeder is unavailable right now. Would you like to leave a message?");
        return;
      }
      if (ctx.template.tools.includes("watch_yard") && (!ctx.feeder || !allowed.has("watch_yard")) &&
          /\b(?:check|show|watch|view|see)\b[^.!?]*\b(?:yard|paddock|camera)\b/i.test(transcript)) {
        setToolReply(requestContext, "I can’t check the yard camera right now. Would you like to leave a message?");
        return;
      }
      if (turn === 1 && ctx.template.id === "meeting-watch" && canUse("take_message") &&
          /\b(?:cannot|can['’]t|couldn['’]t|unable to) join\b[^.!?]*\bmeeting\b/i.test(transcript)) {
        setToolReply(requestContext, "I can take a message about the meeting. What is the meeting name and your callback number?");
        return;
      }
      const directInsult = /\b(?:you(?:['’]re| are) (?:still |really )?(?:useless|stupid|an idiot|a moron)|(?:you are|you['’]re) incompetent)\b|,\s*(?:idiot|moron)[.!]?$/i;
      if (canUse("end_call") && directInsult.test(transcript)) {
        if (warned) {
          ctx.endCall("abusive");
          setToolReply(requestContext, "I’m ending the call now. Goodbye.");
        } else {
          warned = true;
          setToolReply(requestContext, "I can help if we keep the call respectful.");
        }
        return;
      }
      const email = transcript.match(/\b[\w.+-]+(?:@| at )[\w.-]+(?:\.| dot )[a-z]{2,}\b/i)?.[0];
      const checkedEmail = EMAIL.safeParse(email?.replace(/ at /i, "@").replace(/ dot /ig, "."));
      if (checkedEmail.success) attendeeEmail = checkedEmail.data;
      const introduced = /\b(?:this is|i['’]m|i am|my name is) +([^.!?]+)/i.exec(transcript)?.[1];
      const person = /(?:^|[.!?]\s+)(\p{Lu}[\p{L}'’-]+(?: +\p{Lu}[\p{L}'’-]+){1,3}?)(?= from | here\b| calling\b|[.,]|$)/u;
      const name = person.exec(introduced ?? transcript)?.[1];
      if (name) {
        attendeeName = name;
        ctx.screening?.recordName(name);
      }
      attendeeName ??= ctx.screening?.state().callerName;
      const callbackNumber = transcript.match(spokenCallbackNumber)?.[0]?.replace(/,/g, "");
      const alternateCallback = /\b(?:number|line|phone) (?:i(?:['’]m| am) calling from (?:is|belongs to)|is|belongs to) (?:shared|reception|the office)\b/i.test(transcript) ||
        /\b(?:use (?:a different|another|my own|my direct) (?:phone |callback )?(?:number|line)|(?:call|ring) me (?:at|on) (?:a different|another) (?:number|line))\b/i.test(transcript);
      if (canUse("take_message") && alternateCallback) {
        useIncomingCallback = false;
        if (!callbackNumber) {
          setToolReply(requestContext, attendeeName || callback?.input.name ? "What number should the owner call you back on?" :
            "I can use a different callback number. May I have your name first?");
          return;
        }
      }
      if (!alternateCallback && /\b(?:use|call me (?:back )?(?:on|at)) (?:this number|the number i(?:['’]m| am) calling from)\b/i.test(transcript) &&
          !/\b(?:no|never|don['’]t|do not)\b/i.test(transcript)) {
        useIncomingCallback = true;
      }
      const previousDraft = callbackDraft?.turn === turn - 1 ? callbackDraft : undefined;
      callbackDraft = undefined;
      if (canUse("take_message") &&
          (previousDraft || /\b(?:callback(?: request)?|call me|ring me|ring my|leave (?:a|this) (?:message|note)|pass on)\b/i.test(transcript)) &&
          !/\b(?:no|never|don['’]t|do not|changed my mind)\b/i.test(transcript) && !preferredTool(transcript)) {
        const reason = transcript.match(/\b(?:about|regarding|to discuss) ([^.!?,]{3,500})/i)?.[1]?.trim() ?? previousDraft?.reason;
        const number = callbackNumber ?? previousDraft?.callbackNumber;
        const priority = /\burgent\b/i.test(transcript) ? "urgent" : previousDraft?.priority ?? "normal";
        if (reason) {
          if (attendeeName && (number || useIncomingCallback)) {
            queueMessage({ name: attendeeName, callbackNumber: number, reason, priority }, requestContext, signal);
            if (hasPendingTurn(turn)) return;
          } else {
            callbackDraft = { callbackNumber: number, reason, priority, turn };
            setToolReply(requestContext, attendeeName ? "What number should the owner call you back on?" : "May I have your name for the callback?");
            return;
          }
        }
      }
      if (canUse("book_meeting") && attendeeEmail && attendeeName && bookings < 2 &&
          !/\b(?:no|never|don['’]t|do not|changed my mind)\b/i.test(transcript) &&
          /\b(?:choose|prefer|take|go with|go for|works?)\b/i.test(transcript)) {
        const order = /\b(earlier|first|second|later|last)\b[^.!?]*\b(?:time|opening|slot)\b/i.exec(transcript)?.[1]?.toLowerCase();
        const slot = order === "earlier" || order === "first" ? lastSlots[0]
          : order === "second" ? lastSlots[1]
          : order === "later" || order === "last" ? lastSlots.at(-1) : undefined;
        if (slot && !booking && !pendingFeeder) {
          const queued = queueBooking({ slotId: slot.slotId, startAt: slot.startAt, name: attendeeName, email: attendeeEmail, topic: "Meeting" }, turn);
          if (!queued.ok && queued.reason === "caller_not_eligible") {
            setToolReply(requestContext, ctx.screening?.deflectionSpeech() ?? "I can take a message for the office.");
          }
          return;
        }
      }
      if (preferredTool(transcript)) {
        const day = transcript.match(/\b(?:today|tomorrow|next week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i)?.[0];
        const partOfDay = /\bmorning\b/i.test(transcript) ? "morning" : /\bafternoon\b/i.test(transcript) ? "afternoon" : undefined;
        await lookupOpenings({ day, partOfDay }, requestContext);
      }
      return;
    }
    notes++;
    const { name, callbackNumber, reason, bestTime, priority } = callback.input;
    const screened = name ? ctx.screening?.recordName(name) : ctx.screening?.state();
    const result = await sendNote(ctx.notes, {
      name, callbackNumber, reason, bestTime, priority, template: ctx.template.id, callerId: ctx.callerE164, at: new Date().toISOString(),
      flagged: screened?.blacklisted || undefined,
      flagReason: screened?.blacklisted ? "name_blacklist" : undefined,
    }, callback.operationId);
    if (result === "unknown") ctx.log?.("callback submission outcome unknown", { operationId: callback.operationId });
    const replies = {
      accepted: screened?.blacklisted
        ? "I've saved your message for the office."
        : `I've saved your message for ${ctx.template.ownerName}.`,
      rejected: "I couldn’t save your message. Would you like to try again?",
      unknown: "I couldn’t verify whether your message was saved.",
    };
    setToolReply(requestContext, replies[result]);
  }

  async function lookupOpenings({ day, partOfDay }: { day?: string; partOfDay?: "morning" | "afternoon" | "any" }, context?: RequestContext) {
    const caller = ctx.screening?.state();
    if (caller?.blacklisted) {
      setToolReply(context, ctx.screening?.deflectionSpeech() ?? "I can take a message for the office.");
      return fail("caller_not_eligible");
    }
    if (caller && !caller.nameCollected && !ctx.template.naturalConversation) {
      setToolReply(context, "May I have your name before I check the calendar?");
      return fail("caller_name_required");
    }
    if (solicitation) return fail("calendar_disabled_for_solicitation");
    lastSlots = [];
    if (!ctx.calendar) {
      setToolReply(context, "I can’t access the calendar right now. I can take a message instead.");
      return fail("calendar_not_configured");
    }
    try {
      const { slots } = await ctx.calendar.slots();

      const tz = callerTz ?? ctx.template.businessTimeZone;
      const filtered = slots.filter((s) => matchesPreference(s, tz, day, partOfDay));
      const pick = [...(filtered.length ? filtered : slots)].sort((a, b) => a.startAt - b.startAt).slice(0, 3);
      lastSlots = pick;
      const times = pick.map((s) => ({ slotId: s.slotId, startAt: s.startAt, say: s.spoken?.trim() || describeSlot(s, callerTz, ctx.template.businessTimeZone) }));
      setToolReply(context, !times.length ? "I don’t see any open times. Would you like to leave a message?"
        : `I have ${times.map(({ say }) => say).join(" or ")}. Which opening works for you?`);
      return {
        ok: true as const,
        matchedPreference: filtered.length > 0,
        times,
      };
    } catch (error) {
      logCalendarFailure("slots", error);
      setToolReply(context, "I can’t access the calendar right now. I can take a message instead.");
      return fail("calendar_unavailable");
    }
  }

  function queueMessage(input: z.output<typeof messageSchema>, context?: RequestContext, signal?: AbortSignal) {
    if (input.name) ctx.screening?.recordName(input.name);
    if (notes >= 3) return fail("message_limit_reached");
    let callback = useIncomingCallback ? ctx.callerE164 : undefined;
    if (input.callbackNumber) {
      const suppliedNumber = input.callbackNumber.replace(/[\s().-]/g, "");
      if (suppliedNumber.startsWith("+")) callback = suppliedNumber;
      else if (/^\d+$/.test(suppliedNumber)) callback = normalizeNanp(suppliedNumber);
      else return fail("need_callback_number");
    }
    if (!callback || !/^\+[1-9]\d{5,14}$/.test(callback)) return fail("need_callback_number");
    const turn = turnNumber(context);
    if (turn === undefined || signal?.aborted || !ctx.readMessageProposal) return fail("need_explicit_confirmation");
    if (hasPendingTurn(turn)) return fail("awaiting_confirmation");
    const pending = { input: { ...input, callbackNumber: callback }, turn, played: false, operationId: crypto.randomUUID() };
    message = pending;
    const spokenNumber = callback.startsWith("+1") && callback.length === 12 ? callback.slice(2) : callback.slice(1);
    const groups = spokenNumber.length === 10 ? [spokenNumber.slice(0, 3), spokenNumber.slice(3, 6), spokenNumber.slice(6)] : [spokenNumber];
    ctx.readMessageProposal(turn, `I have ${input.name} at ${groups.map(group => [...group].join(" ")).join(", ")}. Is that correct?`, () => { pending.played = true; });
    return { ok: true as const, status: "awaiting_confirmation" };
  }

  const all = {
    get_available_times: createTool({
      id: "get_available_times",
      description:
        "List upcoming open meeting times on the owner's calendar. Offer the caller two or three of them. Only ever offer times this returns.",
      inputSchema: z.object({
        day: z.string().max(40).optional().describe("Optional preference like 'tomorrow', 'Tuesday' or 'next week'."),
        partOfDay: z.enum(["morning", "afternoon", "any"]).optional(),
      }),
      execute: async ({ day, partOfDay }, context) => {
        return lookupOpenings({ day, partOfDay }, context?.requestContext);
      },
    }),

    book_meeting: createTool({
      id: "book_meeting",
      description: "Prepare an offered meeting after the caller chooses a slot. The service reads it back and books it after a separate yes. Supply the exact slotId and startAt from the calendar.",
      inputSchema: bookingSchema,
      execute: async (input, context) => {
        if (input.name) ctx.screening?.recordName(input.name);
        if (ctx.screening?.state().blacklisted) {
          setToolReply(context?.requestContext, ctx.screening.deflectionSpeech());
          return fail("caller_not_eligible");
        }
        if (!ctx.calendar) return fail("calendar_not_configured");
        if (bookings >= 2) return fail("booking_limit_reached");
        if (!lastSlots.some((s) => s.slotId === input.slotId && s.startAt === input.startAt)) return fail("time_not_offered");
        const turn = turnNumber(context?.requestContext);
        if (turn === undefined || context?.abortSignal?.aborted) return fail("need_explicit_confirmation");
        return queueBooking(input, turn);
      },
    }),

    take_message: createTool({
      id: "take_message",
      description: "Prepare a callback message when you have the name, callback number and reason. The service reads back the name and number and sends the note after a separate caller confirmation.",
      inputSchema: messageSchema,
      execute: async (input, context) => {
        return queueMessage(input, context?.requestContext, context?.abortSignal);
      },
    }),

    feed_once: createTool({
      id: "feed_once",
      description: "Prepare one feeding for the specified target; the caller must confirm the readback.",
      inputSchema: z.object({ target: targetSchema }),
      execute: async ({ target }, context) => prepareFeeder({ action: "feed_once", target }, context?.requestContext, context?.abortSignal),
    }),
    feed_every: createTool({
      id: "feed_every",
      description: "Prepare a recurring feeding request. The feeder applies its own schedule and quiet-hour rules.",
      inputSchema: z.object({ target: targetSchema, intervalMinutes: z.number().int().min(60).max(1440) }),
      execute: async ({ target, intervalMinutes }, context) => prepareFeeder({ action: "feed_every", target, intervalMinutes }, context?.requestContext, context?.abortSignal),
    }),
    feed_cancel: createTool({
      id: "feed_cancel",
      description: "Prepare cancellation of scheduled feeding for one target.",
      inputSchema: z.object({ target: targetSchema }),
      execute: async ({ target }, context) => prepareFeeder({ action: "feed_cancel", target }, context?.requestContext, context?.abortSignal),
    }),
    watch_yard: createTool({
      id: "watch_yard",
      description: "Ask the configured feeder whether the yard view is available.",
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        const access = feederAccess();
        if (!access.ok) return access;
        const available = await requestFeeder(access.sink, { action: "watch_yard" }, context?.abortSignal);
        setToolReply(context?.requestContext, available ? "The yard view is available." : "I couldn’t confirm the yard view.");
        return { ok: available };
      },
    }),

    area_code_info: createTool({
      id: "area_code_info",
      description: "Region and local time zone for the caller's area code (offline). Use to offer times in their time zone.",
      inputSchema: z.object({}),
      execute: async () => {
        const info = ctx.callerE164 ? areaCodeInfo(ctx.callerE164) : undefined;
        if (!info) return fail("unknown");
        return { ok: true as const, region: info.regionName, city: info.city, timeZone: info.timeZone };
      },
    }),

    caller_lookup: createTool({
      id: "caller_lookup",
      description: "Carrier caller-name (CNAM) and line type for the current caller. Private; never read it aloud.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!ctx.numberLookup || !ctx.callerE164) return fail("not_available");
        try {
          return { ok: true as const, ...(await ctx.numberLookup.lookup(ctx.callerE164)) };
        } catch {
          return fail("lookup_failed");
        }
      },
    }),

    caller_profile: createTool({
      id: "caller_profile",
      description: "What you remember about this caller from earlier calls and the contacts list. Private.",
      inputSchema: z.object({}),
      execute: async () => ({ ok: true as const, profile: (await ctx.profile()) || "No earlier calls." }),
    }),

    end_call: createTool({
      id: "end_call",
      description: "Hang up after your current sentence. Use once the caller is done, or to close an abusive call.",
      inputSchema: z.object({ reason: z.enum(["done", "abusive", "spam", "wrong_number", "other"]) }),
      execute: async ({ reason }) => {
        ctx.endCall(reason);
        return { ok: true as const };
      },
    }),
  } satisfies Record<ToolName, unknown>;

  const out: Partial<typeof all> = {};
  for (const name of ctx.template.tools) {
    if (allowed.has(name)) (out as Record<string, unknown>)[name] = all[name];
  }
  return { tools: out, completeConfirmation, preferredTool };
}

function matchesPreference(s: Slot, tz: string, day?: string, part?: "morning" | "afternoon" | "any"): boolean {
  const d = new Date(s.startAt * 1000);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", hour: "numeric", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const hour = Number(parts.hour);
  if (part === "morning" && hour >= 12) return false;
  if (part === "afternoon" && hour < 12) return false;
  if (!day) return true;
  const want = day.toLowerCase();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
  const slotDay = `${parts.year}-${parts.month}-${parts.day}`;
  if (want.includes("today")) return slotDay === today;
  if (want.includes("tomorrow")) return slotDay === new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(Date.now() + 86400_000));
  const wd = String(parts.weekday).toLowerCase();
  for (const name of ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]) {
    if (want.includes(name)) return wd === name;
  }
  return true;
}
