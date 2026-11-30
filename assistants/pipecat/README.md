# Native Pipecat assistant

The native Pipecat worker uses a Pipecat pipeline and OpenAI-compatible LLM service for streamed responses and tool selection. Mastra runs its own Agent on the other numbers. The calling service provides the same template, recent call history and available tools to both runtimes. Both use the same speech providers, readback, and confirmation before external writes.

Install the pinned worker dependencies in an isolated Python environment and run `python assistants/pipecat/native_agent.py`. Configure `LLM_BASE_URL`, `LLM_MODEL`, and optionally `LLM_API_KEY` and `LLM_REASONING_EFFORT`. Use the same model settings on the Node service. The worker listens on loopback at port 17865 by default. Store a random base64url credential in a private file, and set `PIPECAT_AGENT_TOKEN_FILE` on both services. Set `PIPECAT_AGENT_URL=ws://127.0.0.1:17865/agent` on Node. The worker checks the requested model against its own configuration.

The older `pipeline.py` remains available for standalone speech experiments. Its transcript mode runs a Mastra agent behind the Python frontend. Use `native_agent.py` for framework comparisons.

Run the two text suites by setting `EVAL_FRAMEWORK=mastra` or `EVAL_FRAMEWORK=pipecat` and selecting `EVAL_VARIANT=baseline` and `paraphrase`. The fixtures use disposable receivers. The spoken harness `scripts/bench-assistant-turns.ts` requires the native Pipecat worker. [Production bindings](../../docs/reference/production-lines.md)
