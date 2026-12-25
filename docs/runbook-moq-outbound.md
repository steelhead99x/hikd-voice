# Runbook: outbound moq.pro (no tunnel into the GPU tower)

This is the path for the working final demo and the product. The home GPU (Alienware or gaming-001) makes **only outbound** connections to a public moq-relay such as `https://cdn.moq.pro/anon`. Nothing on the home network needs an inbound port, a Cloudflare Tunnel, or a Cloudflare Worker in the media path.

Cloudflare stays **DNS and routing only**. Do not point `MOQ_RELAY_URL` at a Cloudflare MoQ API or a `*.cfargotunnel.com` hostname.

Tunneling into the tower (`gaming-001-hikd-voice`) is a documented fallback only. See [architecture.md](architecture.md).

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
MOQ_RELAY_JWT_FILE=     # preferred: path to a 600-permission JWT file, outside the repo
MOQ_RELAY_JWT=          # optional inline alias; required if anon publish/subscribe is later restricted
MOQ_OFFER_SECRET=       # only if a control bridge will POST /moq/offer
```

Do not set `MOQ_MIRROR_URL`. That encrypted mirror adapter is still rejected at startup.

For production, prefer a dedicated prefix under a moq.pro account rather than a shared anon namespace. If the relay starts returning unauthorized, you need a moq.pro JWT that can publish and subscribe to `hikd-voice/**` (or a narrower prefix you choose). A payment method on the moq.pro account is required only if you attach moq.pro Voice AI ($0.01/min), which this outbound hikd-voice path does not use.

## When the relay connection drops

The edge and the GPU each reconnect by themselves, waiting 0.5 s at first and up to 10 s between attempts. Look for `relay connection down` (GPU) and `health subscription down` (edge) in the logs. GPU heartbeats use the same connection as call offers, so the edge stops choosing a GPU that cannot hear offers. Calls in progress at the time of the drop end, and the edge hangs up the phone leg.

## Recommended layout

1. **Thin public edge** (Cloudflare Container at `vps.hikd.ai`, or a small VPS with a public IP; not a Worker rewrite and not cloudflared into the GPU):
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

- `voice.hikd.ai` reaches the tunnel `gaming-001-hikd-voice`, ingress `http://127.0.0.1:39610`, served by `hikd-voice-failover` on gaming-001 (checked 25 December 2026).
- That is a Cloudflare Tunnel into the GPU tower. It works, but it is not the final demo or product design.
- Rollback of number routing itself is still the TeXML / previous Call Control apps in [cutover.md](cutover.md). Do not change live Telnyx routing from this runbook until that is approved.

## What is not wired yet

- The thin Telnyx↔moq.pro edge process (needs a public VPS; must not be a Cloudflare Worker).
- Pipecat hang catalog / codec negotiation on these tracks.
- Encrypted track ciphers and `MOQ_MIRROR_URL`.
- Automatic cutover of `voice.hikd.ai` off its tunnel. That DNS change is a live routing change and needs an explicit go-ahead.

## gaming-001 (primary) and Alienware (backup)

- gaming-001 is the always-on GPU: Oracle Linux 10, Ryzen 9 5900XT, 2× RTX 5060 Ti 16 GB, vLLM already installed. Install `deploy/hikd-voice-gpu.service` with `GPU_ID=gaming-001`, `E2EE_ROOT_SECRET`, `MOQ_RELAY_URL=https://cdn.moq.pro/anon`, calendar env, `NUMBER_TEMPLATES`, `overlays/hikd`, and optional `CALLER_NAME_BLACKLIST_FILE` on disk (not in the repo).
- The process preloads STT/LLM/TTS and pings them every `KEEP_WARM_MS`. systemd `Restart=always`.

- On gaming-001, install the user units `deploy/hikd-voice-gpu-mastra.service`, `deploy/hikd-voice-gpu-pipecat.service`, and `deploy/hikd-voice-pipecat-pipeline.service` (Restart=always). Env lives in `/home/admin/.config/hikd-voice/gpu.env` (0600). The JWT is `/home/admin/.secrets/moq-pro-hikd.jwt` and the rind root is `/home/admin/.secrets/hikd-e2ee-root` (both 0600, never in the repo). Set `MOQ_RELAY_URL=https://cdn.moq.pro/hikd`. Leave the caller blacklist unset until Kyle provides names. Do not stop the existing `ptsn-llm` llama-server on GPU1 or the Ground Control `ffmpeg` process.
- Alienware uses the same unit with `GPU_ID=alienware`. Outbound MoQ only on both. Its voice units were disabled when checked on 25 December 2026.
- The running install on gaming-001 is the git checkout `/home/kyle/code/hikd-voice`, with user units `hikd-voice-failover`, `hikd-voice-gpu-mastra`, `hikd-voice-gpu-pipecat` and `hikd-voice-native-pipecat`. `hikd-voice-watchdog.timer` restarts a GPU worker that `vps.hikd.ai/readyz` stops listing. The edge container is deployed separately.
- The VPS edge (`deploy/hikd-voice-edge.service` or `Dockerfile.edge`) needs the same `E2EE_ROOT_SECRET`, Telnyx keys, and `PUBLIC_MEDIA_URL` on the VPS. It rejects calls if neither GPU is warm.
- Do not change Telnyx routing or `voice.hikd.ai` until Kyle approves the cutover.
- Caller-name blacklist: put names in `/etc/hikd-voice/blacklist.txt` and set `CALLER_NAME_BLACKLIST_FILE`. Never commit that file.

## What Kyle still needs to provide

1. A VPS host (public IP) for the edge, and approval to install the unit / Docker image there.
2. A moq.pro JWT if anon publish is later restricted (anon worked for probes).
3. `E2EE_ROOT_SECRET` (32+ characters) to be placed in edge and GPU env only.
4. The caller-name blacklist (file or env), supplied out of band.
5. Explicit approval before pointing `voice.hikd.ai` and Telnyx webhooks at the VPS.

## moq.pro account (not /anon)

moq.pro authenticates with a JWT on the relay URL: `https://cdn.moq.pro/<project>?jwt=<token>`. Claims are path-scoped (`root`, plus `put`/`publish` and `get`/`subscribe`, often written as `put`/`get`). The dashboard/project issues a signing JWK; tokens can also be minted with `moq auth sign` or MoQ Studio `signMoqToken`.

For hikd-voice set:

```
MOQ_RELAY_URL=https://cdn.moq.pro/hikd
MOQ_RELAY_JWT_FILE=   # preferred: 600-permission JWT file, not in the repo
# MOQ_RELAY_JWT=      # or MOQ_TOKEN / MOQ_JWT if you must set the token inline
```

Mint a publish+subscribe token whose `root` is `hikd` (the moq.pro project) with `moq auth sign` (or `@moq/auth sign`, or MoQ Studio `signMoqToken`). Scope `put`/`get` (or `publish`/`subscribe`) to `**`, or narrower to `hikd-voice/**` so session tracks live under `hikd/hikd-voice/...`. The signing JWK must be the key registered on that moq.pro project; cdn.moq.pro returns 401 for a token signed by a key it does not trust, including on `/anon`. Where to get the registered key: moq.pro project settings for the `hikd` project (https://moq.pro/project/hikd/monitor/broadcasts; same account that already hosts `moq-time-for-goats` and `moqfeeder`). Do not reuse the paddock Worker `MOQ_JWT` (that one is subscribe-only for yard viewers).

If `MOQ_RELAY_URL` is unset and a token is present, hikd-voice defaults to `https://cdn.moq.pro/hikd`. Session tracks stay under `hikd-voice/...` inside that project (e.g. `hikd/hikd-voice/session/...`).
