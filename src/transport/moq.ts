/**
 * moq.pro voice transport.
 *
 * What this implements today:
 *   - The same admission + persona selection path as Telnyx.
 *   - A control-message protocol so a MoQ bridge can offer a session
 *     (`session.offer`) and stream PCM (`audio`) or hang up (`session.end`).
 *   - An in-process loopback relay for tests.
 *
 * What is still stubbed, and must stay stubbed until a live bridge is wired:
 *   - Connecting to a hosted moq.pro / MoQ relay (no MoQ client dependency here).
 *   - Codec negotiation with Pipecat, encrypted track ciphers, and PTSN bridging.
 *   - Publishing or subscribing to real MoQ tracks. Pass a `send` hook from the
 *     bridge when that work lands; do not set MOQ_MIRROR_URL, which is a separate
 *     encrypted call-mirror feature and still rejected at service startup.
 */
import { admitCall, type AdmitPolicy } from "./admit.ts";
import type { AdmitDecision, IncomingCall, MediaFrame, TransportSession } from "./types.ts";

export type MoqControlMessage =
  | { type: "session.offer"; callId: string; from?: string; to?: string }
  | { type: "session.accepted"; callId: string; templateId: string }
  | { type: "session.rejected"; callId: string; reason: string }
  | { type: "session.end"; callId: string; reason?: string }
  | { type: "audio"; callId: string; sampleRate: number; pcm16Base64: string; timestampMs?: number };

export function incomingFromMoqOffer(offer: { callId: string; from?: string; to?: string }): IncomingCall {
  return { transport: "moq", callId: offer.callId, from: offer.from, to: offer.to };
}

export function admitMoqOffer(policy: AdmitPolicy, offer: { callId: string; from?: string; to?: string }): AdmitDecision {
  return admitCall(policy, incomingFromMoqOffer(offer));
}

export function parseMoqControl(raw: unknown): MoqControlMessage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const msg = raw as Record<string, unknown>;
  if (msg.type === "session.offer" && typeof msg.callId === "string") {
    return {
      type: "session.offer",
      callId: msg.callId,
      from: typeof msg.from === "string" ? msg.from : undefined,
      to: typeof msg.to === "string" ? msg.to : undefined,
    };
  }
  if (msg.type === "session.end" && typeof msg.callId === "string") {
    return { type: "session.end", callId: msg.callId, reason: typeof msg.reason === "string" ? msg.reason : undefined };
  }
  if (msg.type === "audio" && typeof msg.callId === "string" && typeof msg.pcm16Base64 === "string" && Number.isFinite(msg.sampleRate)) {
    return {
      type: "audio",
      callId: msg.callId,
      sampleRate: Number(msg.sampleRate),
      pcm16Base64: msg.pcm16Base64,
      timestampMs: typeof msg.timestampMs === "number" ? msg.timestampMs : undefined,
    };
  }
  return undefined;
}

export function pcmFromBase64(b64: string): Int16Array {
  const buf = Buffer.from(b64, "base64");
  return new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
}

export function pcmToBase64(pcm: Int16Array): string {
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
}

/** In-process MoQ media pair for tests and local rehearsal. Not a hosted moq.pro client. */
export function createMoqLoopbackPair(meta: IncomingCall): { assistant: TransportSession; caller: TransportSession } {
  const assistantHooks = hooks();
  const callerHooks = hooks();
  const assistant: TransportSession = {
    meta,
    sendAudio: async (frame) => callerHooks.audio(frame),
    sendHangup: async (reason) => {
      callerHooks.ended(reason);
      assistantHooks.ended(reason);
    },
    onAudio: (cb) => {
      assistantHooks.onAudio = cb;
    },
    onEnded: (cb) => {
      assistantHooks.onEnded = cb;
    },
  };
  const caller: TransportSession = {
    meta,
    sendAudio: async (frame) => assistantHooks.audio(frame),
    sendHangup: async (reason) => {
      assistantHooks.ended(reason);
      callerHooks.ended(reason);
    },
    onAudio: (cb) => {
      callerHooks.onAudio = cb;
    },
    onEnded: (cb) => {
      callerHooks.onEnded = cb;
    },
  };
  return { assistant, caller };
}

function hooks() {
  const state: {
    onAudio?: (frame: MediaFrame) => void;
    onEnded?: (reason: string) => void;
    audio: (frame: MediaFrame) => void;
    ended: (reason: string) => void;
  } = {
    audio: (frame) => state.onAudio?.(frame),
    ended: (reason) => state.onEnded?.(reason),
  };
  return state;
}

/** Hosted moq.pro track I/O. Intentionally unimplemented until a bridge client exists. */
export function createHostedMoqTransport(): never {
  throw new Error("Hosted moq.pro media is not wired. Use the loopback transport in tests, or pass a bridge send hook when the moq.pro client is ready.");
}
