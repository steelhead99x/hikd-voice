import { test } from "node:test";
import assert from "node:assert/strict";
import { loadRind } from "../src/crypto/rind.ts";
import {
  RindTamperError,
  RindTrackCipher,
  deriveCallKey,
  deriveTrackKey,
  looksLikePlaintextEnvelope,
  parseRootSecret,
} from "../src/transport/rind-e2ee.ts";
import { encodeEnvelope, decodeEnvelope } from "../src/transport/moq-relay.ts";

test("rind AES-GCM, HKDF, X25519 and Ed25519 round-trip, and tampering is rejected", async () => {
  const rind = await loadRind();
  const key = rind.hkdfSha256(new Uint8Array(32).fill(3), new Uint8Array(0), new TextEncoder().encode("info"), 16);
  const nonce = rind.randomBytes(12);
  const aad = new TextEncoder().encode("aad");
  const pt = new TextEncoder().encode("hello rind");
  const ct = rind.seal(key, nonce, aad, pt);
  assert.notDeepEqual(ct.subarray(0, pt.length), pt);
  assert.deepEqual(rind.open(key, nonce, aad, ct), pt);

  const tampered = new Uint8Array(ct);
  tampered[0] ^= 0xff;
  assert.throws(() => rind.open(key, nonce, aad, tampered), /authentication failed/);

  const alice = rind.randomBytes(32);
  const bob = rind.randomBytes(32);
  const sharedA = rind.x25519Agree(alice, rind.x25519Public(bob));
  const sharedB = rind.x25519Agree(bob, rind.x25519Public(alice));
  assert.deepEqual(sharedA, sharedB);

  const seed = rind.randomBytes(32);
  const pub = rind.ed25519Public(seed);
  const sig = rind.ed25519Sign(seed, pt);
  assert.equal(rind.ed25519Verify(pub, pt, sig), true);
  const badSig = new Uint8Array(sig);
  badSig[0] ^= 1;
  assert.equal(rind.ed25519Verify(pub, pt, badSig), false);
});

test("per-call track cipher rotates keys, rejects replays and tampering, and hides plaintext envelopes", async () => {
  const rind = await loadRind();
  const root = parseRootSecret("test-root-secret-not-for-production-0001");
  const callKey = deriveCallKey(rind, root, "call-1");
  assert.equal(deriveTrackKey(rind, callKey, "media", 0).length, 16);
  const cipher = new RindTrackCipher(rind, callKey, "hikd-voice/session/call-1/request", "media");
  const peer = new RindTrackCipher(rind, callKey, "hikd-voice/session/call-1/request", "media");
  const envelope = encodeEnvelope({ type: "ping", t0: 42 });
  const sealed = cipher.seal(envelope, new Uint8Array(0));
  assert.equal(looksLikePlaintextEnvelope(sealed), false);
  assert.equal(looksLikePlaintextEnvelope(envelope), true);
  const opened = peer.open(sealed, new Uint8Array(0));
  assert.deepEqual(decodeEnvelope(opened), { type: "ping", t0: 42 });
  assert.throws(() => peer.open(sealed, new Uint8Array(0)), RindTamperError);

  const epoch = cipher.rotate();
  assert.equal(epoch, 1);
  const next = cipher.seal(envelope, new Uint8Array(0));
  const openedNext = peer.open(next, new Uint8Array(0));
  assert.deepEqual(decodeEnvelope(openedNext), { type: "ping", t0: 42 });

  const flipped = new Uint8Array(next);
  flipped[flipped.length - 1] ^= 0x7f;
  assert.throws(() => peer.open(flipped, new Uint8Array(0)), RindTamperError);
  assert.throws(() => peer.open(envelope, new Uint8Array(0)), RindTamperError);
});

test("a forged frame cannot use up a sequence number, and old frames stay refused", async () => {
  const rind = await loadRind();
  const callKey = deriveCallKey(rind, parseRootSecret("test-root-secret-not-for-production-0001"), "call-2");
  const make = () => new RindTrackCipher(rind, callKey, "hikd-voice/session/call-2/request", "media");
  const none = new Uint8Array(0);
  const [sender, receiver] = [make(), make()];
  const first = sender.seal(new Uint8Array([1]), none);
  const forged = new Uint8Array(first);
  forged[forged.length - 1]! ^= 1;
  assert.throws(() => receiver.open(forged, none), RindTamperError);
  assert.deepEqual([...receiver.open(first, none)], [1], "the genuine frame still opens");
  for (let i = 0; i < 5_000; i++) receiver.open(sender.seal(new Uint8Array([2]), none), none);
  assert.throws(() => receiver.open(first, none), /replayed/);
  const beforeRotation = sender.seal(new Uint8Array([3]), none);
  sender.rotate();
  receiver.open(sender.seal(new Uint8Array([4]), none), none);
  assert.throws(() => receiver.open(beforeRotation, none), /retired epoch/);
});

test("a mistyped hex root secret is refused instead of decoding to zeros", () => {
  assert.throws(() => parseRootSecret("hex:" + "zz".repeat(32)), /hexadecimal/);
  assert.equal(parseRootSecret("hex:" + "0f".repeat(32)).length, 32);
});
