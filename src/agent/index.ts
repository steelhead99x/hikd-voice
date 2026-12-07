/**
 * The Mastra agent for one call. A fresh Agent per call keeps tools bound to that caller; the
 * Memory instance is shared. The LLM is any OpenAI-compatible server (local vLLM, llama.cpp,
 * Ollama...), xAI Grok when LLM_PROVIDER=xai, or Claude when LLM_PROVIDER=anthropic.
 */
import { Agent } from "@mastra/core/agent";
import type { Memory } from "@mastra/memory";
import type { Config } from "../config.ts";
import { modelConfig } from "../memory/index.ts";

export function llmModel(cfg: Config) {
  if (cfg.llm.provider === "xai" && cfg.llm.xai) {
    return { id: `xai/${cfg.llm.xai.model}` as const, apiKey: cfg.llm.xai.apiKey };
  }
  if (cfg.llm.provider === "anthropic" && cfg.llm.anthropic) {
    return { id: `anthropic/${cfg.llm.anthropic.model}` as const, apiKey: cfg.llm.anthropic.apiKey };
  }
  if (!cfg.llm.openaiCompatible) throw new Error("LLM is not configured");
  return modelConfig(cfg.llm.openaiCompatible, "local");
}

/** Claude (API version 2026-10-21) returns 400 when temperature, top_p or top_k is sent, so callers drop them. */
export function llmOmitsSampling(cfg: Config): boolean {
  return cfg.llm.provider === "anthropic";
}

/** Forward an explicitly configured reasoning effort to the model provider. */
export function llmProviderOptions(cfg: Config): Record<string, Record<string, string>> | undefined {
  if (cfg.llm.provider === "xai" && cfg.llm.xai) return { xai: { reasoningEffort: cfg.llm.xai.reasoningEffort } };
  if (cfg.llm.reasoningEffort) return { openaiCompatible: { reasoningEffort: cfg.llm.reasoningEffort } };
  return undefined;
}

export function createCallAgent(opts: {
  cfg: Config;
  name: string;
  instructions: string;
  tools: Record<string, unknown>;
  memory?: Memory;
}): Agent {
  return new Agent({
    id: "phone-agent",
    name: opts.name,
    instructions: opts.instructions,
    model: llmModel(opts.cfg),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools: opts.tools as any,
    ...(opts.memory ? { memory: opts.memory } : {}),
  });
}
