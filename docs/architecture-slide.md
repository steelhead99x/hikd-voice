# Architecture slide — hikd-voice final demo and product

**One-slide brief.** Cloudflare is DNS/routing only. The home GPU is outbound-only. Tunnel-into-tower is fallback only.

## Recommended (no tunnel into the GPU; gaming-001 primary, Alienware backup)

```
Caller ──► Telnyx (628 / 213 / 661 / 747)
              │  webhook + media
              ▼
        Thin public VPS edge
        (not a CF Worker, not cloudflared)
              │  MoQ pub/sub
              ▼
        cdn.moq.pro
              ▲
              │  outbound WebSocket / WebTransport only
        Home GPU: hikd-voice
        Parakeet + LLM + Kokoro
              │
              └── booking HTTPS → uc.hikd.ai calendar
```

**Fallback:** `voice.hikd.ai` → Cloudflare Tunnel `gaming-001-hikd-voice` → `127.0.0.1:39610` on gaming-001 (checked 25 December 2026; it was Alienware before 6 December). It is inbound tunneling into the GPU host and is not the product design.

**Flag:** `uc.hikd.ai` is still the `hikd-uc` Worker (SMS/calendar, not live audio). Do not use Cloudflare MoQ or reuse a `ptsn-voice` Worker for the bridge.

## Latency

| Path | Time to first audio / path delay | Label |
|---|---|---|
| Recommended: GPU outbound + VPS + moq.pro, models warm | **0.85–1.30 s** | **estimate** (warm live baseline 0.80–1.03 s + edge/MoQ hops) |
| Fallback: CF tunnel, then into Alienware, warm | **0.80 / 1.01 / 1.03 s** (628 / 661 / 213) | **measured** 29 Nov 2026, 7:10–7:11 PM PT (America/Los_Angeles) |
| Fallback: same path, first 747 call | **10.27 s** | **measured** 7:05:45 PM PT; cold start 9 s after the app was created |
| Telnyx-hosted KD's Assistant (rollback) | median **772 ms**, p95 **1,734 ms** | **measured** vendor, 28 Nov, n=22 |
| Hosted moq.pro Voice AI / Pipecat | **0.7–1.5 s** warm | **estimate** |
| Cloud GPU hikd-voice | similar to home warm if preloaded | **estimate** |
| moq.pro outbound probe (box → cdn.moq.pro, no call) | first-byte **266 ms**, echo RTT **361 ms** | **measured** 29 Nov, 3/3 rounds, WebSocket, no JWT |

## Cost per 1,000 connected minutes (estimates, list prices; Telnyx rounds each call up to 60 s)

| Path | / 1,000 min |
|---|---:|
| Recommended: home GPU outbound + VPS + local models | **~$6–$8** |
| Fallback: CF tunnel + local models | **~$6–$8** |
| Hosted moq.pro Voice AI + Telnyx + local models | **~$19** |
| Cloud GPU hikd-voice (utilized) | **~$16–$25** |
| Telnyx-hosted KD's Assistant | **~$60** (short-call rounding can be much higher) |

Sources and assumptions: [architecture.md](architecture.md). Telnyx inbound $0.002/min is from 29 Nov hikd Local Voice CDRs (**measured**). moq.pro Voice AI $0.01/min is from the moq-pro-plugin skill, not a public pricing page.


## E2EE coverage (rind)

| Leg | Protection |
|---|---|
| PSTN ↔ Telnyx | Not E2EE (Telnyx decrypts SRTP). Plaintext at the carrier. |
| Telnyx ↔ VPS edge | TLS. Plaintext at the edge (trusted). |
| Edge ↔ moq.pro ↔ gaming-001 / Alienware | **rind E2EE**. Relay sees only ciphertext. |
| Browser ↔ GPU | **rind E2EE** when the client can run rind. |
| Inside the assistant | Plaintext (must transcribe, book, speak). |

## Two assistants (shared core)

628 + 213 → Mastra. 661 + 747 → Pipecat. Name first, then Kyle/KD only if asked. Env-only name blacklist. No default transfer.

gaming-001 stays full time with models kept hot; the edge fails over to Alienware or rejects cleanly.

Measured rind E2EE overhead on cdn.moq.pro/anon (box, 8:10 PM PT 29 Nov 2026): **+17 ms** median RTT (358 → 375 ms). Relay saw only ciphertext.
