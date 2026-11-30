import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { createCallAgent } from "../src/agent/index.ts";
import { testConfig } from "./helpers.ts";

test("the Mastra assistant is a real @mastra/core Agent with @mastra/core tools", () => {
  const ping = createTool({
    id: "ping",
    description: "ping",
    inputSchema: z.object({}),
    execute: async () => ({ ok: true }),
  });
  const agent = createCallAgent({
    cfg: testConfig(),
    name: "Sam",
    instructions: "You are a test agent.",
    tools: { ping },
  });
  assert.ok(agent instanceof Agent);
  assert.equal(agent.name, "Sam");
});
