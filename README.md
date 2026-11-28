# hikd-voice

A fast, self-hostable **phone voice agent**. Calls come in over Telnyx, a [Mastra](https://mastra.ai)
agent with memory and tools answers, and speech-to-text, the LLM and text-to-speech run on any
**OpenAI-compatible** servers, including your own hardware. xAI Grok is an optional LLM.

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
- Recognizes repeat callers with all four Mastra memory types, keyed by a hash of the caller's number.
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

## Tools
`get_available_times`, `book_meeting`, `take_message`, `area_code_info` (offline),
`caller_lookup` (Telnyx CNAM, opt-in), `caller_profile`, `end_call`. A tool exists for a call
only if both the template and `ALLOWED_TOOLS` list it. The calendar contract is in
`src/calendar/client.ts`.

## Memory
Mastra message history, working memory (a "caller card"), semantic recall (set `EMBED_*`) and
observational memory, stored in LibSQL (`MEMORY_DB_URL`, a local file by default). Prune old calls:
`npx hikd-voice prune 180`.

## Speed
Run `npm run bench` against your endpoints: it reports STT, LLM first token / first clause, TTS
first chunk and an estimated mouth-to-ear time. Each call logs `turn latency` per turn.
Target: under ~800 ms. See [docs/limits.md](docs/limits.md) for what bounds it.

## Evals
`npm run eval` runs scripted calls (booking, message, prompt injection, private questions, sales,
rude and off-topic callers) against the configured LLM and checks every reply.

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

For credential-free speech on the same machine, install PocketSphinx in a Python virtual
environment and install eSpeak NG and FFmpeg. Start `python scripts/local-speech.py`, then use
the following with an OpenAI-compatible model endpoint.

```sh
export ALLOW_INSECURE_LOOPBACK=true
export STT_BASE_URL=http://127.0.0.1:44178/v1 STT_MODEL=pocketsphinx
export TTS_BASE_URL=http://127.0.0.1:44178/v1 TTS_MODEL=espeak TTS_FORMAT=pcm TTS_SAMPLE_RATE=16000
npm run fake-call -- /tmp/voice-demo.wav
```

For an encrypted native MoQ test, pass this WAV to the loopback example in the matching
MoQ fork. Keep carrier audio in the agent, where streaming providers process it. The
fork demo uses an ephemeral key to verify that a local relay can deliver the result
without seeing the audio.
