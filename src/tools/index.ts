/**
 * Per-call Mastra tools. Tools are built for one call so the caller's number, the calendar and the
 * template are bound in closures: the model never supplies the caller's phone number, and only the
 * tools a template allowlists (intersected with ALLOWED_TOOLS) exist for that call at all. Nothing
 * here runs commands, fetches caller-supplied URLs or reads files.
 */
import { RequestContext } from "@mastra/core/request-context";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { describeSlot, type CalendarClient, type Slot } from "../calendar/client.ts";
import { areaCodeInfo, normalizeNanp } from "../lookup/area-code.ts";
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
  /** Private profile text assembled at call start (memory + contacts). */
  profile: () => Promise<string>;
  /** Ask the session to hang up after the current utterance finishes playing. */
  endCall: (reason: string) => void;
  readBookingProposal?: (turn: number, text: string, onPlayed: () => void) => void;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

const BOOKING_TURN = "hikdBookingTurn";
const BOOKING_CONFIRMATION = "hikdBookingConfirmation";

/** Authorization comes from the caller's turn, never from model-supplied tool arguments. */
export function voiceTurnContext(transcript: string, turnNumber: number): RequestContext {
  const context = new RequestContext();
  context.set(BOOKING_TURN, turnNumber);
  context.set(BOOKING_CONFIRMATION, /^yes[.!]?$/i.test(transcript.trim()));
  return context;
}

const EMAIL = z.string().trim().toLowerCase().email().max(254);

function fail(reason: string) {
  return { ok: false as const, reason };
}

export function buildTools(ctx: CallToolContext, allowed: ReadonlySet<string>) {
  const callerTz = ctx.callerE164 ? areaCodeInfo(ctx.callerE164)?.timeZone : undefined;
  let lastSlots: Slot[] = [];
  let proposal: { fields: string; turn: number; played: boolean } | undefined;
  let bookings = 0;
  let notes = 0;

  const all = {
    get_available_times: createTool({
      id: "get_available_times",
      description:
        "List upcoming open meeting times on the owner's calendar. Offer the caller two or three of them. Only ever offer times this returns.",
      inputSchema: z.object({
        day: z.string().max(40).optional().describe("Optional preference like 'tomorrow', 'Tuesday' or 'next week'."),
        partOfDay: z.enum(["morning", "afternoon", "any"]).optional(),
      }),
      execute: async ({ day, partOfDay }) => {
        if (!ctx.calendar) return fail("calendar_not_configured");
        try {
          const { slots } = await ctx.calendar.slots();

          const tz = callerTz ?? ctx.template.businessTimeZone;
          const filtered = slots.filter((s) => matchesPreference(s, tz, day, partOfDay));
          const pick = (filtered.length ? filtered : slots).slice(0, 6);
          lastSlots = pick;
          return {
            ok: true as const,
            matchedPreference: filtered.length > 0,
            times: pick.map((s) => ({ slotId: s.slotId, startAt: s.startAt, say: describeSlot(s, callerTz, ctx.template.businessTimeZone) })),
          };
        } catch {
          return fail("calendar_unavailable");
        }
      },
    }),

    book_meeting: createTool({
      id: "book_meeting",
      description:
        "Use confirmedWithCaller=false to propose an offered meeting. The service reads the details aloud. After the caller says yes on the next turn, call again with the exact same details and confirmedWithCaller=true.",
      inputSchema: z.object({
        slotId: z.number().int(),
        startAt: z.number().int(),
        name: z.string().trim().min(1).max(100),
        email: EMAIL,
        topic: z.string().trim().min(1).max(200),
        notes: z.string().trim().max(500).optional(),
        confirmedWithCaller: z.boolean(),
      }),
      execute: async (input, context) => {
        if (!ctx.calendar) return fail("calendar_not_configured");
        if (bookings >= 2) return fail("booking_limit_reached");
        if (!lastSlots.some((s) => s.slotId === input.slotId && s.startAt === input.startAt)) return fail("time_not_offered");
        const turn = context?.requestContext?.get(BOOKING_TURN);
        if (typeof turn !== "number" || context?.abortSignal?.aborted) return fail("need_explicit_confirmation");
        const fields = JSON.stringify([input.slotId, input.startAt, input.name, input.email, input.topic, input.notes ?? ""]);
        if (!input.confirmedWithCaller) {
          if (!ctx.readBookingProposal) return fail("booking_readback_unavailable");
          const slot = { slotId: input.slotId, startAt: input.startAt };
          const say = describeSlot(slot, callerTz, ctx.template.businessTimeZone);
          const pending = { fields, turn, played: false };
          proposal = pending;
          ctx.readBookingProposal(
            turn,
            `For ${input.name}, the meeting is ${say}. Your email is ${input.email.replace("@", " at ").replaceAll(".", " dot ")}. Say yes if these details are correct.`,
            () => { pending.played = true; },
          );
          return { ok: true as const, status: "awaiting_confirmation", say };
        }
        if (!proposal?.played || proposal.turn + 1 !== turn || proposal.fields !== fields ||
            context?.requestContext?.get(BOOKING_CONFIRMATION) !== true) {
          return fail("need_explicit_confirmation");
        }
        proposal = undefined;
        context.requestContext.set(BOOKING_CONFIRMATION, false);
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
          });
          if (!r.ok) return fail(r.error === "unavailable" ? "time_just_taken" : "booking_failed");
          const slot = { slotId: input.slotId, startAt: r.startAt ?? input.startAt };
          return { ok: true as const, say: describeSlot(slot, callerTz, ctx.template.businessTimeZone), confirmationEmailSent: r.emailSent ?? false };
        } catch {
          return fail("calendar_unavailable");
        }
      },
    }),

    take_message: createTool({
      id: "take_message",
      description: "Save a callback note for the owner. Call this as soon as the caller confirms the name and callback number; do not ask twice.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(100),
        callbackNumber: z.string().trim().max(32).optional().describe("Leave empty to use the number they're calling from."),
        reason: z.string().trim().min(1).max(500),
        bestTime: z.string().trim().max(100).optional(),
      }),
      execute: async (input) => {
        if (notes >= 3) return fail("message_limit_reached");
        let callback = ctx.callerE164;
        if (input.callbackNumber) {
          const suppliedNumber = input.callbackNumber.replace(/[\s().-]/g, "");
          if (suppliedNumber.startsWith("+")) callback = suppliedNumber;
          else if (/^\d+$/.test(suppliedNumber)) callback = normalizeNanp(suppliedNumber);
          else return fail("need_callback_number");
        }
        if (!callback || !/^\+[1-9]\d{5,14}$/.test(callback)) return fail("need_callback_number");
        notes++;
        try {
          const sent = await sendNote(ctx.notes, {
            name: input.name,
            callbackNumber: callback,
            reason: input.reason,
            bestTime: input.bestTime,
            template: ctx.template.id,
            callerId: ctx.callerE164,
            at: new Date().toISOString(),
          });
          return sent ? { ok: true as const, delivered: true } : fail("message_delivery_failed");
        } catch {
          return fail("message_delivery_failed");
        }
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
  return out;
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
