/**
 * Four numbers, two assistants. Kyle does not care which number goes to which
 * framework, so this is the proposed split. Both assistants use the same shared
 * core (booking, messages, KD answers, shielding, recruiter rules, name-first,
 * blacklist). Only the runtime differs: Mastra (hikd-voice) vs a Pipecat pipeline.
 *
 * Override with NUMBER_FRAMEWORKS=+16285611999=mastra,+1...=pipecat
 */
export type AssistantFramework = "mastra" | "pipecat";

export const PROPOSED_FRAMEWORK_BINDINGS = [
  { e164: "+16285611999", npa: "628", name: "Ranch Desk", framework: "mastra" as const, reason: "Booking-heavy business line; Mastra already owns the calendar and tool loop." },
  { e164: "+12138741086", npa: "213", name: "Job Assistant", framework: "mastra" as const, reason: "Same booking and recruiter-screening tools as Ranch Desk." },
  { e164: "+16615420572", npa: "661", name: "Meeting Watch", framework: "pipecat" as const, reason: "Intake / meeting-support line on the Pipecat pipeline, same shared core." },
  { e164: "+17472917012", npa: "747", name: "Night Operator", framework: "pipecat" as const, reason: "After-hours messages on the Pipecat pipeline, same shared core." },
] as const;

export function parseFrameworkBindings(raw: string | undefined): Map<string, AssistantFramework> {
  const map = new Map<string, AssistantFramework>();
  for (const line of PROPOSED_FRAMEWORK_BINDINGS) map.set(line.e164, line.framework);
  if (!raw?.trim()) return map;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.lastIndexOf("=");
    if (eq <= 0) throw new Error(`NUMBER_FRAMEWORKS entry ${trimmed} must look like +1NPAXXXXXXX=mastra|pipecat`);
    const e164 = trimmed.slice(0, eq).trim();
    const framework = trimmed.slice(eq + 1).trim();
    if (framework !== "mastra" && framework !== "pipecat") throw new Error(`NUMBER_FRAMEWORKS: unknown framework ${framework}`);
    map.set(e164, framework);
  }
  return map;
}

export function frameworkForNumber(e164: string | undefined, bindings: Map<string, AssistantFramework>): AssistantFramework | undefined {
  if (!e164) return undefined;
  return bindings.get(e164);
}
