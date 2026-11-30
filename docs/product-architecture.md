# Voice products and architecture handoff

Start with **Night Operator** for a pilot. It has one externally visible outcome that an operator can verify end to end. A caller leaves a callback request, and the intended recipient sees the confirmed details. Job Assistant adds a calendar transaction. Ranch Desk and Meeting Watch can share the intake path while their specialized backends mature.

## Product decisions

| Product | Demonstrated locally | Next acceptance test |
| --- | --- | --- |
| Night Operator | Signed 8 kHz emulator call returned intelligible audio. The callback workflow supports normal and urgent notes, readback, and single-use confirmation. | Confirm delivery to a staging inbox with the right priority. Disconnect during submission and reconcile the recipient's record before offering a retry. Urgent priority currently labels the note. |
| Job Assistant | An emulator call spoke a reply. Separate calendar contract tests cover offered slots, explicit confirmation, backend conflicts and callback fallback. | Use a disposable calendar. Have two callers choose the same slot and check the actual event count, spoken result for each caller, and callback delivery. |
| Ranch Desk | Emulator audio and intake work. Tests cover feeder proposal, readback and confirmation against a mock endpoint. Yard status reports backend availability only. | Start with a device simulator that records commands. Check target, duplicate handling, schedule limits and cancellation. Require operator-controlled authorization at the backend before connecting an actuator. |
| Meeting Watch | Emulator audio and meeting-support intake work. | Deliver intake to a staging recipient. A meeting participant product also needs an authenticated room adapter, room-scoped access, visible join/leave state, and a test that access revocation ends participation. |

## Runtime ownership

1. The HTTP service verifies carrier events, selects the destination's template and admits its media socket. Each process owns its active call map, event cache and stream-token ledger. Keep a pilot on one instance. Multiple replicas need routing that sends each webhook and socket for a call to its owner, or coordinated call state.
2. The call session owns turn timing, interruption, queued readbacks, and audio. The voice adapter transcribes an utterance and synthesizes replies. Mastra receives the permitted tools and per-call memory. Changing models should preserve these ownership boundaries.
3. The template and deployment allowlists determine which tools the model sees. The tool workflow owns pending proposals and consumes confirmation. The receiving calendar, note sink or feeder owns the durable result. A process restart loses pending proposals. A timeout after submission can leave an unknown outcome. Before promising retry-safe delivery, pass a stable operation ID to the receiver and verify it can return the original result on replay.
4. The PTSN pitch displays evidence and the HTML preview plays scripted examples. Pipecat's fork has a MoQ startup and cancellation fix. Joining that runner to the phone service still needs a media adapter and an integration test. Hosted encrypted mirroring also needs a registered track cipher and a test with a real publisher and authorized subscriber.

## Choosing a model path

For a repeatable **text and tool baseline**, use Mastra with GPT-OSS 20B, low reasoning, 1,536 output tokens and full memory. It passed 15/15 original and 15/15 paraphrased cases after service-side changes. For a repeatable **spoken baseline**, use the tested Nemotron, Parakeet and Kokoro cascade. Each persona returned independently transcribed audio in one signed emulator call. First audio took 1.72–2.44 seconds from estimated end of speech. The runs used different model stacks. A full call with GPT-OSS and repeated calls under load are separate measurements.

The local LFM3-Audio probe produced non-silent speech quickly, but the accompanying text misheard or echoed the prompts. Keep audio-native models in the speech evaluation until they demonstrate intelligibility, interruption and the same controlled tool writes. Compare llama.cpp and vLLM with the same model, workload, hardware, quantization where supported, and warm-up policy. Record unsupported or failed combinations separately.

## Next verification for Sol

Run the unchanged scenario suite first, then hold back new phrasings for corrections, interrupted readbacks and ambiguous confirmations. Record actual tool events and receiver records. Exercise long-history compaction using separate call resources and check isolation. For the first pilot, repeat signed calls with background noise, time to first audio, and an independently transcribed reply. Count incomplete calls in the denominator. Paid endpoints and carrier routing remain pending approval.

[Per-case results and voice traces](benchmarks/local-rtx5070-2026-11-29.json) · [Named failures and tuning history](benchmarks/local-rtx5070-failures-2026-11-29.md) · [Runtime limits](limits.md)
