/**
 * GPU process runtime: keep models warm, publish encrypted health, accept encrypted
 * call offers from the edge, and run the chosen framework (Mastra or Pipecat).
 * Outbound MoQ only.
 */
import type { AssistantFramework } from "../assistant/frameworks.ts";
import type { Config } from "../config.ts";
import { loadRind } from "../crypto/rind.ts";
import { jsonLogger, shortCallId, type Logger } from "../security/redact.ts";
import { createHostedMoqTransport, relayJwtFromEnv, type MoqRelayConnectOptions } from "../transport/moq-relay.ts";
import { callTrackCiphers, parseRootSecret } from "../transport/rind-e2ee.ts";
import {
  decodeOffer,
  keepRelayAttached,
  publishHealth,
  subscribeTrack,
  type CallOffer,
} from "./control.ts";
import { offerBroadcastPath } from "../transport/moq-relay.ts";
import type { GpuId } from "./health.ts";
import { startVoiceMoqSession } from "./run-session.ts";
import { startKeepWarm, type WarmStatus } from "./warmup.ts";
import { recordingOutbox } from "../voice/recording.ts";
import { RecentIds } from "../security/request.ts";

export interface GpuRuntime {
  stop(): Promise<void>;
}

export async function startGpuRuntime(cfg: Config, opts: { log?: Logger; echo?: boolean } = {}): Promise<GpuRuntime> {
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: false });
  if (!cfg.e2eeRootSecret) throw new Error("E2EE_ROOT_SECRET is required on the GPU");
  const gpuId = (cfg.gpu?.id ?? "gaming-001") as GpuId;
  const framework = (cfg.gpu?.framework ?? "mastra") as AssistantFramework;
  if (framework === "pipecat" && !opts.echo && !cfg.frameworks?.pipecatAgent) throw new Error("Pipecat GPU worker requires the native agent service");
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

  // The relay replays recent offers to a new subscription, so remember which ones were handled.
  const offers = new RecentIds();
  const onOffer = (payload: Uint8Array) => {
    void (async () => {
      const offer = decodeOffer(rind, root, gpuId, framework, payload);
      if (stopping || !offers.add(offer.callId) || offer.gpuId !== gpuId || offer.framework !== framework) return;
      if (calls.size >= cfg.security.maxConcurrentCalls) {
        log("warn", "offer declined: too many concurrent calls", { call: shortCallId(offer.callId) });
        return;
      }
      let closeTransport: (() => void) | undefined;
      let closeSession: (() => void) | undefined;
      const done = () => {
        if (calls.get(offer.callId) !== done) return;
        calls.delete(offer.callId);
        closeSession?.();
        closeTransport?.();
      };
      calls.set(offer.callId, done);
      log("info", "offer received", { call: shortCallId(offer.callId), framework: offer.framework });
      try {
        const transport = await createHostedMoqTransport({
          ...relay,
          call: { transport: "moq", callId: offer.callId, from: offer.from, to: offer.to },
          role: "assistant",
          ciphers: callTrackCiphers(rind, root, offer.callId),
          onMediaStats: (stats) => log("info", "moq media", { call: shortCallId(offer.callId), framework, ...stats }),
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
        const session = await startVoiceMoqSession({ cfg, transport, templateId: offer.templateId, log, onEnded: done, framework });
        closeSession = () => session.end();
        if (!calls.has(offer.callId)) session.end();
      } catch (error) {
        done();
        throw error;
      }
    })().catch((err) => log("error", "offer failed", { err: String((err as Error)?.message ?? err) }));
  };
  // Heartbeats share the offer connection, so a GPU that cannot hear offers stops looking healthy.
  const control = keepRelayAttached(relay, (conn) => {
    const health = publishHealth(conn, {
      rind,
      rootSecret: root,
      gpuId,
      framework,
      health: () => ({
        gpuId,
        framework,
        warm: latest.warm,
        stt: latest.stt,
        llm: latest.llm,
        tts: latest.tts,
        activeCalls: calls.size,
        ts: Date.now(),
      }),
    });
    const sub = subscribeTrack(conn, offerBroadcastPath(gpuId, framework), onOffer);
    return () => {
      sub.stop();
      health.stop();
    };
  }, (reason, retryMs) => log("warn", "relay connection down", { gpu: gpuId, framework, reason, retryMs }));
  await control.ready;

  log("info", "gpu runtime ready", { gpu: gpuId, framework, note: "outbound MoQ only; do not expose inbound voice ports" });

  return {
    async stop() {
      stopping = true;
      control.stop();
      warm?.stop();
      for (const c of calls.values()) {
        try { c(); } catch { /* already */ }
      }
      await recordings?.close();
    },
  };
}
