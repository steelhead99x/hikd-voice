import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_TEMPLATE_DIR, loadTemplates, parseNumberBindings, pickRandom, renderInstructions, templateSearchDirs } from "../src/templates/index.ts";

test("built-in job-assistant template loads and is generic", () => {
  const t = loadTemplates().get("job-assistant")!;
  assert.ok(t);
  assert.ok(t.voices.length >= 3);
  assert.ok(t.tools.includes("book_meeting"));
  const text = t.instructions + JSON.stringify(t);
  assert.doesNotMatch(text, /\+1\s?\(?\d{3}\)?[\s-]?\d{3}/, "no phone numbers");
  assert.doesNotMatch(text, /https?:\/\/|@[a-z0-9-]+\.[a-z]/i, "no URLs or emails");
});

test("overlay merges json, replaces instructions, accumulates policy", () => {
  const dir = mkdtempSync(join(tmpdir(), "tpl-"));
  mkdirSync(join(dir, "job-assistant"));
  writeFileSync(join(dir, "job-assistant", "template.json"), JSON.stringify({ ownerName: "Alex", voices: ["v1"] }));
  writeFileSync(join(dir, "job-assistant", "policy.md"), "Never mention the weather to {ownerName}'s callers.");
  const t = loadTemplates([BUILTIN_TEMPLATE_DIR, dir]).get("job-assistant")!;
  assert.equal(t.ownerName, "Alex");
  assert.deepEqual(t.voices, ["v1"]);
  assert.ok(t.tools.includes("take_message"), "unset keys inherited");
  const prompt = renderInstructions(t, { ownerName: "Alex", agentName: "Sam", maxTurnWords: "40" }, "Caller is in Ohio.");
  assert.match(prompt, /# Owner policy\nNever mention the weather to Alex's callers/);
  assert.match(prompt, /Private caller context/);
  assert.doesNotMatch(prompt, /\{ownerName\}/);
});

test("unknown tools and bad ids are rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "tpl-"));
  mkdirSync(join(dir, "evil"));
  writeFileSync(join(dir, "evil", "template.json"), JSON.stringify({ tools: ["run_shell"] }));
  writeFileSync(join(dir, "evil", "instructions.md"), "hi");
  assert.throws(() => loadTemplates([dir]), /unknown tool run_shell/);
  assert.throws(() => parseNumberBindings("+1555=../etc"), /NUMBER_TEMPLATES/);
});

test("random voice is from the pool and roughly uniform", () => {
  const pool = ["a", "b", "c"];
  const counts = { a: 0, b: 0, c: 0 } as Record<string, number>;
  for (let i = 0; i < 3000; i++) counts[pickRandom(pool)!]!++;
  for (const k of pool) assert.ok(counts[k]! > 800, `${k}: ${counts[k]}`);
  assert.equal(pickRandom([]), undefined);
});

test("the four built-in agent templates can be bound independently", () => {
  const templates = loadTemplates();
  const bindings = parseNumberBindings(
    "+12025550100=job-assistant,+12025550101=moq-pro,+12025550102=night-operator,+12025550103=meeting-watch",
  );
  assert.equal(bindings.size, 4);
  const descriptions = [...bindings.values()].map((id) => {
    const template = templates.get(id);
    assert.ok(template);
    assert.ok(template.tools.includes("take_message"));
    assert.ok(template.tools.includes("end_call"));
    assert.ok(template.tools.includes("book_meeting"));
    assert.ok(template.tools.includes("get_available_times"));
    assert.doesNotMatch(template.instructions + JSON.stringify(template), /https?:\/\/|\+1\d{10}/);
    return template.description;
  });
  assert.equal(new Set(descriptions).size, 4);
});

test("a destination has a single unambiguous product binding", () => {
  const binding = "+12025550100=job-assistant";
  assert.throws(() => parseNumberBindings(binding + ",+12025550100=night-operator"), /multiple templates/);
  assert.throws(() => parseNumberBindings(binding + "=extra"), /NUMBER_TEMPLATES/);
  assert.equal(parseNumberBindings(binding + "," + binding).size, 1);
});

test("overlay-only TEMPLATE_DIRS still keep built-in instructions", () => {
  assert.throws(() => loadTemplates(["./overlays/hikd"]), /instructions.md is empty/);
  const templates = loadTemplates(templateSearchDirs(["./overlays/hikd"]));
  assert.ok(templates.get("job-assistant")!.instructions.trim());
  assert.ok(templates.get("moq-pro")!.instructions.trim());
  assert.match(templates.get("moq-pro")!.greeting, /Ranch Desk/);
  assert.equal(templates.get("moq-pro")!.ownerName, "KD");
  assert.equal(templates.get("job-assistant")!.ownerName, "KD");
});

