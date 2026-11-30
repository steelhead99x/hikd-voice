# Telnyx cutover and rollback

This document is the plan only. Do not run these API calls until Kyle approves a live routing change. hikd-voice PRs must not retarget numbers, delete KD's Assistant, or disable the TeXML app.

All four numbers were already on Call Control app **hikd Local Voice** (`3104307874113783214`) as of 29 November 2026, 7:09–7:11 PM PT. That app posts to `https://voice.hikd.ai/telnyx/webhook`. KD's Assistant is still present and unused by any number in that snapshot.

## What must be true before calling a cutover "complete"

1. This branch (or a later merge) is deployed to the host behind `voice.hikd.ai`.
2. The production env in [production-lines.md](./reference/production-lines.md) is set, including calendar auth.
3. A test call on +1 628-561-1999 books a real slot on the UC calendar and the invite arrives. Use a disposable attendee, and only when Kyle authorizes that live test.
4. Job Assistant, Meeting Watch, and Night Operator each complete one booking or message path as appropriate.
5. A Telnyx API key that the local service and webhooks use is rotated before 5 December 2026, 4:00 PM PT, when the dedicated key expires.

## Per-number rollback (voice only; SMS profiles stay as they are)

Read-only check:

```
curl -g -H "Authorization: Bearer $TELNYX_API_KEY" \
  "https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=+16285611999"
```

The voice connection is `connection_id` on the number, also visible at `GET /v2/phone_numbers/{id}/voice`.

### +1 628-561-1999 and +1 213-874-1086 → KD's Assistant

These previously answered on the assistant TeXML app.

```
curl -g -X PATCH -H "Authorization: Bearer $TELNYX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"connection_id":"3086342158471398618"}' \
  "https://api.telnyx.com/v2/phone_numbers/3086338719620270001/voice"

curl -g -X PATCH -H "Authorization: Bearer $TELNYX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"connection_id":"3086342158471398618"}' \
  "https://api.telnyx.com/v2/phone_numbers/3095634871859545576/voice"
```

Number ids: 628 is `3086338719620270001`; 213 is `3095634871859545576`. The TeXML app `3086342158471398618` still starts assistant `assistant-3e340e0a-a5d1-49b9-b6d8-fb9d410de7b7`. Do not delete that assistant.

### +1 747-291-7012 → hi-kd UC Voice (browser / UC dialer)

747 was the UC dialer line before the local-voice tests.

```
curl -g -X PATCH -H "Authorization: Bearer $TELNYX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"connection_id":"3098966235166016785"}' \
  "https://api.telnyx.com/v2/phone_numbers/3092890270652433947/voice"
```

`3098966235166016785` is Call Control app **hi-kd UC Voice**, webhook `https://uc.hikd.ai/webhooks/telnyx/voice`. After this rollback, Night Operator no longer answers 747; UC browser calling should again.

### +1 661-542-0572

The audit snapshot does not record 661's connection from before 7:10 PM PT on 29 November 2026. Do not guess. Confirm with Kyle before moving it off hikd Local Voice. The hardknox Call Control app `3082359712625198678` still exists (`https://voip.hardknox.org/webhooks/telnyx/voice`) but may not be the right rollback target.

661 also has `inbound_call_screening: reject_calls` and a forwarding type of `on-failure` in the current voice settings. A live Meeting Watch call succeeded anyway; still verify screening before relying on this line in production.

## Restore hikd Local Voice (re-cutover)

App id `3104307874113783214`. For any of the four number voice resources:

```
curl -g -X PATCH -H "Authorization: Bearer $TELNYX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"connection_id":"3104307874113783214"}' \
  "https://api.telnyx.com/v2/phone_numbers/{NUMBER_ID}/voice"
```

## If the Alienware (or voice.hikd.ai) is down

`hikd Local Voice` has an empty `webhook_event_failover_url`. Inbound calls will fail or hang until the webhook answers.

Recommended failover, only after Kyle approves a live config change: set the failover URL or temporarily PATCH 628 (and 213, if desired) back to TeXML app `3086342158471398618` so KD's Assistant answers. That is a Telnyx-hosted model and Clara voice, not the local stack, but bookings still go to the same UC calendar.

A later improvement, not in this PR, is a health-checked failover on the Call Control app and a recorded "please try again" destination.

## What this PR does not change

- Live Telnyx routing, assistants, messaging profiles, or 10DLC
- KD's Assistant itself
- UC SMS webhooks
