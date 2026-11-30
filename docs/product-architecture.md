# Voice products and architecture handoff

Pilot **Night Operator** and **Job Assistant** together. Night Operator tests whether a confirmed callback reaches its recipient. Job Assistant tests a calendar write and what happens when two callers choose the same slot. Ranch Desk and Meeting Watch can share the intake path while their specialized backends mature.

## Product decisions

| Product | Demonstrated locally | Next acceptance test |
| --- | --- | --- |
| Night Operator | Signed 8 kHz emulator call returned intelligible audio. The callback workflow supports normal and urgent notes, readback, and single-use confirmation. | Confirm delivery to a staging inbox with the right priority. Disconnect during submission and reconcile the recipient's record before offering a retry. Urgent priority currently labels the note. |
| Job Assistant | An emulator call spoke a reply. Separate calendar contract tests cover offered slots, explicit confirmation, backend conflicts and callback fallback. | Use a disposable calendar. Have two callers choose the same slot and check the actual event count, spoken result for each caller, and callback delivery. |
| Ranch Desk | Emulator audio and intake work. Tests cover feeder proposal, readback and confirmation against a mock endpoint. Yard status reports backend availability only. | Start with a device simulator that records commands. Check target, duplicate handling, schedule limits and cancellation. Require operator-controlled authorization at the backend before connecting an actuator. |
| Meeting Watch | Emulator audio and meeting-support intake work. | Deliver intake to a staging recipient. A meeting participant product also needs an authenticated room adapter, room-scoped access, visible join/leave state, and a test that access revocation ends participation. |

## Shared assistant and transports

Every line runs the same assistant core (`src/assistant/core.ts`): the KD's Assistant booking flow, confirmation rules, and recruiter guardrails. `templates/<id>/` holds only the persona (Ranch Desk, Job Assistant, Meeting Watch, Night Operator). `overlays/hikd` sets the spoken name to KD for production.

Admission is transport-agnostic (`src/transport/`). The Telnyx adapter maps Call Control events onto that path (already served at `POST /telnyx/webhook`). The moq.pro adapter uses the same number-to-persona map, a loopback media pair for tests, and an outbound-only `@moq/net` client (`src/transport/moq-relay.ts`) that publishes and subscribes on a public moq-relay such as `https://cdn.moq.pro/anon`. The home GPU dials out; no inbound port or Cloudflare Tunnel is required for that media path. A thin public VPS should sit in front of Telnyx so the tower is never exposed. Cloudflare stays DNS/routing only. `MOQ_MIRROR_URL` remains rejected at startup because the encrypted mirror adapter is not wired. See [architecture.md](architecture.md) and [runbook-moq-outbound.md](runbook-moq-outbound.md).

## Runtime ownership

1. The HTTP service verifies carrier events, selects the destination's template and admits its media socket. Each process owns its active call map, event cache and stream-token ledger. Keep a pilot on one instance. Multiple replicas need routing that sends each webhook and socket for a call to its owner, or coordinated call state.
2. The call session owns turn timing, interruption, queued readbacks, and audio. The voice adapter transcribes an utterance and synthesizes replies. Mastra receives the permitted tools and per-call memory. Changing models should preserve these ownership boundaries.
3. The template and deployment allowlists determine which tools the model sees. The tool workflow owns pending proposals and consumes confirmation. The receiving calendar, note sink or feeder owns the durable result. A process restart loses pending proposals. A timeout after submission can leave an unknown outcome. Confirmed calendar and callback submissions send a proposal-specific UUID in the `Idempotency-Key` header. An unknown outcome logs that key for reconciliation. Receivers still need to persist the key with the result and return that result on replay. A new proposal receives a new key.
4. The PTSN pitch displays evidence and the HTML preview plays scripted examples. Pipecat's fork has a MoQ startup and cancellation fix. Joining that runner to the phone service still needs a media adapter and an integration test. Hosted encrypted mirroring also needs a registered track cipher and a test with a real publisher and authorized subscriber.

## Choosing a model path

For a repeatable **text and tool baseline**, use Mastra with GPT-OSS 20B, low reasoning, 1,536 output tokens and full memory. It passed 15/15 original and 15/15 paraphrased cases after service-side changes. For a repeatable **spoken baseline**, use the tested Nemotron, Parakeet and Kokoro cascade. Each persona returned independently transcribed audio in one signed emulator call. First audio took 1.72–2.44 seconds from estimated end of speech. The runs used different model stacks. A full call with GPT-OSS and repeated calls under load are separate measurements.

The local LFM3-Audio probe produced non-silent speech quickly, and an independent Parakeet transcription confirmed that zero of six replies cleanly fulfilled the prompt. Keep audio-native models in the speech evaluation until they demonstrate intelligibility, interruption and the same controlled tool writes. Compare llama.cpp and vLLM with the same model, workload, hardware, quantization where supported, and warm-up policy. Record unsupported or failed combinations separately.

### Local follow-up measurements

- The rind-backed WAV replay recovered all 29,510 bytes from a fresh loopback relay build at commit `1385150254ffc99403524805694cf7c0cf5f6f76`. The source and recovered files had identical SHA-256 hashes. This exercised a local publisher and subscriber with shared in-process credentials. [Replay source](https://github.com/steelhead99x/moq/tree/1385150254ffc99403524805694cf7c0cf5f6f76/demo/hikd-voice)
- In a paced Zipformer component test with three synthetic prompts per sample rate, adding 520 ms of generated trailing silence in one batch at end of input reduced word edits from 23/30 to 21/30 at 8 kHz and from 20/30 to 19/30 at 16 kHz. The recognizer still dropped or changed booking and callback details. Keep Parakeet as the spoken baseline. [Per-run transcripts and timing](benchmarks/local-zipformer-padding-2026-11-29.json)

## Next verification

Run the unchanged scenario suite first, then hold back new phrasings for corrections, interrupted readbacks and ambiguous confirmations. Record actual tool events and receiver records. Exercise long-history compaction using separate call resources and check isolation. For the first pilot, repeat signed calls with background noise, time to first audio, and an independently transcribed reply. Count incomplete calls in the denominator. The two workflow rehearsals can run with `npm test`. Night Operator uses a loopback receiver that records the note and closes the connection before acknowledging a write. The calendar rehearsal uses a simulated receiver that awards the slot to one call and returns a conflict to the other. Verify durable records separately with a staging inbox and disposable calendar. Paid endpoints and carrier routing remain pending approval.

[Per-case results and voice traces](benchmarks/local-rtx5070-2026-11-29.json) · [Named failures and tuning history](benchmarks/local-rtx5070-failures-2026-11-29.md) · [Runtime limits](limits.md)

## Two assistants, gaming-001, name-first and E2EE

The four numbers run to two assistants that share this core. The proposed split (override with `NUMBER_FRAMEWORKS`):

- Assistant B, Mastra (`hikd-voice`): +1 628 Ranch Desk, +1 213 Job Assistant
- Assistant A, Pipecat (`assistants/pipecat`): +1 661 Meeting Watch, +1 747 Night Operator

In shared-core mode both use the same confirmation-aware Node tools for calendar bookings and callback notes. The Python frontend owns speech detection and STT, and the shared Mastra session owns policy, memory and reply audio. They ask for the caller's name first and can give the configured public-work answer afterward. A caller-name blacklist is loaded from `CALLER_NAME_BLACKLIST` or `CALLER_NAME_BLACKLIST_FILE`. Blacklisted callers get a generic office deflection, cannot book, and have their message flagged. Calendar and note writes require their respective backend. Call recording is disabled in the current live service. [Call recording email](call-recording-email.md)

### UC booking

The live voice service uses a booking-only service binding to the same calendar that serves [UC's public booking page](https://uc.hikd.ai/book). The versioned UC API adds an alternate deployment path using `POST /api/v1/calendar/slots` and `POST /api/v1/calendar/book`. Register the agent's public Ed25519 JWK in UC with only the `list_booking_slots` and `book_meeting` scopes. Set the two calendar URLs on the canonical UC origin and configure `CALENDAR_JWT_CLIENT_ID` and `CALENDAR_JWT_PRIVATE_JWK_FILE` on the voice host. Use MCP's `list_booking_slots` for inspecting availability. Keep confirmed writes on the voice service's existing tool path so the caller hears the readback and confirms before submission.

**gaming-001** is the always-on primary GPU (Oracle Linux 10, Ryzen 9 5900XT, 2× RTX 5060 Ti 16 GB, vLLM). Models are preloaded and keep-warmed. **Alienware** is the backup. The thin VPS edge fails over or rejects cleanly if neither is warm. Both GPUs make only outbound MoQ connections.

MoQ media between the edge and the GPU is encrypted with **rind** (see [e2ee.md](e2ee.md)). The PSTN/Telnyx leg cannot be E2EE. Cloudflare remains DNS and routing only; no Cloudflare compute in the live voice path on the recommended design.
