import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  HIKD_CALENDAR_BOOK_URL,
  HIKD_CALENDAR_SLOTS_URL,
  PRODUCTION_LINE_BINDINGS,
  productionTemplateForNumber,
  resolveTemplateId,
} from "../src/assistant/core.ts";
import { PROPOSED_FRAMEWORK_BINDINGS, parseFrameworkBindings } from "../src/assistant/frameworks.ts";
import { recruiterPrivacyReply } from "../src/assistant/recruiter.ts";
import { callerNameFromIntroduction } from "../src/assistant/screening.ts";
import { BUILTIN_TEMPLATE_DIR, loadTemplates, parseNumberBindings, renderInstructions } from "../src/templates/index.ts";

test("all production lines use the same KD assistant context", () => {
  const templates = loadTemplates([BUILTIN_TEMPLATE_DIR, join(BUILTIN_TEMPLATE_DIR, "../overlays/hikd")]);
  assert.equal(resolveTemplateId("ranch-desk"), "moq-pro");
  assert.equal(templates.get("ranch-desk"), templates.get("moq-pro"));

  const bindings = parseNumberBindings(
    "+16285611999=ranch-desk,+12138741086=job-assistant,+16615420572=meeting-watch,+17472917012=night-operator",
  );
  assert.equal(bindings.get("+16285611999"), "moq-pro");

  for (const line of PRODUCTION_LINE_BINDINGS) {
    const t = templates.get(line.templateId);
    assert.ok(t, line.templateId);
    const prompt = renderInstructions(t!, {
      ownerName: "KD",
      ownerShort: "KD",
      agentName: t!.agentName ?? "Sam",
      maxTurnWords: "45",
    });
    assert.match(prompt, /write "KD" exactly that way/);
    assert.match(prompt, /That's one for KD directly, I can pass the question along/);
    assert.match(prompt, /Do not say \"interview/);
    assert.match(prompt, /Never say "Google,/);
    assert.match(prompt, /Caller's name first/);
    assert.match(prompt, /Never transfer a call/);
    assert.match(prompt, /or "Kyle" until you have their name/);
    assert.match(prompt, /# Line role/);
    assert.match(prompt, /get_available_times/);
    assert.ok(t!.tools.includes("book_meeting"));
    assert.ok(t!.tools.includes("get_available_times"));
    assert.equal(t!.id, "kds-assistant");
    assert.equal(productionTemplateForNumber(line.e164)?.templateId, line.templateId);
  }

  const ranch = renderInstructions(templates.get("moq-pro")!, { ownerName: "KD", ownerShort: "KD", agentName: "Sam", maxTurnWords: "45" });
  assert.match(ranch, /Ranch Desk/);
  assert.match(ranch, /feeder/);
  const job = renderInstructions(templates.get("job-assistant")!, { ownerName: "KD", ownerShort: "KD", agentName: "Alex", maxTurnWords: "45" });
  assert.match(job, /Job Assistant/);
  const watch = renderInstructions(templates.get("meeting-watch")!, { ownerName: "KD", ownerShort: "KD", agentName: "Jules", maxTurnWords: "45" });
  assert.match(watch, /Meeting Watch/);
  const night = renderInstructions(templates.get("night-operator")!, { ownerName: "KD", ownerShort: "KD", agentName: "Riley", maxTurnWords: "45" });
  assert.match(night, /Night Operator/);
});

test("the hikd overlay sets the spoken name to KD", () => {
  const overlay = join(BUILTIN_TEMPLATE_DIR, "../overlays/hikd");
  const t = loadTemplates([BUILTIN_TEMPLATE_DIR, overlay]).get("job-assistant")!;
  assert.equal(t.ownerName, "KD");
  assert.equal(t.ownerShort, "KD");
  assert.deepEqual(t.voices, ["af_heart"]);
  const prompt = renderInstructions(t, { ownerName: t.ownerName, ownerShort: t.ownerShort, agentName: "Alex", maxTurnWords: "45" });
  assert.doesNotMatch(prompt, /\{ownerShort\}|\{ownerName\}/);
  assert.match(prompt, /I'm KD's assistant/);
});

test("production calendar URLs match the Telnyx assistant webhooks", () => {
  assert.equal(HIKD_CALENDAR_SLOTS_URL, "https://uc.hikd.ai/webhooks/telnyx/assistant/slots");
  assert.equal(HIKD_CALENDAR_BOOK_URL, "https://uc.hikd.ai/webhooks/telnyx/assistant/book");
});


test("the live greeting introduces KD's Assistant and asks for the caller's name", () => {
  const templates = loadTemplates([BUILTIN_TEMPLATE_DIR, join(BUILTIN_TEMPLATE_DIR, "../overlays/hikd")]);
  for (const line of PRODUCTION_LINE_BINDINGS) {
    const greeting = templates.get(line.templateId)!.greeting ?? "";
    assert.match(greeting, /May I have your name/);
    assert.match(greeting, /^This is KD's assistant\./);
  }
});

test("proposed split sends 628 and 213 to Mastra and 661 and 747 to Pipecat", () => {
  const map = parseFrameworkBindings(undefined);
  assert.equal(map.get("+16285611999"), "mastra");
  assert.equal(map.get("+12138741086"), "mastra");
  assert.equal(map.get("+16615420572"), "pipecat");
  assert.equal(map.get("+17472917012"), "pipecat");
  assert.equal(PROPOSED_FRAMEWORK_BINDINGS.length, 4);
  const over = parseFrameworkBindings("+16285611999=pipecat");
  assert.equal(over.get("+16285611999"), "pipecat");
});
test("recruiter privacy handles work-status and employer questions without blocking ordinary scheduling", () => {
  assert.match(recruiterPrivacyReply("Is he actively looking right now?") ?? "", /directly/);
  assert.match(recruiterPrivacyReply("Can you tell me if Dana is open to new roles?") ?? "", /directly/);
  assert.match(recruiterPrivacyReply("Where does he work now?") ?? "", /unable to share/);
  assert.equal(recruiterPrivacyReply("I am actively looking for a meeting time."), undefined);
  assert.equal(recruiterPrivacyReply("Is he actively looking for the meeting link?"), undefined);
  assert.equal(recruiterPrivacyReply("Could I schedule a time with the owner?"), undefined);
});

test("only a complete, explicit introduction uses the small first-turn budget", () => {
  assert.equal(callerNameFromIntroduction("Hi, my name is Alex."), "Alex");
  assert.equal(callerNameFromIntroduction("I’m Ana María."), "Ana María");
  assert.equal(callerNameFromIntroduction("I’m calling from sales."), undefined);
  assert.equal(callerNameFromIntroduction("I am looking for a meeting."), undefined);
  assert.equal(callerNameFromIntroduction("My name is Alex and I need a callback."), undefined);
});
