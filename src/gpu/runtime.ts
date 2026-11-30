/**
 * GPU process runtime: keep models warm, publish encrypted health, accept encrypted
 * call offers from the edge, and run the chosen framework (Mastra or Pipecat).
 * Outbound MoQ only.
 */
import type { AssistantFramework } from "../assistant/frameworks.ts";
import type { Config } from "../config.ts";
import { loadRind } from "../crypto/rind.ts";
import { jsonLogger, type Logger } from "../security/redact.ts";
import { createHostedMoqTransport, relayJwtFromEnv, type MoqRelayConnectOptions } from "../transport/moq-relay.ts";
import { callTrackCiphers, parseRootSecret } from "../transport/rind-e2ee.ts";
import {
  decodeOffer,
  startHealthPublisher,
  subscribeTrack,
  type CallOffer,
} from "./control.ts";
import { offerBroadcastPath } from "../transport/moq-relay.ts";
import type { GpuId } from "./health.ts";
import { connectPipecatBridge, connectPipecatWithSharedCore } from "./pipecat-bridge.ts";
import { startMastraMoqSession } from "./run-session.ts";
import { startKeepWarm, type WarmStatus } from "./warmup.ts";
import { recordingOutbox } from "../voice/recording.ts";

export interface GpuRuntime {
  stop(): Promise<void>;
}

export async function startGpuRuntime(cfg: Config, opts: { log?: Logger; echo?: boolean; pipecatUrl?: string } = {}): Promise<GpuRuntime> {
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: false });
  if (!cfg.e2eeRootSecret) throw new Error("E2EE_ROOT_SECRET is required on the GPU");
  const gpuId = (cfg.gpu?.id ?? "gaming-001") as GpuId;
  const framework = (cfg.gpu?.framework ?? "mastra") as AssistantFramework;
  if (cfg.recording && framework === "pipecat" && !cfg.gpu?.pipecatSharedCore) {
    throw new Error("Recording with Pipecat requires PIPECAT_SHARED_CORE");
  }
  const recordings = cfg.recording ? recordingOutbox(cfg.recording, log) : undefined;
  const rind = await loadRind();
  const root = parseRootSecret(cfg.e2eeRootSecret);
  const relay: MoqRelayConnectOptions = {
    url: cfg.moqRelay?.url,
    jwt: cfg.moqRelay?.jwt ?? relayJwtFromEnv(),
  };

  let latest: WarmStatus = opts.echo
    ? { stt: true, llm: true, tts: true, warm: true }
    : { stt: false, llm: false, tts: false, warm: false };
  let stopping = false;
  const calls = new Map<string, () => void>();
  const warm = opts.echo ? undefined : startKeepWarm(cfg, (status) => {
    latest = status;
    log("info", "warmup", { gpu: gpuId, framework, ...status });
  }, cfg.gpu?.keepWarmMs);

  const health = await startHealthPublisher({
    ...relay,
    rind,
    rootSecret: root,
    gpuId,
    framework,
    intervalMs: 3_000,
    health: () => ({
      gpuId,
      framework,
      warm: latest.warm || Boolean(opts.echo),
      stt: latest.stt || Boolean(opts.echo),
      llm: latest.llm || Boolean(opts.echo),
      tts: latest.tts || Boolean(opts.echo),
      activeCalls: calls.size,
      ts: Date.now(),
    }),
  });

  const { connectMoqRelay } = await import("../transport/moq-relay.ts");
  const offerConn = await connectMoqRelay(relay);
  const sub = await subscribeTrack(offerConn, offerBroadcastPath(gpuId, framework), (payload) => {
    void (async () => {
      const offer = decodeOffer(rind, root, gpuId, framework, payload);
      if (stopping || calls.has(offer.callId) || offer.gpuId !== gpuId || offer.framework !== framework) return;
      if (calls.size >= cfg.security.maxConcurrentCalls) return;
      let closeTransport: (() => void) | undefined;
      let closeSession: (() => void) | undefined;
      const done = () => {
        if (calls.get(offer.callId) !== done) return;
        calls.delete(offer.callId);
        closeSession?.();
        closeTransport?.();
      };
      calls.set(offer.callId, done);
      log("info", "offer received", { call: offer.callId, framework: offer.framework });
      try {
        const transport = await createHostedMoqTransport({
          ...relay,
          call: { transport: "moq", callId: offer.callId, from: offer.from, to: offer.to },
          role: "assistant",
          ciphers: callTrackCiphers(rind, root, offer.callId),
        });
        closeTransport = transport.close;
        if (stopping) {
          transport.close();
          return;
        }
        if (opts.echo) {
          transport.onAudio((frame) => { void transport.sendAudio(frame).catch(done); });
          transport.onEnded(done);
          return;
        }
        if (framework === "pipecat") {
          const url = opts.pipecatUrl ?? process.env.PIPECAT_URL?.trim() ?? "ws://127.0.0.1:7860";
          const bridge = cfg.gpu?.pipecatSharedCore
            ? connectPipecatWithSharedCore({ url, cfg, moq: transport, templateId: offer.templateId, log, onClose: done })
            : connectPipecatBridge({ url, moq: transport, sampleRate: cfg.telnyx.sampleRate, onClose: done });
          closeSession = bridge.close;
          await bridge.ready;
          return;
        }
        const session = await startMastraMoqSession({ cfg, transport, templateId: offer.templateId, log, onEnded: done });
        closeSession = () => session.end();
        if (!calls.has(offer.callId)) session.end();
      } catch (error) {
        done();
        throw error;
      }
    })().catch((err) => log("error", "offer failed", { err: String((err as Error)?.message ?? err) }));
  });

  log("info", "gpu runtime ready", { gpu: gpuId, framework, note: "outbound MoQ only; do not expose inbound voice ports" });

  return {
    async stop() {
      stopping = true;
      sub.stop();
      health.stop();
      warm?.stop();
      for (const c of calls.values()) {
        try { c(); } catch { /* already */ }
      }
      offerConn.close();
      await recordings?.close();
    },
  };
}
