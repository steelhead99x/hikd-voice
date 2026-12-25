/** Telnyx Call Control webhook events and media-stream frames (only the fields we use). */

export interface CallEvent {
  eventType: string;
  id?: string;
  callControlId: string;
  callSessionId?: string;
  direction?: string;
  from?: string;
  to?: string;
  state?: string;
  hangupCause?: string;
  failureReason?: string;
}

export function parseWebhook(body: unknown): CallEvent | undefined {
  if (!body || typeof body !== "object") return undefined;
  const data = (body as { data?: Record<string, unknown> }).data;
  if (!data || typeof data.event_type !== "string") return undefined;
  const p = (data.payload ?? {}) as Record<string, unknown>;
  if (typeof p.call_control_id !== "string" || !p.call_control_id) return undefined;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    eventType: data.event_type,
    id: str(data.id),
    callControlId: p.call_control_id,
    callSessionId: str(p.call_session_id),
    direction: str(p.direction),
    from: str(p.from),
    to: str(p.to),
    state: str(p.state),
    hangupCause: str(p.hangup_cause),
    failureReason: str(p.failure_reason),
  };
}

export type MediaFrame =
  | { event: "connected" }
  | { event: "start"; streamId?: string; callControlId?: string; encoding?: string; sampleRate?: number }
  | { event: "media"; track?: string; chunk?: number; payload: string }
  | { event: "stop" }
  | { event: "dtmf"; digit: string }
  | { event: "mark"; name: string }
  | { event: "error"; code?: number; title?: string }
  | { event: "unknown"; raw: string };

const MAX_FRAME_BYTES = 256 * 1024;

export function parseMediaFrame(text: string): MediaFrame {
  if (text.length > MAX_FRAME_BYTES) return { event: "error", title: "frame too large" };
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(text);
  } catch {
    return { event: "error", title: "malformed frame" };
  }
  if (!m || typeof m !== "object") return { event: "error", title: "malformed frame" };
  const sub = (k: string) => (m[k] && typeof m[k] === "object" ? (m[k] as Record<string, unknown>) : {});
  switch (m.event) {
    case "connected":
      return { event: "connected" };
    case "start": {
      const s = sub("start");
      const fmt = (s.media_format ?? {}) as Record<string, unknown>;
      return {
        event: "start",
        streamId: typeof m.stream_id === "string" ? m.stream_id : undefined,
        callControlId: typeof s.call_control_id === "string" ? s.call_control_id : undefined,
        encoding: typeof fmt.encoding === "string" ? fmt.encoding : undefined,
        sampleRate: typeof fmt.sample_rate === "number" ? fmt.sample_rate : undefined,
      };
    }
    case "media": {
      const md = sub("media");
      if (typeof md.payload !== "string") return { event: "error", title: "media without payload" };
      return { event: "media", track: typeof md.track === "string" ? md.track : undefined, chunk: Number(md.chunk) || undefined, payload: md.payload };
    }
    case "stop":
      return { event: "stop" };
    case "dtmf":
      return { event: "dtmf", digit: String(sub("dtmf").digit ?? "") };
    case "mark":
      return { event: "mark", name: String(sub("mark").name ?? "") };
    case "error": {
      const p = sub("payload");
      return { event: "error", code: Number(p.code) || undefined, title: typeof p.title === "string" ? p.title : undefined };
    }
    default:
      return { event: "unknown", raw: String(m.event) };
  }
}

export const mediaOut = (payloadB64: string) => JSON.stringify({ event: "media", media: { payload: payloadB64 } });
export const clearOut = () => JSON.stringify({ event: "clear" });
export const markOut = (name: string) => JSON.stringify({ event: "mark", mark: { name } });
