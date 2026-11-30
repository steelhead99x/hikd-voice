import type { HttpSink } from "./notes.ts";

export type FeederAction =
  | { action: "feed_once"; target: string }
  | { action: "feed_every"; target: string; intervalMinutes: number }
  | { action: "feed_cancel"; target: string }
  | { action: "watch_yard" };

/** Post a bounded request to the operator-configured feeder. */
export async function requestFeeder(sink: HttpSink, action: FeederAction, signal?: AbortSignal): Promise<boolean> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sink.authHeader && sink.authValue) headers[sink.authHeader] = sink.authValue;
  try {
    const timeout = AbortSignal.timeout(4000);
    const response = await (sink.fetch ?? fetch)(sink.url, {
      method: "POST", redirect: "error", headers,
      body: JSON.stringify({ version: 1, ...action }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) return false;
    const result: unknown = await response.json();
    return typeof result === "object" && result !== null && "ok" in result && result.ok === true;
  } catch {
    return false;
  }
}
