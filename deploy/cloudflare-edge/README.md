# hikd-voice edge on Cloudflare Containers

Wrangler project for the Telnyx media WebSocket ↔ rind-encrypted MoQ edge,
hosted at `vps.hikd.ai`. This is a Cloudflare Container running the existing
Node `cli-edge`, not a Worker rewrite of the media path.

Do not repoint Telnyx numbers/webhooks or change `voice.hikd.ai` until Kyle
approves cutover.

Deploy from this directory (or `/home/box/wr3/hikd-voice-edge`):

    wrangler deploy --containers-rollout=immediate

Secrets are set with `wrangler secret put` (stdin, never printed):
`MOQ_RELAY_JWT`, `E2EE_ROOT_SECRET`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`,
`STREAM_TOKEN_SECRET`, `MEMORY_HASH_SECRET`, `SIM_CALL_TOKEN`.

The live Durable Object name is `vps-20261130-telnyx` (not `vps`). The retired
`vps` instance must not be started: it previously competed on the MoQ offer
tracks, and its object record cannot be deleted via the Cloudflare API.

`wrangler secret put` deploys a new Worker version but does not restart a
running container. The stub fingerprints the immutable image reference and the
container environment. The next request recycles the container when either
changes. Concurrent requests share the same startup and readiness check.

