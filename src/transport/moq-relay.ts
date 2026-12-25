/**
 * Outbound-only client for a public moq-relay (moq.pro or a self-hosted relay).
 *
 * The process that runs this client opens an outbound WebSocket (or WebTransport,
 * when the runtime has it) to the relay. The home GPU does not need an inbound
 * port, a Cloudflare Tunnel, or any Cloudflare Worker in the media path.
 *
 * Cloudflare is DNS / routing only. Do not point this client at a Cloudflare MoQ
 * API or a cfargotunnel.com hostname.
 *
 * Frame format on the "media" track is hikd-voice's own envelope (not Pipecat hang).
 * A future hang adapter can sit beside this without changing admission.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as Moq from "@moq/net";
import type { IncomingCall, MediaFrame, TransportSession } from "./types.ts";
import type { TrackCipher } from "./e2ee.ts";
import { looksLikePlaintextEnvelope } from "./rind-e2ee.ts";
import { FrameOrder } from "./frame-order.ts";

export function protectPayload(cipher: TrackCipher | undefined, plaintext: Uint8Array): Uint8Array {
  if (!cipher) return plaintext;
  return cipher.seal(plaintext, new Uint8Array(0));
}

export function unprotectPayload(cipher: TrackCipher | undefined, payload: Uint8Array): Uint8Array {
  if (!cipher) {
    if (payload.length >= 4 && payload[0] === 0x48 && payload[1] === 0x4b && payload[2] === 0x56 && payload[3] === 0x45) {
      throw new Error("received rind ciphertext but no E2EE cipher is configured; refusing to pass ciphertext as audio");
    }
    return payload;
  }
  if (looksLikePlaintextEnvelope(payload)) throw new Error("refusing plaintext MoQ audio; E2EE is required");
  return cipher.open(payload, new Uint8Array(0));
}

export const DEFAULT_MOQ_RELAY_URL = "https://cdn.moq.pro/anon";
export const MEDIA_TRACK = "media";
const ENVELOPE_MAGIC = Buffer.from("HKV1");

export type MoqEnvelope =
  | { type: "audio"; sampleRate: number; timestampMs: number; pcm16: Int16Array }
  | { type: "end"; reason?: string }
  | { type: "ping"; t0: number }
  | { type: "pong"; t0: number };

export interface MoqRelayConnectOptions {
  url?: URL | string;
  jwt?: string;
  signal?: AbortSignal;
  /** WebSocket fallback delay. Node has no WebTransport; default 0 so we do not wait 500 ms. */
  websocketDelayMs?: number;
}

export interface MoqRelayConnection {
  url: URL;
  version: string;
  transport: string;
  close: () => void;
  closed: Promise<Error | null>;
  established: Awaited<ReturnType<typeof Moq.Connection.connect>>;
  publishOrigin: Moq.Origin.Producer;
  consumeOrigin: Moq.Origin.Producer;
}

export const DEFAULT_ACCOUNT_MOQ_RELAY_URL = "https://cdn.moq.pro/hikd";
export const DEFAULT_MOQ_PROJECT = "hikd";

/** JWT for cdn.moq.pro/<project>. Prefer MOQ_RELAY_JWT; MOQ_TOKEN and MOQ_JWT are aliases.
 * MOQ_RELAY_JWT_FILE loads the token from a local file (mode 600 recommended) so it never
 * has to sit in the process command line. */
export function relayJwtFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const inline = env.MOQ_RELAY_JWT?.trim() || env.MOQ_TOKEN?.trim() || env.MOQ_JWT?.trim() || undefined;
  if (inline) return inline;
  const file = env.MOQ_RELAY_JWT_FILE?.trim();
  if (!file) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text || undefined;
}

/** Origin + path only. Never include the jwt query. */
export function publicRelayUrl(url: URL | string): string {
  const u = typeof url === "string" ? new URL(url) : url;
  return u.origin + u.pathname;
}

export function relayUrlFromEnv(env: NodeJS.ProcessEnv = process.env): URL {
  const jwt = relayJwtFromEnv(env);
  const project = env.MOQ_PRO_PROJECT?.trim() || DEFAULT_MOQ_PROJECT;
  const raw = env.MOQ_RELAY_URL?.trim() || (jwt ? `https://cdn.moq.pro/${project}` : DEFAULT_MOQ_RELAY_URL);
  return applyJwt(new URL(raw), jwt);
}

export function applyJwt(url: URL, jwt?: string): URL {
  const next = new URL(url.href);
  if (jwt && !next.searchParams.get("jwt")) next.searchParams.set("jwt", jwt);
  return next;
}

export function sessionBroadcastPath(sessionId: string, direction: "request" | "response"): Moq.Path.Valid {
  if (!sessionId.trim()) throw new Error("sessionId is required");
  return Moq.Path.from("hikd-voice", "session", sessionId.trim(), direction);
}

export function probeBroadcastPath(probeId: string, direction: "down" | "up"): Moq.Path.Valid {
  return Moq.Path.from("hikd-voice", "probe", probeId, direction);
}

export function offerBroadcastPath(gpuId: string, framework: string): Moq.Path.Valid {
  return Moq.Path.from("hikd-voice", "gpu", gpuId, framework, "offers");
}

export function healthTrackPath(gpuId: string, framework: string): Moq.Path.Valid {
  return Moq.Path.from("hikd-voice", "gpu", gpuId, framework, "health");
}

export function writeTrackPayload(track: Moq.Track.Producer, payload: Uint8Array): void {
  const group = track.appendGroup();
  group.writeFrame({ payload, timestamp: Moq.Time.Timestamp.now() });
  group.close();
}

/** @moq/net default maxAge is 0 (latest group only). Media and burst offers must raise it. */
export const MEDIA_SUBSCRIBE_MAX_AGE_MS = 8_000;
export const OFFER_SUBSCRIBE_MAX_AGE_MS = 30_000;

export function mediaSubscribeOptions(): { priority: number; maxAge: ReturnType<typeof Moq.Time.Milli> } {
  return { priority: 0, maxAge: Moq.Time.Milli(MEDIA_SUBSCRIBE_MAX_AGE_MS) };
}

export function offerSubscribeOptions(): { priority: number; maxAge: ReturnType<typeof Moq.Time.Milli> } {
  return { priority: 0, maxAge: Moq.Time.Milli(OFFER_SUBSCRIBE_MAX_AGE_MS) };
}


export function encodeEnvelope(message: MoqEnvelope): Uint8Array {
  let header: Record<string, unknown>;
  let pcm: Buffer = Buffer.alloc(0);
  if (message.type === "audio") {
    header = { type: "audio", sampleRate: message.sampleRate, timestampMs: message.timestampMs };
    pcm = Buffer.from(message.pcm16.buffer, message.pcm16.byteOffset, message.pcm16.byteLength);
  } else if (message.type === "end") {
    header = { type: "end", reason: message.reason };
  } else if (message.type === "ping") {
    header = { type: "ping", t0: message.t0 };
  } else {
    header = { type: "pong", t0: message.t0 };
  }
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const out = Buffer.alloc(4 + 2 + headerBytes.length + pcm.length);
  ENVELOPE_MAGIC.copy(out, 0);
  out.writeUInt16LE(headerBytes.length, 4);
  headerBytes.copy(out, 6);
  pcm.copy(out, 6 + headerBytes.length);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeEnvelope(payload: Uint8Array): MoqEnvelope {
  const buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (buf.length < 6 || buf.subarray(0, 4).compare(ENVELOPE_MAGIC) !== 0) {
    throw new Error("invalid hikd-voice MoQ envelope");
  }
  const headerLen = buf.readUInt16LE(4);
  const headerStart = 6;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > buf.length) throw new Error("truncated hikd-voice MoQ envelope header");
  const header = JSON.parse(buf.subarray(headerStart, headerEnd).toString("utf8")) as Record<string, unknown>;
  const rest = buf.subarray(headerEnd);
  if (header.type === "audio") {
    if (!Number.isFinite(header.sampleRate) || !Number.isFinite(header.timestampMs)) {
      throw new Error("audio envelope missing sampleRate or timestampMs");
    }
    const aligned = new ArrayBuffer(rest.byteLength);
    new Uint8Array(aligned).set(rest);
    const pcm16 = new Int16Array(aligned, 0, Math.floor(rest.byteLength / 2));
    return { type: "audio", sampleRate: Number(header.sampleRate), timestampMs: Number(header.timestampMs), pcm16 };
  }
  if (header.type === "end") {
    return { type: "end", reason: typeof header.reason === "string" ? header.reason : undefined };
  }
  if (header.type === "ping" && typeof header.t0 === "number") return { type: "ping", t0: header.t0 };
  if (header.type === "pong" && typeof header.t0 === "number") return { type: "pong", t0: header.t0 };
  throw new Error(`unsupported hikd-voice MoQ envelope type: ${String(header.type)}`);
}

export async function connectMoqRelay(opts: MoqRelayConnectOptions = {}): Promise<MoqRelayConnection> {
  const url = applyJwt(new URL(String(opts.url ?? DEFAULT_MOQ_RELAY_URL)), opts.jwt);
  const publishOrigin = new Moq.Origin.Producer();
  const consumeOrigin = new Moq.Origin.Producer();
  const delay = Moq.Time.Milli(opts.websocketDelayMs ?? 0);
  const established = await Moq.Connection.connect({
    url,
    publish: publishOrigin.consume(),
    consume: consumeOrigin,
    signal: opts.signal,
    websocket: { enabled: true, delay },
  });
  return {
    url: established.url,
    version: established.version,
    transport: established.transport,
    established,
    publishOrigin,
    consumeOrigin,
    close: () => {
      established.close();
      publishOrigin.close();
      consumeOrigin.close();
    },
    closed: established.closed,
  };
}

export interface HostedMoqSessionOptions extends MoqRelayConnectOptions {
  call: IncomingCall;
  /** "assistant" publishes response audio and subscribes to request audio. "caller" is the inverse (edge / test). */
  role?: "assistant" | "caller";
  /** Required for production media. The relay must only see ciphertext. */
  cipher?: TrackCipher;
  /** Per-direction ciphers (preferred). send/recv are chosen from request vs response by role. */
  ciphers?: { request: TrackCipher; response: TrackCipher };
  onMediaStats?: (stats: MoqMediaStats) => void;
}

export interface MoqMediaStats {
  received: number;
  reordered: number;
  missing: number;
  late: number;
  abandonedGroups: number;
}

export async function createHostedMoqTransport(opts: HostedMoqSessionOptions): Promise<TransportSession & { close: () => void; relay: MoqRelayConnection }> {
  const role = opts.role ?? "assistant";
  const relay = await connectMoqRelay(opts);
  const requestPath = sessionBroadcastPath(opts.call.callId, "request");
  const responsePath = sessionBroadcastPath(opts.call.callId, "response");
  const publishPath = role === "assistant" ? responsePath : requestPath;
  const subscribePath = role === "assistant" ? requestPath : responsePath;
  const sendCipher = opts.ciphers ? (role === "assistant" ? opts.ciphers.response : opts.ciphers.request) : opts.cipher;
  const recvCipher = opts.ciphers ? (role === "assistant" ? opts.ciphers.request : opts.ciphers.response) : opts.cipher;

  const broadcast = relay.publishOrigin.createBroadcast(publishPath);
  const track = broadcast.createTrack(MEDIA_TRACK, { timescale: Moq.Time.Timescale.MILLI });
  broadcast.announce();

  const remote = relay.consumeOrigin.request(subscribePath, { announced: true });
  const session = attachSession(opts.call, track, remote, sessionCloser(track, broadcast, relay),
    { send: sendCipher, recv: recvCipher }, opts.onMediaStats);
  return Object.assign(session, { relay });
}

function sessionCloser(track: Moq.Track.Producer, broadcast: Moq.Broadcast.Producer, relay: MoqRelayConnection) {
  return () => {
    try {
      track.close();
    } catch {
      /* already closed */
    }
    try {
      broadcast.close();
    } catch {
      /* already closed */
    }
    relay.close();
  };
}

function attachSession(
  meta: IncomingCall,
  publishTrack: Moq.Track.Producer,
  remote: { active: Moq.Signals.Getter<Moq.Broadcast.Consumer | undefined> },
  onClose: () => void,
  ciphers?: { send?: TrackCipher; recv?: TrackCipher },
  onMediaStats?: (stats: MoqMediaStats) => void,
): TransportSession & { close: () => void } {
  let audioHandler: ((frame: MediaFrame) => void) | undefined;
  let endedHandler: ((reason: string) => void) | undefined;
  let closed = false;
  const closing = new AbortController();
  let remoteEnd: string | undefined;
  const endFromRemote = (reason: string) => {
    if (closed || remoteEnd !== undefined) return;
    remoteEnd = reason;
    endedHandler?.(reason);
  };

  // Our media publisher writes exactly one frame per group. A stalled group
  // cannot block reading newer groups or force out-of-order PCM into STT.
  const pending = new Map<number, { group: Moq.Group.Consumer; done: Promise<void> }>();
  let abandonedGroups = 0;
  const order = new FrameOrder<MoqEnvelope>(0, 60, (msg) => {
    if (msg.type === "audio") audioHandler?.({ pcm16: msg.pcm16, sampleRate: msg.sampleRate, timestampMs: msg.timestampMs });
    if (msg.type === "end") endFromRemote(msg.reason ?? "remote_end");
  });

  void (async () => {
    try {
      const active = await waitForActive(remote, 15_000, closing.signal);
      const sub = active.track(MEDIA_TRACK).subscribe(mediaSubscribeOptions());
      for (;;) {
        const group = await sub.recvGroup();
        if (!group) break;
        while (pending.size >= 32) {
          const [sequence, entry] = pending.entries().next().value!;
          pending.delete(sequence);
          abandonedGroups++;
          entry.group.close();
        }
        const done = group.readFrame().then((frame) => {
          if (!closed && remoteEnd === undefined && pending.has(group.sequence) && frame) {
            order.push(group.sequence, decodeEnvelope(unprotectPayload(ciphers?.recv, frame.payload)));
          }
        }, () => { if (!closed && pending.has(group.sequence)) abandonedGroups++; })
          .catch(() => endFromRemote("invalid_moq_media"))
          .finally(() => {
            pending.delete(group.sequence);
            group.close();
          });
        pending.set(group.sequence, { group, done });
      }
      await Promise.all([...pending.values()].map(({ done }) => done));
      order.finish();
      endFromRemote("remote_track_closed");
    } catch (err) {
      endFromRemote(err instanceof Error ? err.message : String(err));
    }
  })();

  const close = () => {
    if (closed) return;
    closed = true;
    closing.abort();
    order.close();
    for (const { group } of pending.values()) group.close();
    pending.clear();
    onClose();
    onMediaStats?.({ ...order.stats, abandonedGroups });
  };

  return {
    meta,
    sendAudio: async (frame) => {
      const group = publishTrack.appendGroup();
      group.writeFrame({
        payload: protectPayload(ciphers?.send, encodeEnvelope({
          type: "audio",
          sampleRate: frame.sampleRate,
          timestampMs: frame.timestampMs ?? Date.now(),
          pcm16: frame.pcm16,
        })),
        timestamp: Moq.Time.Timestamp.now(),
      });
      group.close();
    },
    sendHangup: async (reason) => {
      const group = publishTrack.appendGroup();
      group.writeFrame({
        payload: protectPayload(ciphers?.send, encodeEnvelope({ type: "end", reason })),
        timestamp: Moq.Time.Timestamp.now(),
      });
      group.close();
      close();
    },
    onAudio: (cb) => {
      audioHandler = cb;
    },
    onEnded: (cb) => {
      endedHandler = cb;
      if (remoteEnd !== undefined) cb(remoteEnd);
    },
    close,
  };
}

export interface RelayRoundTripResult {
  ok: true;
  url: string;
  version: string;
  transport: string;
  connectPublisherMs: number;
  connectSubscriberMs: number;
  announceToFirstByteMs: number;
  oneWayMs: number;
  rttMs: number;
  label: "measured";
}

export interface RelayRoundTripFailure {
  ok: false;
  url: string;
  error: string;
  label: "measured";
}

/** Two outbound sessions through the same relay, synthetic payload only. Same-process clocks. */
export interface EncryptedRelayRoundTripResult extends RelayRoundTripResult {
  firstRawPayloadIsPlaintext: boolean;
  firstRawPayloadStartsWithMagic: string;
  decryptedOk: boolean;
}

export async function measureRelayRoundTrip(opts: MoqRelayConnectOptions & { timeoutMs?: number; encrypt?: { down: TrackCipher; up: TrackCipher }; captureRaw?: boolean } = {}): Promise<RelayRoundTripResult | RelayRoundTripFailure | EncryptedRelayRoundTripResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const probeId = randomUUID();
  const downPath = probeBroadcastPath(probeId, "down");
  const upPath = probeBroadcastPath(probeId, "up");
  const url = applyJwt(new URL(String(opts.url ?? DEFAULT_MOQ_RELAY_URL)), opts.jwt);
  let publisher: MoqRelayConnection | undefined;
  let subscriber: MoqRelayConnection | undefined;
  try {
    const tSub = performance.now();
    subscriber = await connectMoqRelay({ ...opts, url, signal: opts.signal ?? AbortSignal.timeout(timeoutMs) });
    const connectSubscriberMs = performance.now() - tSub;

    const down = subscriber.consumeOrigin.request(downPath, { announced: true });

    const tPub = performance.now();
    publisher = await connectMoqRelay({ ...opts, url, signal: opts.signal ?? AbortSignal.timeout(timeoutMs) });
    const connectPublisherMs = performance.now() - tPub;

    const upBroadcast = subscriber.publishOrigin.createBroadcast(upPath);
    const upTrack = upBroadcast.createTrack(MEDIA_TRACK, { timescale: Moq.Time.Timescale.MILLI });
    upBroadcast.announce();

    const downBroadcast = publisher.publishOrigin.createBroadcast(downPath);
    const downTrack = downBroadcast.createTrack(MEDIA_TRACK, { timescale: Moq.Time.Timescale.MILLI });
    downBroadcast.announce();

    const upRemote = publisher.consumeOrigin.request(upPath, { announced: true });

    const downActive = await waitForActive(down, timeoutMs);
    const upActive = await waitForActive(upRemote, timeoutMs);
    const downSub = downActive.track(MEDIA_TRACK).subscribe(mediaSubscribeOptions());
    const upSub = upActive.track(MEDIA_TRACK).subscribe(mediaSubscribeOptions());

    const t0 = performance.now();
    const pingGroup = downTrack.appendGroup();
    pingGroup.writeFrame({
      payload: protectPayload(opts.encrypt?.down, encodeEnvelope({ type: "ping", t0 })),
      timestamp: Moq.Time.Timestamp.now(),
    });
    pingGroup.close();

    const firstRaw = await readFirstPayload(downSub, timeoutMs);
    const announceToFirstByteMs = performance.now() - t0;
    const first = decodeEnvelope(unprotectPayload(opts.encrypt?.down, firstRaw));
    if (first.type !== "ping" || first.t0 !== t0) throw new Error("unexpected first frame from relay");
    const oneWayMs = announceToFirstByteMs;

    const pongGroup = upTrack.appendGroup();
    pongGroup.writeFrame({
      payload: protectPayload(opts.encrypt?.up, encodeEnvelope({ type: "pong", t0 })),
      timestamp: Moq.Time.Timestamp.now(),
    });
    pongGroup.close();
    const pongRaw = await readFirstPayload(upSub, timeoutMs);
    const pong = decodeEnvelope(unprotectPayload(opts.encrypt?.up, pongRaw));
    const rttMs = performance.now() - t0;
    if (pong.type !== "pong" || pong.t0 !== t0) throw new Error("unexpected echo frame from relay");

    downTrack.close();
    upTrack.close();
    downBroadcast.close();
    upBroadcast.close();

    const base = {
      ok: true as const,
      url: url.origin + url.pathname,
      version: publisher.version,
      transport: publisher.transport,
      connectPublisherMs,
      connectSubscriberMs,
      announceToFirstByteMs,
      oneWayMs,
      rttMs,
      label: "measured" as const,
    };
    if (opts.encrypt) {
      const magic = String.fromCharCode(...firstRaw.slice(0, 4));
      return {
        ...base,
        firstRawPayloadIsPlaintext: looksLikePlaintextEnvelope(firstRaw),
        firstRawPayloadStartsWithMagic: magic,
        decryptedOk: first.type === "ping",
      };
    }
    return base;
  } catch (err) {
    return { ok: false, url: url.origin + url.pathname, error: err instanceof Error ? err.message : String(err), label: "measured" };
  } finally {
    publisher?.close();
    subscriber?.close();
  }
}

export async function waitForActive(
  request: { active: Moq.Signals.Getter<Moq.Broadcast.Consumer | undefined> },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Moq.Broadcast.Consumer> {
  return withDeadline((async () => {
    let active = request.active.peek();
    while (!active) {
      await request.active.changed();
      active = request.active.peek();
    }
    return active;
  })(), timeoutMs, "timed out waiting for MoQ broadcast announcement", signal);
}

/** Bound `work`, leaving no timer behind to hold the process open. */
async function withDeadline<T>(work: Promise<T>, timeoutMs: number, message: string, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      abort = () => reject(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

async function readFirstPayload(track: Moq.Track.Subscriber, timeoutMs: number): Promise<Uint8Array> {
  const work = (async () => {
    const group = await track.recvGroup();
    if (!group) throw new Error("relay subscription ended before the first frame");
    const frame = await group.readFrame();
    if (!frame) throw new Error("empty first group from relay");
    return frame.payload;
  })();
  return withDeadline(work, timeoutMs, "timed out waiting for first MoQ frame");
}
