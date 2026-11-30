/**
 * Node sidecar: MoQ PCM (already decrypted) ⇄ the local Pipecat websocket pipeline.
 * The Python process is the assistant; this process only moves audio.
 */
import { WebSocket } from "ws";
import type { TransportSession } from "../transport/types.ts";

type BridgedTransport = TransportSession & { close?: () => void };
import { bytesToBase64, base64ToBytes } from "../security/ed25519.ts";

export interface PipecatBridgeOptions {
  url: string;
  moq: BridgedTransport;
  sampleRate: number;
  onClose?: () => void;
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
  const ws = new WebSocket(opts.url);
  let closed = false;
  const ready = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });

  const close = () => {
    if (closed) return;
    closed = true;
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
    }));
  });

  opts.moq.onAudio((frame) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ type: "audio", pcm: pcmToB64(frame.pcm16), sampleRate: frame.sampleRate }));
  });
  opts.moq.onEnded(() => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "end" }));
    close();
  });

  ws.on("message", (data) => {
    if (closed) return;
    let msg: { type?: string; pcm?: string; sampleRate?: number };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === "audio" && msg.pcm) {
      void opts.moq.sendAudio({
        pcm16: b64ToPcm(msg.pcm),
        sampleRate: msg.sampleRate ?? opts.sampleRate,
        timestampMs: Date.now(),
      });
    } else if (msg.type === "end") {
      void opts.moq.sendHangup("pipecat_end");
      close();
    }
  });
  ws.on("close", close);
  ws.on("error", close);
  return { close, ready };
}
