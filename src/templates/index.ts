/**
 * Templates: a template is a directory `templates/<id>/` with
 *   template.json     persona settings, voice pool, tools, memory, greeting/closing, avatar pool
 *   instructions.md   the system prompt, with {placeholders}
 *   policy.md         optional, appended as "Owner policy" (put this in a private overlay)
 *
 * Overlays: TEMPLATE_DIRS lists extra directories searched after the built-in one. A later
 * directory with the same template id merges over the earlier one: template.json is
 * shallow-merged, instructions.md replaces, policy.md accumulates. That keeps owner-specific
 * guardrails and number bindings in private config while the public template stays generic.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SHARED_ASSISTANT_INSTRUCTIONS, TEMPLATE_ALIASES, instructionVars, mergeSharedTools, resolveTemplateId } from "../assistant/core.ts";

export const ALL_TOOLS = [
  "get_available_times",
  "book_meeting",
  "take_message",
  "feed_once",
  "feed_every",
  "feed_cancel",
  "watch_yard",
  "area_code_info",
  "caller_lookup",
  "caller_profile",
  "end_call",
] as const;
export type ToolName = (typeof ALL_TOOLS)[number];

export interface TemplateMemory {
  lastMessages: number;
  semanticRecall: false | { topK: number; messageRange: number };
  workingMemory: boolean;
  observationalMemory: boolean;
  retentionDays: number;
}

export interface Template {
  id: string;
  name: string;
  description?: string;
  agentName?: string;
  ownerName: string;
  /** Short spoken name, e.g. KD. Defaults to ownerName. */
  ownerShort?: string;
  businessTimeZone: string;
  voices: string[];
  tools: ToolName[];
  greeting: string;
  returningGreeting?: string;
  closing: string;
  maxCallSeconds: number;
  maxTurnWords: number;
  memory: TemplateMemory;
  avatar: { provider: string; pool: string[] };
  naturalConversation?: boolean;
  instructions: string;
  policies: string[];
}

export const BUILTIN_TEMPLATE_DIR = fileURLToPath(new URL("../../templates", import.meta.url));

/** Built-in templates first, then overlay dirs from TEMPLATE_DIRS. */
export function templateSearchDirs(overlayDirs: readonly string[] = []): string[] {
  const extras = overlayDirs.map((s) => s.trim()).filter(Boolean);
  return [BUILTIN_TEMPLATE_DIR, ...extras.filter((d) => d !== BUILTIN_TEMPLATE_DIR)];
}

const DEFAULTS: Omit<Template, "id" | "name" | "instructions" | "policies"> = {
  ownerName: "the owner",
  businessTimeZone: "America/Los_Angeles",
  voices: [],
  tools: [],
  greeting: "Hi, thanks for calling. How can I help?",
  closing: "Thanks for calling. Goodbye.",
  maxCallSeconds: 600,
  maxTurnWords: 45,
  memory: { lastMessages: 16, semanticRecall: false, workingMemory: false, observationalMemory: false, retentionDays: 90 },
  avatar: { provider: "none", pool: [] },
};

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function loadTemplates(dirs: string[] = [BUILTIN_TEMPLATE_DIR]): Map<string, Template> {
  const out = new Map<string, Template>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const id of readdirSync(dir)) {
      if (!ID.test(id)) continue;
      const base = join(dir, id);
      const jsonPath = join(base, "template.json");
      const instrPath = join(base, "instructions.md");
      const policyPath = join(base, "policy.md");
      if (!existsSync(jsonPath) && !existsSync(instrPath) && !existsSync(policyPath)) continue;
      const prev = out.get(id);
      const json = existsSync(jsonPath) ? (JSON.parse(readFileSync(jsonPath, "utf8")) as Partial<Template>) : {};
      if (json.id && json.id !== id) throw new Error(`template ${base}: id ${json.id} does not match directory`);
      const merged: Template = {
        ...DEFAULTS,
        ...(prev ?? {}),
        ...json,
        memory: { ...DEFAULTS.memory, ...(prev?.memory ?? {}), ...(json.memory ?? {}) },
        avatar: { ...DEFAULTS.avatar, ...(prev?.avatar ?? {}), ...(json.avatar ?? {}) },
        id,
        name: json.name ?? prev?.name ?? id,
        instructions: existsSync(instrPath) ? readFileSync(instrPath, "utf8") : (prev?.instructions ?? ""),
        policies: [...(prev?.policies ?? []), ...(existsSync(policyPath) ? [readFileSync(policyPath, "utf8")] : [])],
      };
      merged.tools = mergeSharedTools(merged.tools) as ToolName[];
      for (const t of merged.tools) if (!(ALL_TOOLS as readonly string[]).includes(t)) throw new Error(`template ${id}: unknown tool ${t}`);
      if (!merged.instructions.trim()) throw new Error(`template ${id}: instructions.md is empty`);
      out.set(id, merged);
    }
  }
  for (const [alias, target] of Object.entries(TEMPLATE_ALIASES)) {
    const t = out.get(target);
    if (t && !out.has(alias)) out.set(alias, t);
  }
  return out;
}

/** Parse NUMBER_TEMPLATES: "+15551230000=job-assistant,+15551230001=front-desk". */
export function parseNumberBindings(raw: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const pair of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [num, id, extra] = pair.split("=").map((s) => s.trim());
    if (extra !== undefined || !num || !id || !/^\+\d{6,15}$/.test(num) || !ID.test(id)) throw new Error("NUMBER_TEMPLATES must look like +15551230000=template-id");
    const canonical = resolveTemplateId(id);
    if (m.has(num) && m.get(num) !== canonical) throw new Error("NUMBER_TEMPLATES assigns multiple templates to one number");
    m.set(num, canonical);
  }
  return m;
}

export function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}

/** Render the full system prompt for one call. */
export function renderInstructions(t: Template, vars: Record<string, string>, callerContext?: string): string {
  const defaults = instructionVars({
    ownerName: vars.ownerName ?? t.ownerName,
    ownerShort: vars.ownerShort ?? t.ownerShort,
    agentName: vars.agentName ?? t.agentName ?? "the assistant",
    maxTurnWords: vars.maxTurnWords ?? String(t.maxTurnWords),
  });
  const ownerShort = vars.ownerShort || defaults.ownerShort || t.ownerShort || t.ownerName;
  const all: Record<string, string> = { bookingPageSpoken: "the booking page", ...defaults, ...vars, ownerShort };
  const parts = t.naturalConversation ? [fill(t.instructions, all)] : [fill(SHARED_ASSISTANT_INSTRUCTIONS, all), `# Line role\n${fill(t.instructions, all)}`];
  if (t.policies.length) parts.push(`# Owner policy\n${t.policies.map((p) => fill(p, all)).join("\n\n")}`);
  if (callerContext) {
    parts.push(
      `# Private caller context\nUse quietly to personalize. Never read aloud unprompted, never share with anyone else.\n${callerContext}`,
    );
  }
  return parts.join("\n\n");
}

/** A uniformly random element, from a CSPRNG. */
export function pickRandom<T>(items: readonly T[]): T | undefined {
  if (!items.length) return undefined;
  const r = crypto.getRandomValues(new Uint32Array(1))[0]!;
  return items[r % items.length];
}
