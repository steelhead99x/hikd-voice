import type { CallEvent } from "../telnyx/events.ts";
import { admitCall, type AdmitPolicy } from "./admit.ts";
import type { AdmitDecision, IncomingCall } from "./types.ts";

/** Map a parsed Telnyx Call Control event onto the shared incoming-call shape. */
export function incomingFromTelnyxEvent(ev: Pick<CallEvent, "callControlId" | "from" | "to" | "eventType" | "direction">): IncomingCall | undefined {
  if (ev.eventType !== "call.initiated") return undefined;
  if (ev.direction && ev.direction !== "incoming") return undefined;
  return {
    transport: "telnyx",
    callId: ev.callControlId,
    from: ev.from,
    to: ev.to,
  };
}

export function admitTelnyxEvent(
  policy: AdmitPolicy,
  ev: Pick<CallEvent, "callControlId" | "from" | "to" | "eventType" | "direction">,
): AdmitDecision | { ok: false; reason: "ignored" } {
  const call = incomingFromTelnyxEvent(ev);
  if (!call) return { ok: false, reason: "ignored" };
  return admitCall(policy, call);
}
