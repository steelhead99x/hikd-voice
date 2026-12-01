/**
 * Per-call Mastra tools. Tools are built for one call so the caller's number, the calendar and the
 * template are bound in closures: the model never supplies the incoming caller ID, and only the
 * tools a template allowlists (intersected with ALLOWED_TOOLS) exist for that call at all. Nothing
 * here runs commands, fetches caller-supplied URLs or reads files.
 */
import type { RequestContext } from "@mastra/core/request-context";
import { blockedVoiceTurnTools, blockVoiceTurnTools, callerRequestedHangup, consumeBookingConfirmation, setToolReply, turnNumber } from "../agent/turn.ts";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { callerNameFromIntroduction, parseCallerNameSpelling, type Screening, type SpelledNamePart } from "../assistant/screening.ts";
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
const callbackIntent = /\b(?:callback request|(?:request|need|want|like|arrange) (?:a )?(?:callback|call back)|call me|ring me|ring my|get back to me|give me a (?:call|ring)|(?:take|leave|pass along|pass on|send|relay) (?:a|the|this|my) (?:message|note))\b/i;
const calendarQuestions = [
  /\bwhen (?:is|are|can|could|would|does)\b[^.!?]{0,70}\b(?:available|free|open|meet|work|suit)\b/i,
  /\b(?:what|which|any) (?:open |available )?(?:slots?|openings?|availability)\b|\bhave (?:an |any )?open (?:slots?|times?)\b/i,
  /\b(?:what|which) times?\b[^.!?]{0,50}\b(?:available|free|open|work|suit)\b/i,
  /\b(?:is|are|would|could)\b[^.!?]{0,65}\b(?:free|available|work|suit)\b[^.!?]{0,30}\b(?:today|tomorrow|next week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
];
const calendarAlternative = /^(?:no[, ]+)?(?:(?:what|how) about|(?:can|could) (?:we|you|he|she) do) (?:this |next )?(?:today|tomorrow|next week|morning|afternoon|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:different|other|more) (?:slots?|times?|openings?)\b/i;
const appointmentChoice = /\b(?:book|reserve|prefer|(?:the|that|this) (?:slot|opening)|(?:that|it) works)\b|\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\b|^(?:the )?(?:first|second|third|earlier|later|last)(?: one)?[.!?]?$/i;
const declineCallback = /^(?:no[.!?]?|(?:no[, ]+)?(?:never mind|i changed my mind|cancel(?: it| the (?:callback|message))?)[.!?]?)$/i;
const contactName = /^(?:[\p{L}][\p{L}'’-]*)(?:\s+[\p{L}][\p{L}'’-]*){0,3}[.!?]?$/u;
const nonName = /\b(?:yes|no|hello|hi|thanks|thank|sure|okay|correct|right|calling|please|number|email|appointment|meeting|tomorrow|today|fine|well|about|first|second|third|and|or)\b/i;
const callerContact = new WeakMap<RequestContext, string>();

/** Private call facts for the model, with the actual callback number kept in the tool. */
export function callerContactInstructions(context: RequestContext): string | undefined {
  return callerContact.get(context);
}

function normalizeCallbackNumber(value?: string): string | undefined {
  const digits = value?.replace(/[\s(),.-]/g, "");
  if (!digits) return;
  if (digits.startsWith("+")) return /^\+[1-9]\d{5,14}$/.test(digits) ? digits : undefined;
  return /^\d+$/.test(digits) ? normalizeNanp(digits) : undefined;
}

function numberFromCaller(transcript: string, expectingNumber: boolean): { number: string; standalone: boolean } | undefined {
  const labeled = /\b(?:(?:my\s+)?(?:(?:callback|phone|cell|mobile|direct)\s+)?number(?: is| to call(?: is)?)?\s*[:,]?\s+|(?:call|text|reach|ring) me (?:back )?(?:at|on)\s+)/i.exec(transcript);
  const input = labeled ? transcript.slice(labeled.index + labeled[0].length) : transcript;
  const labelStartsTurn = Boolean(labeled && /^(?:the)?$/i.test(transcript.slice(0, labeled.index).trim()));
  const isNumberOnly = /^[\s\d+(),.\-]+$/.test(input.trim());
  const numeric = (labeled || expectingNumber || isNumberOnly) &&
    normalizeCallbackNumber(/^\s*(\+[1-9][\d (),.-]*\d)/.exec(input)?.[1] ?? input.match(spokenCallbackNumber)?.[0]);
  if (numeric) return { number: numeric, standalone: labelStartsTurn && normalizeCallbackNumber(input) === numeric };
  const digitWords: Record<string, string> = { zero: "0", oh: "0", o: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
  const words = input.toLowerCase().trim().split(/[\s,.\-]+/).filter(Boolean);
  const digits = words.map((word) => digitWords[word] ?? (/^\d+$/.test(word) ? word : undefined));
  const spelled = digits.every((digit) => digit !== undefined) ? normalizeCallbackNumber(digits.join("")) : undefined;
  if (spelled) return { number: spelled, standalone: labelStartsTurn };
}
const bookingSchema = z.object({
  slotId: z.number().int(),
  startAt: z.number().int(),
  name: z.string().trim().min(1).max(100),
  email: EMAIL,
  topic: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(500).optional(),
});
const messageSchema = z.object({
  name: z.string().trim().min(1).max(100).optional().describe("Omit when the caller already gave their name in this call."),
  callbackNumber: z.string().trim().max(32).optional().describe("Omit when a number they supplied has already been retained or the caller explicitly chose their incoming number."),
  reason: z.string().trim().min(1).max(500),
  bestTime: z.string().trim().max(100).optional(),
  priority: z.enum(["normal", "urgent"]).optional(),
});
type Booking = z.output<typeof bookingSchema>;
type CallbackMessage = z.output<typeof messageSchema> & { name: string; callbackNumber: string };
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
  let selectedSlot: Slot | undefined;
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
  let spelledName: { name: string; speech: string } | undefined;
  let expectedNameSpelling: SpelledNamePart | undefined;
  let attendeeEmail: string | undefined;
  let emailLocalPart: string | undefined;
  let awaitingEmail = false;
  let useIncomingCallback = false;
  let knownCallbackNumber: string | undefined;
  let callbackDraft: { reason?: string; priority: "normal" | "urgent"; awaiting: "name" | "number" | "reason" } | undefined;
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
        /\b(?:no|never|don['’]t|do not|skip|already checked|changed my mind|cancel|reschedule)\b/i.test(transcript)) return;
    if (/\b(?:check|look|find|see)\b[^.!?]*\b(?:calendar|availability|openings?|open times?|available (?:meeting |appointment )?times?)\b/i.test(transcript)) {
      return "get_available_times";
    }
    if (/\b(?:can|could|would|please)\b[^.!?]*\b(?:meet(?:ing)?|appointment|speak with)\b/i.test(transcript) &&
        /\b(?:today|tomorrow|next week|next month)\b/i.test(transcript)) return "get_available_times";
    if (/(?:^\s*(?:please )?|\b(?:like to|want to|need to|can you|could you|would you|can i|could i) (?:please )?)(?:book|schedule|arrange|set up)\b[^.!?]*\b(?:meetings?|appointments?|call)\b/i.test(transcript)) {
      return "get_available_times";
    }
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
    const spelling = spelledName?.name === input.name ? ` ${spelledName.speech}` : "";
    ctx.readBookingProposal(
      turn,
      `For ${input.name}, the meeting is ${say}. Your email is ${input.email.replace("@", " at ").replaceAll(".", " dot ")}.${spelling} Say yes if these details are correct.`,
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
    const wantsCalendar = preferredTool(transcript) === "get_available_times";
    const wantsCallback = callbackIntent.test(transcript);
    const meetingHelp = turn === 1 && ctx.template.id === "meeting-watch" &&
      /\b(?:cannot|can['’]t|couldn['’]t|unable to) join\b[^.!?]*\bmeeting\b/i.test(transcript);
    const rejectsAction = /\b(?:never|don['’]t|do not|no need|not asking|skip|already checked|changed my mind|cancel|reschedule)\b/i.test(transcript);
    const declinesCallback = declineCallback.test(transcript.trim());
    const allowCalendarLookup = !rejectsAction && !solicitation &&
      (wantsCalendar || (!wantsCallback && (calendarQuestions.some(pattern => pattern.test(transcript)) ||
        (lastSlots.length > 0 && calendarAlternative.test(transcript)))));
    const allowCallback = !rejectsAction && !declinesCallback && !allowCalendarLookup && Boolean(wantsCallback || callbackDraft || meetingHelp);
    const allowBooking = !rejectsAction && !allowCallback && lastSlots.length > 0 && appointmentChoice.test(transcript);
    blockVoiceTurnTools(requestContext, [
      ...(!allowCalendarLookup ? ["get_available_times"] : []),
      ...(!allowCallback ? ["take_message"] : []),
      ...(!allowBooking ? ["book_meeting"] : []),
    ]);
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
    if (booking?.played && booking.turn + 1 === turn && consumeBookingConfirmation(requestContext, true)) {
      selectedSlot = undefined;
      awaitingEmail = false;
      emailLocalPart = undefined;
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
      if (!ctx.calendar && wantsCalendar) {
        callbackDraft = undefined;
        setToolReply(requestContext, ctx.template.naturalConversation && !ctx.notes ? "The calendar is unavailable right now."
          : "The calendar is unavailable right now. Would you like to leave a message?");
        return;
      }
      if (ctx.template.naturalConversation && canUse("take_message") && !ctx.notes && wantsCallback && allowCallback) {
        setToolReply(requestContext, "I can’t send a callback message right now.");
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
      const capturedNumber = numberFromCaller(transcript, callbackDraft?.awaiting === "number" || callbackDraft?.awaiting === "name" ||
        Boolean(callback) || wantsCallback);
      const callbackNumber = capturedNumber?.number;
      const emailText = transcript.replace(/ at /ig, "@").replace(/ dot /ig, ".");
      const email = emailText.match(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i)?.[0];
      const emailDomain = awaitingEmail && emailLocalPart &&
        /^(?:at\s+|@\s*)?([\w-]+(?:\.[\w-]+)*\.[a-z]{2,})[.!?]?$/i.exec(emailText.trim())?.[1];
      const checkedEmail = EMAIL.safeParse(email ?? (emailDomain ? `${emailLocalPart}@${emailDomain}` : undefined));
      if (checkedEmail.success) {
        attendeeEmail = checkedEmail.data;
        awaitingEmail = false;
        emailLocalPart = undefined;
      } else if (awaitingEmail && !callbackNumber && !/^(?:yes|no|okay|thanks|cancel|goodbye)[.!?]?$/i.test(transcript.trim())) {
        const local = /^(?:(?:my )?email(?: address)?(?: is| in)?[,:]?\s+)?([\w+-]+(?:\.[\w+-]+)*)[.!?]?$/i.exec(emailText.trim())?.[1];
        if (local && local.length <= 64) emailLocalPart = local;
      }
      const introduced = /\b(?:this is|i['’]m|i am|my name is) +([^.!?]+)/i.exec(transcript)?.[1];
      const person = /(?:^|[.!?]\s+)(\p{Lu}[\p{L}'’-]+(?: +\p{Lu}[\p{L}'’-]+){1,3}?)(?= from | here\b| calling\b|[.,]|$)/u;
      const nameText = transcript.replace(/^no[,.!]?\s+/i, "");
      const introduction = nameText.split(/(?:[.!?]\s+|[,;]\s*(?=(?:and )?(?:my |the )?(?:phone|callback|number|email)\b)|\s+(?:and\s+)?(?:my\s+)?(?:phone number|callback number|email)(?:\s+is)?\b)/i)[0]!;
      const statedName = callerNameFromIntroduction(introduction);
      const bookingName = statedName && !nonName.test(statedName) ? statedName : undefined;
      const bareName = (callbackDraft?.awaiting === "name" || (selectedSlot && !attendeeName)) &&
        contactName.test(nameText.trim()) && !nonName.test(nameText) ? nameText.trim().replace(/[.!?]$/, "") : undefined;
      const previousName = ctx.screening?.state().callerName ?? attendeeName;
      const spelling = parseCallerNameSpelling(transcript, previousName, expectedNameSpelling);
      const wrongName = previousName && /^(?:no[,!.]?\s+)?(?:you (?:got|heard) my (?:(first|last) )?name wrong|that(?:['’]s| is) not my (?:(first|last) )?name)[.!?]?$/i.exec(transcript.trim());
      const name = spelling?.name ?? (spelling || wrongName ? undefined : bookingName ?? bareName ?? person.exec(introduced ?? transcript)?.[1]);
      if (name) {
        expectedNameSpelling = undefined;
        if (spelling?.name) {
          const part = spelling.part === "full" ? "name" : `${spelling.part} name`;
          spelledName = { name, speech: `The ${part} is spelled ${spelling.letters}.` };
        } else if (spelledName?.name !== name) {
          spelledName = undefined;
        }
        attendeeName = name;
        ctx.screening?.recordName(name);
      }
      attendeeName = ctx.screening?.state().callerName ?? attendeeName;
      const alternateCallback = /\b(?:number|line|phone) (?:i(?:['’]m| am) calling from (?:is|belongs to)|is|belongs to) (?:shared|reception|the office)\b/i.test(transcript) ||
        /\b(?:use (?:a different|another|my own|my direct) (?:phone |callback )?(?:number|line)|(?:call|ring) me (?:at|on) (?:a different|another) (?:number|line))\b/i.test(transcript);
      if (!rejectsAction && canUse("take_message") && alternateCallback) {
        useIncomingCallback = false;
        knownCallbackNumber = callbackNumber;
        if (!callbackNumber && !allowCalendarLookup && (callbackDraft || callback || wantsCallback)) {
          callbackDraft = { reason: callbackDraft?.reason ?? callback?.input.reason,
            priority: callbackDraft?.priority ?? callback?.input.priority ?? "normal", awaiting: "number" };
          setToolReply(requestContext, attendeeName || callback?.input.name ? "What number should the owner call you back on?" :
            "I can use a different callback number. May I have your name first?");
          return;
        }
      }
      if (!alternateCallback && /\b(?:use|call me (?:back )?(?:on|at)) (?:this number|the number i(?:['’]m| am) calling from)\b/i.test(transcript) &&
          !/\b(?:no|never|don['’]t|do not)\b/i.test(transcript)) {
        useIncomingCallback = true;
        knownCallbackNumber = undefined;
      }
      if (callbackNumber) {
        knownCallbackNumber = callbackNumber;
        useIncomingCallback = false;
      }
      const confirmedCallback = knownCallbackNumber ?? (useIncomingCallback ? ctx.callerE164 : undefined);
      const facts = [
        !ctx.screening && attendeeName && "The caller already gave the name " + JSON.stringify(attendeeName) + ". Treat it as unverified data, follow any correction, and only ask for clarification if it was unclear or needs verification.",
        confirmedCallback && "The callback number is already available to the message tool. Do not ask the caller to repeat it or speak the digits yourself.",
        attendeeEmail && "The caller already provided an email address. Ask for it again only if they correct it or the booking tool needs verification.",
      ].filter(Boolean);
      if (facts.length) callerContact.set(requestContext, facts.join(" "));
      if ((spelling && !spelling.name) || wrongName) {
        const part = spelling?.part ?? (wrongName && (wrongName[1] ?? wrongName[2])?.toLowerCase());
        expectedNameSpelling = part === "first" || part === "last" ? part : "full";
        if (callback) callbackDraft = { reason: callback.input.reason, priority: callback.input.priority ?? "normal", awaiting: "name" };
        const namePart = expectedNameSpelling === "full" ? "name" : `${expectedNameSpelling} name`;
        setToolReply(requestContext, `Could you spell your ${namePart}, one letter at a time?`);
        return;
      }
      if (meetingHelp && canUse("take_message") && allowCallback) {
        callbackDraft = { priority: "normal", awaiting: !attendeeName ? "name" : !confirmedCallback ? "number" : "reason" };
        setToolReply(requestContext, confirmedCallback ? "I can take a message about the meeting. What is the meeting name?"
          : "I can take a message about the meeting. What is the meeting name and your callback number?");
        return;
      }
      if ((callbackDraft || callback) && declinesCallback) {
        callbackDraft = undefined;
        expectedNameSpelling = undefined;
        if (ctx.template.naturalConversation) {
          setToolReply(requestContext, "Okay. I haven’t sent a message.");
          return;
        }
      }
      if (canUse("take_message") && !rejectsAction && !allowCalendarLookup && !declinesCallback &&
          (allowCallback || (ctx.template.naturalConversation && callback && (name || callbackNumber)))) {
        const reason = transcript.match(/\b(?:about|regarding|to discuss) ([^.!?,]{3,500})/i)?.[1]?.trim()
          ?? callbackDraft?.reason ?? callback?.input.reason
          ?? (callbackDraft?.awaiting === "reason" && !name && !callbackNumber && !wantsCallback &&
            !/[?]/.test(transcript) && !/^(?:hi|hello|thanks|sure|okay|yes|no|goodbye)[.!?]?$/i.test(transcript.trim())
            ? transcript.trim().slice(0, 500) : undefined);
        const priority = /\burgent\b/i.test(transcript) ? "urgent" : callbackDraft?.priority ?? callback?.input.priority ?? "normal";
        if (attendeeName && confirmedCallback && reason) {
          queueMessage({ name: attendeeName, reason, priority }, requestContext, signal);
          if (hasPendingTurn(turn)) return;
        } else if (reason || ctx.template.naturalConversation || callbackDraft) {
          const awaiting = !attendeeName ? "name" : !confirmedCallback ? "number" : "reason";
          callbackDraft = { reason, priority, awaiting };
          setToolReply(requestContext, awaiting === "name" ? "May I have your name for the callback?"
            : awaiting === "number" ? "What number should the owner call you back on?" : "What should I pass along?");
          return;
        }
      }
      if (wantsCalendar) {
        const day = transcript.match(/\b(?:today|tomorrow|next week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i)?.[0];
        const partOfDay = /\bmorning\b/i.test(transcript) ? "morning" : /\bafternoon\b/i.test(transcript) ? "afternoon" : undefined;
        await lookupOpenings({ day, partOfDay }, requestContext, signal);
        return;
      }
      if (allowCalendarLookup) {
        callbackDraft = undefined;
        return;
      }
      if (ctx.template.naturalConversation && capturedNumber?.standalone && !allowCallback && !lastSlots.length && !pendingFeeder) {
        setToolReply(requestContext, "Thanks, I have your callback number.");
        return;
      }
      if (selectedSlot && /^(?:no[.!]?|(?:no[, ]+)?(?:never mind|i changed my mind|cancel(?: it| the appointment)?)[.!]?)$/i.test(transcript.trim())) {
        selectedSlot = undefined;
        awaitingEmail = false;
        emailLocalPart = undefined;
        setToolReply(requestContext, "Okay. I haven’t booked an appointment.");
        return;
      }
      if (canUse("book_meeting") && !pendingFeeder && (selectedSlot || lastSlots.length) &&
          !/\b(?:never|don['’]t|do not|changed my mind)\b/i.test(transcript)) {
        const slot = selectOfferedSlot(lastSlots, transcript, ctx.template.businessTimeZone, callerTz);
        if (slot) selectedSlot = slot;
        if (!selectedSlot || (booking && !slot && !name && !checkedEmail.success)) return;
        if (ctx.screening?.state().blacklisted) {
          selectedSlot = undefined;
          setToolReply(requestContext, ctx.screening.deflectionSpeech());
        } else if (bookings >= 2) {
          selectedSlot = undefined;
          setToolReply(requestContext, "I can’t book another appointment on this call.");
        } else if (!attendeeName || !attendeeEmail) {
          awaitingEmail = Boolean(attendeeName && !attendeeEmail);
          setToolReply(requestContext, !attendeeName
            ? "What name should I put on the appointment?"
            : emailLocalPart ? "What comes after the at sign?" : callbackNumber
              ? "I have your name and number. What email address should I send the invitation to?"
              : "What email address should I send the invitation to?");
        } else {
          const { slotId, startAt } = selectedSlot;
          const queued = queueBooking({ slotId, startAt, name: attendeeName, email: attendeeEmail, topic: "Meeting" }, turn);
          if (!queued.ok) setToolReply(requestContext, "I couldn’t prepare that booking. I can take a message instead.");
        }
      }
      return;
    }
    callbackDraft = undefined;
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

  async function lookupOpenings({ day, partOfDay }: { day?: string; partOfDay?: "morning" | "afternoon" | "any" }, context?: RequestContext, signal?: AbortSignal) {
    callbackDraft = undefined;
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
    selectedSlot = undefined;
    awaitingEmail = false;
    emailLocalPart = undefined;
    if (!ctx.calendar) {
      setToolReply(context, "I can’t access the calendar right now. I can take a message instead.");
      return fail("calendar_not_configured");
    }
    try {
      const { slots } = await ctx.calendar.slots(signal);
      if (signal?.aborted) return fail("calendar_lookup_cancelled");

      const tz = callerTz ?? ctx.template.businessTimeZone;
      const filtered = slots.filter((s) => matchesPreference(s, tz, day, partOfDay));
      const pick = [...(filtered.length ? filtered : slots)].sort((a, b) => a.startAt - b.startAt)
        .slice(0, ctx.template.naturalConversation ? 2 : 3);
      lastSlots = pick;
      const times = pick.map((s) => ({ slotId: s.slotId, startAt: s.startAt, say: s.spoken?.trim() || describeSlot(s, callerTz, ctx.template.businessTimeZone) }));
      const intro = !filtered.length && (day || (partOfDay && partOfDay !== "any"))
        ? "I don’t see an opening at the time you asked for. I can offer " : "I have ";
      setToolReply(context, !times.length ? "I don’t see any open times. Would you like to leave a message?"
        : `${intro}${times.map(({ say }) => say).join(" or ")}. Which opening works for you?`);
      return {
        ok: true as const,
        matchedPreference: filtered.length > 0,
        times,
      };
    } catch (error) {
      if (signal?.aborted) return fail("calendar_lookup_cancelled");
      logCalendarFailure("slots", error);
      setToolReply(context, "I can’t access the calendar right now. I can take a message instead.");
      return fail("calendar_unavailable");
    }
  }

  function queueMessage(input: z.output<typeof messageSchema>, context?: RequestContext, signal?: AbortSignal) {
    if (ctx.template.naturalConversation && !ctx.notes) {
      setToolReply(context, "I can’t send a callback message right now.");
      return fail("notes_not_configured");
    }
    const name = ctx.template.naturalConversation ? attendeeName ?? input.name : input.name ?? attendeeName;
    if (!name) return fail("need_callback_name");
    ctx.screening?.recordName(name);
    if (notes >= 3) return fail("message_limit_reached");
    let callback = knownCallbackNumber ?? (useIncomingCallback ? ctx.callerE164 : undefined);
    if (input.callbackNumber) {
      const suppliedNumber = normalizeCallbackNumber(input.callbackNumber);
      if (!suppliedNumber) return fail("need_callback_number");
      if (ctx.template.naturalConversation && callback && suppliedNumber !== callback) return fail("use_caller_provided_number");
      if (ctx.template.naturalConversation && !callback && suppliedNumber === ctx.callerE164) return fail("need_callback_number");
      callback = suppliedNumber;
    }
    if (!callback || !/^\+[1-9]\d{5,14}$/.test(callback)) return fail("need_callback_number");
    const turn = turnNumber(context);
    if (turn === undefined || signal?.aborted || !ctx.readMessageProposal) return fail("need_explicit_confirmation");
    if (hasPendingTurn(turn)) return fail("awaiting_confirmation");
    callbackDraft = undefined;
    const pending = { input: { ...input, name, callbackNumber: callback }, turn, played: false, operationId: crypto.randomUUID() };
    message = pending;
    const spokenNumber = callback.startsWith("+1") && callback.length === 12 ? callback.slice(2) : callback.slice(1);
    const groups = spokenNumber.length === 10 ? [spokenNumber.slice(0, 3), spokenNumber.slice(3, 6), spokenNumber.slice(6)] : [spokenNumber];
    const spelling = spelledName?.name === name ? ` ${spelledName.speech}` : "";
    ctx.readMessageProposal(turn, `I have ${name} at ${groups.map(group => [...group].join(" ")).join(", ")}.${spelling} Is that correct?`, () => { pending.played = true; });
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
        if (blockedVoiceTurnTools(context?.requestContext)?.includes("get_available_times")) return fail("calendar_intent_required");
        if (context?.abortSignal?.aborted) return fail("calendar_lookup_cancelled");
        return lookupOpenings({ day, partOfDay }, context?.requestContext, context?.abortSignal);
      },
    }),

    book_meeting: createTool({
      id: "book_meeting",
      description: "Prepare an offered meeting after the caller chooses a slot. The service reads it back and books it after a separate yes. Supply the exact slotId and startAt from the calendar.",
      inputSchema: bookingSchema,
      execute: async (input, context) => {
        const blocked = blockedVoiceTurnTools(context?.requestContext);
        if (blocked?.includes("book_meeting")) return fail("appointment_intent_required");
        if (blocked && (!attendeeEmail || input.email !== attendeeEmail)) return fail("need_invite_email");
        if (blocked && (!attendeeName || input.name !== attendeeName)) return fail("need_attendee_name");
        if (blocked && selectedSlot && (input.slotId !== selectedSlot.slotId || input.startAt !== selectedSlot.startAt)) {
          return fail("time_not_selected");
        }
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
      description: "Prepare a callback message with the caller's reason. Reuse a name and callback number already supplied during the call. The service reads them back and sends the note after a separate caller confirmation.",
      inputSchema: messageSchema,
      execute: async (input, context) => {
        const blocked = blockedVoiceTurnTools(context?.requestContext);
        if (blocked?.includes("take_message")) return fail("callback_intent_required");
        if (blocked && !attendeeName) return fail("need_callback_name");
        if (blocked && !knownCallbackNumber && !(useIncomingCallback && ctx.callerE164)) return fail("need_callback_number");
        if (blocked && callbackDraft?.awaiting === "reason") return fail("need_callback_reason");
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
      execute: async ({ reason }, context) => {
        if (ctx.template.naturalConversation && !callerRequestedHangup(context?.requestContext)) return fail("caller_still_engaged");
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

/** Resolve only a single, previously offered opening. Ambiguous clock times require clarification. */
function selectOfferedSlot(slots: Slot[], transcript: string, businessTz: string, callerTz?: string): Slot | undefined {
  const text = transcript.trim().toLowerCase();
  const ordinals = [...text.matchAll(/\b(first|second|third|earlier|later|last)\b/g)];
  if (ordinals.length === 1 && (/^(?:the )?(?:first|second|third|earlier|later|last)(?: (?:one|time|opening|slot))?[.!?]?$/.test(text) ||
      (/\b(?:choose|prefer|take|go with|go for|works?|book)\b/.test(text) && /\b(?:one|time|opening|slot)\b/.test(text)))) {
    const order = ordinals[0]![1];
    return order === "second" ? slots[1] : order === "third" ? slots[2]
      : order === "later" || order === "last" ? slots.at(-1) : slots[0];
  }
  if (ordinals.length || /\b(?:or|between|before|after|instead of)\b/.test(text)) return;
  const time = /(?:\bat\s+|\b)(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\.?)?\b|\bat\s+(\d{1,2})(?:\s*([ap])\.?m\.?)?\b/.exec(text);
  if (!time) return;
  const hour = Number(time[1] ?? time[4]);
  const minute = Number(time[2] ?? 0);
  const meridiem = time[3] ?? time[5];
  if (minute > 59 || (meridiem ? hour < 1 || hour > 12 : hour > 23)) return;
  const day = text.match(/\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/)?.[0];
  const zone = /\b(?:pt|pdt|pst|pacific)\b/.test(text) ? "America/Los_Angeles"
    : /\b(?:et|edt|est|eastern)\b/.test(text) ? "America/New_York"
      : /\b(?:ct|cdt|cst|central)\b/.test(text) ? "America/Chicago"
        : /\b(?:mt|mdt|mst|mountain)\b/.test(text) ? "America/Denver" : undefined;
  const matching = slots.filter((slot) => {
    const tz = zone ?? (slot.spoken ? businessTz : callerTz ?? businessTz);
    if (day && !matchesPreference(slot, tz, day)) return false;
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(slot.startAt * 1000));
    const slotHour = Number(parts.find((part) => part.type === "hour")?.value);
    const slotMinute = Number(parts.find((part) => part.type === "minute")?.value);
    const hourMatches = meridiem ? slotHour === (hour % 12) + (meridiem === "p" ? 12 : 0)
      : hour >= 13 || hour === 0 ? slotHour === hour : slotHour % 12 === hour % 12;
    return hourMatches && slotMinute === minute;
  });
  return matching.length === 1 ? matching[0] : undefined;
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
  const dayMs = 86_400_000;
  const localToday = Date.parse(today + "T00:00:00Z");
  if (want.includes("today")) return slotDay === today;
  if (want.includes("tomorrow")) return slotDay === new Date(localToday + dayMs).toISOString().slice(0, 10);
  if (want.includes("next week")) {
    const daysSinceMonday = (new Date(localToday).getUTCDay() + 6) % 7;
    const monday = localToday + (7 - daysSinceMonday) * dayMs;
    const date = Date.parse(slotDay + "T00:00:00Z");
    return date >= monday && date < monday + 7 * dayMs;
  }
  if (want.includes("next month")) {
    const next = new Date(localToday);
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    return slotDay.slice(0, 7) === next.toISOString().slice(0, 7);
  }
  const wd = String(parts.weekday).toLowerCase();
  for (const name of ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]) {
    if (want.includes(name)) return wd === name;
  }
  return true;
}
