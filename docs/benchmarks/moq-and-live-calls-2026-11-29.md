# Benchmarks — 29 November 2026 (America/Los_Angeles)

Collected Sunday evening Pacific Time from Telnyx detail records (read-only), Kyle's reported live time-to-first-audio, HTTP probes and an outbound moq.pro ping-pong from the agent box, and an in-process admission microbench. No new phone calls or SMS were placed, and no calendar events were written. Pre-signed recording URLs that appeared in a Telnyx API response are not stored here.

DNS on the box resolved public hosts to `198.18.0.1` (local intercept). Box probes therefore include a proxy hop and are **not** Alienware RTT or a caller's time-to-first-audio.

## Live hikd Local Voice calls (measured)

Five inbound legs on the hikd Local Voice Call Control app, 7:05:45–7:11:10 PM PT. Inter-line tests among the four production numbers. Recordings in the API for this lookback were from the earlier KD's Assistant era, not these tests.

| Time (PT) | Destination role | Duration | Reported TTFA | Notes |
|---|---|---:|---:|---|
| 7:05:45 PM | Night Operator (747) | 30 s | **10.27 s** | First call; Call Control app created at 7:05:36 PM PT (9 s earlier) |
| 7:09:33 PM | Night Operator (747) | 32 s | not reported | Second 747 call |
| 7:10:17 PM | Meeting Watch (661) | 15 s | **1.01 s** | Warm |
| 7:10:50 PM | Job Assistant (213) | 17 s | **1.03 s** | Warm |
| 7:11:10 PM | Ranch Desk (628) | 12 s | **0.80 s** | Warm |

Billed rate on these legs was **$0.002 / min** (60-second rounding).

**747 10.27 s diagnosis (strong): cold start.** Later warm calls were 0.80–1.03 s. The warm Night Operator emulator first-audio in [four-role-verification-2026-11-29.md](four-role-verification-2026-11-29.md) was 2,683 ms, not 10 s. Preload models for the demo.

## Vendor baseline (measured 28 Nov)

KD's Assistant `end_user_perceived_latency_ms`, n=22: median **772 ms**, p95 **1,734 ms**, mean 949 ms. See `/workspace/voice-bench/benchmarks.md`.

## Box probes (measured, 7:43 PM PT)

Five HTTP/2 samples each. Start-transfer (TTFB):

| Host | Samples (ms) | Median (all / warm) | HTTP |
|---|---|---:|---|
| `https://voice.hikd.ai/healthz` | 533, 392, 325, 321, 369 | 369 / **347** (drop first) | 200 `ok` |
| `https://cdn.moq.pro/anon` | 53, 60, 259, 57, 47 | 57 / **55** (drop 259) | 404 moq-relay HTML ("you're not a MoQ client") — expected for plain HTTP |
| `https://moq.pro/` | 94, 226, 66, 69, 41 | **69** | 200 |
| `https://api.telnyx.com/v2/balance` | 74, 73, 67, 69, 51 | **69** | 401 (no credentials sent) |

`dig @1.1.1.1` from the box returned no addresses (UDP DNS likely blocked); these times used the intercept resolver.

## Outbound moq.pro relay (measured)

`npm run bench:moq-relay` — two outbound WebSocket sessions, synthetic ping/pong only, no JWT, `https://cdn.moq.pro/anon`, protocol `moq-lite-06`.

| Round | Connect subscriber (ms) | Connect publisher (ms) | First-byte (ms) | Echo RTT (ms) |
|---:|---:|---:|---:|---:|
| 1 | 529 | 92 | 323 | 419 |
| 2 | 88 | 157 | 259 | 358 |
| 3 | 81 | 118 | 266 | 361 |
| **median** | **88** | **118** | **266** | **361** |

3 of 3 rounds succeeded. Anon publish/subscribe worked without credentials for this probe prefix (`hikd-voice/probe/<uuid>/{down,up}`).

## Admission and loopback (measured, mocked speech/LLM)

`npm run bench:admission` on the box, no models, no network:

- 5,000 Telnyx+moq admit pairs: median **0.001 ms**, p95 **0.003 ms**
- 2,000 in-process loopback 10 ms PCM frames: send median **<0.001 ms**, p95 **0.001 ms**

Transport admission is not a meaningful share of the 800 ms TTFA budget. End-to-end time is models + media path.

## Architecture and cost

Recommended no-tunnel vs fallback, latency, and cost per 1,000 minutes: [architecture.md](../architecture.md) and [architecture-slide.md](../architecture-slide.md).
