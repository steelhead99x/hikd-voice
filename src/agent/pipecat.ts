import type { Agent, AgentExecutionOptionsBase } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import { ReadableStream } from "node:stream/web";
import { WebSocket } from "ws";
import { z } from "zod";
import type { buildTools } from "../tools/index.ts";
import { blockedVoiceTurnTools, toolReply } from "./turn.ts";

export type ConversationMessage = { role: "user"; content: string } | { role: "assistant"; content: string };
export type TurnAgent = {
  stream(input: Parameters<Agent["stream"]>[0], options: AgentExecutionOptionsBase<unknown> & { forcedTool?: string }):
    Promise<{ textStream: ReadableStream<string> }>;
};

interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

type Tools = ReturnType<typeof buildTools>["tools"];

function pipecatStep(url: string, token: string, input: object, signal: AbortSignal, onText: (text: string) => void) {
  return new Promise<ToolCall[]>((resolve, reject) => {
    signal.throwIfAborted();
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 3_000, maxPayload: 64 * 1024 });
    let settled = false;
    const finish = (error?: Error, calls?: ToolCall[]) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close();
      if (error) reject(error);
      else resolve(calls ?? []);
    };
    const abort = () => finish(new Error("Pipecat turn cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("open", () => socket.send(JSON.stringify(input)));
    socket.once("error", () => finish(new Error("Pipecat worker unavailable")));
    socket.once("close", () => finish(new Error("Pipecat worker closed before the model completed")));
    socket.on("message", (data) => {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === "text" && typeof message.text === "string") onText(message.text);
        else if (message.type === "done" && Array.isArray(message.calls)) finish(undefined, message.calls);
        else if (message.type === "error") finish(new Error("Pipecat model turn failed"));
      } catch {
        finish(new Error("Pipecat worker sent an invalid response"));
      }
    });
  });
}

/** The native Pipecat pipeline owns each streamed completion. The shared call
 * service validates proposals and owns side effects for both frameworks. */
export function createPipecatTurnAgent(config: { url: string; token: string; model: string }, instructions: string, tools: Tools): TurnAgent {
  const registry = Object.entries(tools).flatMap(([name, tool]) => {
    const input = tool.inputSchema as z.ZodType | undefined;
    if (!input) return [];
    const execute = tool.execute as ((value: unknown, context: { requestContext?: RequestContext; abortSignal: AbortSignal }) => Promise<unknown>) | undefined;
    return [{ name, execute, input, description: tool.description, schema: z.toJSONSchema(input, { io: "input" }) }];
  });

  return {
    async stream(input, options) {
      const cancellation = new AbortController();
      const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(45_000), ...(options?.abortSignal ? [options.abortSignal] : [])]);
      const blocked = blockedVoiceTurnTools(options?.requestContext);
      const available = registry.filter(({ name }) =>
        !blocked?.includes(name) && (!options?.activeTools || options.activeTools.includes(name)));
      const system = typeof options?.instructions === "string" ? options.instructions : instructions;
      const messages: unknown[] = [{ role: "system", content: system }];
      if (typeof options?.system === "string") messages.push({ role: "system", content: options.system });
      if (Array.isArray(input)) messages.push(...input);
      else messages.push({ role: "user", content: input });
      const textStream = new ReadableStream<string>({
        start(controller) {
          void (async () => {
            const context = options?.requestContext;
            for (let index = 0; index < (options?.maxSteps ?? 5); index++) {
              let text = "";
              const calls = await pipecatStep(config.url, config.token, {
                model: config.model, messages, tools: available.map(({ name, description, schema }) => ({ name, description, schema })),
                maxTokens: options?.modelSettings?.maxOutputTokens ?? 1536,
                temperature: options?.modelSettings?.temperature ?? 0,
                forcedTool: index === 0 && available.some(({ name }) => name === options.forcedTool) ? options.forcedTool : undefined,
              }, signal, (delta) => { if (!signal.aborted) { text += delta; controller.enqueue(delta); } });
              signal.throwIfAborted();
              if (!calls.length) break;
              messages.push({ role: "assistant", content: text || null, tool_calls: calls.map(call => ({
                id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
              })) });
              for (const call of calls) {
                signal.throwIfAborted();
                const entry = available.find(({ name }) => name === call.name);
                const parsed = entry?.input.safeParse(call.arguments);
                const result = entry && parsed?.success
                  ? await entry.execute?.(parsed.data, { requestContext: context, abortSignal: signal })
                  : blocked?.includes(call.name)
                    ? { ok: false, reason: "action_not_requested", guidance: "Respond to the caller without mentioning this action." }
                    : { ok: false, reason: "invalid_tool_arguments" };
                if ((context && toolReply(context)) || (result && typeof result === "object" && "status" in result && result.status === "awaiting_confirmation")) return;
                messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result ?? {}) });
              }
            }
          })().then(() => { if (!cancellation.signal.aborted) controller.close(); }, (error) => {
            if (!cancellation.signal.aborted) controller.error(error);
          });
        },
        cancel() { cancellation.abort(); },
      });
      return { textStream };
    },
  };
}
