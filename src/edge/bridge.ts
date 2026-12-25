/**
 * Thin Telnyx ↔ moq.pro edge (Node, Docker, systemd, or a Cloudflare Container).
 * Not a Cloudflare Worker rewrite. The home GPU is never inbound; this process has the
 * public webhook/media sockets and publishes/subscribes ciphertext on cdn.moq.pro.
 *
 * Do not point production Telnyx routing or DNS at this service until Kyle approves
 * the cutover. This module does not change routing by itself.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { frameworkForNumber, parseFrameworkBindings, type AssistantFramework } from "../assistant/frameworks.ts";
import { loadAudioCore } from "../audio/core.ts";
import type { Config } from "../config.ts";
import { loadRind } from "../crypto/rind.ts";
import { decodeHealth, type GpuHealth, type GpuId, BACKUP_GPU, PRIMARY_GPU, pickGpu } from "../gpu/health.ts";
import {
  encodeOffer,
  keepRelayAttached,
  startOfferPublisher,
  subscribeTrack,
  type TrackPublisher,
} from "../gpu/control.ts";
import { verifyTelnyxSignature } from "../security/ed25519.ts";
import { jsonLogger, shortCallId, type Logger } from "../security/redact.ts";
import { RateLimiter } from "../security/rate-limit.ts";
import { readBody, RecentIds, secretEquals } from "../security/request.ts";
import { checkStreamToken, mintStreamToken, StreamTokenLedger } from "../security/stream-token.ts";
import { TelnyxClient } from "../telnyx/client.ts";
import { TelephonyCodec } from "../telnyx/codec.ts";
import { parseWebhook } from "../telnyx/events.ts";
import { admitCall, type AdmitPolicy } from "../transport/admit.ts";
import {
  createHostedMoqTransport,
  healthTrackPath,
  relayJwtFromEnv,
  type MoqRelayConnectOptions,
} from "../transport/moq-relay.ts";
import { callTrackCiphers, parseRootSecret } from "../transport/rind-e2ee.ts";
import type { TransportSession } from "../transport/types.ts";
import { incomingFromTelnyxEvent } from "../transport/telnyx.ts";
import { attachTelnyxMoqBridge } from "./media.ts";

export interface EdgeBridge {
  listen(): Promise<Server>;
  close(): Promise<void>;
  handleWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): Promise<{ status: number; body: string }>;
  pick(framework: AssistantFramework, now?: number): ReturnType<typeof pickGpu>;
  noteHealth(health: GpuHealth): void;
}

const header = (h: Record<string, string | string[] | undefined>, k: string) => {
  const v = h[k] ?? h[k.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

interface Pending {
  callId: string;
  from?: string;
  to?: string;
  framework: AssistantFramework;
  gpuId: GpuId;
  templateId?: string;
  /** A real phone leg, which has to be hung up through Telnyx. */
  carrier: boolean;
  ended: boolean;
  expires: ReturnType<typeof setTimeout>;
  close?: () => void;
  offer?: () => void;
  moq?: Promise<TransportSession & { close: () => void }>;
}

/** Publish a queued MoQ offer once. Used when the media socket is attached, and again on Telnyx `start` if it was not yet flushed. */
export function flushPendingOffer(call: { offer?: () => void }): boolean {
  const offer = call.offer;
  if (!offer) return false;
  call.offer = undefined;
  offer();
  return true;
}

export async function createEdgeBridge(cfg: Config, opts: { log?: Logger; telnyx?: TelnyxClient; now?: () => number } = {}): Promise<EdgeBridge> {
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: false });
  const telnyx = opts.telnyx ?? new TelnyxClient(cfg.telnyx.apiKey, cfg.telnyx.apiBase);
  const frameworks = parseFrameworkBindings(cfg.frameworks?.numberBindingsRaw);
  const limiter = new RateLimiter(cfg.security.callsPerMinutePerCaller);
  const snapshots = new Map<string, GpuHealth>();
  const ledger = new StreamTokenLedger({ strictSingleUse: cfg.security.strictSingleUse });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const pending = new Map<string, Pending>();
  const seenEvents = new RecentIds();
  const hangups = new Set<Promise<unknown>>();
  let health: { stop: () => void } | undefined;
  let server: Server | undefined;
  const policy = (): AdmitPolicy => ({
    allowedDestinations: new Set(),
    allowedNumbers: cfg.security.allowedNumbers,
    templateFor: (to) => (to && cfg.templates.numberBindings.get(to)) || cfg.templates.defaultId,
    activeCalls: pending.size,
    maxConcurrentCalls: cfg.security.maxConcurrentCalls,
    takeCallerSlot: (from) => limiter.take(from),
  });

  const rind = cfg.e2eeRootSecret ? await loadRind() : undefined;
  const root = cfg.e2eeRootSecret && rind ? parseRootSecret(cfg.e2eeRootSecret) : undefined;
  const relayOpts: MoqRelayConnectOptions = {
    url: cfg.moqRelay?.url,
    jwt: cfg.moqRelay?.jwt ?? relayJwtFromEnv(),
  };
  const offerPubs = new Map<string, Promise<TrackPublisher>>();
  const offerPub = async (gpuId: GpuId, framework: AssistantFramework) => {
    const key = `${gpuId}/${framework}`;
    const existing = offerPubs.get(key);
    if (existing) return existing;
    const pending = startOfferPublisher({ ...relayOpts, gpuId, framework });
    offerPubs.set(key, pending);
    try {
      const publisher = await pending;
      void publisher.relay.closed.finally(() => {
        if (offerPubs.get(key) === pending) offerPubs.delete(key);
      }).catch(() => {});
      return publisher;
    } catch (err) {
      if (offerPubs.get(key) === pending) offerPubs.delete(key);
      throw err;
    }
  };

  /**
   * Release a call. Closing the media stream leaves the caller connected to silence, so the phone
   * leg is hung up too unless the carrier already ended it.
   */
  const drop = (call: Pending, carrierEnded = false) => {
    if (call.ended) return;
    call.ended = true;
    clearTimeout(call.expires);
    if (pending.get(call.callId) === call) pending.delete(call.callId);
    ledger.endCall(call.callId);
    try { call.close?.(); } catch { /* already */ }
    void call.moq?.then((moq) => moq.close()).catch(() => {});
    if (!call.carrier || carrierEnded) return;
    const hangup: Promise<unknown> = telnyx.hangup(call.callId).catch(() => {}).finally(() => hangups.delete(hangup));
    hangups.add(hangup);
  };

  const openMoq = (call: Pending) => createHostedMoqTransport({
    ...relayOpts,
    call: { transport: "moq", callId: call.callId, from: call.from, to: call.to },
    role: "caller",
    ciphers: callTrackCiphers(rind!, root!, call.callId),
    onMediaStats: (stats) => log("info", "moq media", { call: shortCallId(call.callId), ...stats }),
  });

  /** Reserve a slot at once, so a redelivered webhook or a full edge sees this call immediately. */
  function reserve(call: Omit<Pending, "ended" | "expires">): Pending {
    const entry: Pending = {
      ...call,
      ended: false,
      expires: setTimeout(() => drop(entry), (cfg.security.streamTokenTtlSec + cfg.security.maxCallSeconds + 5) * 1000).unref(),
    };
    pending.set(call.callId, entry);
    return entry;
  }

  /** Connect the call's MoQ session and queue its GPU offer. Returns the media URL for the phone leg. */
  async function prepare(call: Pending): Promise<string> {
    const token = await mintStreamToken(cfg.security.streamTokenSecret, call.callId, cfg.security.streamTokenTtlSec);
    const mediaUrl = new URL(cfg.publicMediaUrl);
    mediaUrl.searchParams.set("call", call.callId);
    mediaUrl.searchParams.set("token", token);
    const { callId, from, to, templateId, framework, gpuId } = call;
    const pub = await offerPub(gpuId, framework);
    if (call.ended) throw new Error("call ended during setup");
    const sealed = encodeOffer(rind!, root!, { callId, from, to, templateId, framework, gpuId });
    call.offer = () => pub.write(sealed);
    call.moq = openMoq(call);
    await call.moq;
    if (call.ended) throw new Error("call ended during setup");
    return mediaUrl.toString();
  }

  async function handleWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>) {
    const v = await verifyTelnyxSignature({
      payload: rawBody,
      signature: header(headers, "telnyx-signature-ed25519") ?? "",
      timestamp: header(headers, "telnyx-timestamp") ?? "",
      publicKey: cfg.telnyx.publicKey,
      toleranceSec: cfg.security.webhookToleranceSec,
    });
    if (!v.ok) return { status: 401, body: "unauthorized" };
    let parsed: unknown = rawBody;
    try { parsed = JSON.parse(rawBody); } catch { return { status: 400, body: "bad json" }; }
    const ev = parseWebhook(parsed);
    if (ev?.id && !seenEvents.add(ev.id)) return { status: 200, body: "duplicate" };
    if (ev?.eventType === "call.hangup") {
      const c = pending.get(ev.callControlId);
      if (c) drop(c, true);
      return { status: 200, body: "ok" };
    }
    if (!ev || ev.eventType !== "call.initiated") return { status: 200, body: "ok" };
    const incoming = incomingFromTelnyxEvent({
      eventType: ev.eventType,
      direction: ev.direction,
      callControlId: ev.callControlId,
      from: ev.from,
      to: ev.to,
    });
    if (!incoming) return { status: 200, body: "ok" };
    if (pending.has(ev.callControlId)) return { status: 200, body: "duplicate" };
    const decision = admitCall(policy(), incoming);
    if (!decision.ok) {
      await telnyx.reject(ev.callControlId, decision.reason === "busy" ? "USER_BUSY" : "CALL_REJECTED").catch(() => {});
      return { status: 200, body: "rejected" };
    }
    const framework = frameworkForNumber(ev.to, frameworks);
    if (!framework) {
      await telnyx.reject(ev.callControlId).catch(() => {});
      return { status: 200, body: "unassigned" };
    }
    const chosen = pickGpu(framework, snapshots, (opts.now ?? Date.now)());
    if (!chosen.gpuId) {
      log("warn", "no warm gpu, rejecting call", { framework, primary: PRIMARY_GPU, backup: BACKUP_GPU });
      await telnyx.reject(ev.callControlId, "USER_BUSY").catch(() => {});
      return { status: 200, body: "no_warm_gpu" };
    }
    if (!rind || !root) {
      await telnyx.reject(ev.callControlId, "USER_BUSY").catch(() => {});
      return { status: 200, body: "e2ee_required" };
    }

    const call = reserve({
      callId: ev.callControlId,
      from: ev.from,
      to: ev.to,
      framework,
      gpuId: chosen.gpuId,
      templateId: decision.templateId,
      carrier: true,
    });
    try {
      const streamUrl = await prepare(call);
      await telnyx.answer(call.callId, { streamUrl, encoding: cfg.telnyx.encoding, sampleRate: cfg.telnyx.sampleRate });
      log("info", "admitted to gpu", { framework, gpu: chosen.gpuId, template: decision.templateId });
      return { status: 200, body: JSON.stringify({ ok: true, framework, gpu: chosen.gpuId }) };
    } catch (err) {
      if (call.ended) return { status: 200, body: "call_ended" };
      log("error", "answer or offer failed", { err: String((err as Error)?.message ?? err) });
      drop(call);
      return { status: 200, body: "answer_failed" };
    }
  }

  async function onMediaSocket(ws: WebSocket, call: Pending) {
    ws.on("error", () => ws.terminate());
    const early: Array<{ data: import("ws").RawData; isBinary: boolean }> = [];
    const buffer = (data: import("ws").RawData, isBinary: boolean) => early.push({ data, isBinary });
    ws.on("message", buffer);
    const core = await loadAudioCore();
    const codec = new TelephonyCodec(core, cfg.telnyx.encoding, cfg.telnyx.sampleRate, cfg.telnyx.l16BigEndian);
    const moq = await (call.moq ??= openMoq(call));
    if (call.ended || ws.readyState !== ws.OPEN) throw new Error("media socket closed during setup");
    const publishOffer = () => {
      if (flushPendingOffer(call)) log("info", "offer published", { framework: call.framework, gpu: call.gpuId });
    };
    const bridge = attachTelnyxMoqBridge({
      ws,
      codec,
      moq,
      onMediaStats: (stats) => log("info", "telnyx media", { call: shortCallId(call.callId), ...stats }),
      onStart: publishOffer,
      onClose: () => drop(call),
    });
    call.close = bridge.close;
    ws.off("message", buffer);
    for (const frame of early) ws.emit("message", frame.data, frame.isBinary);
    // Publish as soon as the media path can take GPU audio. Do not wait for Telnyx `start`,
    // which can be delayed or missed; `onStart` is only a fallback if this flush already ran.
    publishOffer();
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Until ws takes over, nothing else handles a reset, and an unhandled one ends the process.
    socket.on("error", () => socket.destroy());
    const reject = (code: number, reason: string) => {
      log("warn", "media socket rejected", { reason });
      socket.end(`HTTP/1.1 ${code} ${code === 401 ? "Unauthorized" : "Bad Request"}\r\nconnection: close\r\n\r\n`);
    };
    void (async () => {
      const url = new URL(req.url ?? "/", "http://local");
      if (url.pathname !== new URL(cfg.publicMediaUrl).pathname) return reject(400, "wrong path");
      const callId = url.searchParams.get("call") ?? "";
      const call = pending.get(callId);
      if (!call) return reject(401, "unknown call");
      const chk = await checkStreamToken(cfg.security.streamTokenSecret, callId, url.searchParams.get("token"));
      if (!chk.ok) return reject(401, chk.reason);
      if (cfg.telnyx.verifyStreamSignature) {
        const sig = await verifyTelnyxSignature({
          publicKey: cfg.telnyx.publicKey,
          signature: header(req.headers, "telnyx-signature-ed25519"),
          timestamp: header(req.headers, "telnyx-timestamp"),
          payload: `${cfg.publicMediaUrl.split("?")[0]}${url.search}`,
          toleranceSec: cfg.security.webhookToleranceSec,
        });
        if (!sig.ok) return reject(401, `stream ${sig.reason}`);
      }
      if (call.ended || socket.destroyed) return reject(401, "call ended");
      const adm = ledger.admit(chk.token);
      if (!adm.ok) return reject(401, adm.reason);
      socket.once("close", () => ledger.release(chk.token.nonce));
      wss.handleUpgrade(req, socket, head, (ws) => {
        void onMediaSocket(ws, call).catch((err) => {
          log("error", "media bridge failed", { err: String((err as Error)?.message ?? err) });
          ws.close();
          drop(call);
        });
      });
    })().catch(() => reject(400, "upgrade failed"));
  }

  function listenForHealth() {
    if (!rind || !root) return;
    health = keepRelayAttached(relayOpts, (relay) => {
      const subs = [PRIMARY_GPU, BACKUP_GPU].flatMap((gpuId) => (["mastra", "pipecat"] as const).map((framework) =>
        subscribeTrack(relay, healthTrackPath(gpuId, framework), (payload) => {
          try {
            snapshots.set(`${gpuId}/${framework}`, decodeHealth(rind, root, gpuId, framework, payload));
          } catch {
            /* ignore tampered or stale */
          }
        }, "media", 60_000)));
      return () => { for (const sub of subs) sub.stop(); };
    }, (reason, retryMs) => log("warn", "health subscription down", { reason, retryMs }));
  }

  /** A synthetic caller with no phone leg. The route checks SIM_CALL_TOKEN first. */
  async function handleSimCall(body: { from?: string; to?: string; framework?: AssistantFramework }): Promise<{ status: number; body: string }> {
    const to = body.to ?? "+16285611999";
    const from = body.from ?? "+12125550100";
    const callId = `sim-${crypto.randomUUID()}`;
    const decision = admitCall(policy(), { transport: "moq", callId, from, to });
    if (!decision.ok) return { status: 409, body: decision.reason };
    const framework = body.framework ?? frameworkForNumber(to, frameworks);
    if (!framework) return { status: 409, body: "unassigned" };
    const chosen = pickGpu(framework, snapshots, (opts.now ?? Date.now)());
    if (!chosen.gpuId) return { status: 503, body: "no_warm_gpu" };
    if (!rind || !root) return { status: 503, body: "e2ee_required" };
    const call = reserve({ callId, from, to, framework, gpuId: chosen.gpuId, templateId: decision.templateId, carrier: false });
    try {
      const mediaUrl = await prepare(call);
      log("info", "simulated call admitted", { framework, gpu: chosen.gpuId });
      return { status: 200, body: JSON.stringify({ ok: true, callId, framework, gpu: chosen.gpuId, mediaUrl }) };
    } catch (err) {
      drop(call);
      log("error", "simulated offer failed", { err: String((err as Error)?.message ?? err) });
      return { status: 502, body: "offer_failed" };
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (req.method === "GET" && path === "/healthz") return send(res, 200, "ok");
    if (req.method === "GET" && path === "/readyz") {
      const mastra = pickGpu("mastra", snapshots, Date.now());
      const pipecat = pickGpu("pipecat", snapshots, Date.now());
      return send(res, 200, JSON.stringify({
        ok: Boolean(mastra.gpuId && pipecat.gpuId),
        mastra: mastra.gpuId ?? null,
        pipecat: pipecat.gpuId ?? null,
      }), JSON_TYPE);
    }
    if (req.method === "POST" && path === "/sim/call") {
      if (process.env.ALLOW_SIMULATED_CALLS !== "true") return send(res, 404, "not found");
      const expected = process.env.SIM_CALL_TOKEN?.trim();
      const got = header(req.headers, "authorization")?.replace(/^Bearer\s+/i, "") ?? header(req.headers, "x-sim-token");
      if (!expected || expected.length < 32 || !secretEquals(got, expected)) return send(res, 401, "unauthorized");
      const raw = await readBody(req);
      if (raw === undefined) return send(res, 413, "too large");
      let body: Parameters<typeof handleSimCall>[0] = {};
      try { if (raw) body = JSON.parse(raw) ?? {}; } catch { /* use the defaults */ }
      const r = await handleSimCall(body);
      return send(res, r.status, r.body, r.status === 200 ? JSON_TYPE : undefined);
    }
    if (req.method === "POST" && path === "/telnyx/webhook") {
      const raw = await readBody(req);
      if (raw === undefined) return send(res, 413, "too large");
      const r = await handleWebhook(raw, req.headers);
      return send(res, r.status, r.body);
    }
    send(res, 404, "not found");
  }

  return {
    noteHealth(health) {
      snapshots.set(`${health.gpuId}/${health.framework}`, health);
    },
    pick(framework, now) {
      return pickGpu(framework, snapshots, now ?? Date.now());
    },
    handleWebhook,
    async listen(): Promise<Server> {
      const httpServer = createServer((req, res) => {
        // This listener is public: a malformed or aborted request must never reject unhandled.
        void route(req, res).catch(() => {
          if (!res.destroyed && !res.headersSent) send(res, 400, "invalid request");
        });
      });
      httpServer.headersTimeout = 10_000;
      httpServer.requestTimeout = 15_000;
      httpServer.on("upgrade", handleUpgrade);
      server = httpServer;
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(cfg.port, cfg.host, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
      listenForHealth();
      log("info", "edge listening", { port: cfg.port, note: "do not point production Telnyx or DNS here until cutover is approved" });
      return httpServer;
    },
    async close() {
      for (const c of [...pending.values()]) drop(c);
      await Promise.allSettled(hangups);
      health?.stop();
      const publishers = [...offerPubs.values()];
      offerPubs.clear();
      await Promise.allSettled(publishers.map(async (publisher) => (await publisher).close()));
      wss.close();
      const s = server;
      server = undefined;
      if (!s) return;
      await new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

const JSON_TYPE = "application/json; charset=utf-8";

function send(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

export { pickGpu, PRIMARY_GPU, BACKUP_GPU };
