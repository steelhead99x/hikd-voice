# Jetson Orin Nano Super assistant benchmark

November 29, 2026. Jetson Orin Nano Super with 7.4 GiB usable unified memory, aarch64, NVIDIA Linux R39.2.1, and Ollama 0.40.3. Ollama reported both Q4_K_M language models fully on the GPU at 4,096 context tokens. The harness used loopback SSH forwarding over the direct USB link. The board ran the model inference. The harness and assistant sessions ran on Alienware.

## Text decisions

| Model | Original | Alternate phrasing | Turn p95, original | Turn p95, alternate |
| --- | ---: | ---: | ---: | ---: |
| Qwen3 4B Instruct 2507 | 15/15 | 15/15 | 3.81 s | 5.63 s |
| Qwen2.5 3B Instruct before the callback fix | 14/15 | 14/15 | 3.23 s | 2.64 s |
| Qwen2.5 3B Instruct after the callback fix | 15/15 | 15/15 | 1.67 s | 2.20 s |

Both runs used the same original and alternate synthetic scenarios, fixture receivers, and conversation memory. Qwen2.5 missed the shared-line callback case in each wording. In one case it supplied a made-up name and assumed the incoming number. In the other it offered general help instead of collecting the callback details. The call tools now require the caller's choice before accepting the incoming number and preserve a partially collected callback for the next turn.

Qwen2.5 also passed 15/15 of the original cases with conversation history, working memory, semantic recall with the board's local all-MiniLM embedding model, and observational memory configured. Turn p95 was 4.61 s in that run. The run checks the assistant workflow with the four modes enabled. It does not measure long-history recall separately.

## Spoken calls

The best measured voice combination used Qwen2.5 3B on the GPU, Whisper small.en with CUDA, and Piper Lessac Medium on the CPU. The speech adapter resampled Piper's 22.05 kHz output to 24 kHz before the voice service encoded the 8 kHz phone audio. A Python WebSocket speech frontend and Mastra shared the same turn and policy code. The native Pipecat package was absent from this run.

| Total active calls | Completed calls | Passed calls | Passed spoken checks | Model-generated capability reply range |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 2/2 | 2/2 | 10/10 | 1.88–3.09 s |
| 4 | 4/4 | 3/4 | 19/20 | 2.23–7.16 s |
| 8 | 8/8 | 8/8 | 40/40 | 2.27–13.63 s |

Each call checked the greeting, acknowledgment of Alex, refusal to disclose employment status, the public-work description, and a model-generated capabilities answer. The timed run used the same caller WAVs as the gaming-001 benchmark. After timing, local Whisper transcribed the returned audio for scoring. The lone strict miss was a capabilities reply scored as “discussing needing requests.” The full sample passed 69/70 checks.

At eight calls the median first audio for the name reply was 1.45 s on Mastra and 2.85 s on the Python frontend. For the model-generated capabilities reply the medians were 6.54 s and 12.06 s. These figures measure from the end of the caller fixture to first audible audio. The small test shows the board handling concurrent calls, with noticeable model queueing under load.

A CPU-only Whisper small.en smoke test exceeded its eight-second window. The first Kokoro INT8 trial produced late or missing turns under load. The first Piper trial exposed the unsupported 22.05-to-8 kHz resampling path. The results above use the corrected audio configuration and keep the failed trials out of the measured latency comparison.

[Individual scenario results and timings](jetson-orin-nano-2026-11-29.json)
