# KD's Assistant (Telnyx) reference

Source of truth: the live Telnyx AI assistant **KD's Assistant**, version `20261123T192401269286` ("Happy-to ban, sales message-only, wait"), exported 29 November 2026, 7:16 PM PT. The machine-readable copy is [kds-assistant-telnyx-v20261123.json](./kds-assistant-telnyx-v20261123.json). Tool header secrets and API key refs were omitted.

This is the Telnyx-hosted reference for both implementations of KD's Assistant. The `kds-assistant` overlay and shared instructions carry its booking flow, greeting pattern, public-work context and guardrails into Mastra and native Pipecat. All four numbers use that same overlay.

## Identity and model

| Field | Production value |
| --- | --- |
| Assistant id | `assistant-3e340e0a-a5d1-49b9-b6d8-fb9d410de7b7` |
| TeXML app | `3086342158471398618` (`ai-assistant-3e340e0a-a5d1-49b9-b6d8-fb9d410de7b7`) |
| TeXML voice URL | `https://api.telnyx.com/v2/ai/assistants/assistant-3e340e0a-a5d1-49b9-b6d8-fb9d410de7b7/texml` |
| Model | `zai-org/GLM-5.3-Flash` |
| Fallback model | `moonshotai/Kimi-K2.6` |
| Features | telephony only |

## Greeting and voice

Greeting:

> This is KD's assistant. How can I help you today? I can set up a meeting, take a message, or tell you how to reach KD.

Voice: Telnyx Clara Ultra (`Telnyx.Ultra.01eaafa9-308a-4276-a017-6ab0cf061b1f`) at speed **0.95**, English language boost, speaker boost on, silence background, pronunciation dictionary attached.

The local stack cannot use that Ultra voice. It uses Kokoro `af_heart` as the stand-in and documents speed 0.95 as the target.

## Transcription and turn-taking

- Transcription: `deepgram/flux`, English, keyterms `Kay-Dee, KD, Kyle, Streaming Portfolio`, end-of-turn threshold 0.8 / 5000 ms, eager threshold 0.4.
- Interruption enabled; greeting interruption disabled; 0.1 s endpointing.
- Call time limit 1800 s. Dual-channel MP3 recording is on. Post-conversation insights are enabled.

The local stack uses whatever STT/LLM is configured (Parakeet / GPT-OSS in the spoken baseline), not Deepgram Flux or GLM.

## Tools and calendar

| Tool | Target |
| --- | --- |
| `get_available_times` | `POST https://uc.hikd.ai/webhooks/telnyx/assistant/slots` |
| `book_meeting` | `POST https://uc.hikd.ai/webhooks/telnyx/assistant/book` |
| `submit_call_summary` | `POST https://uc.streamingportfolio.com/webhooks/telnyx/voice` |
| `hangup` | Telnyx built-in hangup |

`book_meeting` writes the same calendar path as [uc.hikd.ai/book](https://uc.hikd.ai/book). It collects name, email, phone, topic, and a `slotId` / `startAt` / `iso` from the slots tool. On success the caller is told the time is confirmed and that a confirmation email with the invite and meeting link will arrive.

hikd-voice already speaks this JSON contract (`src/calendar/client.ts`) and adds an extra spoken readback plus a separate "yes" before it writes. Set `CALENDAR_SLOTS_URL` and `CALENDAR_BOOK_URL` to the two UC URLs above, with the same auth header the Telnyx assistant used. Do not put that secret in the repo.

`submit_call_summary` is a richer call note (intent, company, role, `note_kind`, partial hangup). hikd-voice maps callback notes through `take_message` and `NOTES_WEBHOOK_URL`. Wiring the exact summary schema to the streaming-portfolio or hikd UC voice webhook is still outstanding.

There is no reschedule or cancel tool. The instructions collect a change request and pass it along; they must not say the meeting is already changed.

Dynamic variables are unused (`webhook_url` is empty).

## Guardrails carried into the shared core

- Write "KD" plainly. Never say "Google".
- Never say "interview" first. Never hint that KD is looking. Never mention his employer or pay.
- If asked "is he actively looking?": "That's one for KD directly, I can pass the question along."
- Banned filler ("happy to", "absolutely", "is there anything else I can help you with", and the rest of the Telnyx list).
