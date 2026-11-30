# Production line bindings

Use these with the `overlays/hikd` template overlay. They are not applied automatically. Put them in the Alienware / `voice.hikd.ai` environment.

```
TEMPLATE_DIRS=./overlays/hikd
NUMBER_TEMPLATES=+16285611999=ranch-desk,+12138741086=job-assistant,+16615420572=meeting-watch,+17472917012=night-operator
ALLOWED_NUMBERS=+16285611999,+12138741086,+16615420572,+17472917012
CALENDAR_SLOTS_URL=https://uc.hikd.ai/webhooks/telnyx/assistant/slots
CALENDAR_BOOK_URL=https://uc.hikd.ai/webhooks/telnyx/assistant/book
```

Set `CALENDAR_AUTH_HEADER` and `CALENDAR_AUTH_VALUE` for the deployment's calendar provider. The current live service uses a booking-only bridge to the same UC calendar. For the versioned UC API, use the calendar JWT settings after registering the service's public key. For Ranch Desk feeder control, configure an operator-owned feeder receiver, permitted callers and exact feeder targets before enabling actuator tools.

### Confirmed callback delivery

The live lines share a text-only callback webhook. It sends the caller's stated name, confirmed callback number and message to the configured owner address. No audio or call transcript is attached. The assistant reads back the callback details and submits once after a separate caller confirmation. An urgent note has an urgent subject. If delivery is uncertain, the service logs the operation ID and asks the caller to wait for verification.

For a self-hosted deployment, point `NOTES_WEBHOOK_URL` at a callback receiver. The reference Cloudflare Worker in `deploy/callback-mailer/worker.js` serves `POST /send` with a dedicated bearer token. Generate 32 random bytes encoded as base64url on the voice host and set `NOTES_AUTH_HEADER=Authorization` and `NOTES_AUTH_VALUE=Bearer <token>`. Pass only its SHA-256 hex digest as the Worker's `AUTH_SHA256` secret. Configure `SENDER`, `RECIPIENT`, and the `CALLBACK_EMAIL` binding restricted to that recipient. Provider acceptance produces HTTP 202. Check the operation ID before attempting an uncertain send again.

| Number | Persona | Template id | Extra role tools |
| --- | --- | --- | --- |
| +1 628-561-1999 | Ranch Desk | `moq-pro` (`ranch-desk` alias) | feeder / yard |
| +1 213-874-1086 | Job Assistant | `job-assistant` | caller lookup, profile, area code |
| +1 661-542-0572 | Meeting Watch | `meeting-watch` | meeting-support intake |
| +1 747-291-7012 | Night Operator | `night-operator` | urgent callback notes |

SMS is separate from this voice app. As of the 29 November 2026 audit, 628 and 213 share messaging profile `16285611999` → `https://uc.hikd.ai/webhooks/telnyx`; 747 uses `hi-kd UC 747` → the same hikd UC webhook; 661 still uses profile `16615420572` → `https://uc.hardknox.org/webhooks/telnyx`.

### Live checks on November 29, 2026

| Line | Controlled carrier result | Time to first reply audio |
| --- | --- | ---: |
| 213 | Read three real openings from the UC calendar | 1.01 s |
| 628 | Explained that the camera was unavailable and offered message intake | 0.38 s |
| 661 | Read back the number, waited for confirmation, and submitted a meeting-support note | 1.48 s |
| 747 | Read back the number, waited for confirmation, and submitted an urgent callback note | 1.68 s |

The timer starts at the end of the caller's lookup or confirmation prompt. The mail gateway logs provider acceptance for notes. Physical feeder and camera controls still need a paired receiver. Live room participation still needs a room-scoped connection. No production slot was reserved during these checks.
