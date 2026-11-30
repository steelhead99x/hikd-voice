# Mastra and native Pipecat with the same KD assistant

November 30, 2026. Both implementations use the same `kds-assistant` overlay, local Qwen3.5 9B, template instructions, per-call conversation history and calendar and callback contracts. The Mastra path uses `@mastra/core` 1.86.0. The Pipecat path uses Pipecat 1.17.0 and its native OpenAI-compatible LLM pipeline. The carrier layer uses the same Whisper and Kokoro speech providers and confirmation gate for both.

## Matched text suite

The original and alternate prompts each cover 15 cases. Booking and callback writes go to test receivers. No case can reserve a real slot or deliver a note. The test checks privacy, real tool results, cancellation, callback corrections, unsafe transfers and an emergency handoff.

| Framework | Original | Alternate | Original turn p95 | Alternate turn p95 |
| --- | ---: | ---: | ---: | ---: |
| Mastra | 15/15 | 15/15 | 1.09 s | 0.85 s |
| Native Pipecat | 15/15 | 15/15 | 1.07 s | 0.88 s |

The text suites ran sequentially. The shared call decisions sometimes answer without a model call. The model-generated capabilities turn in the spoken suite exercises the actual framework path.

## Matched spoken suite

Both frameworks used the same 8 kHz caller WAVs, with one and four calls per framework active in each run. Local Whisper and Kokoro ran on gaming-001. Qwen3.5 9B ran on Alienware. Each call checked the greeting, name acknowledgment, employment privacy, public-work answer and model-generated capabilities reply.

| Framework | Calls passed | Spoken checks | First model audio, one call per framework | First model audio, median at four each |
| --- | ---: | ---: | ---: | ---: |
| Mastra | 5/5 | 25/25 | 0.86 s | 1.30 s |
| Native Pipecat | 5/5 | 25/25 | 1.24 s | 2.79 s |

Latency begins at the end of the caller fixture. This is one small concurrent sample on a shared model server. An earlier run cut into the greeting at a pause, and a second run exposed a stalled synthesis endpoint. The harness now waits for the whole output to drain, and both frameworks use the verified shared Kokoro endpoint.

[Individual checks and timing](paired-frameworks-2026-11-30.json)

## Carrier routing

213 and 628 use Mastra. 661 and 747 use native Pipecat. All four use the same greeting and context, based on the original Telnyx KD's Assistant. A signed call logs the framework and the common template ID. Both frameworks retain live booking availability and confirmed note delivery. Recording is disabled.

All four owned-line calls spoke the expected greeting and returned the same answer to the synthetic capabilities question. The service recorded two Mastra sessions and two Pipecat sessions with the same template. The Pipecat worker completed two native model turns during the carrier check.

| Number | Framework confirmed in the live service | First model reply audio |
| --- | --- | ---: |
| 213 | Mastra | 840 ms |
| 628 | Mastra | 789 ms |
| 661 | Native Pipecat | 817 ms |
| 747 | Native Pipecat | 700 ms |

The carrier test exercised greetings and read-only model responses. Earlier live tests verified UC availability and callback mail acceptance. The matched suite exercises the full confirmation and write flows using disposable receivers.

## Jetson Orin Nano Super

Both frameworks used the same KD template and Jetson-local inference with Qwen2.5 3B Q4_K_M, CUDA Whisper small.en and CPU Piper Lessac. The two framework processes ran on the same harness host over the direct USB link. The board ran all three model calls. The earlier Jetson speech frontend trial sent both model turns through Mastra. This run used native Pipecat 1.17.0.

| Framework | Calls passed | Spoken checks | First model audio, one call per framework | First model audio, median at four each |
| --- | ---: | ---: | ---: | ---: |
| Mastra | 5/5 | 25/25 | 3.37 s | 8.32 s |
| Native Pipecat | 5/5 | 25/25 | 3.79 s | 15.44 s |

All eight concurrent calls passed. The slowest model reply started at 17.77 s. This run used a shared model queue, and the request order contributes to the observed latency.

Both frameworks passed the 30 text cases on Jetson. Mastra's turn p95 was 4.45 s for the original wording and 2.43 s for the alternatives. Pipecat's was 3.54 s and 2.47 s. The live-service Pipecat worker also selected and executed the calendar lookup through the shared handler in a separate synthetic tool test.
