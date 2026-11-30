import { PRODUCTION_LINE_BINDINGS } from "./core.ts";

export type AssistantFramework = "mastra" | "pipecat";

export const PROPOSED_FRAMEWORK_BINDINGS = PRODUCTION_LINE_BINDINGS.map((line) => ({
  ...line,
  framework: (line.npa === "628" || line.npa === "213" ? "mastra" : "pipecat") as AssistantFramework,
}));

export function parseFrameworkBindings(raw: string | undefined, useDefaults = true): Map<string, AssistantFramework> {
  const map = new Map<string, AssistantFramework>();
  if (useDefaults) for (const line of PROPOSED_FRAMEWORK_BINDINGS) map.set(line.e164, line.framework);
  const explicit = new Set<string>();
  if (!raw?.trim()) return map;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.lastIndexOf("=");
    if (eq <= 0) throw new Error(`NUMBER_FRAMEWORKS entry ${trimmed} must look like +1NPAXXXXXXX=mastra|pipecat`);
    const e164 = trimmed.slice(0, eq).trim();
    const framework = trimmed.slice(eq + 1).trim();
    if (!/^\+\d{6,15}$/.test(e164) || explicit.has(e164)) throw new Error("NUMBER_FRAMEWORKS requires distinct E.164 numbers");
    if (framework !== "mastra" && framework !== "pipecat") throw new Error(`NUMBER_FRAMEWORKS: unknown framework ${framework}`);
    explicit.add(e164);
    map.set(e164, framework);
  }
  return map;
}

export function frameworkForNumber(e164: string | undefined, bindings: Map<string, AssistantFramework>): AssistantFramework | undefined {
  if (!e164) return undefined;
  return bindings.get(e164);
}
