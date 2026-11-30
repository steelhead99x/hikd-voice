import type { AdmitDecision, IncomingCall, TransportName } from "./types.ts";

export interface AdmitPolicy {
  allowedDestinations: ReadonlySet<string>;
  /** Empty means any destination is allowed. */
  allowedNumbers: ReadonlySet<string>;
  templateFor(to?: string): string | undefined;
  activeCalls: number;
  maxConcurrentCalls: number;
  takeCallerSlot(from: string): boolean;
}

/**
 * Shared admission rules for every transport: allowlist, concurrency, and
 * per-caller rate limit. Template selection is the same map used on the phone
 * lines and on moq.pro destinations.
 */
export function admitCall(policy: AdmitPolicy, call: IncomingCall): AdmitDecision {
  if (policy.allowedNumbers.size && (!call.to || !policy.allowedNumbers.has(call.to))) {
    return { ok: false, reason: "not_allowed" };
  }
  if (policy.allowedDestinations.size && (!call.to || !policy.allowedDestinations.has(call.to))) {
    return { ok: false, reason: "not_allowed" };
  }
  if (policy.activeCalls >= policy.maxConcurrentCalls) return { ok: false, reason: "busy" };
  if (!policy.takeCallerSlot(call.from ?? "anonymous")) return { ok: false, reason: "rate_limited" };
  const templateId = policy.templateFor(call.to);
  if (!templateId) return { ok: false, reason: "unknown_destination" };
  return { ok: true, call, templateId };
}

export function describeTransport(name: TransportName): string {
  return name === "moq" ? "moq.pro" : "Telnyx";
}
