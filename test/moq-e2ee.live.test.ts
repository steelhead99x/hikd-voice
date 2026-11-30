/**
 * Optional live probe against cdn.moq.pro/anon. Synthetic frames only.
 * Skipped unless MOQ_LIVE=1 so the default unit suite stays offline-stable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadRind } from "../src/crypto/rind.ts";
import { measureRelayRoundTrip, relayUrlFromEnv } from "../src/transport/moq-relay.ts";
import { RindTrackCipher, deriveCallKey, parseRootSecret } from "../src/transport/rind-e2ee.ts";

const live = process.env.MOQ_LIVE === "1";

test("cdn.moq.pro sees only rind ciphertext on an encrypted ping-pong", { skip: !live }, async () => {
  const rind = await loadRind();
  const root = parseRootSecret("live-test-root-secret-not-for-production-01");
  const callKey = deriveCallKey(rind, root, "live-test-call");
  const down = new RindTrackCipher(rind, callKey, "hikd-voice/probe/live/down", "media");
  const up = new RindTrackCipher(rind, callKey, "hikd-voice/probe/live/up", "media");
  const result = await measureRelayRoundTrip({ url: relayUrlFromEnv(), timeoutMs: 20_000, encrypt: { down, up } });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.firstRawPayloadIsPlaintext, false);
    assert.equal(result.decryptedOk, true);
    assert.ok(result.rttMs > 0);
  }
});
