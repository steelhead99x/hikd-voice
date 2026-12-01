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
  decodeOffer,
  encodeOffer,
  startOfferPublisher,
  startTrackPublisher,
  subscribeTrack,
  type CallOffer,
  type TrackPublisher,
} from "../gpu/control.ts";
import { verifyTelnyxSignature } from "../security/ed25519.ts";
import { jsonLogger, shortCallId, type Logger } from "../security/redact.ts";
import { RateLimiter } from "../security/rate-limit.ts";
import { checkStreamToken, mintStreamToken, StreamTokenLedger } from "../security/stream-token.ts";
import { TelnyxClient } from "../telnyx/client.ts";
import { TelephonyCodec } from "../telnyx/codec.ts";
import { parseWebhook } from "../telnyx/events.ts";
import { admitCall, type AdmitPolicy } from "../transport/admit.ts";
import {
  connectMoqRelay,
  createHostedMoqTransport,
  healthTrackPath,
  relayJwtFromEnv,
  type MoqRelayConnectOptions,
} from "../transport/moq-relay.ts";
import { callTrackCiphers, parseRootSecret } from "../transport/rind-e2ee.ts";
import { incomingFromTelnyxEvent } from "../transport/telnyx.ts";
import { attachTelnyxMoqBridge } from "./media.ts";

const MAX_BODY = 64 * 1024;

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
  mediaUrl: string;
  expires: ReturnType<typeof setTimeout>;
  close?: () => void;
  offer?: () => void;
  moq?: Promise<import("../transport/types.ts").TransportSession & { close: () => void }>;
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
  const wss = new WebSocketServer({ noServer: true });
  const pending = new Map<string, Pending>();
  const closers: Array<() => void> = [];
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

  const drop = (call: Pending) => {
    clearTimeout(call.expires);
    pending.delete(call.callId);
    try { call.close?.(); } catch { /* already */ }
    void call.moq?.then((moq) => moq.close()).catch(() => {});
  };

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
    if (ev?.eventType === "call.hangup") {
      const c = pending.get(ev.callControlId);
      if (c) drop(c);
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

    const token = await mintStreamToken(cfg.security.streamTokenSecret, ev.callControlId, cfg.security.streamTokenTtlSec);
    const mediaUrl = new URL(cfg.publicMediaUrl);
    mediaUrl.searchParams.set("call", ev.callControlId);
    mediaUrl.searchParams.set("token", token);
    const call: Pending = {
      callId: ev.callControlId,
      from: ev.from,
      to: ev.to,
      framework,
      gpuId: chosen.gpuId,
      templateId: decision.templateId,
      mediaUrl: mediaUrl.toString(),
      expires: setTimeout(() => {
        const c = pending.get(ev.callControlId);
        if (c) drop(c);
        void telnyx.hangup(ev.callControlId).catch(() => {});
      }, (cfg.security.streamTokenTtlSec + cfg.security.maxCallSeconds + 5) * 1000).unref(),
    };
    pending.set(ev.callControlId, call);

    try {
      const offer: CallOffer = {
        callId: ev.callControlId,
        from: ev.from,
        to: ev.to,
        templateId: decision.templateId,
        framework,
        gpuId: chosen.gpuId,
      };
      const pub = await offerPub(chosen.gpuId, framework);
      const sealed = encodeOffer(rind, root, offer);
      call.offer = () => pub.write(sealed);
      const moq = createHostedMoqTransport({
        ...relayOpts,
        call: { transport: "moq", callId: ev.callControlId, from: ev.from, to: ev.to },
        role: "caller",
        ciphers: callTrackCiphers(rind, root, ev.callControlId),
        onMediaStats: (stats) => log("info", "moq media", { call: shortCallId(ev.callControlId), ...stats }),
      });
      call.moq = moq;
      await moq;
      await telnyx.answer(ev.callControlId, {
        streamUrl: mediaUrl.toString(),
        encoding: cfg.telnyx.encoding,
        sampleRate: cfg.telnyx.sampleRate,
      });
      log("info", "admitted to gpu", { framework, gpu: chosen.gpuId, template: decision.templateId });
      return { status: 200, body: JSON.stringify({ ok: true, framework, gpu: chosen.gpuId }) };
    } catch (err) {
      drop(call);
      log("error", "answer or offer failed", { err: String((err as Error)?.message ?? err) });
      await telnyx.hangup(ev.callControlId).catch(() => {});
      return { status: 200, body: "answer_failed" };
    }
  }

  async function onMediaSocket(ws: WebSocket, call: Pending) {
    if (!rind || !root) {
      ws.close();
      return;
    }
    const early: Array<{ data: import("ws").RawData; isBinary: boolean }> = [];
    const buffer = (data: import("ws").RawData, isBinary: boolean) => early.push({ data, isBinary });
    ws.on("message", buffer);
    const core = await loadAudioCore();
    const codec = new TelephonyCodec(core, cfg.telnyx.encoding, cfg.telnyx.sampleRate, cfg.telnyx.l16BigEndian);
    const moq = await (call.moq ?? createHostedMoqTransport({
      ...relayOpts,
      call: { transport: "moq", callId: call.callId, from: call.from, to: call.to },
      role: "caller",
      ciphers: callTrackCiphers(rind, root, call.callId),
      onMediaStats: (stats) => log("info", "moq media", { call: shortCallId(call.callId), ...stats }),
    }));
    const publishOffer = () => {
      if (flushPendingOffer(call)) log("info", "offer published", { framework: call.framework, gpu: call.gpuId });
    };
    const bridge = attachTelnyxMoqBridge({
      ws,
      codec,
      moq,
      onMediaStats: (stats) => log("info", "telnyx media", { call: shortCallId(call.callId), ...stats }),
      onStart: publishOffer,
      onClose: () => {
        const c = pending.get(call.callId);
        if (c) drop(c);
      },
    });
    ws.off("message", buffer);
    for (const frame of early) ws.emit("message", frame.data, frame.isBinary);
    // Publish as soon as the media path can take GPU audio. Do not wait for Telnyx `start`,
    // which can be delayed or missed; `onStart` is only a fallback if this flush already ran.
    publishOffer();
    call.close = () => {
      bridge.close();
      moq.close();
    };
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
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
      const adm = ledger.admit(chk.token);
      if (!adm.ok) return reject(401, adm.reason);
      socket.once("close", () => ledger.release(chk.token.nonce));
      wss.handleUpgrade(req, socket, head, (ws) => {
        void onMediaSocket(ws, call).catch((err) => {
          log("error", "media bridge failed", { err: String((err as Error)?.message ?? err) });
          ws.close();
        });
      });
    })().catch(() => reject(400, "upgrade failed"));
  }

  async function listenForHealth() {
    if (!rind || !root) return;
    const conn = await connectMoqRelay(relayOpts);
    closers.push(() => conn.close());
    for (const gpuId of [PRIMARY_GPU, BACKUP_GPU] as const) {
      for (const framework of ["mastra", "pipecat"] as const) {
        const sub = await subscribeTrack(conn, healthTrackPath(gpuId, framework), (payload) => {
          try {
            snapshots.set(`${gpuId}/${framework}`, decodeHealth(rind, root, gpuId, framework, payload));
          } catch {
            /* ignore tampered or stale */
          }
        }, "media", 60_000);
        closers.push(() => sub.stop());
      }
    }
  }

    async function handleSimCall(body: { from?: string; to?: string; framework?: AssistantFramework }): Promise<{ status: number; body: string }> {
      if (process.env.ALLOW_SIMULATED_CALLS !== "true") return { status: 404, body: "not found" };
      const expected = process.env.SIM_CALL_TOKEN?.trim();
      if (!expected || expected.length < 32) return { status: 503, body: "sim_disabled" };
      const to = body.to ?? "+16285611999";
      const from = body.from ?? "+12125550100";
      const incoming = { transport: "moq" as const, callId: `sim-${crypto.randomUUID()}`, from, to };
      const decision = admitCall(policy(), incoming);
      if (!decision.ok) return { status: 409, body: decision.reason };
      const framework = body.framework ?? frameworkForNumber(to, frameworks);
      if (!framework) return { status: 409, body: "unassigned" };
      const chosen = pickGpu(framework, snapshots, (opts.now ?? Date.now)());
      if (!chosen.gpuId) return { status: 503, body: "no_warm_gpu" };
      if (!rind || !root) return { status: 503, body: "e2ee_required" };
      const callId = incoming.callId;
      const token = await mintStreamToken(cfg.security.streamTokenSecret, callId, cfg.security.streamTokenTtlSec);
      const mediaUrl = new URL(cfg.publicMediaUrl);
      mediaUrl.searchParams.set("call", callId);
      mediaUrl.searchParams.set("token", token);
      const call: Pending = {
        callId,
        from,
        to,
        framework,
        gpuId: chosen.gpuId,
        templateId: decision.templateId,
        mediaUrl: mediaUrl.toString(),
        expires: setTimeout(() => {
          const c = pending.get(callId);
          if (c) drop(c);
        }, (cfg.security.streamTokenTtlSec + cfg.security.maxCallSeconds + 5) * 1000).unref(),
      };
      pending.set(callId, call);
      try {
        const pub = await offerPub(chosen.gpuId, framework);
        const sealed = encodeOffer(rind, root, { callId, from, to, templateId: decision.templateId, framework, gpuId: chosen.gpuId });
        call.offer = () => pub.write(sealed);
        const moq = createHostedMoqTransport({
          ...relayOpts,
          call: { transport: "moq", callId, from, to },
          role: "caller",
          ciphers: callTrackCiphers(rind, root, callId),
          onMediaStats: (stats) => log("info", "moq media", { call: shortCallId(callId), ...stats }),
        });
        call.moq = moq;
        await moq;
        log("info", "simulated call admitted", { framework, gpu: chosen.gpuId });
        return { status: 200, body: JSON.stringify({ ok: true, callId, framework, gpu: chosen.gpuId, mediaUrl: mediaUrl.toString() }) };
      } catch (err) {
        drop(call);
        log("error", "simulated offer failed", { err: String((err as Error)?.message ?? err) });
        return { status: 502, body: "offer_failed" };
      }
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
      const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const path = new URL(req.url ?? "/", "http://local").pathname;
        if (req.method === "GET" && path === "/healthz") {
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end("ok");
          return;
        }
        if (req.method === "GET" && path === "/readyz") {
          const mastra = pickGpu("mastra", snapshots, Date.now());
          const pipecat = pickGpu("pipecat", snapshots, Date.now());
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({
            ok: Boolean(mastra.gpuId && pipecat.gpuId),
            mastra: mastra.gpuId ?? null,
            pipecat: pipecat.gpuId ?? null,
          }));
          return;
        }
        if (req.method === "POST" && path === "/sim/call") {
          if (process.env.ALLOW_SIMULATED_CALLS !== "true") {
            res.writeHead(404);
            res.end("not found");
            return;
          }
          const expected = process.env.SIM_CALL_TOKEN?.trim();
          const got = header(req.headers, "authorization")?.replace(/^Bearer\s+/i, "") ?? header(req.headers, "x-sim-token") ?? "";
          if (!expected || expected.length < 32 || got !== expected) {
            res.writeHead(401);
            res.end("unauthorized");
            return;
          }
          const chunks: Buffer[] = [];
          let n = 0;
          for await (const c of req as AsyncIterable<Buffer>) {
            n += c.length;
            if (n > MAX_BODY) {
              res.writeHead(413);
              res.end("too large");
              return;
            }
            chunks.push(c);
          }
          let body: { from?: string; to?: string; framework?: AssistantFramework } = {};
          try { if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* empty */ }
          const r = await handleSimCall(body);
          res.writeHead(r.status, { "content-type": r.status === 200 ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end(r.body);
          return;
        }
        if (req.method === "POST" && path === "/telnyx/webhook") {
          const chunks: Buffer[] = [];
          let n = 0;
          for await (const c of req as AsyncIterable<Buffer>) {
            n += c.length;
            if (n > MAX_BODY) {
              res.writeHead(413);
              res.end("too large");
              return;
            }
            chunks.push(c);
          }
          const r = await handleWebhook(Buffer.concat(chunks).toString("utf8"), req.headers);
          res.writeHead(r.status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end(r.body);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      httpServer.on("upgrade", handleUpgrade);
      server = httpServer;
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(cfg.port, cfg.host, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
      void listenForHealth().catch((err) => log("warn", "health subscription failed", { err: String((err as Error)?.message ?? err) }));
      log("info", "edge listening", { port: cfg.port, note: "do not point production Telnyx or DNS here until cutover is approved" });
      return httpServer;
    },
    async close() {
      for (const c of pending.values()) drop(c);
      for (const stop of closers) {
        try { stop(); } catch { /* already */ }
      }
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

export { pickGpu, PRIMARY_GPU, BACKUP_GPU };
