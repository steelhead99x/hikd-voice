import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BLACKLIST_DEFLECTION,
  createScreening,
  isBlacklistedName,
  loadNameBlacklist,
  normalizeCallerName,
  parseNameBlacklistText,
} from "../src/assistant/screening.ts";
import { parseFrameworkBindings, PROPOSED_FRAMEWORK_BINDINGS } from "../src/assistant/frameworks.ts";

const FAKE_BLOCKED = "Mabel Testblock";
const FAKE_BLOCKED_TWO = "Zed Fakeblocked";

test("name blacklist matches normalized full names and single-token entries only as documented", () => {
  const list = parseNameBlacklistText(`${FAKE_BLOCKED}, ${FAKE_BLOCKED_TWO}\nchris`);
  assert.equal(normalizeCallerName("  Mabel   Testblock. "), "mabel testblock");
  assert.equal(isBlacklistedName("Mabel Testblock", list), true);
  assert.equal(isBlacklistedName("mabel testblock", list), true);
  assert.equal(isBlacklistedName("Zed Fakeblocked", list), true);
  assert.equal(isBlacklistedName("Mabel", list), false); // multi-word entry does not match first name alone
  assert.equal(isBlacklistedName("Sam Example", list), false);
  assert.equal(isBlacklistedName("Chris", list), true); // single-token entry
  assert.equal(isBlacklistedName("Chris Example", list), true);
  assert.equal(isBlacklistedName("Christine", list), false);
});

test("screening records a fake blocked name, deflects without the owner name, and leaves others clear", () => {
  const screening = createScreening(parseNameBlacklistText(FAKE_BLOCKED));
  assert.equal(screening.state().nameCollected, false);
  const blocked = screening.recordName("Mabel Testblock");
  assert.equal(blocked.blacklisted, true);
  assert.equal(blocked.nameCollected, true);
  assert.doesNotMatch(screening.deflectionSpeech(), /Kyle|KD|blacklist|block/i);
  assert.equal(screening.deflectionSpeech(), BLACKLIST_DEFLECTION);

  const clear = createScreening(parseNameBlacklistText(FAKE_BLOCKED));
  assert.equal(clear.recordName("Sam Example").blacklisted, false);
});

test("blacklist is loaded from env or a file hook, never from a repo default", () => {
  assert.deepEqual(loadNameBlacklist({}), []);
  assert.deepEqual(
    loadNameBlacklist({ CALLER_NAME_BLACKLIST: FAKE_BLOCKED }),
    ["mabel testblock"],
  );
  assert.deepEqual(
    loadNameBlacklist({ CALLER_NAME_BLACKLIST_FILE: "/tmp/not-in-repo.txt" }, () => `${FAKE_BLOCKED_TWO}\n`),
    ["zed fakeblocked"],
  );
});

test("proposed split sends 628 and 213 to Mastra, 661 and 747 to Pipecat", () => {
  const bindings = parseFrameworkBindings(undefined);
  assert.equal(bindings.get("+16285611999"), "mastra");
  assert.equal(bindings.get("+12138741086"), "mastra");
  assert.equal(bindings.get("+16615420572"), "pipecat");
  assert.equal(bindings.get("+17472917012"), "pipecat");
  assert.equal(PROPOSED_FRAMEWORK_BINDINGS.length, 4);
  const override = parseFrameworkBindings("+17472917012=mastra");
  assert.equal(override.get("+17472917012"), "mastra");
});
