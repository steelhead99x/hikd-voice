import {
  BLACKLIST_DEFLECTION,
  HIKD_CALENDAR_BOOK_URL,
  HIKD_CALENDAR_SLOTS_URL,
  PROPOSED_FRAMEWORK_BINDINGS,
  SHARED_ASSISTANT_INSTRUCTIONS,
  SHARED_BOOKING_TOOLS,
} from "../src/assistant/index.ts";
import { fileURLToPath } from "node:url";
import { loadTemplates, renderInstructions, templateSearchDirs } from "../src/templates/index.ts";
import { RECRUITER_PRIVACY_RULES } from "../src/assistant/recruiter.ts";

const templates = loadTemplates(templateSearchDirs([fileURLToPath(new URL("../overlays/hikd", import.meta.url))]));
const personas = PROPOSED_FRAMEWORK_BINDINGS.map((line) => {
  const id = line.templateId;
  const tmpl = templates.get(id);
  if (!tmpl) throw new Error(`missing template ${id}`);
  return {
    e164: line.e164,
    name: tmpl.name,
    framework: line.framework,
    templateId: id,
    greeting: tmpl.greeting,
    tools: tmpl.tools,
    instructions: renderInstructions(tmpl, {
      ownerName: "KD",
      ownerShort: "KD",
      agentName: tmpl.agentName ?? "Sam",
      maxTurnWords: "45",
    }),
  };
});

process.stdout.write(
  JSON.stringify(
    {
      calendar: { slotsUrl: HIKD_CALENDAR_SLOTS_URL, bookUrl: HIKD_CALENDAR_BOOK_URL },
      sharedTools: SHARED_BOOKING_TOOLS,
      blacklistDeflection: BLACKLIST_DEFLECTION,
      recruiterPrivacy: RECRUITER_PRIVACY_RULES,
      sharedInstructionsChars: SHARED_ASSISTANT_INSTRUCTIONS.length,
      personas,
    },
    null,
    2,
  ) + "\n",
);
