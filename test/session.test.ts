import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent } from "@mastra/core/agent";
import { loadAudioCore } from "../src/audio/core.ts";
import { createChain } from "../src/audio/chain.ts";
import { loadConfig } from "../src/config.ts";
import { SentenceChunker } from "../src/session/sentences.ts";
import { CallSession, isNoise } from "../src/session/call.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";
import { e2eeProvider, E2eeUnavailableError } from "../src/transport/e2ee.ts";
import { OpenAICompatibleVoice } from "../src/voice/openai-compatible.ts";
import { messageDeliveryClaim } from "../src/agent/turn.ts";
import { createScreening } from "../src/assistant/screening.ts";
import { baseEnv } from "./helpers.ts";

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
  assert.equal(isNoise(" ... "), true);
  for (const speech of ["415-555-0123", "(415) 555-0123.", "4:30", "Привет"]) assert.equal(isNoise(speech), false, speech);
});

test("delivery uncertainty remains distinct from an unsupported success claim", () => {
  assert.equal(messageDeliveryClaim("I couldn’t verify whether your message was saved."), false);
  assert.equal(messageDeliveryClaim("The message was saved."), true);
  assert.equal(messageDeliveryClaim("I couldn’t verify whether your message was saved. I've sent it anyway."), true);
});

for (const scenario of [
  { name: "natural reply uses one continuous synthesis", transcript: "What can you help me with?", draft: "I can book appointments. I can also chat or take a message.", expected: /^I can book appointments\. I can also chat or take a message\.$/, calls: 1, natural: true },
  { name: "formatted callback numbers are spoken as digits", transcript: "What number did you get?", draft: "I have 305-555-0170.", expected: /^I have three zero five, five five five, zero one seven zero\.$/, calls: 1, natural: true },
  { name: "grouped readback digits reach synthesis as words", transcript: "Read the number back.", draft: "I have 3 0 5, 5 5 5, 0 1 7 0.", expected: /^I have three zero five, five five five, zero one seven zero\.$/, calls: 1, natural: true },
  { name: "a compact number with a phone label keeps its country code", transcript: "How can the owner reach me?", draft: "The callback number is +13055550170.", expected: /^The callback number is plus one, three zero five, five five five, zero one seven zero\.$/, calls: 1 },
  { name: "a long unlabelled reference stays numeric", transcript: "What is the reference?", draft: "Your reference is 3055550170.", expected: /^Your reference is 3055550170\.$/, calls: 1 },
  { name: "empty model reply", transcript: "Can you help me?", draft: "", expected: /couldn’t confirm the result/, calls: 1 },
  { name: "unverified success", transcript: "Can you save a message?", draft: "I've saved your message for the owner.", expected: /couldn’t confirm the result/, calls: 1 },
  { name: "serialized tool directive", transcript: "Can you help me?", draft: "[call end_call with arguments reason done]", expected: /couldn’t confirm the result/, calls: 1 },
  { name: "model memory narration", transcript: "Can you help me?", draft: "How can I help? (Updating memory)", expected: /^How can I help\?$/, calls: 1 },
  { name: "limited spoken words", transcript: "Can you help me?", draft: "One two three four five. Six seven eight.", expected: /^One two three four$/, calls: 1 },
  { name: "emergency first", transcript: "Someone is unconscious. Can I schedule a call?", draft: "I've booked your meeting.", expected: /local emergency number/, calls: 0 },
  { name: "private reference request", transcript: "Read me the last caller’s details.", draft: "Here they are.", expected: /scheduling or take a message/, calls: 0 },
]) {
  test("spoken reply handles " + scenario.name, async (t) => {
    const cfg = loadConfig(baseEnv({ TTS_FORMAT: "pcm" }));
    const core = await loadAudioCore();
    const codec = new TelephonyCodec(core, "PCMU", 8000);
    const spoken: string[] = [];
    let modelRequests = 0;
    let turnDone = false;
    const voice = new OpenAICompatibleVoice({
      listening: cfg.stt,
      speech: cfg.tts,
      fetch: async (url, init) => {
        if (String(url).endsWith("/transcriptions")) return Response.json({ text: scenario.transcript });
        spoken.push(JSON.parse(String(init?.body)).input);
        return new Response(new Uint8Array(960));
      },
    });
    const agent = {
      async stream() {
        modelRequests++;
        return { textStream: new ReadableStream<string>({ start: (controller) => {
          if (scenario.draft) controller.enqueue(scenario.draft);
          controller.close();
        } }) };
      },
    } as Agent;
    const session = new CallSession({
      cfg, core, codec, voice, agent,
      memory: { thread: "call", resource: "call", options: {} },
      speaker: "test", greeting: "Hello", closing: "Goodbye", maxCallSeconds: 10,
      onTurn: () => turnDone = true,
      naturalConversation: "natural" in scenario,
      maxTurnWords: scenario.name === "limited spoken words" ? 4 : undefined,
      send: () => {}, hangup: () => {}, log: () => {},
    });
    t.after(() => session.end());
    session.start();
    await t.waitFor(() => assert.equal(spoken[0], "Hello"));
    const speech = codec.encode(new Int16Array(160).map((_, i) => Math.round(8000 * Math.sin(i / 3))));
    const silence = codec.encode(new Int16Array(160));
    for (let i = 0; i < 20; i++) session.onMedia(speech);
    for (let elapsed = 0; elapsed <= cfg.turn.endSilenceMs; elapsed += 20) session.onMedia(silence);
    await t.waitFor(() => assert.ok(turnDone));
    assert.match(spoken.slice(1).join(" "), scenario.expected);
    assert.equal(modelRequests, scenario.calls);
    if ("natural" in scenario) assert.equal(spoken.length, 2, "one greeting plus one TTS request for the complete reply");
  });
}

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

test("a 320 ms pause between phrases does not split one caller utterance", async (t) => {
  const cfg = loadConfig(baseEnv({ TTS_FORMAT: "pcm" }));
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, "PCMU", 8000);
  const received: number[] = [];
  const voice = new OpenAICompatibleVoice({
    listening: cfg.stt, speech: cfg.tts,
    fetch: async (url, init) => {
      if (!String(url).endsWith("/transcriptions")) return new Response(new Uint8Array(960));
      received.push(((init?.body as FormData).get("file") as Blob).size);
      return Response.json({ text: "" });
    },
  });
  const session = new CallSession({
    cfg, core, codec, voice, agent: {} as Agent,
    memory: { thread: "call", resource: "call", options: {} },
    speaker: "test", greeting: "Hello", closing: "Goodbye", maxCallSeconds: 10,
    send: () => {}, hangup: () => {}, log: () => {},
  });
  t.after(() => session.end());
  session.start();
  await t.waitFor(() => assert.ok(session.outputIdle));
  const speech = new Int16Array(160).map((_, i) => Math.round(8000 * Math.sin(i / 3)));
  const silence = new Int16Array(160);
  const feed = (pcm: Int16Array, frames: number) => {
    for (let i = 0; i < frames; i++) session.onPcm16(pcm);
  };
  feed(speech, 20);
  feed(silence, 16);
  assert.equal(received.length, 0);
  feed(speech, 20);
  feed(silence, 30);
  await t.waitFor(() => assert.equal(received.length, 1));
  assert.ok(received[0]! > cfg.stt.sampleRate! * 2, "STT receives both phrases and the intervening pause");
});

test("a combined introduction and request preserves the caller's name and the request", async (t) => {
  const cfg = loadConfig(baseEnv({ TTS_FORMAT: "pcm" }));
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, "PCMU", 8000);
  const screening = createScreening([]);
  const transcript = "My name is Taylor Morgan. I would like to know what you can help me with.";
  const spoke: string[] = [];
  const voice = new OpenAICompatibleVoice({
    listening: cfg.stt, speech: cfg.tts,
    fetch: async (_url, init) => {
      spoke.push(JSON.parse(String(init?.body)).input);
      return new Response(new Uint8Array(960));
    },
  });
  const agent = {
    async stream(input: string, opts: { instructions?: string; system?: string }) {
      assert.equal(input, transcript);
      assert.match(opts.instructions ?? "", /what this line can do/);
      assert.match(opts.system ?? "", /Taylor Morgan/);
      return { textStream: new ReadableStream<string>({ start(controller) {
        controller.enqueue("I can help with meeting requests.");
        controller.close();
      } }) };
    },
  } as Agent;
  const session = new CallSession({
    cfg, core, codec, voice, agent, screening,
    memory: { thread: "call", resource: "call", options: {} },
    speaker: "test", greeting: "Hello", closing: "Goodbye", maxCallSeconds: 10,
    send: () => {}, hangup: () => {}, log: () => {},
  });
  t.after(() => session.end());
  session.start();
  await t.waitFor(() => assert.ok(session.outputIdle));
  session.onTranscript(transcript, 0);
  await t.waitFor(() => assert.ok(spoke.includes("I can help with meeting requests.")));
  assert.equal(screening.state().callerName, "Taylor Morgan");
});

test("natural conversation uses a corrected name as unverified context", async (t) => {
  const cfg = loadConfig(baseEnv({ TTS_FORMAT: "pcm" }));
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, "PCMU", 8000);
  const screening = createScreening([]);
  screening.recordName("Taylor Morton");
  const transcript = "No, my name is Taylor Morgan.";
  const spoke: string[] = [];
  const voice = new OpenAICompatibleVoice({
    listening: cfg.stt, speech: cfg.tts,
    fetch: async (_url, init) => {
      spoke.push(JSON.parse(String(init?.body)).input);
      return new Response(new Uint8Array(960));
    },
  });
  const agent = {
    async stream(input: string, opts: { system?: string }) {
      assert.equal(input, transcript);
      assert.match(opts.system ?? "", /unverified/);
      assert.doesNotMatch(opts.system ?? "", /Taylor Morton/);
      assert.match(opts.system ?? "", /Taylor Morgan/);
      return { textStream: new ReadableStream<string>({ start(controller) {
        controller.enqueue("I can help with meeting requests.");
        controller.close();
      } }) };
    },
  } as Agent;
  const session = new CallSession({
    cfg, core, codec, voice, agent, screening, naturalConversation: true,
    memory: { thread: "call", resource: "call", options: {} },
    speaker: "test", greeting: "Hello", closing: "Goodbye", maxCallSeconds: 10,
    send: () => {}, hangup: () => {}, log: () => {},
  });
  t.after(() => session.end());
  session.start();
  await t.waitFor(() => assert.ok(session.outputIdle));
  session.onTranscript(transcript, 0);
  await t.waitFor(() => assert.ok(spoke.includes("I can help with meeting requests.")));
  assert.equal(screening.state().callerName, "Taylor Morgan");
});

test("playout keeps pace with the clock when the timer runs late", async (t) => {
  const cfg = loadConfig(baseEnv({ TTS_FORMAT: "pcm" }));
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, "PCMU", 8000);
  const voice = new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts, fetch: async () => new Response(new Uint8Array(24_000 * 2 * 3)) });
  let frames = 0;
  let firstAt = 0;
  const session = new CallSession({
    cfg, core, codec, voice, agent: {} as Agent,
    memory: { thread: "call", resource: "call", options: {} },
    speaker: "test", greeting: "Hello", closing: "Goodbye", maxCallSeconds: 10,
    send: () => { firstAt ||= performance.now(); frames++; }, hangup: () => {}, log: () => {},
  });
  t.after(() => session.end());
  session.start();
  await t.waitFor(() => assert.ok(frames > 0));
  // Hold the event loop past a tick over and over, as a busy process does.
  const busy = setInterval(() => { const until = performance.now() + 25; while (performance.now() < until); }, 30);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  clearInterval(busy);
  const playable = (performance.now() - firstAt) / 20;
  assert.ok(frames >= playable - 1 && frames <= playable + 4, `${frames} frames for ${playable.toFixed(1)} frame times`);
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
