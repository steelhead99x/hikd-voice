/**
 * Transport-agnostic call adapter. The assistant core, tools, and personas
 * never talk to Telnyx or MoQ directly; they receive an admitted session.
 */

export type TransportName = "telnyx" | "moq";

export interface IncomingCall {
  transport: TransportName;
  callId: string;
  from?: string;
  to?: string;
}

export type AdmitDecision =
  | { ok: true; call: IncomingCall; templateId: string }
  | { ok: false; reason: "not_allowed" | "busy" | "rate_limited" | "unknown_destination" };

export interface MediaFrame {
  pcm16: Int16Array;
  sampleRate: number;
  timestampMs: number;
}

export interface TransportSession {
  readonly meta: IncomingCall;
  sendAudio(frame: MediaFrame): Promise<void>;
  sendHangup(reason: string): Promise<void>;
  onAudio(cb: (frame: MediaFrame) => void): void;
  onEnded(cb: (reason: string) => void): void;
}

export interface VoiceTransport {
  readonly name: TransportName;
  admit(call: IncomingCall): AdmitDecision | Promise<AdmitDecision>;
}
