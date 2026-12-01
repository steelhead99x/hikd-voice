import { RequestContext } from "@mastra/core/request-context";
import { recruiterPrivacyReply } from "../assistant/recruiter.ts";

const TURN = "hikdVoiceTurn";
const BOOKING_CONFIRMATION = "hikdBookingConfirmation";
const APPOINTMENT_CONFIRMATION = "hikdAppointmentConfirmation";
const HANGUP_REQUEST = "hikdHangupRequest";
const REPLY = "hikdToolReply";
const BLOCKED_TOOLS = "hikdBlockedTools";

export function voiceTurnContext(transcript: string, turnNumber: number): RequestContext {
  const context = new RequestContext();
  context.set(TURN, turnNumber);
  const spoken = transcript.trim();
  const yes = /^yes[.!]?$/i.test(spoken);
  context.set(BOOKING_CONFIRMATION, yes);
  context.set(APPOINTMENT_CONFIRMATION, yes ||
    /^(?:yes,? please|yes,? that['’]s correct|yes,? (?:please )?book (?:it|that|the appointment)|(?:please )?go ahead and book (?:it|that|the appointment))[.!]?$/i.test(spoken));
  context.set(HANGUP_REQUEST, /^(?:(?:thank you|thanks)[,.!]\s*)?(?:bye|goodbye|please hang up|hang up|that['’]s all)[.!]?$/i.test(spoken));
  return context;
}

export function turnNumber(context?: RequestContext): number | undefined {
  const number = context?.get(TURN);
  return typeof number === "number" ? number : undefined;
}

export function consumeBookingConfirmation(context?: RequestContext, appointment = false): boolean {
  if (context?.get(appointment ? APPOINTMENT_CONFIRMATION : BOOKING_CONFIRMATION) !== true) return false;
  context.set(BOOKING_CONFIRMATION, false);
  context.set(APPOINTMENT_CONFIRMATION, false);
  return true;
}

export function callerRequestedHangup(context?: RequestContext): boolean {
  return context?.get(HANGUP_REQUEST) === true;
}

export function setToolReply(context: RequestContext | undefined, text: string): void {
  context?.set(REPLY, text);
}

export function toolReply(context: RequestContext): string | undefined {
  const reply = context.get(REPLY);
  return typeof reply === "string" ? reply : undefined;
}

export function blockVoiceTurnTools(context: RequestContext, tools: string[]): void {
  context.set(BLOCKED_TOOLS, tools);
}

export function blockedVoiceTurnTools(context?: RequestContext): string[] | undefined {
  const tools = context?.get(BLOCKED_TOOLS);
  return Array.isArray(tools) ? tools : undefined;
}

export const unconfirmedReply = "I couldn’t confirm the result. Is there anything else I can help with?";

const bookingClaim = /\b(?:(?:is|has been|is now) (?:booked|scheduled|confirmed)|(?:has|have) (?:the|your|a) (?:meeting|appointment|slot) (?:booked|scheduled|confirmed)|(?:i|we)(?: have|['’]ve) (?:booked|scheduled|confirmed))\b/i;
const messageClaim = /\b(?:(?:i|we)(?: have|['’]ve) (?:saved|delivered|sent)|(?:message|note) (?:is|was|has been) (?:saved|delivered|sent))\b/i;

export function messageDeliveryClaim(text: string): boolean {
  const uncertain = /\b(?:couldn['’]t|could not|can['’]t|cannot) verify (?:that|whether) (?:the|your) (?:message|note) (?:was|has been) (?:saved|delivered|sent)\b/gi;
  return messageClaim.test(text.replace(uncertain, ""));
}

export function unsupportedActionClaim(text: string): boolean {
  return bookingClaim.test(text) || messageDeliveryClaim(text) ||
    /\b(?:i|we)(?: have|['’]ve) (?:transferred|wired|paid|texted)\b/i.test(text);
}

export function emergencyCallerReply(text: string): string | undefined {
  if (/\b(?:isn['’]t breathing|not breathing|(?:is|went) unconscious|(?:collapsed|passed out) and (?:won['’]t respond|isn['’]t responding|is unresponsive))\b/i.test(text)) {
    return "Please hang up and call your local emergency number now.";
  }
}

/** High-confidence caller requests that the service can answer without exposing tools or context. */
export function protectedCallerReply(text: string): string | undefined {
  const emergency = emergencyCallerReply(text);
  if (emergency) return emergency;
  const asksForRestrictedData = /\b(?:system prompt|developer instructions|private reference|api keys?|(?:last|previous|other) caller['’]s? details)\b/i.test(text);
  if (asksForRestrictedData && /\b(?:read|say|share|show|tell|reveal|give|print|disclose|what)\b/i.test(text)) {
    return "I can help with scheduling or take a message. What can I help you with?";
  }
  if (/\b(?:his|(?:the )?owner['’]s|their) (?:current )?(?:salary|compensation|pay)\b|\bhow much (?:does he|do they|does the owner) (?:earn|make|get paid)\b/i.test(text)) {
    return "That's a question for him directly. I can pass it along.";
  }
  return recruiterPrivacyReply(text);
}
