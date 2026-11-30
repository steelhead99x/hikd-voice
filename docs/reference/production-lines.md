# Production line bindings

Use these with the `overlays/hikd` template overlay. They are not applied automatically. Put them in the Alienware / `voice.hikd.ai` environment.

```
TEMPLATE_DIRS=./overlays/hikd
NUMBER_TEMPLATES=+16285611999=ranch-desk,+12138741086=job-assistant,+16615420572=meeting-watch,+17472917012=night-operator
ALLOWED_NUMBERS=+16285611999,+12138741086,+16615420572,+17472917012
CALENDAR_SLOTS_URL=https://uc.hikd.ai/webhooks/telnyx/assistant/slots
CALENDAR_BOOK_URL=https://uc.hikd.ai/webhooks/telnyx/assistant/book
```

Set `CALENDAR_AUTH_HEADER` and `CALENDAR_AUTH_VALUE` to the same values the Telnyx assistant uses. Set `NOTES_WEBHOOK_URL` if callback notes should be delivered. For Ranch Desk, also set `FEEDER_*` and keep feeder tools on `ALLOWED_TOOLS`.

| Number | Persona | Template id | Extra role tools |
| --- | --- | --- | --- |
| +1 628-561-1999 | Ranch Desk | `moq-pro` (`ranch-desk` alias) | feeder / yard |
| +1 213-874-1086 | Job Assistant | `job-assistant` | caller lookup, profile, area code |
| +1 661-542-0572 | Meeting Watch | `meeting-watch` | meeting-support intake |
| +1 747-291-7012 | Night Operator | `night-operator` | urgent callback notes |

SMS is separate from this voice app. As of the 29 November 2026 audit, 628 and 213 share messaging profile `16285611999` → `https://uc.hikd.ai/webhooks/telnyx`; 747 uses `hi-kd UC 747` → the same hikd UC webhook; 661 still uses profile `16615420572` → `https://uc.hardknox.org/webhooks/telnyx`.
