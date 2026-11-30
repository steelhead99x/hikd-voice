# Runbook: outbound moq.pro (no tunnel into the GPU tower)

This is the path for the working final demo and the product. The home GPU (Alienware or gaming-001) makes **only outbound** connections to a public moq-relay such as `https://cdn.moq.pro/anon`. Nothing on the home network needs an inbound port, a Cloudflare Tunnel, or a Cloudflare Worker in the media path.

Cloudflare stays **DNS and routing only**. Do not point `MOQ_RELAY_URL` at a Cloudflare MoQ API or a `*.cfargotunnel.com` hostname.

Tunneling into the tower (`alienware-gpu-worker`, `gaming-001-voice`) is a documented fallback only. See [architecture.md](architecture.md).

## What already works

A synthetic ping-pong from the agent box to `https://cdn.moq.pro/anon` succeeded on 29 November 2026 without a JWT:

- Wire: WebSocket, `moq-lite-06`
- Three rounds, all successful
- Median connect (warm): about 88–118 ms
- Median announce-to-first-byte: 266 ms
- Median echo RTT: 361 ms

Those figures are **measured** from the box (DNS was intercepted to `198.18.0.1`, so they include a local proxy hop). They are not Alienware RTT and not a caller's time-to-first-audio.

```bash
npm run bench:moq-relay        # 3 rounds, synthetic frames only
MOQ_RELAY_URL=https://cdn.moq.pro/anon npm run bench:moq-relay
```

`POST /moq/offer` remains the control-plane hook for a non-MoQ bridge. Admission is the same as Telnyx.

## Environment

On the GPU process (hikd-voice):

```
MOQ_RELAY_URL=https://cdn.moq.pro/anon
MOQ_RELAY_JWT=          # optional; required if anon publish/subscribe is later restricted
MOQ_OFFER_SECRET=       # only if a control bridge will POST /moq/offer
```

Do not set `MOQ_MIRROR_URL`. That encrypted mirror adapter is still rejected at startup.

For production, prefer a dedicated prefix under a moq.pro account rather than a shared anon namespace. If the relay starts returning unauthorized, you need a moq.pro JWT that can publish and subscribe to `hikd-voice/**` (or a narrower prefix you choose). A payment method on the moq.pro account is required only if you attach moq.pro Voice AI ($0.01/min), which this outbound hikd-voice path does not use.

## Recommended layout

1. **Thin public edge** (small VPS with a public IP, not a Cloudflare Worker and not cloudflared):
   - Receives Telnyx Call Control webhooks and media.
   - Publishes caller audio to `hikd-voice/session/<callId>/request`.
   - Subscribes to `hikd-voice/session/<callId>/response` and streams TTS back to Telnyx.
2. **DNS**: `voice.hikd.ai` is a normal A/AAAA (or CNAME to the VPS). Cloudflare may proxy the hostname, but it must not terminate into a Tunnel or a Worker for this role.
3. **Home GPU**: hikd-voice dials `cdn.moq.pro` outbound, subscribes to request tracks, runs Parakeet / the local LLM / Kokoro, publishes response tracks. Keep models warm so the first call is not a cold load.
4. **Booking / SMS / UC**: unchanged HTTPS to `uc.hikd.ai` (today the `hikd-uc` Worker). That is not the live audio path; see the architecture note if you later want UC off Workers too.

## What you do on Alienware

- Deploy this branch (after the shared-core PR) and set the env above plus calendar, `NUMBER_TEMPLATES`, and `overlays/hikd`.
- Start hikd-voice so it holds an outbound session to the relay (or connects per call). No `cloudflared` is required for this path.
- Preload STT, LLM, and TTS. The 29 November 747 test was 10.27 s on the first call, nine seconds after the Call Control app was created; later warm calls on the other lines were 0.80–1.03 s.
- Leave Starlink as-is. Outbound MoQ is how we work around CGNAT without punching inbound.

## Fallback (tunnel into the tower)

Only if the edge VM is not ready:

- Today's live path: `voice.hikd.ai` is a proxied CNAME to `alienware-gpu-worker`, ingress `http://127.0.0.1:39610`.
- That is a Cloudflare Tunnel into the GPU tower. It works, and it is the current production ingress, but it is not the final demo or product design.
- Rollback of number routing itself is still the TeXML / previous Call Control apps in [cutover.md](cutover.md). Do not change live Telnyx routing from this runbook until that is approved.

## What is not wired yet

- The thin Telnyx↔moq.pro edge process (needs a public VPS; must not be a Cloudflare Worker).
- Pipecat hang catalog / codec negotiation on these tracks.
- Encrypted track ciphers and `MOQ_MIRROR_URL`.
- Automatic cutover of `voice.hikd.ai` off `alienware-gpu-worker`. That DNS change is a live routing change and needs an explicit go-ahead.
