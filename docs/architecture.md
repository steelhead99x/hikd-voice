# hikd-voice architecture (final demo and product)

Preferred design: the assistant runs **with no inbound or tunnel access to the home GPU**. Cloudflare is **DNS and routing only** — no Cloudflare Tunnels, Workers, Durable Objects, or Cloudflare MoQ in the voice media path. Tunneling into Alienware or gaming-001 is a documented fallback only.

## Components

| Component | Where it runs | Role |
|---|---|---|
| PSTN / four production lines | Telnyx | +1 628 Ranch Desk, +1 213 Job Assistant, +1 661 Meeting Watch, +1 747 Night Operator. hikd Local Voice Call Control app `3104307874113783214` (pointed at `https://voice.hikd.ai/telnyx/webhook` on 29 November 2026). |
| Thin public edge (recommended) | Cloudflare Container at `vps.hikd.ai` (or a plain VPS) | Telnyx webhooks + media ↔ publish/subscribe on moq.pro. Implemented as the existing Node `cli-edge` in a Container, **not** a Worker rewrite of the media path, **not** cloudflared into the GPU. Do not change `voice.hikd.ai` or Telnyx routing until cutover is approved. |
| moq.pro relay | `cdn.moq.pro` (anon path `/anon`, optional `?jwt=`) | Public MoQ CDN. Inbound to the CDN is free; outbound egress is $0.04/GB. This is not SIP/PSTN ingest. |
| hikd-voice | Home GPU (gaming-001 today; Alienware's voice units are disabled) or a cloud GPU | Shared assistant core + per-line persona. Local Parakeet, LLM, Kokoro. **Outbound-only** MoQ to `cdn.moq.pro`. |
| Booking / SMS / UC | `uc.hikd.ai` | Calendar slots/book (`/webhooks/telnyx/assistant/{slots,book}`) and SMS/UC inbox. **Today this hostname is the `hikd-uc` Cloudflare Worker.** It is not on the live audio path, but booking from a call still uses it. |
| DNS | Cloudflare zone `hikd.ai` | A/AAAA or CNAME only. Orange-cloud proxy is acceptable as a reverse proxy; it must not front a Tunnel or a Worker for `voice.hikd.ai`. |
| Rollback | Telnyx-hosted KD's Assistant / TeXML | Assistant `assistant-3e340e0a-…`, version `20261123T192401269286`. See [cutover.md](cutover.md). |

### Current production (fallback) — flag

Checked 25 December 2026. `voice.hikd.ai` reaches **gaming-001**, not Alienware, through the Cloudflare Tunnel `gaming-001-hikd-voice` (`46eadff8-c357-4649-b5ca-5eff5c457d78`, set up 6 December 2026). Its ingress is `voice.hikd.ai` → `http://127.0.0.1:39610`, where the `hikd-voice-failover` unit listens. `GET /healthz` returns `ok`, and the request shows up in the tunnel's counters on gaming-001. So **Cloudflare Tunnel is still in this path**.

The older tunnel `alienware-gpu-worker` (`111e193f-2f45-4d41-b74b-904043bd7d3c`) is still up and still lists `voice.hikd.ai`, but the voice units on Alienware are disabled and nothing listens on port 39610 there. Do not count on Alienware as a voice backup until those units run again.

The edge at `vps.hikd.ai` is live as well. Its `/readyz` lists the Mastra and Pipecat workers, both on gaming-001. The failover log shows no Telnyx webhooks since 6 December. Which hostname the Telnyx app posts to was not checked on 25 December, so check it before changing either path.

A historical `ptsn-voice` Worker must not be reused for the Telnyx↔MoQ bridge. Do not use `developers.cloudflare.com/moq`.

## Recommended call flow (no tunnel into the tower)

```
PSTN caller
  → Telnyx Call Control / media
    → thin public edge (vps.hikd.ai Container, or a plain VPS)
      → publish hikd-voice/session/<callId>/request   ─┐
      ← subscribe hikd-voice/session/<callId>/response ←┤  cdn.moq.pro
                                                       │
Home GPU (outbound only) ──────────────────────────────┘
  subscribe request → STT → LLM → tools (calendar at uc.hikd.ai) → TTS
  publish response
```

Starlink CGNAT is why the GPU cannot take inbound without a tunnel or this public-edge bridge.

## Fallback call flow

```
PSTN caller → Telnyx → https://voice.hikd.ai (Cloudflare proxy + cloudflared tunnel)
  → 127.0.0.1:39610 hikd-voice-failover on gaming-001
```

## Latency

Times below that say **measured** were taken on 29 November 2026 unless noted. Live call times are America/Los_Angeles. Box probes include a local DNS intercept to `198.18.0.1` and are not Alienware or caller RTT.

| Path | Latency | Label |
|---|---|---|
| Live hikd-voice behind the CF tunnel (warm) | TTFA 628: 0.80 s; 213: 1.03 s; 661: 1.01 s (7:10–7:11 PM PT) | **measured** (Kyle's live calls) |
| Live hikd-voice, first 747 call | TTFA 10.27 s at 7:05:45 PM PT, 9 s after the Call Control app was created at 7:05:36 PM PT | **measured**; cold start, see diagnosis below |
| Telnyx-hosted KD's Assistant | median 772 ms, p95 1,734 ms, n=22 | **measured** vendor (28 Nov) |
| Admission + in-process loopback (mocked speech/LLM) | admit median 0.001 ms; loopback send median <0.001 ms | **measured** on the box |
| HTTP TTFB `voice.hikd.ai/healthz` | warm median 347 ms (5 samples, first 533 ms) | **measured** from the box |
| HTTP TTFB `cdn.moq.pro/anon` | warm median 55 ms (one 259 ms outlier) | **measured** from the box |
| HTTP TTFB `api.telnyx.com` | median 69 ms (401 as expected) | **measured** from the box |
| Outbound MoQ ping-pong to `cdn.moq.pro/anon` | WebSocket `moq-lite-06`, no JWT. Connect warm 88–118 ms (first subscribe connect 529 ms). First-byte median 266 ms. Echo RTT median 361 ms (419 / 358 / 361 ms). | **measured** from the box, 3/3 rounds |
| **Recommended** no-tunnel (home GPU outbound + VPS edge, models warm) | Warm TTFA about **0.85–1.30 s** | **estimate**: same pipeline as the 0.80–1.03 s warm calls, plus VPS and MoQ hops (box MoQ RTT 361 ms is a ceiling-ish path delay, not additive on top of today's tunnel in a simple way — today's tunnel healthz is already ~347 ms from the box) |
| Hosted moq.pro Voice AI + Pipecat (no home GPU) | about **0.7–1.5 s** warm | **estimate** |
| Cloud GPU running hikd-voice, public IP | similar to home warm if models are preloaded | **estimate** |
| Fallback (keep CF tunnel) | same as the live 0.80–1.03 s warm / 10.27 s cold figures | **measured** |

### 747 10.27 s diagnosis

**Strong: cold start.** 747 was the first inbound hikd Local Voice leg on 29 November, 7:05:45 PM PT, nine seconds after the Call Control app was created at 7:05:36 PM PT. The next measured calls (661, 213, 628 between 7:10:17 and 7:11:10 PM PT) were 1.01 s, 1.03 s, and 0.80 s. A second 747 call at 7:09:33 PM PT has no reported TTFA. Warm emulator first-audio for Night Operator was 2,683 ms in `docs/benchmarks/four-role-verification-2026-11-29.md`, not 10 s. Preload models for the demo.

## Cost per 1,000 connected minutes

All usage costs are **estimates** of list prices plus stated assumptions, not an invoice. Telnyx (and typically others) round each call up to the next 60 seconds, so many short calls cost more than 1,000 billed minutes.

| Path | Per 1,000 connected minutes | Notes |
|---|---:|---|
| **Recommended:** home GPU outbound to moq.pro + thin VPS edge + local models | **~$6–$8** | Telnyx inbound **$2.00** at the **measured** $0.002/min rate on the 29 Nov hikd Local Voice CDRs; plus Telnyx media streaming **$3.50** at the published $0.0035/min list price (**assumption**: the edge uses bidirectional streaming); plus Voice API $0.002/min (**$2.00**) only if that fee applies on Call Control (include → ~$8; exclude → ~$6); moq.pro CDN egress ~$0.04 at $0.04/GB and ~1 GB/1,000 min of bidirectional PCMU (**estimate**). Local models $0 API. VPS $5–12/mo and electricity / Starlink are not folded in. **Does not** include the $0.01/min moq.pro Voice AI fee, because hikd-voice is self-hosted. |
| Hosted moq.pro Voice AI + Telnyx + local models | **~$19** | $10 Voice AI ($0.01/min from the moq-pro-plugin skill; no public `/pricing` page) + Telnyx SIP/API/streaming ~$8.70. Same caveat on rounding. |
| Hosted moq.pro Voice AI + hosted STT/LLM/TTS | **~$20–$60+** | Previous mix plus vendor speech/LLM rates; can exceed the Telnyx bundled engine. |
| Cloud GPU running hikd-voice + public IP | **~$16–$25** at decent utilization | GPU list ~$0.40–$0.80/hr × 16.7 hours = ~$10, plus Telnyx ~$6–$8. A 24/7 idle GPU is much more expensive per 1,000 min and is not this figure. |
| Telnyx-hosted KD's Assistant (rollback) | **~$60** | Telnyx worked example ~$0.06/min (engine $0.05 + inbound SIP + typical GPU LLM example). Short-call rounding on a prior 628 snapshot was about 2.17×, which would be about $130 + LLM. GLM-5.3-Flash token rate was not on the pricing excerpt; do not treat $0.006/min as that model's rate. |
| **Fallback:** CF tunnel into the tower + local models | **~$6–$8** | Same Telnyx lines as the recommended path, no moq.pro egress and no VPS. Tunnel itself is not a usage fee. This path violates the no-tunnel product constraint. |

US local numbers remain about $1.00/mo each (fixed).

## Failover and rollback

- Number-level rollback: 628 and 213 → TeXML app `3086342158471398618`; 747 → hi-kd UC Voice `3098966235166016785`; 661 previous connection is unknown — do not guess. Details in [cutover.md](cutover.md).
- Leave KD's Assistant in place; do not delete it.
- If the VPS edge or moq.pro is down, the fallback is the existing `gaming-001-hikd-voice` tunnel, then Telnyx-hosted KD's Assistant.
- 661 still has `inbound_call_screening: reject_calls` and SMS still pointed at uc.hardknox.org — confirm before relying on that line.

## Related

- [architecture-slide.md](architecture-slide.md) — one-slide version of the same facts
- [runbook-moq-outbound.md](runbook-moq-outbound.md)
- [benchmarks/moq-and-live-calls-2026-11-29.md](benchmarks/moq-and-live-calls-2026-11-29.md)
- [cutover.md](cutover.md)

## Two assistants and gaming-001 (29 November 2026)

Primary GPU: **gaming-001**, always on, outbound MoQ only, models kept hot. Backup: **Alienware**, same outbound pattern (its voice units were disabled when checked on 25 December 2026). The edge fails over if gaming-001 heartbeats are stale or not warm, and rejects the call cleanly if neither GPU is ready.

| Number | Persona | Assistant |
|---|---|---|
| +1 628 | Ranch Desk | B, Mastra (hikd-voice) |
| +1 213 | Job Assistant | B, Mastra |
| +1 661 | Meeting Watch | A, Pipecat |
| +1 747 | Night Operator | A, Pipecat |

Override with `NUMBER_FRAMEWORKS`. Both use the shared core, including name-first screening and the env-only caller-name blacklist.

### E2EE coverage (see [e2ee.md](e2ee.md))

- E2EE (rind): edge↔moq.pro↔GPU, and browser↔GPU when the client can run rind.
- TLS only: Telnyx↔edge, booking HTTPS.
- Plaintext (unavoidable): PSTN at Telnyx, and audio inside the edge and GPU so they can transcode / transcribe.

### Keep-warm

Preload STT, LLM and TTS at process start, then ping every `KEEP_WARM_MS` (default 30s) so the first call is not a 10.27s cold start like 747 on 29 Nov.

The VPS edge now answers Telnyx media sockets and bridges PCM onto rind-encrypted MoQ session tracks. The GPU publishes encrypted health heartbeats and accepts encrypted offers. Production should use `https://cdn.moq.pro/hikd` plus a token from `MOQ_RELAY_JWT_FILE` (preferred) or `MOQ_RELAY_JWT` (aliases `MOQ_TOKEN`, `MOQ_JWT`), not `/anon`.
