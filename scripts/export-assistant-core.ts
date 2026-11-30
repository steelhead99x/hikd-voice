import {
  BLACKLIST_DEFLECTION,
  HIKD_CALENDAR_BOOK_URL,
  HIKD_CALENDAR_SLOTS_URL,
  PROPOSED_FRAMEWORK_BINDINGS,
  SHARED_ASSISTANT_INSTRUCTIONS,
  SHARED_BOOKING_TOOLS,
} from "../src/assistant/index.ts";
import { loadTemplates, renderInstructions } from "../src/templates/index.ts";
import { RECRUITER_PRIVACY_RULES } from "../src/assistant/recruiter.ts";

const TEMPLATE_BY_NPA: Record<string, string> = {
  "628": "moq-pro",
  "213": "job-assistant",
  "661": "meeting-watch",
  "747": "night-operator",
};

const templates = loadTemplates();
const personas = PROPOSED_FRAMEWORK_BINDINGS.map((line) => {
  const id = TEMPLATE_BY_NPA[line.npa]!;
  const tmpl = templates.get(id);
  if (!tmpl) throw new Error(`missing template ${id}`);
  return {
    e164: line.e164,
    name: line.name,
    framework: line.framework,
    reason: line.reason,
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
