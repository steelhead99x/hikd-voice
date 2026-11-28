# Security

## Reporting
Please report vulnerabilities privately through GitHub's "Report a vulnerability" (Security tab).
Don't open public issues for security problems.

## What the service enforces

| Layer | How |
|---|---|
| Webhook authenticity | Ed25519 signature over `timestamp|raw body` with the Telnyx public key; requests outside a ±300 s window are refused; duplicate event ids are dropped. |
| Media socket | `stream_url` carries a per-call HMAC-SHA256 token bound to `call_control_id`, 30 s TTL. A token opens one socket at a time; reconnects for the same live call are allowed, never after hangup. `STREAM_TOKEN_STRICT_SINGLE_USE=true` forbids reconnects. |
| Which calls | `ALLOWED_NUMBERS` DID allowlist; others are rejected without answering. |
| Abuse | Token-bucket rate limit per caller number, global concurrent-call cap, max call duration with a polite close. |
| Model endpoints | HTTPS only (http allowed only for loopback, opt-in); optional Cloudflare Access service-token headers. Timeouts and response-size caps on every request. |
| Tools | Fixed set of tools, allowlisted globally (`ALLOWED_TOOLS`) and per template. Tools are bound to the call: the caller's number comes from the signed webhook, never from the model. No tool runs commands, opens caller-supplied URLs or reads files. Bookings must be for a time the calendar returned this call, need `confirmedWithCaller: true`, and are capped per call. |
| Prompt injection | The system prompt treats caller speech as conversation, refuses to reveal configuration, and caller context is marked private. Scripted evals (`npm run eval`) check this. Model guardrails are probabilistic; the hard limits above are what actually bound damage. |
| Logs | Phone numbers, keys, bearer tokens and transcripts are redacted unless `LOG_TRANSCRIPTS=true`. |
| Memory | Keyed by HMAC(secret, caller number); raw numbers are not used as keys. Retention pruning: `hikd-voice prune <days>`. |
| Secrets | Only from environment / secret stores. `.env` is git-ignored. |
| Supply chain | CI runs `npm audit --audit-level=high` and `cargo audit`. |

## Trust boundaries

1. **Phone network ⇄ this service.** The PSTN leg is not end-to-end encrypted. Telnyx delivers
   decrypted audio to this service, which must see plaintext to transcribe it. This service is a
   trusted endpoint holding call audio, transcripts and memory.
2. **This service ⇄ model servers.** TLS (and Access tokens if configured). The model servers see
   audio and text. Run them on hardware you control for a fully local deployment.
3. **MoQ relays.** Any MoQ publishing must be end-to-end encrypted so the relay sees only
   ciphertext. Publishing fails closed when no E2EE provider is registered. See docs/e2ee.md.
