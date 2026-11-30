/**
 * Caller memory with all four Mastra memory types:
 *   1. message history     lastMessages of the current call's thread
 *   2. working memory      a resource-scoped "caller card", kept across calls
 *   3. semantic recall     vector search over the caller's earlier calls (local embeddings)
 *   4. observational memory background observer/reflector that compresses long histories
 *
 * Storage is LibSQL (a local file by default). The resource id is HMAC(secret, caller number),
 * so the database never holds raw caller numbers as keys and repeat callers are recognized.
 * Each call is one thread. The prune command removes threads older than the requested age.
 */
import { Memory } from "@mastra/memory";
import { LibSQLStore, LibSQLVector } from "@mastra/libsql";
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";
import type { MemoryConfig } from "@mastra/core/memory";
import type { Config, EndpointConfig } from "../config.ts";
import type { TemplateMemory } from "../templates/index.ts";

export const CALLER_CARD = `# Caller card
- Name:
- Company or organization:
- Role:
- Preferred callback time:
- Past reasons for calling:
- Meetings booked (date and topic only):
- Notes for next time:
`;

export function modelConfig(e: EndpointConfig, providerId = "local") {
  return { providerId, modelId: e.model, url: e.baseUrl, apiKey: e.apiKey ?? "unused", headers: e.headers };
}

export function createMemory(cfg: Config): Memory {
  const storage = new LibSQLStore({ id: "hikd-voice-store", url: cfg.memory.dbUrl, authToken: cfg.memory.dbAuthToken });
  const embedder = cfg.memory.embedder ? new ModelRouterEmbeddingModel(modelConfig(cfg.memory.embedder, "local-embed")) : undefined;
  const vector = embedder ? new LibSQLVector({ id: "hikd-voice-vector", url: cfg.memory.dbUrl, authToken: cfg.memory.dbAuthToken }) : undefined;
  return new Memory({
    storage,
    ...(vector && embedder ? { vector, embedder } : {}),
    options: { lastMessages: 16, semanticRecall: false, workingMemory: { enabled: true, scope: "resource", template: CALLER_CARD } },
  });
}

/** Per-template memory options for agent.stream({ memory: { options } }). */
export function memoryOptions(t: TemplateMemory, cfg: Config): MemoryConfig {
  const observer = cfg.memory.observerModel ?? cfg.llm.openaiCompatible;
  return {
    lastMessages: t.lastMessages,
    semanticRecall:
      t.semanticRecall && cfg.memory.embedder
        ? { topK: t.semanticRecall.topK, messageRange: t.semanticRecall.messageRange, scope: "resource" }
        : false,
    workingMemory: t.workingMemory ? { enabled: true, scope: "resource", template: CALLER_CARD } : { enabled: false },
    observationalMemory: t.observationalMemory && observer ? { enabled: true, model: modelConfig(observer, "local-observer") } : false,
  };
}

/** Delete call threads older than retentionDays for every caller. Returns how many were removed. */
export async function pruneOldThreads(memory: Memory, retentionDays: number, now = Date.now()): Promise<number> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new RangeError("retentionDays must be a positive integer");
  }
  const cutoff = now - retentionDays * 86400_000;
  const staleIds: string[] = [];
  for (let page = 0; ; page++) {
    const out = await memory.listThreads({ page, perPage: 200 });
    for (const thread of out.threads) {
      if (new Date(thread.updatedAt ?? thread.createdAt).getTime() < cutoff) staleIds.push(thread.id);
    }
    if (!out.hasMore) break;
  }
  // Deleting during pagination moves later threads into pages already visited.
  for (const id of staleIds) await memory.deleteThread(id);
  return staleIds.length;
}

/** A short private summary of what we know about a caller, for the system prompt. */
export async function callerSummary(memory: Memory, resourceId: string, threadId: string): Promise<{ returning: boolean; card?: string; name?: string }> {
  const prior = await memory.listThreads({ filter: { resourceId }, perPage: 5 }).catch(() => undefined);
  const returning = (prior?.threads ?? []).some((t) => t.id !== threadId);
  const card = await memory.getWorkingMemory({ threadId, resourceId }).catch(() => null);
  const filled = card && card !== CALLER_CARD && /:\s*\S/.test(card) ? card : undefined;
  const name = filled?.match(/- Name:\s*([^\n]+)/)?.[1]?.trim();
  return { returning, card: filled, name: name || undefined };
}
