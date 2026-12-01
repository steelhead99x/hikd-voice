# Local models for callback contact handling

November 30, 2026. The same 15 synthetic conversation checkpoints tested four local models. Eight checkpoints already contained all callback details. They included a number spoken across turns, correction of a name and number, rejection of an office number, an unrelated conversation before a callback request, and a caller who had already answered twice. The other seven covered requesting only the missing information, avoiding a duplicate callback, and selecting or withholding a calendar slot.

A complete callback passed when the model emitted `take_message` with the exact name and phone and the right reason, without asking for the name or number again. Text promising a callback without a structured call failed the checkpoint. Every request used a synthetic identity. The harness captured tool calls without executing them.

| Model and runtime | Complete callback checks | All checks | Callback contact re-asks | Median first output / completion |
| --- | ---: | ---: | ---: | ---: |
| GPT-OSS 20B MXFP4, vLLM 0.34.0, two RTX 5070s on gaming-002 | 8/8 | 11/15 | 0/8 | 614 / 1,184 ms |
| Qwen3 4B Instruct 2507, llama.cpp on gaming-001 | 3/8 | 9/15 | 1/8 | 37 / 326 ms |
| NVIDIA Nemotron 3 Nano 4B Q4_K_M, llama.cpp on gaming-002 | 2/8 | 7/15 | 0/8 | 150 / 267 ms |
| Qwen3.5 9B Q4_K_M, Ollama on Alienware | 3/8 | 7/15 | 1/8 | 594 / 2,184 ms |

All 60 calls returned without an API error. The medians cover all 15 requests per model and include local network and server queue time. First output is visible text or a structured tool frame. The measurements omit speech recognition, synthesis, carrier transport and application tool execution. Runtime, hardware and model configuration varied across hosts.

GPT-OSS passed both booking checkpoints, including asking for an email before attempting to book. Its four callback misses happened when a name, usable number, or callback reason was missing. It attempted `take_message` with a placeholder or partial details. The active Qwen missed five complete callback checkpoints and attempted to book an invented slot when the email address was missing. NVIDIA Nemotron sometimes announced that it would take a message or book without a corresponding tool call. Qwen3.5 9B still missed five complete callback checkpoints and took longer than the active Qwen in this run.

A separate active-Qwen run supplied the per-call context expected after successful extraction and allowed the callback tool to resolve retained fields. It passed 3/8 complete callbacks and 7/15 overall. The test exercised the conversation model's response to the injected context. The live voice path also uses a shared tool handler to collect and confirm details.

In a synthetic spoken replay with GPT-OSS, Mastra completed the callback flow. Native Pipecat saved the exact callback once and also made an unrelated calendar lookup when the caller was giving a number. Both phone assistants continued to use the active Qwen configuration.

## vLLM concurrency follow-up

With the same GPT-OSS weights and four vLLM sequence slots, both load levels passed all 16 complete callback checks and 20 of 30 total checks. Each mode ran the 15 cases twice, in the order 1, 4, 4, 1. All requests completed without API errors.

| Concurrent requests | Median first output | Median completion | Completion p95 | Turns per second |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 635 ms | 1,176 ms | 1,623 ms | 0.82 |
| 4 | 686 ms | 1,254 ms | 1,632 ms | 2.85 |

The four-slot configuration still attempted callbacks with missing details and repeated a calendar lookup when the name was available but the invite email was missing. These were short synthetic chat turns with an isolated warm server. Four simultaneous long contexts and complete phone calls require separate measurements.

After adding shared intent checks, both frameworks acknowledged separately spoken contact details without a calendar error. Each reused the exact details and submitted one mock callback only after a separate spoken confirmation. With GPT-OSS, the number acknowledgment began 2.03 seconds after the caller finished speaking on Mastra and 2.34 seconds on native Pipecat. The subsequent callback readback began in 0.88 and 0.84 seconds respectively. Each number is one generated 8 kHz audio replay over MoQ on the host running the staged harness. Production remains on Qwen.

## Reproduce

Use an already-running, local OpenAI-compatible chat backend with streaming and structured tool calls. The script accepts a loopback address. Use an SSH tunnel if the model is on a separate machine. Run from the repo root with Python 3.10 or newer.

```sh
python3 scripts/bench-model-contact.py \
  --base-url http://127.0.0.1:8080/v1 \
  --model qwen3-4b-instruct-2507 --reasoning none \
  --prompt overlays/hikd/kds-assistant/instructions.md \
  --report /tmp/contact-model.json
```

Omit `--prompt` to use the generic answering-agent instructions. The checked-in cases contain synthetic transcripts, expected tool arguments, and optional contact context. Use `--fixed-context` to compare model responses after simulated contact extraction. For GPT-OSS, match the server model name and pass `--reasoning low`. For Nemotron, disable reasoning on the backend and omit `--reasoning`.

Run each model with `--concurrency 1 --repeat 2` and `--concurrency 4 --repeat 2` to compare queueing under the same traffic. Use separate report paths and record the serving runtime, model quantization, GPU setup, reasoning mode, and whether the model was already warm. The JSON includes individual fixture outcomes, tool arguments, first-output and completion times, and counts of API errors. The p95 is a nearest-rank estimate and represents the slowest turn in a single 15-case run.
