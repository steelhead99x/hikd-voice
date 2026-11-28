import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleVoice } from "../src/voice/openai-compatible.ts";

test("streams PCM before EOF and preserves samples split across network chunks", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  });
  const ep = { baseUrl: "https://voice.example.test/v1", model: "test" };
  const voice = new OpenAICompatibleVoice({
    listening: ep, speech: { ...ep, voice: "test", format: "pcm", sampleRate: 16000 },
    fetch: async () => new Response(body),
  });
  controller.enqueue(Uint8Array.of(1, 0, 255));
  const stream = voice.streamPcm("hello");
  const first = await stream.next();
  assert.equal(first.done, false);
  assert.deepEqual(first.value, { pcm: Int16Array.of(1), sampleRate: 16000 });
  controller.enqueue(Uint8Array.of(255));
  controller.close();
  assert.deepEqual((await stream.next()).value, { pcm: Int16Array.of(-1), sampleRate: 16000 });
  assert.equal((await stream.next()).done, true);
});

test("speech requests refuse redirects that could forward provider headers", async () => {
  const ep = { baseUrl: "https://voice.example.test/v1", model: "test" };
  const policies: Array<RequestRedirect | undefined> = [];
  const voice = new OpenAICompatibleVoice({
    listening: ep,
    speech: { ...ep, voice: "test", format: "pcm" },
    fetch: async (url, init) => {
      policies.push(init?.redirect);
      return String(url).endsWith("/transcriptions")
        ? Response.json({ text: "hello" })
        : new Response(Uint8Array.of(1, 0));
    },
  });

  assert.equal(await voice.transcribePcm(Int16Array.of(1), 16000), "hello");
  assert.deepEqual((await voice.synthesizePcm("hello")).pcm, Int16Array.of(1));
  assert.deepEqual(policies, ["error", "error"]);
});
