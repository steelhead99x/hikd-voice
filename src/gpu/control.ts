/**
 * Encrypted GPU health + call-offer tracks on moq.pro. Root secret never goes to the relay.
 */
import { setTimeout as sleep } from "node:timers/promises";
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

/** Announce one track on a connection the caller owns. */
export function publishTrack(relay: MoqRelayConnection, path: Moq.Path.Valid, name = "media") {
  const broadcast = relay.publishOrigin.createBroadcast(path);
  const track = broadcast.createTrack(name, { timescale: Moq.Time.Timescale.MILLI });
  broadcast.announce();
  return {
    track,
    broadcast,
    write: (payload: Uint8Array) => writeTrackPayload(track, payload),
    close() {
      try { track.close(); } catch { /* already */ }
      try { broadcast.close(); } catch { /* already */ }
    },
  };
}

export async function startTrackPublisher(opts: MoqRelayConnectOptions & { path: Moq.Path.Valid; track?: string }): Promise<TrackPublisher> {
  const relay = await connectMoqRelay(opts);
  const publisher = publishTrack(relay, opts.path, opts.track);
  return {
    ...publisher,
    relay,
    close() {
      publisher.close();
      relay.close();
    },
  };
}

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;

/**
 * Hold a relay connection open for the life of the process. `attach` publishes and subscribes on
 * each new connection and returns its cleanup. A connection that closes is replaced, with backoff
 * until one stays up. `ready` settles after the first attach, or on `stop`.
 */
export function keepRelayAttached(
  opts: MoqRelayConnectOptions,
  attach: (relay: MoqRelayConnection) => Promise<() => void> | (() => void),
  onDown: (reason: string, retryMs: number) => void = () => {},
): { ready: Promise<void>; stop: () => void } {
  const stopping = new AbortController();
  const stopped = new Promise<void>((resolve) => stopping.signal.addEventListener("abort", () => resolve(), { once: true }));
  let attached!: () => void;
  const ready = Promise.race([new Promise<void>((resolve) => { attached = resolve; }), stopped]);
  void (async () => {
    let retryMs = RECONNECT_MIN_MS;
    while (!stopping.signal.aborted) {
      let relay: MoqRelayConnection | undefined;
      let detach: (() => void) | undefined;
      let reason = "relay connection closed";
      const startedAt = Date.now();
      try {
        relay = await connectMoqRelay({ ...opts, signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]) });
        detach = await attach(relay);
        attached();
        const cause = await Promise.race([relay.closed, stopped]);
        if (cause) reason = cause.message;
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
      } finally {
        detach?.();
        relay?.close();
      }
      if (stopping.signal.aborted) return;
      if (Date.now() - startedAt > RECONNECT_MAX_MS) retryMs = RECONNECT_MIN_MS;
      onDown(reason, retryMs);
      await sleep(retryMs, undefined, { signal: stopping.signal }).catch(() => {});
      retryMs = Math.min(retryMs * 2, RECONNECT_MAX_MS);
    }
  })();
  return { ready, stop: () => stopping.abort() };
}

/** Follow a track on one connection, picking it up again whenever its publisher comes back. */
export function subscribeTrack(
  relay: MoqRelayConnection,
  path: Moq.Path.Valid,
  onPayload: (payload: Uint8Array) => void,
  trackName = "media",
  timeoutMs = 15_000,
): { stop: () => void } {
  const stopping = new AbortController();
  const { signal } = stopping;
  void (async () => {
    // Keep trying so a long-lived GPU still accepts offers after a quiet start
    // (waitForActive must not be a one-shot 15s window).
    while (!signal.aborted) {
      try {
        const active = await waitForActive(relay.consumeOrigin.request(path, { announced: true }), timeoutMs, signal);
        const sub = active.track(trackName).subscribe(offerSubscribeOptions());
        for (let group = await sub.recvGroup(); group && !signal.aborted; group = await sub.recvGroup()) {
          for (let frame = await group.readFrame(); frame && !signal.aborted; frame = await group.readFrame()) onPayload(frame.payload);
        }
      } catch {
        /* the publisher or the connection went away */
      }
      // A finished track can stay listed for a moment. Never spin on it.
      await sleep(250, undefined, { signal }).catch(() => {});
    }
  })();
  return {
    stop: () => stopping.abort(),
  };
}

/** Publish encrypted heartbeats on a connection the caller owns. */
export function publishHealth(
  relay: MoqRelayConnection,
  opts: { rind: RindCrypto; rootSecret: Uint8Array; gpuId: GpuId; framework: AssistantFramework; intervalMs?: number; health: () => GpuHealth },
): { stop: () => void } {
  const pub = publishTrack(relay, healthTrackPath(opts.gpuId, opts.framework));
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
