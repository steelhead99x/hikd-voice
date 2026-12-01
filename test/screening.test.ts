import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BLACKLIST_DEFLECTION,
  callerNameFromIntroduction,
  createScreening,
  isBlacklistedName,
  loadNameBlacklist,
  normalizeCallerName,
  parseNameBlacklistText,
  parseCallerNameSpelling,
} from "../src/assistant/screening.ts";
import { parseFrameworkBindings, PROPOSED_FRAMEWORK_BINDINGS } from "../src/assistant/frameworks.ts";

const FAKE_BLOCKED = "Mabel Testblock";
const FAKE_BLOCKED_TWO = "Zed Fakeblocked";

test("explicitly spelled name corrections retain the part the caller did not correct", () => {
  assert.equal(parseCallerNameSpelling("No, my first name is spelled Z O E Y.", "Zoe Patel")?.name, "Zoey Patel");
  assert.equal(parseCallerNameSpelling("My last name is spelled N-G-U-Y-E-N.", "Lan Newman")?.name, "Lan Nguyen");
  assert.equal(parseCallerNameSpelling("My name is spelled A as in apple, N as in November, A as in Adam.")?.name, "Ana");
  assert.equal(parseCallerNameSpelling("My full name is spelled Z. oh ee why space L E E.")?.name, "Zoey Lee");
  assert.equal(parseCallerNameSpelling("No, it is Zoe Patel. My first name is spelled Z-O-E-Y.", "Zoe Patel")?.name, "Zoey Patel");
  assert.equal(parseCallerNameSpelling("Last name had a let me spell it. H. A. D. D. A. D.", "Noor Hada")?.name, "Noor Haddad");
  assert.equal(parseCallerNameSpelling("Last name Haddad. Let me spell it: H-A-D-D-A-D.", "Noor Hadad")?.name, "Noor Haddad");
  assert.equal(parseCallerNameSpelling("It is Jared Brooks, first name spelled J A-R-E-D.", "Jarrod Brooks")?.name, "Jared Brooks");
  assert.equal(parseCallerNameSpelling("Actually it's Ader Okafa. Last name O-K-A-F-O-R.", "Ada Okafa")?.name, "Ada Okafor");
  assert.equal(parseCallerNameSpelling("No, the name is Sean. S as in Sierra, E as in Echo, A as in Alpha, N as in November.", "Shawn Lee")?.name, "Sean Lee");
});

test("ambiguous words and spelling for other fields never overwrite the caller name", () => {
  assert.equal(parseCallerNameSpelling("My email is spelled A N A.", "Ana Lee"), undefined);
  assert.deepEqual(parseCallerNameSpelling("My name is spelled C as in zebra O E.", "Zoe Lee"), { part: "full" });
  assert.deepEqual(parseCallerNameSpelling("My last name is spelled in G. U. Y. E. N.", "Lan Newman"), { part: "last" });
  assert.deepEqual(parseCallerNameSpelling("Layla is spelled L as in Lima. E as in Echo, I as in India, L as in Lima, I as in Alpha.", "Layla Lee"), { part: "first" });
  assert.equal(parseCallerNameSpelling("N as in November, G U Y E N.", "Lan Newman", "last")?.name, "Lan Nguyen");
  assert.deepEqual(parseCallerNameSpelling("My name is spelled I don't know."), { part: "full" });
  assert.equal(callerNameFromIntroduction("My name is spelled Alex."), undefined);
});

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
