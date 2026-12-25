import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Agent } from "@mastra/core/agent";
import { loadAudioCore } from "../src/audio/core.ts";
import { loadConfig } from "../src/config.ts";
import { CallSession } from "../src/session/call.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";
import { OpenAICompatibleVoice } from "../src/voice/openai-compatible.ts";
import { RecordingOutbox, recordingConsent, recordingNotice, sendRecordingEmail } from "../src/voice/recording.ts";
import { baseEnv } from "./helpers.ts";

test("recording requires an unambiguous affirmative answer", () => {
  assert.equal(recordingConsent("Yes, I consent."), "accept");
  assert.equal(recordingConsent("No, thank you."), "decline");
  assert.equal(recordingConsent("Yes, but don't record me."), undefined);
  assert.equal(recordingConsent("I wanted to say yes about the appointment."), undefined);
});

test("only consented stereo audio is queued, with one attachment after a call", async (t) => {
  const spoolDir = await mkdtemp(join(tmpdir(), "voice-recording-test-"));
  const cfg = loadConfig(baseEnv({
    TTS_FORMAT: "pcm",
    RECORDING_SPOOL_DIR: spoolDir,
    RECORDING_CF_ACCOUNT_ID: "a".repeat(32),
    RECORDING_CF_API_TOKEN: "test",
    RECORDING_EMAIL_FROM: "assistant@example.test",
    RECORDING_EMAIL_TO: "owner@example.test",
  }));
  const audio = await loadAudioCore();
  const codec = new TelephonyCodec(audio, "PCMU", 8000);
  const messages: { from: string; to: string; attachments: { filename: string; content: string }[] }[] = [];
  const capturedWavs: Buffer[] = [];
  const outbox = new RecordingOutbox(cfg.recording!, () => {}, async (_url, options) => {
    messages.push(JSON.parse(String(options?.body)));
    return Response.json({ success: true, result: { queued: ["owner@example.test"] } });
  }, async wav => {
    capturedWavs.push(wav);
    return Buffer.from("OggS stub OpusHead");
  });
  t.after(async () => {
    await outbox.close();
    await rm(spoolDir, { recursive: true, force: true });
  });

  const spoken: string[] = [];
  const voice = new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts, fetch: async (_url, options) => {
    spoken.push(JSON.parse(String(options?.body)).input);
    return new Response(new Uint8Array(new Int16Array(1440).fill(5000).buffer));
  } });
  const agent = {
    async stream() {
      return { textStream: new ReadableStream({ start(controller) {
        controller.enqueue("What can I help with? ");
        controller.close();
      } }) };
    },
  } as unknown as Agent;
  const makeSession = () => new CallSession({
    cfg, core: audio, codec, voice, agent,
    memory: { thread: crypto.randomUUID(), resource: crypto.randomUUID(), options: {} },
    speaker: "test", greeting: "Welcome.", closing: "Goodbye", maxCallSeconds: 10,
    hangup: () => {}, log: () => {}, recordingOutbox: outbox,
  });

  const declined = makeSession();
  declined.start();
  await t.waitFor(() => assert.ok(spoken.includes(recordingNotice) && declined.state === "listening"));
  declined.captureCallerAudio(new Int16Array(160).fill(17000));
  declined.onTranscript("No.", 0);
  await t.waitFor(() => assert.ok(spoken.includes("Welcome.")));
  declined.end();
  await outbox.drain();
  assert.equal(messages.length, 0);

  const accepted = makeSession();
  accepted.start();
  await t.waitFor(() => assert.ok(spoken.filter(text => text === recordingNotice).length === 2 && accepted.state === "listening"));
  accepted.captureCallerAudio(new Int16Array(160).fill(17000));
  accepted.onTranscript("Yes.", 0);
  await t.waitFor(() => assert.ok(spoken.includes("Recording has started.") && accepted.state === "listening"));
  accepted.captureCallerAudio(new Int16Array(160).fill(9000));
  accepted.onTranscript("Please stop recording.", 0);
  await t.waitFor(() => assert.ok(spoken.includes("Recording has stopped.")));
  accepted.captureCallerAudio(new Int16Array(160).fill(21000));
  accepted.end();

  const [dir] = await readdir(spoolDir);
  assert.ok(dir);
  await t.waitFor(async () => assert.ok((await readdir(join(spoolDir, dir))).some(name => name.endsWith(".wav")) || messages.length === 1));
  await outbox.drain();
  assert.equal(messages.length, 1);
  const message = messages[0]!;
  assert.equal(message.from, "assistant@example.test");
  assert.equal(message.to, "owner@example.test");
  assert.match(message.attachments[0]!.filename, /\.opus$/);
  assert.equal(Buffer.from(message.attachments[0]!.content, "base64").toString(), "OggS stub OpusHead");
  const wav = capturedWavs[0]!;
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt16LE(20), 7);
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(24), 8000);
  const caller = wav.filter((_, index) => index >= 58 && (index - 58) % 2 === 0);
  const assistant = wav.filter((_, index) => index >= 58 && (index - 58) % 2 === 1);
  assert.ok(caller.includes(audio.ulawEncode(new Int16Array([9000]))[0]!));
  assert.ok(!caller.includes(audio.ulawEncode(new Int16Array([17000]))[0]!));
  assert.ok(!caller.includes(audio.ulawEncode(new Int16Array([21000]))[0]!));
  assert.ok(assistant.some(value => value !== 0xff));
  await outbox.drain();
  assert.equal(messages.length, 1);
});

test("mail gateway distinguishes throttling, non-delivery and uncertain outcomes", async () => {
  const config = { spoolDir: "/unused", accountId: "a".repeat(32), token: "not-a-secret", from: "a@example.test", to: "b@example.test" };
  const send = (fetchImpl: typeof fetch) => sendRecordingEmail(config, "test", Buffer.alloc(0), fetchImpl);
  assert.equal(await send(async () => new Response(null, { status: 429 })), "retry");
  assert.equal(await send(async () => new Response(null, { status: 403 })), "rejected");
  assert.equal(await send(async () => Response.json({ success: true, result: { suppressed_recipients: ["b@example.test"] } })), "rejected");
  assert.equal(await send(async () => { throw new Error("network closed"); }), "uncertain");
});

test("a recording that cannot be encoded does not hold back the next one", async (t) => {
  const spoolDir = await mkdtemp(join(tmpdir(), "voice-recording-test-"));
  const config = { spoolDir, accountId: "a".repeat(32), token: "not-a-secret", from: "a@example.test", to: "b@example.test" };
  let sent = 0;
  const outbox = new RecordingOutbox(config, () => {}, async () => {
    sent++;
    return Response.json({ success: true, result: { queued: ["b@example.test"] } });
  }, async (wav) => {
    if (wav.toString() === "broken") throw new Error("cannot encode");
    return Buffer.from("OggS stub OpusHead");
  });
  t.after(async () => {
    await outbox.close();
    await rm(spoolDir, { recursive: true, force: true });
  });
  await outbox.drain();
  const [dir] = await readdir(spoolDir);
  await writeFile(join(spoolDir, dir!, "1.wav"), "broken");
  await writeFile(join(spoolDir, dir!, "2.wav"), "fine");
  await outbox.drain();
  assert.equal(sent, 1);
  assert.deepEqual(await readdir(join(spoolDir, dir!)), ["1.wav"]);
});
