# Limits

What works, what doesn't yet, and why. Numbers are targets until `npm run bench` runs against
your endpoints.

| Component | Works today | Hard limits / not yet |
|---|---|---|
| Phone pipeline | Telnyx answer + bidirectional RTP stream, PCMU/PCMA/L16, Rust VAD, barge-in with `clear`, paced 20 ms output, max call length | STT is batch per utterance (OpenAI `/audio/transcriptions` has no partials), so end-of-turn waits `TURN_END_SILENCE_MS` (260 ms default) plus the STT round trip. Energy VAD, no semantic end-of-turn detection. TTS requests are per sentence. A PCM endpoint can stream audio per response with `TTS_FORMAT=pcm`; WAV endpoints buffer each response. No DTMF menu. No call transfer. |
| Mastra agent | Streaming tokens, sentence chunking (first clause cut early), tools, per-call agent | Prompt guardrails are probabilistic; small local models follow them less reliably. xAI `reasoningEffort` is passed as a provider option; models that don't accept it ignore or reject it, and high effort adds seconds of latency, which is wrong for live calls. |
| Templates | Directory templates, private overlays (merge json, replace instructions, accumulate policy), per-number binding, random voice per call | Voice names must exist on your TTS server (not validated at start-up). No hot reload. |
| Memory | Message history, resource-scoped working memory (caller card), semantic recall (if `EMBED_*` set), observational memory (uses the LLM or `OBSERVER_*`), fresh call-scoped resource and thread IDs, `prune` | Semantic recall needs an embeddings endpoint; off otherwise. Observational memory adds background LLM calls. Retention is a manual/cron `prune`, not automatic. A new session starts with a fresh resource. Cross-call recognition requires a separate authenticated identity design. |
| Caller lookup | Offline area code → region/time zone; optional Telnyx CNAM/carrier lookup (cached, 800 ms budget) | Area codes are geographic hints only (mobile numbers move). CNAM is often empty or stale and is billed per lookup. |
| Calendar booking | `get_available_times` / `book_meeting` over a small JSON contract; caller number injected; must be an offered slot; confirmation required; 2 bookings per call | Depends on the calendar service; no cancel/reschedule tool yet. Spelling emails by voice is error-prone, so the agent reads them back. |
| Callback notes | `take_message` → optional webhook | Without `NOTES_WEBHOOK_URL` the service reports a delivery failure. A successful HTTP response acknowledges submission. Verify downstream delivery at the receiver. |
| MoQ transport | Not enabled. | See E2EE. Model calls stay on HTTPS: OpenAI-compatible servers don't speak MoQ. |
| E2EE (rind) | Provider seam + fail-closed policy | No reviewed MoQ track-encryption profile in rind yet (docs/e2ee.md). |
| Avatar | Not built in this repo | Phone calls are audio-only. |
