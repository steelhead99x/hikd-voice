# Shared GPU voice benchmark

November 29, 2026 · gaming-001 · synthetic calls only

## Placement

Keep speech recognition and synthesis on GPU 0 and the existing Qwen3 4B Instruct 2507 llama.cpp server on GPU 1. Both cards are RTX 5060 Ti with 16 GiB. During the mixed test, GPU 1 negotiated PCIe Gen 4 ×8 and GPU 0 negotiated Gen 3 ×1. Both reported the same maximum graphics and memory clocks. This sample establishes the link difference. It does not measure per-card model throughput under matched load.

The benchmark used isolated worker processes and existing loopback model endpoints. The resident inference server and the staging worker units stayed running. Each measurement window included either one call per assistant or four per assistant. Unrelated GPU workloads continued.

## Direct assistant results

Median milliseconds to first audible output. The greeting timer starts when the session is opened. Reply timers start at the end of the fixture speech. Each call must produce a name-first greeting, an acknowledgment of the synthetic caller Alex, and a neutral response to a question about job-search status. The scoring transcripts were generated after the timed window.

| Concurrent calls per assistant | Assistant | Greeting baseline → candidate | Name acknowledgment baseline → candidate | Recruiter privacy baseline → candidate | Calls completed baseline / candidate |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Mastra | 236 → 358 | 1,655 → 837 | 572 → 405 | 1/1 · 1/1 |
| 1 | Pipecat sidecar | 316 → 326 | 584 → 553 | 909 → 572 | 1/1 · 1/1 |
| 4 | Mastra | 682 → 358 | 776 → 949 | 614 → 439 | 4/4 · 4/4 |
| 4 | Pipecat sidecar | 1,250 → 29 | 1,364 → 1,166 | 1,472 → 634 | 4/4 · 4/4 |

Baseline was the PR #8 head `487d12e71e68a4ada679613469dd94a07b89e046`. The candidate used the same model and audio fixtures. Baseline greeting scoring accepted “your names” as a transcription of the name request. The direct test does not include the public edge, WAN relay, or PSTN. One mixed sample per level limits conclusions about variance. The candidate reduced loaded greeting and recruiter-rule latency, while the Mastra name reply median was 173 ms higher than the baseline at four calls. The name reply still runs through the language model. Recruiter privacy replies use shared policy and synthesis.

The older scripts could count a greeting-only call as a pass and timed from the start of the input clip. Use speech-end to audible-reply timing for future comparisons. The 0.77 s external Telnyx figure has a different test path and is not used as a matched reference here.

## Encrypted relay stress check

Two runs of eight simultaneous simulated caller WebSockets on a dedicated gaming-001 loopback edge with an isolated MoQ relay and the real model endpoints. Both runs required an audible greeting and an audible reply, with decoded PCMU audio at the caller. Carrier API commands were disabled. The second run used the final code, including the redundant PCMU encoding removal.

| Assistant | Audible replies | Greeting p50, run 1 / 2 | Reply p50, run 1 / 2 | Reply max, run 1 / 2 |
| --- | ---: | ---: | ---: | ---: |
| Mastra | 8/8 | 599 / 762 ms | 1,376 / 1,056 ms | 1,423 / 1,101 ms |
| Pipecat sidecar | 8/8 | 635 / 843 ms | 1,048 / 827 ms | 1,060 / 854 ms |

The relay reply timer starts at the end of fixture playback. Keep these values with the isolated relay result. WAN and carrier latency require a separate run.

## Design findings

- The edge now starts assistant work after the caller's WebSocket sends its media start frame. Starting on webhook admission could drop early greeting frames. Simultaneous requests share a pending offer publisher so they cannot create competing publishers on the same broadcast. Reconnection can replace a closed publisher.
- GPU workers keep only active calls in their capacity count. Repeated in-flight offers and cross-framework offers are ignored, and media end removes the session. Mastra skips PCMU encoding when the transport already uses PCM. Both workers reuse synthesized static greetings and keep caller audio and dynamic content out of that cache.
- The sidecar now serializes utterance completion and bounds its input buffer. This prevents a timer and an audio frame from processing the same pending conversation concurrently. The TypeScript service and sidecar use the same recruiter privacy rules.
- The Python live handler currently uses OpenAI-compatible speech and chat requests directly. The Pipecat imports do not create a live frame pipeline, and the chat request does not execute the calendar or notes tools described in the manifest. Keep tool parity out of any carrier acceptance claim. Route booking and note delivery through a shared, confirmation-aware tool dispatcher and verify writes with disposable adapters before assigning those capabilities.
- The currently deployed Container wrapper enables the simulator and the default edge admission cap is four total calls. The isolated mixed check used a total cap of eight. Treat simulator access, the intended cap, the carrier credential, and the public-path tests as cutover checks.

## Re-run

Run from the repo with its locked Node dependencies and a loopback sidecar using the same local speech and chat endpoints. Set `PIPECAT_URL` and the regular speech/provider config. Use a temporary memory database and omit production calendar, feeder, and note endpoints. Run `node --import tsx scripts/bench-assistant-turns.ts NAME.wav JOB_STATUS.wav OUTPUT_DIR`. The expected prompts are an explicit introduction using the synthetic name Alex and an inquiry about whether the owner is actively looking for work. Optional `BENCH_MASTRA_TO` and `BENCH_PIPECAT_TO` select the test personas. The tool writes caller-side WAVs and JSON lines.

The benchmark fixture SHA-256 values were `d278c7b92ca95e022c72eba0121788de7caa18f68c4cb123992d08b9b3b4b98b` for the name and `6962450ef89cf0a4cfcadf8758b898031694468a9358e373846aeedffab38353` for the privacy question.
