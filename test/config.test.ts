import { test } from "node:test";
import assert from "node:assert/strict";
import { llmProviderOptions } from "../src/agent/index.ts";
import { loadConfig } from "../src/config.ts";
import { baseEnv } from "./helpers.ts";

test("config accepts a valid env", () => {
  const c = loadConfig(baseEnv({ ALLOWED_NUMBERS: "+15550001111", NUMBER_TEMPLATES: "+15550001111=job-assistant" }));
  assert.equal(c.templates.numberBindings.get("+15550001111"), "job-assistant");
  assert.equal(c.llm.provider, "openai-compatible");
  assert.equal(llmProviderOptions(c), undefined);
  assert.deepEqual(llmProviderOptions(loadConfig(baseEnv({ LLM_REASONING_EFFORT: "low" }))), {
    openaiCompatible: { reasoningEffort: "low" },
  });
  assert.equal(c.stt.sampleRate, 16000);
  assert.equal(loadConfig(baseEnv({ STT_SAMPLE_RATE: "8000" })).stt.sampleRate, 8000);
});

test("config rejects insecure or weak settings", () => {
  assert.throws(() => loadConfig(baseEnv({ STT_BASE_URL: "http://stt.example.test/v1" })), /https|TLS|secure/i);
  assert.throws(() => loadConfig(baseEnv({ STREAM_TOKEN_SECRET: "short" })), /32/);
  assert.throws(() => loadConfig(baseEnv({ MEMORY_HASH_SECRET: "short" })), /32/);
  assert.throws(() => loadConfig(baseEnv({ ALLOWED_NUMBERS: "5551234" })), /E\.164/);
  assert.throws(() => loadConfig(baseEnv({ PUBLIC_MEDIA_URL: "ws://voice.example.test/m" })));
  assert.throws(() => loadConfig(baseEnv({ CALENDAR_SLOTS_URL: "http://cal.example.test/slots", CALENDAR_BOOK_URL: "https://cal.example.test/book" })));
  assert.throws(() => loadConfig(baseEnv({ CF_ACCESS_CLIENT_ID: "only-id" })), /CF_ACCESS/);
  assert.throws(() => loadConfig(baseEnv({ NUMBER_TEMPLATES: "bad" })), /NUMBER_TEMPLATES/);
  assert.throws(() => loadConfig(baseEnv({ LLM_REASONING_EFFORT: "unsupported" })), /LLM_REASONING_EFFORT/);
  assert.throws(() => loadConfig(baseEnv({ STT_SAMPLE_RATE: "44100" })), /STT_SAMPLE_RATE/);
  assert.throws(() => loadConfig(baseEnv({ TELNYX_API_BASE: "http://telnyx.example.test/v2" })), /TELNYX_API_BASE/);
});

test("loopback http only when explicitly allowed", () => {
  assert.throws(() => loadConfig(baseEnv({ LLM_BASE_URL: "http://127.0.0.1:8000/v1" })));
  const c = loadConfig(baseEnv({ LLM_BASE_URL: "http://127.0.0.1:8000/v1", ALLOW_INSECURE_LOOPBACK: "true" }));
  assert.equal(c.llm.openaiCompatible?.baseUrl, "http://127.0.0.1:8000/v1");
});

test("feeder configuration validates parsed lists and preserves tool and signature overrides", () => {
  const defaults = loadConfig(baseEnv({}));
  assert.ok(defaults.allowedTools.has("feed_once"));
  assert.equal(defaults.feeder, undefined);
  assert.equal(defaults.telnyx.verifyStreamSignature, false);
  assert.equal(loadConfig(baseEnv({ TELNYX_VERIFY_STREAM_SIGNATURE: "true" })).telnyx.verifyStreamSignature, true);
  const feeder = { FEEDER_URL: "https://feeder.example.test", FEEDER_ALLOWED_CALLERS: "+15550001111", FEEDER_TARGETS: "demo-pen" };
  assert.throws(() => loadConfig(baseEnv({ ...feeder, FEEDER_ALLOWED_CALLERS: " , , " })), /valid E.164/);
  assert.throws(() => loadConfig(baseEnv({ ...feeder, FEEDER_ALLOWED_CALLERS: "invalid" })), /valid E.164/);
  assert.throws(() => loadConfig(baseEnv({ ...feeder, FEEDER_TARGETS: " , , " })), /valid target IDs/);
  assert.throws(() => loadConfig(baseEnv({ ...feeder, FEEDER_TARGETS: "bad target" })), /valid target IDs/);
  const enabled = loadConfig(baseEnv({ ...feeder, ALLOWED_TOOLS: "watch_yard" }));
  assert.deepEqual([...enabled.allowedTools], ["watch_yard"]);
  assert.deepEqual([...enabled.feeder!.allowedCallers], [feeder.FEEDER_ALLOWED_CALLERS]);
  assert.deepEqual([...enabled.feeder!.targets], [feeder.FEEDER_TARGETS]);
});
