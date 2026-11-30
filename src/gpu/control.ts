/**
 * Encrypted GPU health + call-offer tracks on moq.pro. Root secret never goes to the relay.
 */
import * as Moq from "@moq/net";
import type { AssistantFramework } from "../assistant/frameworks.ts";
import type { RindCrypto } from "../crypto/rind.ts";
import {
  connectMoqRelay,
  healthTrackPath,
  offerBroadcastPath,
  offerSubscribeOptions,
  waitForActive,
  writeTrackPayload,
  type MoqRelayConnectOptions,
  type MoqRelayConnection,
} from "../transport/moq-relay.ts";
import { deriveCallKey, packSealed, unpackSealed } from "../transport/rind-e2ee.ts";
import { encodeHealth, type GpuHealth, type GpuId } from "./health.ts";

export interface CallOffer {
  callId: string;
  from?: string;
  to?: string;
  templateId?: string;
  framework: AssistantFramework;
  gpuId: GpuId;
}

function offerAad(gpuId: string, framework: string): Uint8Array {
  return new TextEncoder().encode(`hikd-rind-track-01/offer/${gpuId}/${framework}`);
}

export function encodeOffer(rind: RindCrypto, rootSecret: Uint8Array, offer: CallOffer): Uint8Array {
  const callKey = deriveCallKey(rind, rootSecret, `offers/${offer.gpuId}/${offer.framework}`);
  const key = rind.hkdfSha256(callKey, new Uint8Array(0), new TextEncoder().encode("hikd-rind-track-01/offers"), 16);
  const nonce = rind.randomBytes(12);
  const pt = new TextEncoder().encode(JSON.stringify(offer));
  const ct = rind.seal(key, nonce, offerAad(offer.gpuId, offer.framework), pt);
  return packSealed(0, nonce, ct);
}

export function decodeOffer(rind: RindCrypto, rootSecret: Uint8Array, gpuId: GpuId, framework: AssistantFramework, payload: Uint8Array): CallOffer {
  const { nonce, ciphertextAndTag } = unpackSealed(payload);
  const callKey = deriveCallKey(rind, rootSecret, `offers/${gpuId}/${framework}`);
  const key = rind.hkdfSha256(callKey, new Uint8Array(0), new TextEncoder().encode("hikd-rind-track-01/offers"), 16);
  const pt = rind.open(key, nonce, offerAad(gpuId, framework), ciphertextAndTag);
  return JSON.parse(new TextDecoder().decode(pt)) as CallOffer;
}


export interface TrackPublisher {
  relay: MoqRelayConnection;
  track: Moq.Track.Producer;
  broadcast: Moq.Broadcast.Producer;
  write(payload: Uint8Array): void;
  close(): void;
}

export async function startTrackPublisher(opts: MoqRelayConnectOptions & { path: Moq.Path.Valid; track?: string }): Promise<TrackPublisher> {
  const relay = await connectMoqRelay(opts);
  const broadcast = relay.publishOrigin.createBroadcast(opts.path);
  const track = broadcast.createTrack(opts.track ?? "media", { timescale: Moq.Time.Timescale.MILLI });
  broadcast.announce();
  return {
    relay,
    track,
    broadcast,
    write: (payload) => writeTrackPayload(track, payload),
    close() {
      try { track.close(); } catch { /* already */ }
      try { broadcast.close(); } catch { /* already */ }
      relay.close();
    },
  };
}

export async function subscribeTrack(
  relay: MoqRelayConnection,
  path: Moq.Path.Valid,
  onPayload: (payload: Uint8Array) => void,
  trackName = "media",
  timeoutMs = 15_000,
): Promise<{ stop: () => void }> {
  let stopped = false;
  const run = (async () => {
    // Keep trying so a long-lived GPU still accepts offers after a quiet start
    // (waitForActive must not be a one-shot 15s window).
    while (!stopped) {
      const remote = relay.consumeOrigin.request(path, { announced: true });
      try {
        const active = await waitForActive(remote, timeoutMs);
        if (stopped) return;
        const sub = active.track(trackName).subscribe(offerSubscribeOptions()).ordered();
        for (;;) {
          if (stopped) return;
          const group = await sub.nextGroup();
          if (!group) break;
          for (;;) {
            const frame = await group.readFrame();
            if (!frame) break;
            if (!stopped) onPayload(frame.payload);
          }
        }
      } catch {
        if (stopped) return;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  })();
  run.catch(() => {});
  return {
    stop() {
      stopped = true;
    },
  };
}

export async function startHealthPublisher(
  opts: MoqRelayConnectOptions & { rind: RindCrypto; rootSecret: Uint8Array; gpuId: GpuId; framework: AssistantFramework; intervalMs?: number; health: () => GpuHealth },
): Promise<{ stop: () => void }> {
  const pub = await startTrackPublisher({ ...opts, path: healthTrackPath(opts.gpuId, opts.framework) });
  const tick = () => {
    try {
      pub.write(encodeHealth(opts.rind, opts.rootSecret, opts.health()));
    } catch {
      /* keep trying */
    }
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 3_000);
  return {
    stop() {
      clearInterval(timer);
      pub.close();
    },
  };
}

export async function startOfferPublisher(
  opts: MoqRelayConnectOptions & { gpuId: GpuId; framework: AssistantFramework },
): Promise<TrackPublisher> {
  return startTrackPublisher({ ...opts, path: offerBroadcastPath(opts.gpuId, opts.framework) });
}
