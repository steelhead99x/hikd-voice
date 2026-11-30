# Assistant A — Python speech frontend

With `PIPECAT_SHARED_CORE=true` on the GPU unit, the Python process detects speech and transcribes it. The same Node conversation session used by Mastra owns caller state, memory, tool execution, readback, response audio, and recording consent.

- Calendar booking and callback delivery when the configured backends are available
- Recruiter guardrails and no default transfer (shield Kyle)
- Name first, then Kyle/KD only if asked
- Caller-name blacklist from `CALLER_NAME_BLACKLIST` / `CALLER_NAME_BLACKLIST_FILE` (never in the repo)

Proposed number split (override with `NUMBER_FRAMEWORKS`):

| Number | Persona | Framework |
|---|---|---|
| +1 628 Ranch Desk | Ranch Desk | Mastra (B) |
| +1 213 Job Assistant | Job Assistant | Mastra (B) |
| +1 661 Meeting Watch | Meeting Watch | Pipecat (A) |
| +1 747 Night Operator | Night Operator | Pipecat (A) |

Export the current instructions and tools:

```
npx tsx scripts/export-assistant-core.ts > assistants/pipecat/core-manifest.json
```

`screening.py` must stay behavior-identical to `src/assistant/screening.ts`. Run its tests with `python3 assistants/pipecat/screening_test.py`.

## Live runner

The GPU process (`GPU_FRAMEWORK=pipecat`) decrypts MoQ audio and bridges PCM to this pipeline:

```
python3 assistants/pipecat/pipeline.py
# PIPECAT_URL=ws://127.0.0.1:7860 on the GPU
# PIPECAT_SHARED_CORE=true on the GPU
```

The localhost protocol negotiates transcript mode at startup. The Python frontend sends speech-start and transcript events over that same socket. The shared core plays the confirmation readback before it accepts a write. `PIPECAT_SHARED_CORE=false` retains the older independent Python generation mode for compatibility and comparison. That mode has no tool or recording delivery integration.
