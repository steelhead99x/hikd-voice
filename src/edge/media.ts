/**
 * Telnyx media WebSocket ↔ rind-encrypted MoQ session (edge side, role=caller).
 * Telnyx audio is plaintext on this host; only the MoQ track is sealed.
 */
import type { WebSocket } from "ws";
import type { TelephonyCodec } from "../telnyx/codec.ts";
import { parseMediaFrame, mediaOut, clearOut } from "../telnyx/events.ts";
import type { TransportSession } from "../transport/types.ts";

type BridgedTransport = TransportSession & { close?: () => void };

export function attachTelnyxMoqBridge(opts: {
  ws: WebSocket;
  codec: TelephonyCodec;
  moq: BridgedTransport;
  onStart?: () => void;
  onClose?: () => void;
}): { close: () => void } {
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      opts.ws.close();
    } catch {
      /* already closed */
    }
    try {
      opts.moq.close?.();
    } catch {
      /* already closed */
    }
    opts.onClose?.();
  };

  opts.moq.onAudio((frame) => {
    if (closed || opts.ws.readyState !== opts.ws.OPEN) return;
    const pcm = frame.sampleRate === opts.codec.sampleRate ? frame.pcm16 : frame.pcm16;
    opts.ws.send(mediaOut(opts.codec.encode(pcm)));
  });
  opts.moq.onEnded(() => {
    if (closed || opts.ws.readyState !== opts.ws.OPEN) return;
    try {
      opts.ws.send(clearOut());
    } catch {
      /* ignore */
    }
    close();
  });

  opts.ws.on("message", (data, isBinary) => {
    if (closed || isBinary) return;
    const f = parseMediaFrame(data.toString());
    if (f.event === "start") {
      try { opts.onStart?.(); } catch { close(); }
    } else if (f.event === "media") {
      if (f.track && f.track !== "inbound") return;
      const pcm = opts.codec.decode(f.payload);
      void opts.moq.sendAudio({ pcm16: pcm, sampleRate: opts.codec.sampleRate, timestampMs: Date.now() }).catch(close);
    } else if (f.event === "stop" || f.event === "error") {
      void opts.moq.sendHangup(f.event === "error" ? (f.title ?? "telnyx_error") : "telnyx_stop").catch(() => {});
      close();
    }
  });
  opts.ws.on("close", () => {
    void opts.moq.sendHangup("telnyx_socket_closed").catch(() => {});
    close();
  });
  opts.ws.on("error", () => close());
  return { close };
}
