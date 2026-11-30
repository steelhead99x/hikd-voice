# Assistant A — Pipecat pipeline

This runner uses the **same shared core** as the Mastra hikd-voice process (Assistant B):

- Booking on `https://uc.hikd.ai/webhooks/telnyx/assistant/{slots,book}`
- Messages and call summaries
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
```

`screening.py` must stay behavior-identical to `src/assistant/screening.ts`. The Mastra assistant (B) already uses `@mastra/core` Agent, Memory, and `createTool`.
