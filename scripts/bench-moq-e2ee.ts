/**
 * Encrypted ping-pong against cdn.moq.pro/anon. Synthetic frames only.
 * Proves the relay payload is rind ciphertext (not the HKV1 plaintext envelope).
 */
import { loadRind } from "../src/crypto/rind.ts";
import { measureRelayRoundTrip, relayUrlFromEnv } from "../src/transport/moq-relay.ts";
import { RindTrackCipher, deriveCallKey, parseRootSecret } from "../src/transport/rind-e2ee.ts";

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

async function main() {
  const rounds = Number(process.argv[2] ?? 3);
  const url = relayUrlFromEnv();
  const rind = await loadRind();
  const root = parseRootSecret(process.env.E2EE_ROOT_SECRET || "bench-root-secret-not-for-production-0001");
  const plain = [];
  const enc = [];
  for (let i = 0; i < rounds; i++) {
    const p = await measureRelayRoundTrip({ url, timeoutMs: 20_000 });
    plain.push(p);
    const callKey = deriveCallKey(rind, root, `bench-${i}`);
    const down = new RindTrackCipher(rind, callKey, "hikd-voice/probe/bench/down", "media");
    const up = new RindTrackCipher(rind, callKey, "hikd-voice/probe/bench/up", "media");
    const e = await measureRelayRoundTrip({ url, timeoutMs: 20_000, encrypt: { down, up } });
    enc.push(e);
    console.error(JSON.stringify({ plain: p, encrypted: e }));
  }
  const okP = plain.filter((r): r is Extract<typeof r, { ok: true }> => r.ok);
  const okE = enc.filter((r): r is Extract<typeof r, { ok: true; firstRawPayloadIsPlaintext?: boolean }> => r.ok);
  const leak = okE.filter((r) => "firstRawPayloadIsPlaintext" in r && r.firstRawPayloadIsPlaintext);
  const summary = {
    label: "measured",
    url: url.origin + url.pathname,
    rounds,
    plaintext: { successes: okP.length, rttMedianMs: okP.length ? median(okP.map((r) => r.rttMs)) : undefined, firstByteMedianMs: okP.length ? median(okP.map((r) => r.announceToFirstByteMs)) : undefined },
    encrypted: { successes: okE.length, rttMedianMs: okE.length ? median(okE.map((r) => r.rttMs)) : undefined, firstByteMedianMs: okE.length ? median(okE.map((r) => r.announceToFirstByteMs)) : undefined, ciphertextLeakedPlaintext: leak.length },
    overheadMs: okP.length && okE.length ? median(okE.map((r) => r.rttMs)) - median(okP.map((r) => r.rttMs)) : undefined,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!okP.length || !okE.length || leak.length) process.exit(2);
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
