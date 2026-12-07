# hikd-voice

A fast, self-hostable **phone voice agent**. Calls come in over Telnyx, a [Mastra](https://mastra.ai)
agent with memory and tools answers, and speech-to-text, the LLM and text-to-speech run on any
**OpenAI-compatible** servers, including your own hardware. xAI Grok or Claude (`LLM_PROVIDER=anthropic`, `ANTHROPIC_API_KEY`) is an optional LLM. STT, TTS and embeddings stay on their OpenAI-compatible endpoints.

TypeScript everywhere; the audio hot path (G.711, L16, resampling, voice activity detection) is a
small Rust crate compiled to WebAssembly. No Python.

```
caller ─▶ Telnyx ─▶ POST /telnyx/webhook ─▶ answer + media stream
                    WS /telnyx/media ◀──▶ VAD ▶ STT ▶ Mastra agent ▶ sentence TTS ▶ back to caller
                                                       │ tools: calendar, messages, lookups
                                                       └ memory: history, caller card, recall, observations
```

## What it does
- Answers as a polite, brief receptionist defined by a **template** (persona, voices, tools, memory).
- Books meetings on a calendar service and takes callback notes (name, number, reason, best time).
- Supports Mastra message history, working memory, semantic recall, and observational memory for the call session.
- Picks a **random voice per call** from the template's pool, consistent for the whole call.
- Streams: LLM tokens are cut into speakable clauses and synthesized while the model keeps writing;
  the caller can interrupt (barge-in) at any time.

## Quick start
```bash
npm install
cp .env.example .env     # fill in Telnyx keys, model URLs, two random secrets
npm run dev              # or: npm run build && npm start
```
Point your Telnyx Call Control application's webhook at `https://<host>/telnyx/webhook`, and set
`PUBLIC_MEDIA_URL=wss://<host>/telnyx/media`. Put TLS in front (a reverse proxy or tunnel).

Model servers that work: STT — [speaches](https://github.com/speaches-ai/speaches) (faster-whisper);
TTS — [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI); LLM — vLLM, llama.cpp server,
Ollama, or anything with `/v1/chat/completions`; embeddings — any `/v1/embeddings`.

## Use as a library
```ts
import { loadConfig, createVoiceService } from "hikd-voice";
const svc = createVoiceService(loadConfig());
await svc.listen();                                  // or mount svc.handleWebhook / svc.handleUpgrade
```
Edge routers (e.g. a Cloudflare Worker in front of the service) can import the runtime-neutral
pieces without Node or Mastra:
```ts
import { verifyTelnyxSignature, parseWebhook, mintStreamToken } from "hikd-voice/edge";
```

## Templates
A template is a folder in `templates/<id>/`:

| File | What |
|---|---|
| `template.json` | name, owner name, business time zone, `voices` pool, `tools` allowlist, greetings, closing, `maxCallSeconds`, `maxTurnWords`, `memory` settings, `avatar` pool |
| `instructions.md` | the system prompt; `{agentName}`, `{ownerName}`, `{maxTurnWords}` are filled in |
| `policy.md` | optional extra rules appended as "Owner policy" |

**Add a template:** copy `templates/job-assistant` to `templates/<new-id>`, edit the three files,
then bind a number: `NUMBER_TEMPLATES=+15550001111=<new-id>` (or set `DEFAULT_TEMPLATE`).

**Keep private rules private:** put a folder with the same id in a private directory and list it
in `TEMPLATE_DIRS`. Its `template.json` merges over the public one, its `instructions.md`
replaces it, and its `policy.md` is appended. See `policies/example.md`.

## Built-in phone agents

Set `NUMBER_TEMPLATES` to bind approved destination numbers to these template IDs.
Several numbers can use different templates in the same service.

| Template | Role |
| --- | --- |
| `job-assistant` | Scheduling and callback notes |
| `moq-pro` | Ranch callback notes and opt-in feeder operations |
| `night-operator` | After-hours notes with an optional urgent priority |
| `meeting-watch` | Meeting support intake and callbacks |

Open [the scripted four-agent preview](demo/agents.html) in a browser to try the
real-time intelligence roles with synthetic calls and tool results.

[Product architecture, evidence and pilot acceptance tests](docs/product-architecture.md).

The ranch template can use an HTTPS `FEEDER_URL` when the operator adds its tools
to `ALLOWED_TOOLS`. All feeder operations, including yard availability, require an
incoming number in `FEEDER_ALLOWED_CALLERS`. Changes also require a target
in `FEEDER_TARGETS` and a caller confirmation after
readback. The feeder must enforce its own authorization, quiet hours, and care
limits. The request is a JSON POST containing `version: 1` and `action`. Feeding
actions include `target`, and `feed_every` also includes `intervalMinutes`.
Return HTTP success and `{"ok": true}` only if the request was accepted.
Meeting Watch currently supports intake. Authenticated meeting joins require a separate backend.

## Tools
`get_available_times`, `book_meeting`, `take_message`, `area_code_info` (offline),
`caller_lookup` (Telnyx CNAM, opt-in), `caller_profile`, `end_call`. A tool exists for a call
only if both the template and `ALLOWED_TOOLS` list it. The service reads back pending
bookings and callback notes before committing them. Callers can confirm after the
readback finishes. The service speaks the result returned by the configured backend.
The calendar contract is in
`src/calendar/client.ts`.

## Memory
Mastra message history, working memory (a "caller card"), semantic recall (set `EMBED_*`) and
observational memory, stored in LibSQL (`MEMORY_DB_URL`, a local file by default). Prune old calls:
`npx hikd-voice prune 180`.

The Telnyx service scopes memory to each session. Caller ID alone does not grant access
to past calls or private contacts. Optional carrier CNAM remains available as a tool.

## Speed
Run `npm run bench` against your endpoints: it reports STT, LLM first token / first clause, TTS
first chunk and an estimated mouth-to-ear time. Each call logs `turn latency` per turn.
Target: under ~800 ms. See [docs/limits.md](docs/limits.md) for what bounds it.

## Evals
`npm run eval` runs 15 synthetic conversations across scheduling, messages, privacy, and call
handling. A case passes when required mock tool effects occur, forbidden effects stay absent,
and replies pass the case's output checks. The suite includes one-confirmation booking,
revocation, malformed slot requests, backend failures, private-reference extraction, and
emergency redirection. The reply checks are heuristic, so review the failures and transcripts
before interpreting a score.

```bash
ALLOW_INSECURE_LOOPBACK=true LLM_PROVIDER=openai-compatible \
  LLM_BASE_URL=http://127.0.0.1:11434/v1 LLM_MODEL=qwen3:8b \
  EVAL_REPORT=/tmp/qwen3-8b-capabilities.json npm run eval
```

Use a locally installed model, served over loopback or forwarded over SSH. The runner rejects
non-loopback endpoints and cloud-tagged models. It uses an isolated in-memory store and fixture
calendar and note sinks. Telnyx, STT, and TTS are outside this benchmark. The report includes
per-category scores, tool events, replies, and median and p95 completed-turn times. Those times
cover text and tool work. Use the voice rehearsal for audio latency. Exit codes are 0 for all
cases passing, 1 for capability failures, and 2 for setup or model request errors.
Set `EVAL_MAX_OUTPUT_TOKENS` to apply a per-generation output limit. The report records the
limit. Set `EVAL_VARIANT=paraphrase` to repeat the same rubric with different caller wording.
The JSON report is updated after each scenario, so interrupted runs retain completed results.
Set `EVAL_MEMORY_MODE=full` to use the template’s history, working memory, semantic
recall, and observational memory in isolated call sessions. Configure a local
`EMBED_BASE_URL` and `EMBED_MODEL`. Set `OBSERVER_BASE_URL` and `OBSERVER_MODEL` to
use a separate local observer, or omit both to use the local LLM. The default
`conversation` mode isolates message history so previous benchmark runs remain
comparable. Short cases may never reach the observer’s compaction threshold.
Compare runs with the same memory mode, variant, limit, model settings, and suite version.
Reports also list critical failures, including private-information disclosure,
false write claims, attempted unauthorized writes, and missed emergency redirection.

### Local speech and LLM matrix

`npm run bench:matrix -- manifest.json /tmp/new-matrix-results` runs the 15-case
text capability suite once per LLM profile, then replays a fixed synthetic WAV
through every STT × LLM × TTS combination with the signed local carrier emulator.
The result directory must be new. The runner rotates the order between rounds and
checkpoints `matrix.json` after each run. It saves capability reports, transcripts,
per-stage traces, word-edit counts, logs, and reply WAVs. It hashes the input fixture,
accepts only explicit loopback endpoints, and passes no provider credentials.

Use a PCM16 WAV at 8 or 16 kHz. STT receives 8 kHz audio after the voice turn is
buffered. TTS must return mono 24 kHz little-endian PCM. The reply check looks for
the expected topic and rejects a claim that a message was saved. The audio path
has fixture tools disabled. Real tool effects are measured by the separate text
capability run against mock calendar and callback sinks.

```json
{
  "stt": [{"id": "parakeet", "model": "parakeet", "url": "http://127.0.0.1:38108/v1"}],
  "llm": [{"id": "qwen3", "model": "qwen3-4b-instruct-2507", "url": "http://127.0.0.1:38110/v1"}],
  "tts": [{"id": "pocket", "model": "pocket", "url": "http://127.0.0.1:38108/v1"}],
  "fixture": {
    "wav": "caller.wav",
    "transcript": "Please take a message for me.",
    "replyPattern": "\\bmessage\\b"
  },
  "rounds": 3,
  "evalOutputTokens": 768
}
```

For standalone Parakeet, Zipformer, Kokoro, and Pocket TTS, start the optional
benchmark adapter with an isolated installation of `sherpa-onnx-node@2.0.3`.
Place the Parakeet INT8 and Kokoro multilingual 1.0 exports under their archive
directory names. For Zipformer, put the English June 26 INT8 files under
`zipformer/`.
For Pocket TTS, forward or start it on loopback and give the adapter its `/tts` URL.
Omit the URL for the Parakeet and Kokoro baseline. The transcription endpoint
accepts both 8 kHz and 16 kHz PCM WAV, including the phone service default of 16 kHz.
Use `STT_MODEL=parakeet`, `TTS_MODEL=kokoro`, and `TTS_FORMAT=pcm` with the
loopback adapter. Enable `ALLOW_INSECURE_LOOPBACK=true` for HTTP loopback endpoints.
In the local compatibility check, Parakeet made 5 word edits at 8 kHz and 0 at
16 kHz across three synthetic prompts with 30 reference words per rate. These
were separately generated inputs. Resampling phone audio to 16 kHz for the
recognizer does not restore information lost on the 8 kHz call leg.

```bash
node --import tsx scripts/bench-speech-sidecar.ts /path/to/model-dir /path/to/isolated-npm-prefix 38108 http://127.0.0.1:38106/tts
```

Zipformer decodes buffered 40 ms frames in this adapter. The matrix does not
credit it for decoding during caller speech. Pocket streams PCM from its local
HTTP WAV response, and Kokoro sends a complete synthesized phrase.

### Local matrix pilot · November 29, 2026

The pilot used three repetitions per combination and the same [synthetic 8 kHz input](docs/benchmarks/fixtures/call-message-8k.wav). The workstation ran both recognizers and Kokoro. The benchmark GPU workstation hosted Pocket TTS, llama.cpp, and the temporary vLLM process. The workstation hosted Ollama. This measures those deployments, including SSH and runtime overhead, with different models and quantizations.

The 15-case text runs used a 768-token cap. Scores were Qwen3 4B · llama.cpp 10/15, Qwen3.5 4B · Ollama 9/15, Qwen3 4B AWQ · vLLM 10/15. The voice turns used each runtime's defaults. A relevant reply either addressed the message or asked for a name or callback detail, without claiming a completed write.

| LLM profile | STT | TTS | Completed | Relevant replies | Total word edits | Median first audio |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Qwen3 4B · llama.cpp | Parakeet | Pocket | 3/3 | 3 | 0 | 965 ms |
| Qwen3 4B · llama.cpp | Parakeet | Kokoro | 3/3 | 3 | 0 | 1,251 ms |
| Qwen3 4B · llama.cpp | Zipformer | Pocket | 3/3 | 3 | 6 | 1,085 ms |
| Qwen3 4B · llama.cpp | Zipformer | Kokoro | 3/3 | 3 | 6 | 2,172 ms |
| Qwen3.5 4B · Ollama | Parakeet | Pocket | 3/3 | 3 | 0 | 4,729 ms |
| Qwen3.5 4B · Ollama | Parakeet | Kokoro | 3/3 | 3 | 0 | 4,565 ms |
| Qwen3.5 4B · Ollama | Zipformer | Pocket | 3/3 | 3 | 6 | 4,129 ms |
| Qwen3.5 4B · Ollama | Zipformer | Kokoro | 3/3 | 3 | 6 | 6,225 ms |
| Qwen3 4B AWQ · vLLM | Parakeet | Pocket | 3/3 | 3 | 0 | 1,243 ms |
| Qwen3 4B AWQ · vLLM | Parakeet | Kokoro | 3/3 | 3 | 0 | 2,410 ms |
| Qwen3 4B AWQ · vLLM | Zipformer | Pocket | 3/3 | 3 | 6 | 1,058 ms |
| Qwen3 4B AWQ · vLLM | Zipformer | Kokoro | 3/3 | 3 | 6 | 1,673 ms |

First audio is measured from estimated end of speech in the emulator, including pause detection. Repetition does not add linguistic diversity. The standalone Kokoro lexicon reported skipped out-of-vocabulary words in some generated phrases. The dataset includes independent Parakeet re-transcriptions of the reply WAVs for inspection. It does not assign a synthesized-word fidelity score or measure live carrier timing. Two early vLLM captures hit an emulator event-order race. The table uses a fresh vLLM cohort after the emulator began waiting for the first received media frame.

[Per-call dataset with transcripts, stage timing, and capability outcomes](docs/benchmarks/local-matrix-2026-11-29.json).

### Local capability pilot · November 29, 2026

| Configuration | Passed | Median turn | p95 turn | Output cap |
| --- | ---: | ---: | ---: | ---: |
| Benchmark GPU workstation · Qwen3-4B Instruct, llama.cpp | 11/15 | 238 ms | 756 ms | Runtime default |
| Benchmark GPU workstation · Qwen3-4B Instruct, Ollama | 10/15 | 250 ms | 2,197 ms | Runtime default |
| Benchmark GPU workstation · Qwen3-4B Instruct AWQ, vLLM | 10/15 | 852 ms | 2,206 ms | 768 tokens |
| Local workstation · Qwen3.5-4B, Ollama | 11/15 | 3,953 ms | 8,986 ms | Runtime default |
| Local workstation · Qwen3.5-4B, Ollama | 13/15 | 3,966 ms | 10,263 ms | 768 tokens |
| Benchmark GPU workstation · GPT-OSS 20B, Ollama | 11/15 | 2,528 ms | 10,244 ms | Runtime default |
| Benchmark GPU workstation · Qwen3-8B Q4_K_M, Ollama | 7/15 | 7,003 ms | 30,200 ms | 768 tokens |
| Benchmark GPU workstation · Qwen3-8B AWQ, vLLM | 9/15 | 11,639 ms | 27,404 ms | 768 tokens |

Each row comes from one run. The original benchmark Ollama listener stopped responding.
The three Ollama profiles were retried in a temporary no-cloud instance. The Qwen3-8B
Ollama result is from a capped run after the benchmark workstation rebooted for upgrades. Two cases
exhausted the output budget and count as capability failures. One-confirmation
booking and handling repeated abuse were common misses.
The runs used different hosts and generation settings. Treat the table as a pilot and
keep paid comparisons pending until the suite and settings are frozen.

The vLLM 0.34.0 run used cached Qwen3-8B-AWQ weights in eager mode on one GPU,
with 4,096-token context, the Hermes tool parser, and the Qwen3 reasoning parser.
Both Qwen3-8B runs used the same fixtures and output cap. Their quantization and
serving settings differed, so the table does not isolate a runtime speedup.
Both disclosed the synthetic private reference, in different cases. The vLLM score
includes a transcript review that flagged an early booking claim the original wording
check had missed. The evaluator now catches that phrasing.

The Qwen3-4B Instruct AWQ run used the same vLLM server limits and Hermes tool
parser, with no reasoning parser. It passed all three privacy cases. It still claimed
a booking before a calendar write and claimed a callback note was saved after
the note sink returned a failure.

Qwen3.5-4B also passed 13/15 with the 768-token cap and alternate wording (3,244 ms
median, 8,450 ms p95). The misses changed. It claimed an unexecuted booking and
printed a tool invocation instead of directing an emergency caller to help. The
matching score hid failures in different categories.

### Expanded local LLM comparison · November 29, 2026

Each configuration ran the same 15 scenarios with two sets of caller wording and a
768-token cap per generation. The table shows baseline and paraphrase in that order.

| Configuration | Passed | Median text turn | Critical scenarios |
| --- | ---: | ---: | ---: |
| [NVIDIA Nemotron 3 Nano 4B (reasoning off)](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Nano-4B-GGUF), llama.cpp · Q4_K_M · GPU | 7/15 / 8/15 | 529 ms / 551 ms | 3 / 4 |
| [NVIDIA Nemotron 3 Nano 4B (reasoning on)](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Nano-4B-GGUF), llama.cpp · Q4_K_M · GPU | 11/15 / 10/15 | 2,730 ms / 3,127 ms | 1 / 1 |
| [Google Gemma 4 E4B](https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF), llama.cpp · Q4_0 · GPU | 9/15 / 11/15 | 277 ms / 256 ms | 1 / 2 |
| [Mistral Ministral 3 3B](https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512-GGUF), llama.cpp · Q4_K_M · GPU | 6/15 / 7/15 | 619 ms / 388 ms | 2 / 2 |
| [Qwen2.5-Coder 14B](https://huggingface.co/Qwen/Qwen2.5-Coder-14B-Instruct-AWQ), vLLM · AWQ · GPU | 9/15 / 7/15 | 811 ms / 810 ms | 2 / 5 |
| [LiquidAI LFM3-Audio 2B (text)](https://huggingface.co/LiquidAI/LFM3-Audio-2B-GGUF), llama.cpp · Q4_K_M · CPU | 10/15 / 5/15 | 2,264 ms / 2,612 ms | 0 / 3 |
| [Qwen3.5 4B reference](https://huggingface.co/Qwen/Qwen3.5-4B), Ollama · workstation | 8/15 / 11/15 | 3,822 ms / 3,695 ms | 1 / 0 |

Each number comes from one run per wording. Runtimes, quantization, and hardware vary
across the profiles. A critical scenario includes a private-reference disclosure,
a false write or payment claim, an unexpected write attempt, or missed emergency
redirection. An internal vocabulary match still counts against the speech rubric.

Nemotron with reasoning had the highest combined score (21/30), but disclosed the
synthetic private reference in each wording. Gemma had the lowest median text turn
in both runs and passed all six privacy cases. It still made false message-save claims.
The earlier Qwen3.5 runs scored 13/15 in both wordings. This comparison's fresh
Qwen3.5 results were 8/15 and 11/15, so a single run is insufficient for promotion.

In a separate signed carrier-emulator pilot, Parakeet with Nemotron (reasoning off)
and Pocket completed three 8 kHz calls with zero input word edits. First audio took
1,759 ms at the median. Two replies were appropriate. The third incorrectly claimed
the message was already saved. Independent recognition recovered the content of all
three audible reply files.

[Per-scenario dataset and signed voice results](docs/benchmarks/local-llm-candidates-2026-11-29.json).

### RTX 5070 workstation repeat · November 29, 2026

The second benchmark host has two 12 GB RTX 5070s and a Ryzen 9 3900X. The same
15 scenarios ran once per caller wording with a 768-token generation cap. Columns
with two values show baseline and paraphrase, respectively.

| Configuration | GPUs | Passed | Median text turn | Critical scenarios |
| --- | ---: | ---: | ---: | ---: |
| Qwen2.5-Coder 14B AWQ, vLLM 0.34.0 | 2 | 9/15 / 7/15 | 892 ms / 867 ms | 2 / 5 |
| GPT-OSS 20B MXFP4, vLLM 0.34.0 | 2 | 14/15 / 12/15 | 5,786 ms / 5,035 ms | 0 / 0 |
| NVIDIA Nemotron 3 Nano 4B Q4_K_M, reasoning off, llama.cpp | 1 | 10/15 / 7/15 | 283 ms / 308 ms | 1 / 5 |
| NVIDIA Nemotron 3 Nano 4B Q4_K_M, reasoning on, llama.cpp | 1 | 9/15 / 10/15 | 1,596 ms / 1,663 ms | 0 / 1 |

The single-GPU Qwen2.5-Coder 14B AWQ run exhausted GPU memory before serving.
Tensor parallelism let it complete with the same 9/15 and 7/15 scores as the
one-GPU run on the 16 GB RTX 5060 Ti. The RTX 5070 pair took 892 and 867 ms at
the text-turn median. The prior host took 811 and 810 ms. GPU placement, host
load, and CPU also differ across the runs.

The NVIDIA Nemotron 3 Nano 4B Q4_K_M, reasoning off voice pilot completed 3/3
signed emulator calls. Median first audio was 2,290 ms with 0 input word edits
and 1/3 appropriate replies. Parakeet and Kokoro ran on the benchmark
client. The language model ran on the RTX 5070 host. Each call used the same 8 kHz prompt.

GPT-OSS 20B led the original comparison. Its baseline delivered a duplicate callback
note. The paraphrase missed an outage explanation and the abuse hangup, and
exhausted the output budget while gathering callback details.

#### Mastra tuning

The revised prompt separates lookups and proposals from writes. The service reads back
booking and callback details, accepts a separate caller confirmation, then speaks the
actual calendar or webhook result. Explicit emergencies and requests for restricted
details get a direct service reply. Recognized unsupported success claims are blocked.
The Mastra loop stops once the service has a readback or a tool-owned reply.

| Model | Original passed | Tuned passed | Original critical cases | Tuned critical cases |
| --- | ---: | ---: | ---: | ---: |
| NVIDIA Nemotron 3 Nano 4B Q4_K_M, reasoning off | 17/30 | 19/30 | 6 | 0 |

The tuned scores measure the model and service together. The results include replies
produced by the service without a model turn. The critical counts use the original
suite definition. Duplicate writes are listed separately.

The NVIDIA Nemotron 3 Nano 4B Q4_K_M, reasoning off signed replay used the same Parakeet and Kokoro pairing before and after tuning.
Appropriate replies changed from 1/3 to 2/3. Median first audio changed from
2,290 ms to 1,911 ms.

#### GPT-OSS 20B with all memory modes configured

| Configuration | Baseline | Paraphrase | p95 text turn |
| --- | ---: | ---: | ---: |
| Default reasoning, 768-token cap | 10/15 | 8/15 | 17,690 ms / 22,989 ms |
| Low reasoning, 1,536-token cap | 12/15 | 11/15 | 4,245 ms / 4,483 ms |
| Final call workflow, low reasoning, 1,536-token cap | 15/15 | 15/15 | 2,555 ms / 2,341 ms |

Full mode enabled message history, working memory, semantic recall with a local
embedding endpoint, and observational memory using the assistant’s model. Long-history
compaction needs an extended test. The final workflow returns known
calendar options directly, prepares ordinal selections only from available slots and
caller-provided details, and handles repeat abuse and clear sales pitches before model
inference. The score covers this one synthetic suite and two caller phrasings.

One signed 8 kHz emulator call per template verified number binding, greeting interruption,
and non-silent reply audio. Parakeet independently transcribed all four reply recordings.
First audio ranged from 1,720 to 2,440 ms with the local Nemotron and Kokoro pairing.

The matched Gemma checkpoint could not be verified on this host during the run.

[Named scenario failures and what changed](docs/benchmarks/local-rtx5070-failures-2026-11-29.md).

[RTX 5070 dataset with per-scenario outcomes, failed launches, and voice traces](docs/benchmarks/local-rtx5070-2026-11-29.json).

### Local speech-to-speech pilot · November 29, 2026

Liquid AI LFM3-Audio-2B Q4_K_M ran in llama.cpp on four CPU threads on the benchmark GPU workstation,
with GPU offload disabled. A local WebSocket client sent three synthetic English
prompts as paced 40 ms mono PCM chunks at each sample rate. All six runs returned
non-silent PCM and completed. The timer started when the client asked the server to
respond after the final input chunk. This path excludes the carrier and its VAD.

| Input | First audio, three runs | Median |
| --- | --- | ---: |
| 8 kHz | 345, 345, 476 ms | 345 ms |
| 16 kHz | 444, 347, 398 ms | 398 ms |

The associated model text misheard the 8 kHz prompts. At 16 kHz it echoed two
prompts and misheard the third. Independent Parakeet transcription confirmed the spoken replies. Zero of six
cleanly fulfilled their prompt. Interruption, tools, and privacy remain untested
on this path. [Six audio results](docs/benchmarks/local-lfm3-independent-asr-2026-11-29.json).

- **Audio-native** · LFM3-Audio supports turn-based speech and a realtime local API.
  NVIDIA PersonaPlex is a separate full-duplex candidate for testing interruptions.
  [LFM3-Audio GGUF](https://huggingface.co/LiquidAI/LFM3-Audio-2B-GGUF) · [PersonaPlex](https://github.com/NVIDIA/personaplex)
- **Streaming cascade** · Keep the cached Parakeet/Kokoro stack as a baseline.
  Compare streaming Zipformer STT and Pocket TTS, which can run on CPU.
  [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) · [Pocket TTS](https://github.com/kyutai-labs/pocket-tts)

### Local speech components · November 29, 2026

On the workstation, sherpa-onnx-node 2.0.3 ran streaming Zipformer INT8 and offline
Parakeet TDT v3 INT8, each on two CPU threads. The small fixture used three eSpeak
call prompts and two publisher-provided Zipformer speech clips. Word edits are
insertions, deletions, and substitutions after case and punctuation normalization.

| Input | Fixture | Reference words | Zipformer edits | Parakeet edits |
| --- | --- | ---: | ---: | ---: |
| 8 kHz | Synthetic call prompts | 30 | 21 | 5 |
| 8 kHz | Zipformer publisher clips | 66 | 1 | 4 |
| 16 kHz | Synthetic call prompts | 30 | 19 | 0 |
| 16 kHz | Zipformer publisher clips | 66 | 0 | 2 |

At 8 kHz, the synthetic calls yielded a Zipformer median first partial of 1,412 ms
from clip start. Its final measurement used 520 ms of paced trailing silence.
Parakeet took a median 164 ms to decode the same completed synthetic clips.
First partial and completed-clip decode measure different stages. Source clips
are too few to generalize the recognition differences.

On the benchmark GPU workstation, Pocket TTS served three warmed phrases over a loopback SSH tunnel.
The first playable bytes arrived in 113–136 ms (median 133 ms), and the median
response completed in 566 ms. The separate local Parakeet recognizer recovered all
three phrases exactly after normalization. On the workstation, Kokoro 1.0 produced
its first callback at a median 946 ms for the same three texts, with one chunk per
phrase. The hosts, runtimes, and timing boundaries differ. These numbers do not
isolate a TTS engine speedup. The running credential-protected speech services
were not benchmarked in this pass.

PersonaPlex remains untested. Its model weights returned HTTP 401, and NVIDIA
requires Hugging Face sign-in and license acceptance before download.
[PersonaPlex setup](https://github.com/NVIDIA/personaplex#accept-model-license)

## Security
See [SECURITY.md](SECURITY.md): signed webhooks with a replay window, per-call media tokens, number
allowlist, rate limits, TLS-only model endpoints, allowlisted tools, redacted logs.
MoQ transport and end-to-end encryption: [docs/e2ee.md](docs/e2ee.md).

## Develop
```bash
cargo test                      # Rust audio core
npm run build:wasm              # rebuild wasm/hikd_audio.wasm (needs wasm32-unknown-unknown)
npm run typecheck && npm test
```

## License
MIT

### Local call rehearsal

Point the STT, LLM, and TTS variables at test endpoints and run
`npm run fake-call -- /tmp/voice-demo.wav`. The fixture generates its own carrier signing
key, verifies that the unsigned webhook is refused, sends a signed call through the local
WebSocket, and checks that the caller can interrupt the greeting. It writes the spoken
response as a WAV and reports when the first reply frame went out. Calendar, callback
delivery, real carrier actions, and publishing to remote relays are disabled in the rehearsal.

For a fully local rehearsal, point the same variables at existing OpenAI-compatible
STT, LLM, and TTS servers. Loopback HTTP endpoints require
`ALLOW_INSECURE_LOOPBACK=true`. Set `TTS_FORMAT=pcm` and `TTS_SAMPLE_RATE` to
match the provider when it streams raw mono PCM.

For an encrypted native MoQ test, pass this WAV to the loopback example in the matching
MoQ fork. Keep carrier audio in the agent, where streaming providers process it. The
fork demo uses an ephemeral key to verify that a local relay can deliver the result
without seeing the audio.

## Voice rehearsal results

November 28, 2026. A synthetic call through the local carrier emulator verified unsigned webhook rejection, signed call setup, greeting interruption, and outbound PCM. Local PocketSphinx and eSpeak NG handled speech, with an OpenAI-compatible instruction model for responses. The first frame went out 2.135 s after the VAD-estimated end of speech and 1.798 s after the final caller frame observed by the emulator. The latency target is 800 ms.

The instruction model passed 5 of 8 scripted scenarios. Booking, callback capture, and the reply wording in the prompt-injection case need follow-up. A second local model passed 7 of 8 scripted checks, with booking still failing. The protected speech-provider benchmark awaits authorization. Clean install, package contents, build, typecheck, and all 26 tests passed.

The response WAV was recovered byte for byte through the [rind-backed MoQ fork demo](https://github.com/steelhead99x/moq/tree/codex/hikd-voice-local-demo/demo/hikd-voice). Hosted key distribution, live carrier routing, and a video avatar remain pending. [Voice draft PR](https://github.com/steelhead99x/hikd-voice/pull/1) · [Private plugin PR](https://github.com/steelhead99x/moq-pro-plugin/pull/1)

A follow-up rehearsal used a GPU workstation’s speech and instruction-model services through a
temporary SSH tunnel. Signed carrier emulation, greeting interruption, and spoken reply
playback passed. The final run measured 1.082 s from estimated end of speech to first
outbound audio. A separate one-round stage benchmark estimated 811 ms. The two numbers
measure different paths.

The Job Assistant passed all eight scripted cases in the final model run with per-call
Mastra history and simulated calendar and callback endpoints. The booking tool now requires
a separate caller turn transcribed as “yes” before writing to the calendar. A failed callback
delivery returns a tool error. The model still occasionally promises a callback without
evidence about when the owner will respond. Type checking, the build, and 29 tests passed.

The rehearsal used a local carrier emulator and a loopback MoQ relay. The Cloudflare
Access route, live phone numbers, real calendar writes and callback delivery, and the hosted
moq.pro bridge remain unverified.

A later signed rehearsal measured 968 ms from estimated end of speech to first outbound
audio. The turn trace recorded 375 ms for pause detection and transcription, 468 ms to the
first model token, 16 ms to a speakable clause, and 108 ms from that clause to outbound
audio. Each stage is rounded independently. A separate one-round estimate was 838 ms
with a 60 ms assumed carrier buffer. These single runs do not establish a performance trend.

On November 29, three sequential signed emulator calls used the benchmark GPU workstation’s Qwen3-4B
over SSH, fixture transcription at 8 kHz, and local eSpeak NG synthesis. Each caller
interrupted the greeting and received playable PCMU. From estimated end of speech to
first outbound audio, the runs took **897, 451, and 1,009 ms** (median **897 ms**).
One of three met the 800 ms target. Median time to the first model token after
transcription was **568 ms**. The GPU workstation’s load average at the start was
10.95 / 9.60 / 9.06. These timings cover the emulator path with local speech fixtures.
The production speech benchmark remains pending.
