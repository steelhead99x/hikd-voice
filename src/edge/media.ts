/**
 * Telnyx media WebSocket ↔ rind-encrypted MoQ session (edge side, role=caller).
 * Telnyx audio is plaintext on this host; only the MoQ track is sealed.
 */
import type { WebSocket } from "ws";
import type { TelephonyCodec } from "../telnyx/codec.ts";
import { parseMediaFrame, mediaOut, clearOut } from "../telnyx/events.ts";
import { FrameOrder } from "../transport/frame-order.ts";
import type { MediaFrame } from "../transport/types.ts";
import type { TransportSession } from "../transport/types.ts";

type BridgedTransport = TransportSession & { close?: () => void };

export function attachTelnyxMoqBridge(opts: {
  ws: WebSocket;
  codec: TelephonyCodec;
  moq: BridgedTransport;
  onStart?: () => void;
  onClose?: () => void;
  onMediaStats?: (stats: Record<string, number>) => void;
}): { close: () => void } {
  let closed = false;
  let remoteEnded = false;
  let playback: ReturnType<typeof setTimeout> | undefined;
  let nextPlayoutAt = 0;
  const queued: Int16Array[] = [];
  let queuedSamples = 0;
  let playoutDroppedSamples = 0;
  let rateMismatches = 0;
  const inbound = new FrameOrder<MediaFrame>(1, 40, (frame) => {
    void opts.moq.sendAudio(frame).catch(close);
  });
  const close = () => {
    if (closed) return;
    closed = true;
    inbound.close();
    clearTimeout(playback);
    queued.length = 0;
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
    opts.onMediaStats?.({ ...inbound.stats, playoutDroppedSamples, rateMismatches });
    opts.onClose?.();
  };

  const play = () => {
    playback = undefined;
    if (closed || opts.ws.readyState !== opts.ws.OPEN) return close();
    const pcm = queued.shift();
    if (!pcm) {
      if (remoteEnded) close();
      return;
    }
    queuedSamples -= pcm.length;
    opts.ws.send(mediaOut(opts.codec.encode(pcm)), (error) => { if (error) close(); });
    const duration = pcm.length * 1000 / opts.codec.sampleRate;
    const now = performance.now();
    // Correct timer drift without replaying accumulated packets in a burst.
    nextPlayoutAt = Math.max(nextPlayoutAt + duration, now + duration * 0.8);
    playback = setTimeout(play, Math.ceil(nextPlayoutAt - now)).unref();
  };

  opts.moq.onAudio((frame) => {
    if (closed || remoteEnded || opts.ws.readyState !== opts.ws.OPEN) return;
    if (frame.sampleRate !== opts.codec.sampleRate) {
      rateMismatches++;
      return;
    }
    const { pcm16 } = frame;
    const maxSamples = opts.codec.sampleRate * 0.8;
    for (let offset = 0; offset < pcm16.length; offset += opts.codec.frameSamples) {
      const pcm = pcm16.subarray(offset, offset + opts.codec.frameSamples);
      queued.push(pcm);
      queuedSamples += pcm.length;
      while (queuedSamples > maxSamples) {
        const dropped = queued.shift()!.length;
        queuedSamples -= dropped;
        playoutDroppedSamples += dropped;
      }
    }
    if (queued.length && !playback) {
      nextPlayoutAt = performance.now() + 140;
      playback = setTimeout(play, 140).unref();
    }
  });
  opts.moq.onEnded((reason) => {
    if (closed || opts.ws.readyState !== opts.ws.OPEN) return;
    if (reason === "remote_track_closed" || reason === "assistant_hangup" || reason === "remote_end") {
      remoteEnded = true;
      if (!playback) close();
    } else {
      opts.ws.send(clearOut(), () => close());
    }
  });

  opts.ws.on("message", (data, isBinary) => {
    if (closed || isBinary) return;
    const f = parseMediaFrame(data.toString());
    if (f.event === "start") {
      try { opts.onStart?.(); } catch { close(); }
    } else if (f.event === "media") {
      if (f.track && f.track !== "inbound" && f.track !== "inbound_track") return;
      try {
        const frame = { pcm16: opts.codec.decode(f.payload), sampleRate: opts.codec.sampleRate, timestampMs: Date.now() };
        if (f.chunk !== undefined && Number.isSafeInteger(f.chunk) && f.chunk > 0) inbound.push(f.chunk, frame);
        else void opts.moq.sendAudio(frame).catch(close);
      } catch {
        close();
      }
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
