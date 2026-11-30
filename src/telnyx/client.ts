/** Minimal Telnyx Call Control v2 client: answer with a bidirectional media stream, hang up. */
import type { TelephonyEncoding } from "../config.ts";

export interface AnswerOptions {
  streamUrl: string;
  encoding: TelephonyEncoding;
  sampleRate: 8000 | 16000;
  clientState?: string;
}

export class TelnyxError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class TelnyxClient {
  constructor(
    private readonly apiKey: string,
    private readonly apiBase = "https://api.telnyx.com/v2",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async #action(callControlId: string, action: string, body: Record<string, unknown>): Promise<unknown> {
    const url = `${this.apiBase}/calls/${encodeURIComponent(callControlId)}/actions/${action}`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      // Telnyx error bodies don't carry secrets, but keep only the titles.
      let detail = "";
      try {
        const j = (await res.json()) as { errors?: { title?: string; code?: string }[] };
        detail = (j.errors ?? []).map((e) => `${e.code ?? ""} ${e.title ?? ""}`.trim()).join("; ");
      } catch {
        // ignore
      }
      throw new TelnyxError(res.status, `telnyx ${action} failed: ${res.status} ${detail}`.trim());
    }
    return res.json().catch(() => ({}));
  }

  /** Answer and start streaming in one command: inbound audio to us, our RTP back to the caller. */
  answer(callControlId: string, o: AnswerOptions): Promise<unknown> {
    return this.#action(callControlId, "answer", {
      stream_url: o.streamUrl,
      stream_track: "inbound_track",
      stream_codec: o.encoding,
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: o.encoding,
      stream_bidirectional_sampling_rate: o.sampleRate,
      ...(o.clientState ? { client_state: o.clientState } : {}),
      command_id: crypto.randomUUID(),
    });
  }

  hangup(callControlId: string): Promise<unknown> {
    return this.#action(callControlId, "hangup", { command_id: crypto.randomUUID() });
  }

  reject(callControlId: string, cause: "CALL_REJECTED" | "USER_BUSY" = "CALL_REJECTED"): Promise<unknown> {
    return this.#action(callControlId, "reject", { cause, command_id: crypto.randomUUID() });
  }
}
