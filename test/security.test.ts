import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyTelnyxSignature } from "../src/security/ed25519.ts";
import { checkStreamToken, mintStreamToken, StreamTokenLedger } from "../src/security/stream-token.ts";
import { redact, redactFields } from "../src/security/redact.ts";
import { RateLimiter } from "../src/security/rate-limit.ts";
import { ed25519Pair, SECRET } from "./helpers.ts";

test("webhook signature: valid, tampered, replayed, missing", async () => {
  const { pub, sign } = await ed25519Pair();
  const now = Math.floor(Date.now() / 1000);
  const ts = String(now);
  const body = '{"data":{}}';
  const sig = await sign(ts, body);
  assert.deepEqual(await verifyTelnyxSignature({ publicKey: pub, signature: sig, timestamp: ts, payload: body }), { ok: true });
  assert.equal((await verifyTelnyxSignature({ publicKey: pub, signature: sig, timestamp: ts, payload: body + " " })).ok, false);
  const old = String(now - 3600);
  const oldSig = await sign(old, body);
  const r = await verifyTelnyxSignature({ publicKey: pub, signature: oldSig, timestamp: old, payload: body });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /replay/);
  assert.equal((await verifyTelnyxSignature({ publicKey: pub, signature: null, timestamp: ts, payload: body })).ok, false);
  assert.equal((await verifyTelnyxSignature({ publicKey: pub, signature: "bm90LWEtc2ln", timestamp: ts, payload: body })).ok, false);
});

test("stream token: bound to call, expires, single use with live reconnect", async () => {
  const tok = await mintStreamToken(SECRET, "call-A", 30);
  const ok = await checkStreamToken(SECRET, "call-A", tok);
  assert.equal(ok.ok, true);
  assert.equal((await checkStreamToken(SECRET, "call-B", tok)).ok, false, "other call");
  assert.equal((await checkStreamToken("y".repeat(40), "call-A", tok)).ok, false, "other secret");
  assert.equal((await checkStreamToken(SECRET, "call-A", null)).ok, false);
  assert.equal((await checkStreamToken(SECRET, "call-A", tok.slice(0, -2) + (tok.slice(-2) === "AA" ? "BB" : "AA"))).ok, false);

  const ledger = new StreamTokenLedger();
  const t = (ok as { token: Parameters<StreamTokenLedger["admit"]>[0] }).token;
  assert.deepEqual(ledger.admit(t), { ok: true, reconnect: false });
  assert.equal(ledger.admit(t).ok, false, "concurrent reuse");
  ledger.release(t.nonce);
  assert.deepEqual(ledger.admit(t), { ok: true, reconnect: true });
  ledger.release(t.nonce);
  ledger.endCall("call-A");
  assert.equal(ledger.admit(t).ok, false, "after hangup");

  const expired = await mintStreamToken(SECRET, "call-C", 1, Math.floor(Date.now() / 1000) - 60);
  const e = await checkStreamToken(SECRET, "call-C", expired);
  assert.equal(new StreamTokenLedger().admit((e as { token: Parameters<StreamTokenLedger["admit"]>[0] }).token).ok, false);
  const strict = new StreamTokenLedger({ strictSingleUse: true });
  strict.admit(t.callControlId === "call-A" ? { ...t, nonce: "n2" } : t);
  strict.release("n2");
  assert.equal(strict.admit({ ...t, nonce: "n2" }).ok, false);
});

test("redaction hides numbers, keys and transcripts", () => {
  const s = redact("caller +15551234567 key=sk-abcdefghijklmnop1234 Bearer abc.def.ghi");
  assert.doesNotMatch(s, /5551234567/);
  assert.doesNotMatch(s, /sk-abcdefghijklmnop1234/);
  const f = redactFields({ transcript: "my card is 4111", from: "+15551234567" });
  assert.notEqual(f.transcript, "my card is 4111");
  assert.doesNotMatch(String(f.from), /5551234567/);
  const operationId = "c2f714aa-ad5b-4f8e-872a-014539005642";
  assert.equal(redactFields({ operationId }).operationId, operationId);
  assert.doesNotMatch(String(redactFields({ operationId: "+15551234567" }).operationId), /5551234567/);
});

test("rate limiter", () => {
  const rl = new RateLimiter(2);
  assert.equal(rl.take("a", 0), true);
  assert.equal(rl.take("a", 0), true);
  assert.equal(rl.take("a", 0), false);
  assert.equal(rl.take("b", 0), true);
  assert.equal(rl.take("a", 30_000), true);
});
