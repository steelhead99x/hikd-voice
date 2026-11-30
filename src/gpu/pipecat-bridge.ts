/**
 * Node sidecar: MoQ PCM (already decrypted) ⇄ the local Pipecat websocket pipeline.
 * The sidecar can drive a standalone assistant or supply speech events to the shared core.
 */
import { WebSocket } from "ws";
import type { Config } from "../config.ts";
import type { Logger } from "../security/redact.ts";
import type { CallSession } from "../session/call.ts";
import type { TransportSession } from "../transport/types.ts";
import { startMastraMoqSession } from "./run-session.ts";

type BridgedTransport = TransportSession & { close?: () => void };
import { bytesToBase64, base64ToBytes } from "../security/ed25519.ts";

export interface PipecatBridgeOptions {
  url: string;
  moq: BridgedTransport;
  sampleRate: number;
  onClose?: () => void;
  speech?: {
    endSilenceMs: number;
    bargeInMs: number;
    interrupt(): void;
    transcript(text: string, elapsedMs: number): void;
    capture(pcm: Int16Array): void;
  };
}

function pcmToB64(pcm: Int16Array): string {
  const aligned = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return bytesToBase64(aligned);
}

function b64ToPcm(b64: string): Int16Array {
  const bytes = base64ToBytes(b64);
  const aligned = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(aligned).set(bytes);
  return new Int16Array(aligned, 0, Math.floor(bytes.byteLength / 2));
}

export function connectPipecatBridge(opts: PipecatBridgeOptions): { close: () => void; ready: Promise<void> } {
  const ws = new WebSocket(opts.url, { handshakeTimeout: 5_000, maxPayload: 64 * 1024 });
  let closed = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const readyTimer = setTimeout(() => {
    rejectReady(new Error("Pipecat speech frontend did not become ready"));
    close();
  }, 6_000).unref();
  const markReady = () => { clearTimeout(readyTimer); resolveReady(); };

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(readyTimer);
    rejectReady(new Error("Pipecat speech frontend closed"));
    try { ws.close(); } catch { /* already */ }
    try { opts.moq.close?.(); } catch { /* already */ }
    opts.onClose?.();
  };

  ws.once("open", () => {
    if (closed || ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({
      type: "start",
      callId: opts.moq.meta.callId,
      from: opts.moq.meta.from,
      to: opts.moq.meta.to,
      sampleRate: opts.sampleRate,
      ...(opts.speech ? { mode: "transcript", endSilenceMs: opts.speech.endSilenceMs, bargeInMs: opts.speech.bargeInMs } : {}),
    }));
    if (!opts.speech) markReady();
  });

  opts.moq.onAudio((frame) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    opts.speech?.capture(frame.pcm16);
    ws.send(JSON.stringify({ type: "audio", pcm: pcmToB64(frame.pcm16), sampleRate: frame.sampleRate }));
  });
  opts.moq.onEnded(() => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "end" }));
    close();
  });

  ws.on("message", (data) => {
    if (closed) return;
    let msg: { type?: string; pcm?: string; sampleRate?: number; mode?: string; text?: string; elapsedMs?: number };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (opts.speech && msg.type !== "end") {
      if (msg.type === "ready" && msg.mode === "transcript") markReady();
      if (msg.type === "speech_start") opts.speech.interrupt();
      if (msg.type === "transcript" && typeof msg.text === "string" && msg.text.length <= 2048) {
        const elapsed = Number(msg.elapsedMs);
        opts.speech.transcript(msg.text, Number.isFinite(elapsed) ? Math.max(0, Math.min(elapsed, 30_000)) : 0);
      }
      return;
    }
    if (msg.type === "audio" && msg.pcm) {
      void opts.moq.sendAudio({
        pcm16: b64ToPcm(msg.pcm),
        sampleRate: msg.sampleRate ?? opts.sampleRate,
        timestampMs: Date.now(),
      }).catch(close);
    } else if (msg.type === "end") {
      void opts.moq.sendHangup("pipecat_end").catch(() => {});
      close();
    }
  });
  ws.on("close", close);
  ws.on("error", close);
  return { close, ready };
}

/** Keep speech framing in Python and share Mastra's memory, tools, and playback state. */
export function connectPipecatWithSharedCore(opts: {
  url: string;
  cfg: Config;
  moq: BridgedTransport;
  templateId?: string;
  log?: Logger;
  onClose?: () => void;
}) {
  let session: CallSession | undefined;
  let closed = false;
  const bridge = connectPipecatBridge({
    url: opts.url,
    moq: opts.moq,
    sampleRate: opts.cfg.telnyx.sampleRate,
    speech: {
      endSilenceMs: opts.cfg.turn.endSilenceMs,
      bargeInMs: opts.cfg.turn.bargeInMs,
      interrupt: () => session?.interruptForSpeech(),
      transcript: (text, elapsed) => session?.onTranscript(text, elapsed),
      capture: (pcm) => session?.captureCallerAudio(pcm),
    },
    onClose: () => {
      closed = true;
      session?.end();
      opts.onClose?.();
    },
  });
  const ready = bridge.ready.then(async () => {
    if (closed) throw new Error("Pipecat speech frontend closed during startup");
    session = await startMastraMoqSession({
      cfg: opts.cfg, transport: opts.moq, templateId: opts.templateId, log: opts.log,
      transcriptInput: true, onEnded: bridge.close,
    });
    if (closed) session.end();
  }).catch((error) => {
    bridge.close();
    throw error;
  });
  return { close: bridge.close, ready };
}
