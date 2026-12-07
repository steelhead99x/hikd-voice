import { test } from "node:test";
import assert from "node:assert/strict";
import { llmModel, llmOmitsSampling, llmProviderOptions } from "../src/agent/index.ts";
import { loadConfig } from "../src/config.ts";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalendarClient } from "../src/calendar/client.ts";
import { baseEnv } from "./helpers.ts";

test("config accepts a valid env", () => {
  const c = loadConfig(baseEnv({ ALLOWED_NUMBERS: "+15550001111", NUMBER_TEMPLATES: "+15550001111=job-assistant" }));
  assert.equal(c.templates.numberBindings.get("+15550001111"), "job-assistant");
  assert.equal(c.llm.provider, "openai-compatible");
  assert.equal(llmProviderOptions(c), undefined);
  assert.deepEqual(llmProviderOptions(loadConfig(baseEnv({ LLM_REASONING_EFFORT: "low" }))), {
    openaiCompatible: { reasoningEffort: "low" },
  });
  assert.deepEqual(llmProviderOptions(loadConfig(baseEnv({ LLM_REASONING_EFFORT: "none" }))), {
    openaiCompatible: { reasoningEffort: "none" },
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

test("private calendar configuration requires authentication and rejects a partial static credential", () => {
  const endpoints = { CALENDAR_SLOTS_URL: "https://cal.test/slots", CALENDAR_BOOK_URL: "https://cal.test/book" };
  assert.ok(loadConfig(baseEnv(endpoints)).calendar, "public calendars remain supported");
  assert.throws(() => loadConfig(baseEnv({ ...endpoints, CALENDAR_REQUIRE_AUTH: "true" })), /set both CALENDAR_AUTH/);
  assert.throws(() => loadConfig(baseEnv({ ...endpoints, CALENDAR_AUTH_HEADER: "Authorization" })), /set both CALENDAR_AUTH/);
  assert.equal(loadConfig(baseEnv({
    ...endpoints, CALENDAR_REQUIRE_AUTH: "true", CALENDAR_AUTH_HEADER: "Authorization", CALENDAR_AUTH_VALUE: "Bearer test",
  })).calendar?.authValue, "Bearer test");
});

test("calendar authenticates to the configured HTTPS origin with a short-lived Ed25519 JWT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hikd-calendar-jwk-"));
  const file = join(dir, "private.jwk");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  try {
    const origin = "https://calendar.example.test";
    const env = baseEnv({
      CALENDAR_SLOTS_URL: origin + "/slots", CALENDAR_BOOK_URL: origin + "/book",
      CALENDAR_REQUIRE_AUTH: "true", CALENDAR_JWT_CLIENT_ID: "voice", CALENDAR_JWT_PRIVATE_JWK_FILE: file,
    });
    const cfg = loadConfig(env);
    const calendar = new CalendarClient({ ...cfg.calendar!, fetch: async (url, init) => {
      assert.equal(url, origin + "/slots");
      assert.equal(init?.redirect, "error");
      const auth = new Headers(init?.headers).get("authorization");
      const [header, body, signature] = auth?.replace(/^Bearer /, "").split(".") ?? [];
      assert.ok(header && body && signature);
      assert.equal(verify(null, Buffer.from(header + "." + body), publicKey, Buffer.from(signature, "base64url")), true);
      assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "EdDSA", typ: "JWT", kid: "voice" });
      const { iat, exp, ...claims } = JSON.parse(Buffer.from(body, "base64url").toString());
      assert.deepEqual(claims, { iss: "voice", sub: "voice", aud: origin });
      assert.equal(exp - iat, 60);
      return Response.json({ ok: true, slots: [] });
    } });
    await calendar.slots();
    assert.throws(() => loadConfig({ ...env, CALENDAR_BOOK_URL: "https://other.example.test/book" }), /share an HTTPS origin/);
    assert.throws(() => loadConfig({ ...env, CALENDAR_AUTH_VALUE: "Bearer duplicate" }), /either signed calendar JWT or static/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("caller-name blacklist loads from env, never from a baked-in list", () => {
  const empty = loadConfig(baseEnv({}));
  assert.deepEqual(empty.callerNameBlacklist, []);
  const loaded = loadConfig(baseEnv({ CALLER_NAME_BLACKLIST: "Mabel Testblock, Zed Fakeblocked" }));
  assert.deepEqual(loaded.callerNameBlacklist, ["mabel testblock", "zed fakeblocked"]);
  const frameworks = loadConfig(baseEnv({ NUMBER_FRAMEWORKS: "+16285611999=pipecat" }));
  assert.equal(frameworks.frameworks?.numberBindingsRaw, "+16285611999=pipecat");
  const gpu = loadConfig(baseEnv({ GPU_ID: "gaming-001", KEEP_WARM_MS: "15000" }));
  assert.equal(gpu.gpu?.id, "gaming-001");
  assert.equal(gpu.gpu?.keepWarmMs, 15000);
});


test("a moq.pro account token selects the hikd relay path instead of anon", () => {
  const anon = loadConfig(baseEnv({}));
  assert.equal(anon.moqRelay?.url, "https://cdn.moq.pro/anon");
  assert.equal(anon.moqRelay?.jwt, undefined);
  const account = loadConfig(baseEnv({ MOQ_TOKEN: "test-jwt-not-a-real-token" }));
  assert.equal(account.moqRelay?.url, "https://cdn.moq.pro/hikd");
  assert.equal(account.moqRelay?.jwt, "test-jwt-not-a-real-token");
  const override = loadConfig(baseEnv({ MOQ_TOKEN: "test-jwt-not-a-real-token", MOQ_PRO_PROJECT: "hikd-voice" }));
  assert.equal(override.moqRelay?.url, "https://cdn.moq.pro/hikd-voice");
  const explicit = loadConfig(baseEnv({ MOQ_RELAY_URL: "https://cdn.moq.pro/hikd", MOQ_RELAY_JWT: "test-jwt-not-a-real-token" }));
  assert.equal(explicit.moqRelay?.url, "https://cdn.moq.pro/hikd");
});


test("MOQ_RELAY_JWT_FILE loads a token without putting it in the command line", () => {
  const file = "/tmp/hikd-voice-test-moq.jwt";
  writeFileSync(file, "test-jwt-from-file-not-real\n", { mode: 0o600 });
  try {
    const c = loadConfig(baseEnv({ MOQ_RELAY_JWT_FILE: file }));
    assert.equal(c.moqRelay?.url, "https://cdn.moq.pro/hikd");
    assert.equal(c.moqRelay?.jwt, "test-jwt-from-file-not-real");
  } finally {
    unlinkSync(file);
  }
});

test("GPU_ID=gaming-001 does not require Telnyx keys or a public media URL", () => {
  const env = baseEnv({
    GPU_ID: "gaming-001",
    E2EE_ROOT_SECRET: "e2ee-root-secret-for-tests-32ch-min!!",
  });
  delete env.TELNYX_API_KEY;
  delete env.TELNYX_PUBLIC_KEY;
  delete env.PUBLIC_MEDIA_URL;
  const c = loadConfig(env);
  assert.equal(c.gpu?.id, "gaming-001");
  assert.equal(c.e2eeRootSecret, "e2ee-root-secret-for-tests-32ch-min!!");
  assert.match(c.publicMediaUrl, /gpu-outbound-unused/);
  assert.equal(c.telnyx.apiKey, "gpu-outbound-unused");
});

test("E2EE_ROOT_SECRET_FILE loads a secret without putting it in the command line", () => {
  const file = "/tmp/hikd-voice-test-e2ee.root";
  writeFileSync(file, "e2ee-from-file-not-a-real-secret-32!!\n", { mode: 0o600 });
  try {
    const c = loadConfig(baseEnv({ GPU_ID: "gaming-001", E2EE_ROOT_SECRET_FILE: file }));
    assert.equal(c.e2eeRootSecret, "e2ee-from-file-not-a-real-secret-32!!");
  } finally {
    unlinkSync(file);
  }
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

test("LLM_PROVIDER=anthropic selects Claude through the model router and needs a key", () => {
  assert.throws(() => loadConfig(baseEnv({ LLM_PROVIDER: "anthropic" })), /ANTHROPIC_API_KEY/);
  const c = loadConfig(baseEnv({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test-key" }));
  assert.equal(c.llm.provider, "anthropic");
  assert.deepEqual(c.llm.anthropic, { apiKey: "test-key", model: "claude-haiku-5-5" });
  assert.equal(c.llm.openaiCompatible, undefined);
  assert.deepEqual(llmModel(c), { id: "anthropic/claude-haiku-5-5", apiKey: "test-key" });
  assert.equal(llmOmitsSampling(c), true);
  assert.equal(llmProviderOptions(c), undefined);
  const s = loadConfig(baseEnv({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test-key", ANTHROPIC_MODEL: " claude-sonnet-5-5 " }));
  assert.equal(s.llm.anthropic?.model, "claude-sonnet-5-5");
  assert.equal(llmOmitsSampling(loadConfig(baseEnv({}))), false);
  assert.throws(() => loadConfig(baseEnv({ LLM_PROVIDER: "nope" })), /LLM_PROVIDER/);
});
