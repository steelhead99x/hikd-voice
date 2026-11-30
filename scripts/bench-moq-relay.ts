/**
 * Outbound ping-pong against a public moq-relay (default https://cdn.moq.pro/anon).
 * Synthetic frames only. Does not place a phone call or subscribe to anyone else's session.
 *
 *   npm run bench:moq-relay
 *   MOQ_RELAY_URL=https://cdn.moq.pro/anon npm run bench:moq-relay
 */
import { measureRelayRoundTrip, relayUrlFromEnv } from "../src/transport/moq-relay.ts";

const rounds = Number(process.argv[2] ?? 3);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) throw new Error("expected 1–20 rounds");

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

async function main() {
  const url = relayUrlFromEnv();
  const results = [];
  for (let i = 0; i < rounds; i++) {
    const result = await measureRelayRoundTrip({ url, jwt: url.searchParams.get("jwt") || undefined, timeoutMs: 20_000 });
    results.push(result);
    console.error(JSON.stringify(result));
  }
  const ok = results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok);
  const failed = results.filter((r) => !r.ok);
  const summary = {
    label: "measured",
    source: "box outbound WebSocket ping-pong, synthetic payload only",
    url: url.origin + url.pathname,
    rounds,
    successes: ok.length,
    failures: failed.map((r) => ("error" in r ? r.error : "")),
    transport: ok[0]?.transport,
    version: ok[0]?.version,
    mediansMs: ok.length
      ? {
          connectSubscriber: median(ok.map((r) => r.connectSubscriberMs)),
          connectPublisher: median(ok.map((r) => r.connectPublisherMs)),
          announceToFirstByte: median(ok.map((r) => r.announceToFirstByteMs)),
          oneWay: median(ok.map((r) => r.oneWayMs)),
          rtt: median(ok.map((r) => r.rttMs)),
        }
      : undefined,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!ok.length) process.exit(2);
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
