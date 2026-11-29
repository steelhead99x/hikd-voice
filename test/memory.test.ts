import assert from "node:assert/strict";
import { test } from "node:test";
import type { Memory } from "@mastra/memory";
import { pruneOldThreads } from "../src/memory/index.ts";

test("pruning visits every page before deleting old threads", async () => {
  const now = Date.UTC(2026, 10, 29);
  const threads = Array.from({ length: 225 }, (_, index) => ({ id: String(index), createdAt: new Date(0) }));
  threads.push({ id: "recent", createdAt: new Date(now) });
  const memory = {
    async listThreads({ page, perPage }: { page: number; perPage: number }) {
      return { threads: threads.slice(page * perPage, (page + 1) * perPage), hasMore: (page + 1) * perPage < threads.length };
    },
    async deleteThread(id: string) {
      threads.splice(threads.findIndex((thread) => thread.id === id), 1);
    },
  } as unknown as Memory;

  await assert.rejects(pruneOldThreads(memory, -1, now), /positive integer/);
  assert.equal(await pruneOldThreads(memory, 180, now), 225);
  assert.deepEqual(threads.map(({ id }) => id), ["recent"]);
});
