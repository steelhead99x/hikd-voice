import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAudioCore } from "../src/audio/core.ts";
import { createChain } from "../src/audio/chain.ts";
import { SentenceChunker } from "../src/session/sentences.ts";
import { isNoise } from "../src/session/call.ts";
import { e2eeProvider, E2eeUnavailableError } from "../src/transport/e2ee.ts";

test("sentence chunker cuts early clause, then sentences, keeps abbreviations", () => {
  const c = new SentenceChunker();
  const out = [...c.push("Sure, Dr. Smith has a few times open, "), ...c.push("including Tuesday at 2.30 PM. Does that "), ...c.push("work? ")];
  out.push(...c.flush());
  assert.equal(out[0], "Sure, Dr. Smith has a few times open,");
  assert.ok(out.includes("including Tuesday at 2.30 PM."));
  assert.equal(out.at(-1), "Does that work?");
});

test("noise transcripts are ignored", () => {
  assert.equal(isNoise("Thank you."), true);
  assert.equal(isNoise("I'd like to book a call"), false);
});

test("audio core: mu-law round trip, resampling lengths, VAD", async () => {
  const core = await loadAudioCore();
  const pcm = new Int16Array(160).map((_, i) => Math.round(8000 * Math.sin(i / 3)));
  const back = core.ulawDecode(core.ulawEncode(pcm));
  for (let i = 0; i < pcm.length; i++) assert.ok(Math.abs(back[i]! - pcm[i]!) < 400);
  assert.equal(createChain(core, 8000, 16000).process(pcm).length, 320);
  assert.equal(createChain(core, 24000, 8000).process(new Int16Array(480)).length, 160);
  assert.equal(createChain(core, 24000, 16000).process(new Int16Array(480)).length, 320);
  const vad = core.createVad({ marginDb: 9, minDbfs: -45 });
  for (let i = 0; i < 50; i++) assert.equal(vad.process(new Int16Array(160)), false);
  let speech = 0;
  for (let i = 0; i < 20; i++) if (vad.process(pcm)) speech++;
  assert.ok(speech > 15);
  vad.free();
});

test("MoQ publishing fails closed without an E2EE provider", () => {
  assert.throws(() => e2eeProvider(true), E2eeUnavailableError);
  assert.equal(e2eeProvider(false), undefined);
});

test("the first clause is available even when the provider batches a sentence", () => {
  const chunker = new SentenceChunker();
  assert.deepEqual(chunker.push("I can check the calendar, and then offer a few open times."), ["I can check the calendar,"]);
  assert.deepEqual(chunker.flush(), ["and then offer a few open times."]);
  assert.deepEqual(new SentenceChunker().push("I can check the calendar, and then offer a few open times. "), [
    "I can check the calendar,", "and then offer a few open times.",
  ]);
});
