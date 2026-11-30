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
