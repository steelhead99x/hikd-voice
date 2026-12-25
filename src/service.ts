/**
 * The deployable service: one HTTP server with
 *   POST /telnyx/webhook   Telnyx Call Control events (Ed25519-verified)
 *   GET  /telnyx/media     WebSocket upgrade for the bidirectional media stream (per-call token)
 *   POST /moq/offer        MoQ session offer (in-process admission; hosted media still stubbed)
 *   GET  /healthz          liveness
 * Or embed it: `createVoiceService(cfg).handleWebhook(...)` / `.handleUpgrade(...)` from your own server.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Memory } from "@mastra/memory";
import { createCallAgent, llmProviderOptions } from "./agent/index.ts";
import { createPipecatTurnAgent } from "./agent/pipecat.ts";
import { parseFrameworkBindings, type AssistantFramework } from "./assistant/frameworks.ts";
import { loadAudioCore, type AudioCore } from "./audio/core.ts";
import { recordingOutbox } from "./voice/recording.ts";
import { CalendarClient } from "./calendar/client.ts";
import type { Config } from "./config.ts";
import { areaCodeInfo, localTime, normalizeNanp } from "./lookup/area-code.ts";
import { TelnyxNumberLookup } from "./lookup/telnyx-lookup.ts";
import { createMemory, memoryOptions } from "./memory/index.ts";
import { verifyTelnyxSignature } from "./security/ed25519.ts";
import { RateLimiter } from "./security/rate-limit.ts";
import { MAX_BODY_BYTES, readBody, RecentIds, secretEquals } from "./security/request.ts";
import { jsonLogger, shortCallId, type Logger } from "./security/redact.ts";
import { checkStreamToken, mintStreamToken, StreamTokenLedger } from "./security/stream-token.ts";
import { CallSession, type TurnTiming } from "./session/call.ts";
import { TelnyxClient } from "./telnyx/client.ts";
import { TelephonyCodec } from "./telnyx/codec.ts";
import { parseMediaFrame, parseWebhook, type CallEvent } from "./telnyx/events.ts";
import { fill, loadTemplates, templateSearchDirs, pickRandom, renderInstructions, type Template } from "./templates/index.ts";
import { admitMoqOffer } from "./transport/moq.ts";
import { instructionVars } from "./assistant/core.ts";
import { createScreening } from "./assistant/screening.ts";
import { buildTools } from "./tools/index.ts";
import { OpenAICompatibleVoice } from "./voice/openai-compatible.ts";

interface PendingCall {
  callControlId: string;
  from?: string;
  to?: string;
  template: Template;
  framework: AssistantFramework;
  expires: ReturnType<typeof setTimeout>;
  session?: CallSession;
  socket?: WebSocket;
}

export interface VoiceServiceOptions {
  log?: Logger;
  telnyx?: TelnyxClient;
  memory?: Memory;
  core?: AudioCore;
  fetch?: typeof fetch;
  onTurn?: (callId: string, t: TurnTiming) => void;
}

export interface VoiceService {
  handleWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): Promise<{ status: number; body: string }>;
  handleMoqOffer(offer: { callId: string; from?: string; to?: string }): { status: number; body: string };
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  listen(): Promise<Server>;
  close(): Promise<void>;
  readonly templates: Map<string, Template>;
  readonly activeCalls: number;
}

const header = (h: Record<string, string | string[] | undefined>, k: string) => {
  const v = h[k] ?? h[k.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

export function createVoiceService(cfg: Config, opts: VoiceServiceOptions = {}): VoiceService {
  if (cfg.moqMirror) throw new Error("MOQ_MIRROR_URL requires an encrypted media adapter. This service has no mirror adapter wired.");
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: cfg.logTranscripts });
  const recordings = cfg.recording ? recordingOutbox(cfg.recording, log) : undefined;
  const telnyx = opts.telnyx ?? new TelnyxClient(cfg.telnyx.apiKey, cfg.telnyx.apiBase, opts.fetch);
  const templates = loadTemplates(templateSearchDirs(cfg.templates.dirs));
  if (!templates.has(cfg.templates.defaultId)) throw new Error(`DEFAULT_TEMPLATE ${cfg.templates.defaultId} not found`);
  for (const id of cfg.templates.numberBindings.values()) if (!templates.has(id)) throw new Error(`NUMBER_TEMPLATES: unknown template ${id}`);
  const frameworkBindings = cfg.frameworks?.numberBindingsRaw ? parseFrameworkBindings(cfg.frameworks.numberBindingsRaw, false) : undefined;
  if (frameworkBindings) {
    if (!cfg.security.allowedNumbers.size || [...cfg.security.allowedNumbers].some(number => !frameworkBindings.has(number))) {
      throw new Error("Explicit phone framework routing requires a framework for every allowed number");
    }
    const paired = [...cfg.security.allowedNumbers].some(number => frameworkBindings.get(number) === "pipecat");
    if (paired && !cfg.frameworks?.pipecatAgent) throw new Error("Pipecat phone routes require PIPECAT_AGENT_URL");
    if (paired && new Set([...cfg.security.allowedNumbers].map(number => templateFor(number).id)).size !== 1) {
      throw new Error("Paired phone frameworks must share one assistant template");
    }
  }
  let memory: Memory | undefined = opts.memory;
  const getMemory = () => (memory ??= createMemory(cfg));
  const calendar = cfg.calendar ? new CalendarClient({ ...cfg.calendar, fetch: opts.fetch }) : undefined;
  const numberLookup = cfg.numberLookup.enabled
    ? new TelnyxNumberLookup(cfg.telnyx.apiKey, { ttlMs: cfg.numberLookup.ttlHours * 3600_000, apiBase: cfg.telnyx.apiBase, fetch: opts.fetch })
    : undefined;
  const limiter = new RateLimiter(cfg.security.callsPerMinutePerCaller);
  const ledger = new StreamTokenLedger({ strictSingleUse: cfg.security.strictSingleUse });
  const calls = new Map<string, PendingCall>();
  const seenEvents = new RecentIds();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  let corePromise: Promise<AudioCore> | undefined = opts.core ? Promise.resolve(opts.core) : undefined;
  const getCore = () => (corePromise ??= loadAudioCore());

  function removeCall(call: PendingCall): void {
    if (calls.get(call.callControlId) !== call) return;
    calls.delete(call.callControlId);
    clearTimeout(call.expires);
    ledger.endCall(call.callControlId);
    call.session?.end();
    call.socket?.terminate();
  }

  function templateFor(to?: string): Template {
    const id = (to && cfg.templates.numberBindings.get(to)) || cfg.templates.defaultId;
    return templates.get(id)!;
  }

  async function onCallEvent(ev: CallEvent): Promise<void> {
    const cid = shortCallId(ev.callControlId);
    switch (ev.eventType) {
      case "call.initiated": {
        if (ev.direction && ev.direction !== "incoming") return;
        if (calls.has(ev.callControlId)) return;
        if (cfg.security.allowedNumbers.size && (!ev.to || !cfg.security.allowedNumbers.has(ev.to))) {
          log("warn", "rejecting call to number not on allowlist", { call: cid, to: ev.to });
          await telnyx.reject(ev.callControlId).catch(() => {});
          return;
        }
        if (calls.size >= cfg.security.maxConcurrentCalls) {
          log("warn", "busy: too many concurrent calls", { call: cid });
          await telnyx.reject(ev.callControlId, "USER_BUSY").catch(() => {});
          return;
        }
        if (!limiter.take(ev.from ?? "anonymous")) {
          log("warn", "rate limited caller", { call: cid, from: ev.from });
          await telnyx.reject(ev.callControlId, "USER_BUSY").catch(() => {});
          return;
        }
        const template = templateFor(ev.to);
        const maxCallSeconds = Math.min(template.maxCallSeconds, cfg.security.maxCallSeconds);
        const call: PendingCall = {
          callControlId: ev.callControlId,
          from: ev.from,
          to: ev.to,
          template,
          framework: (ev.to && frameworkBindings?.get(ev.to)) || "mastra",
          expires: setTimeout(() => {
            removeCall(call);
            void telnyx.hangup(call.callControlId).catch(() => {});
          }, (cfg.security.streamTokenTtlSec + maxCallSeconds + 5) * 1000).unref(),
        };
        calls.set(ev.callControlId, call);
        try {
          const token = await mintStreamToken(cfg.security.streamTokenSecret, ev.callControlId, cfg.security.streamTokenTtlSec);
          if (calls.get(ev.callControlId) !== call) return;
          const url = new URL(cfg.publicMediaUrl);
          url.searchParams.set("call", ev.callControlId);
          url.searchParams.set("token", token);
          await telnyx.answer(ev.callControlId, { streamUrl: url.toString(), encoding: cfg.telnyx.encoding, sampleRate: cfg.telnyx.sampleRate });
          log("info", "answered", { call: cid, template: template.id, framework: call.framework });
        } catch (err) {
          removeCall(call);
          log("error", "answer failed", { call: cid, err: String((err as Error).message) });
        }
        return;
      }
      case "call.hangup": {
        const c = calls.get(ev.callControlId);
        if (c) removeCall(c);
        log("info", "call ended", { call: cid, cause: ev.hangupCause });
        return;
      }
      default:
        return;
    }
  }

  async function handleWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>) {
    if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) return { status: 413, body: "too large" };
    const v = await verifyTelnyxSignature({
      publicKey: cfg.telnyx.publicKey,
      signature: header(headers, "telnyx-signature-ed25519"),
      timestamp: header(headers, "telnyx-timestamp"),
      payload: rawBody,
      toleranceSec: cfg.security.webhookToleranceSec,
    });
    if (!v.ok) {
      log("warn", "webhook rejected", { reason: v.reason });
      return { status: 401, body: "unauthorized" };
    }
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: "bad json" };
    }
    const ev = parseWebhook(json);
    if (!ev) return { status: 200, body: "ignored" };
    if (ev.id && !seenEvents.add(ev.id)) return { status: 200, body: "duplicate" };
    void onCallEvent(ev).catch((err) => log("error", "event handler failed", { err: String((err as Error)?.message ?? err) }));
    return { status: 200, body: "ok" };
  }

  async function startSession(call: PendingCall, ws: WebSocket): Promise<CallSession> {
    const t = call.template;
    const core = await getCore();
    const sharedHistoryLimit = cfg.frameworks?.pipecatAgent ? t.memory.lastMessages : undefined;
    const mem = sharedHistoryLimit ? undefined : getMemory();
    const caller = call.from ? normalizeNanp(call.from) ?? (/^\+\d{6,15}$/.test(call.from) ? call.from : undefined) : undefined;
    const thread = `call_${crypto.randomUUID()}`;
    // A signed carrier event authenticates the event source, not the caller's identity.
    const resource = thread;
    const voiceName = pickRandom(t.voices) ?? cfg.tts.voice;
    const agentName = t.agentName ?? pickRandom(["Alex", "Sam", "Jordan", "Taylor", "Casey"])!;
    const area = caller ? areaCodeInfo(caller) : undefined;

    const ctxLines = [
      area ? `Caller's area code is in ${area.regionName}${area.city ? ` (${area.city})` : ""}; their local time is about ${localTime(area.timeZone)} (${area.timeZone}).` : "Caller's location is unknown.",
      `Owner's time zone: ${t.businessTimeZone}. It is ${localTime(t.businessTimeZone)} there.`,
    ];
    const vars = instructionVars({ agentName, ownerName: t.ownerName, ownerShort: t.ownerShort, maxTurnWords: t.maxTurnWords });
    if (cfg.agent.bookingPageSpoken) vars.bookingPageSpoken = cfg.agent.bookingPageSpoken;
    let session: CallSession | undefined;
    const screening = createScreening(cfg.callerNameBlacklist);
    const { tools, completeConfirmation, preferredTool } = buildTools(
      {
        template: t,
        callerE164: caller,
        callerKey: resource,
        log: (message, fields) => log("warn", message, { call: shortCallId(call.callControlId), ...fields }),
        calendar,
        numberLookup,
        feeder: cfg.feeder ? { ...cfg.feeder, fetch: opts.fetch } : undefined,
        notes: cfg.notes ? { ...cfg.notes, fetch: opts.fetch } : undefined,
        profile: async () => ctxLines.join("\n"),
        endCall: () => session?.requestHangup(),
        readBookingProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
        readFeederProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
        readMessageProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
        screening,
      },
      cfg.allowedTools,
    );
    const instructions = renderInstructions(t, vars, ctxLines.join("\n"));
    const agent = call.framework === "pipecat"
      ? createPipecatTurnAgent(cfg.frameworks!.pipecatAgent!, instructions, tools)
      : createCallAgent({ cfg, name: agentName, instructions, tools, memory: mem });
    const voice = new OpenAICompatibleVoice({
      listening: { ...cfg.stt, language: cfg.stt.language },
      speech: { ...cfg.tts, voice: voiceName },
      fetch: opts.fetch,
    });
    const greeting = fill(t.greeting, {
      ...vars,
      callerFirstNameComma: ",",
    });
    const codec = new TelephonyCodec(core, cfg.telnyx.encoding, cfg.telnyx.sampleRate, cfg.telnyx.l16BigEndian);
    const cid = shortCallId(call.callControlId);
    session = new CallSession({
      cfg,
      core,
      codec,
      voice,
      agent,
      sharedHistoryLimit,
      completeConfirmation,
      preferredTool,
      memory: { thread, resource, options: memoryOptions(t.memory, cfg) },
      providerOptions: llmProviderOptions(cfg),
      screening,
      speaker: voiceName,
      greeting,
      closing: fill(t.closing, vars),
      maxCallSeconds: Math.min(t.maxCallSeconds, cfg.security.maxCallSeconds),
      maxTurnWords: t.maxTurnWords,
      naturalConversation: t.naturalConversation,
      send: (f) => ws.readyState === ws.OPEN && ws.send(f),
      hangup: () => void telnyx.hangup(call.callControlId).catch(() => {}),
      log: (level, msg, fields) => log(level, msg, { call: cid, ...fields }),
      onTurn: (timing) => {
        log("info", "turn latency", { call: cid, ...timing });
        opts.onTurn?.(call.callControlId, timing);
      },
    });
    log("info", "session started", { call: cid, template: t.id, framework: call.framework, voice: voiceName });
    return session;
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
      const call = calls.get(callId);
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
      if (calls.get(callId) !== call || socket.destroyed) return reject(401, "call ended");
      const adm = ledger.admit(chk.token);
      if (!adm.ok) return reject(401, adm.reason);
      socket.once("close", () => ledger.release(chk.token.nonce));
      wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws, call, adm.reconnect));
    })().catch(() => reject(400, "upgrade failed"));
  }

  function onSocket(ws: WebSocket, call: PendingCall, reconnect: boolean) {
    const cid = shortCallId(call.callControlId);
    call.socket = ws;
    log("info", reconnect ? "media reconnected" : "media connected", { call: cid });
    let starting: Promise<CallSession> | undefined;
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      if (call.socket !== ws) return;
      call.socket = undefined;
      call.session?.end();
      call.session = undefined;
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary || ws.readyState !== ws.OPEN || calls.get(call.callControlId) !== call) return;
      const f = parseMediaFrame(data.toString());
      switch (f.event) {
        case "start":
          if (call.session || starting) return;
          starting = startSession(call, ws);
          starting.then((s) => {
            if (call.socket !== ws || ws.readyState !== ws.OPEN || calls.get(call.callControlId) !== call) {
              s.end();
              return;
            }
            call.session = s;
            s.start();
          }, (err) => {
            if (call.socket !== ws || ws.readyState !== ws.OPEN || calls.get(call.callControlId) !== call) return;
            log("error", "session failed to start", { call: cid, err: String((err as Error)?.message ?? err) });
            removeCall(call);
            void telnyx.hangup(call.callControlId).catch(() => {});
          });
          return;
        case "media":
          if (f.track && f.track !== "inbound") return;
          try {
            call.session?.onMedia(f.payload);
          } catch (err) {
            log("warn", "media frame error", { call: cid, err: String((err as Error)?.message ?? err) });
          }
          return;
        case "stop":
          ws.close();
          return;
        case "error":
          log("warn", "media frame error", { call: cid, title: f.title });
          return;
      }
    });
  }


  function handleMoqOffer(offer: { callId: string; from?: string; to?: string }): { status: number; body: string } {
    const decision = admitMoqOffer({
      allowedDestinations: new Set(),
      allowedNumbers: cfg.security.allowedNumbers,
      templateFor: (to) => (to && cfg.templates.numberBindings.get(to)) || cfg.templates.defaultId,
      activeCalls: calls.size,
      maxConcurrentCalls: cfg.security.maxConcurrentCalls,
      takeCallerSlot: (from) => limiter.take(from),
    }, offer);
    if (!decision.ok) {
      const status = decision.reason === "not_allowed" || decision.reason === "unknown_destination" ? 403 : 429;
      return { status, body: decision.reason };
    }
    const template = templates.get(decision.templateId)!;
    const vars = instructionVars({
      agentName: template.agentName ?? "the assistant",
      ownerName: template.ownerName,
      ownerShort: template.ownerShort,
      maxTurnWords: template.maxTurnWords,
    });
    return {
      status: 200,
      body: JSON.stringify({
        ok: true,
        transport: "moq",
        callId: offer.callId,
        templateId: template.id,
        tools: template.tools,
        greeting: fill(template.greeting, vars),
      }),
    };
  }

  let server: Server | undefined;
  return {
    templates,
    get activeCalls() {
      return calls.size;
    },
    handleWebhook,
    handleMoqOffer,
    handleUpgrade,
    async listen() {
      server = createServer((req, res) => {
        void route(req, res).catch(() => {
          if (!res.destroyed && !res.headersSent) send(res, 400, "invalid request");
        });
      });
      server.on("upgrade", handleUpgrade);
      server.headersTimeout = 10_000;
      server.requestTimeout = 15_000;
      const listener = server;
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(cfg.port, cfg.host, () => {
          listener.off("error", reject);
          resolve();
        });
      });
      log("info", "listening", { port: cfg.port });
      return server;
    },
    async close() {
      // Closing the media stream does not end a phone call, so callers would be left in silence.
      const live = [...calls.values()];
      for (const c of live) removeCall(c);
      await Promise.allSettled(live.map((c) => telnyx.hangup(c.callControlId)));
      wss.close();
      await recordings?.close();
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    },
  };

  async function route(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (req.method === "GET" && path === "/healthz") return send(res, 200, "ok");
    if (req.method === "POST" && path === "/moq/offer") {
      if (!cfg.moqOfferSecret) return send(res, 404, "not found");
      const offered = header(req.headers, "x-moq-offer-secret");
      if (!secretEquals(offered, cfg.moqOfferSecret)) return send(res, 401, "unauthorized");
      const body = await readBody(req);
      if (body === undefined) return send(res, 413, "too large");
      let offer: { callId: string; from?: string; to?: string };
      try {
        offer = JSON.parse(body) as { callId: string; from?: string; to?: string };
        if (!offer?.callId) return send(res, 400, "bad json");
      } catch {
        return send(res, 400, "bad json");
      }
      const r = handleMoqOffer(offer);
      res.writeHead(r.status, { "content-type": r.status === 200 ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(r.body);
      return;
    }
    if (req.method === "POST" && path === "/telnyx/webhook") {
      const body = await readBody(req);
      if (body === undefined) return send(res, 413, "too large");
      const r = await handleWebhook(body, req.headers);
      return send(res, r.status, r.body);
    }
    return send(res, 404, "not found");
  }
}

function send(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}
