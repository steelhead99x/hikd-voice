import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "../src/config.ts";
import { connectPipecatWithSharedCore } from "../src/gpu/pipecat-bridge.ts";
import { baseEnv } from "./helpers.ts";
import type { TransportSession } from "../src/transport/types.ts";

test("the speech frontend routes confirmed bookings and notes through the shared call tools", async (t) => {
  const spoken: string[] = [];
  const writes: { path: string; operation: string; body: Record<string, unknown> }[] = [];
  const slot = { slotId: 7, startAt: Math.floor(Date.now() / 1000) + 86400 };
  const providers = createServer(async (req, res) => {
    try {
      const input = [];
      for await (const chunk of req) input.push(chunk);
      const body = JSON.parse(Buffer.concat(input).toString() || "{}");
      if (req.url === "/v1/audio/speech") {
        spoken.push(body.input);
        res.writeHead(200, { "content-type": "audio/pcm" }).end(Buffer.from(new Int16Array(1440).fill(5000).buffer));
        return;
      }
      if (req.url === "/slots") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, slots: [slot] }));
        return;
      }
      if (req.url === "/book" || req.url === "/notes") {
        writes.push({ path: req.url, operation: String(req.headers["idempotency-key"]), body });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, startAt: slot.startAt }));
        return;
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>(resolve => providers.listen(0, "127.0.0.1", resolve));
  const provider = "http://127.0.0.1:" + (providers.address() as AddressInfo).port;
  const speech = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>(resolve => speech.once("listening", resolve));
  t.after(async () => {
    for (const socket of speech.clients) socket.terminate();
    speech.close();
    await new Promise<void>(resolve => providers.close(() => resolve()));
  });
  let speechSocket: WebSocket | undefined;
  speech.on("connection", socket => socket.on("message", msg => {
    const frame = JSON.parse(msg.toString());
    if (frame.type === "start") {
      assert.equal(frame.mode, "transcript");
      speechSocket = socket;
      socket.send(JSON.stringify({ type: "ready", mode: "transcript" }));
    }
  }));
  const cfg = loadConfig(baseEnv({
    ALLOW_INSECURE_LOOPBACK: "true",
    TTS_BASE_URL: provider + "/v1",
    TTS_FORMAT: "pcm",
    CALENDAR_SLOTS_URL: provider + "/slots",
    CALENDAR_BOOK_URL: provider + "/book",
    NOTES_WEBHOOK_URL: provider + "/notes",
    LLM_BASE_URL: provider + "/unused",
  }));
  let ended: ((reason: string) => void) | undefined;
  let frames = 0;
  const transport: TransportSession = {
    meta: { transport: "moq", callId: "shared-tools-test", from: "+12125550100" },
    async sendAudio() { frames++; },
    async sendHangup() {},
    onAudio() {},
    onEnded(callback) { ended = callback; },
  };
  const bridge = connectPipecatWithSharedCore({
    url: "ws://127.0.0.1:" + (speech.address() as AddressInfo).port,
    cfg, moq: transport, templateId: "meeting-watch", log: () => {},
  });
  t.after(() => bridge.close());
  await bridge.ready;

  async function reply(text: string | undefined, pattern: RegExp) {
    const count = spoken.length;
    const before = frames;
    if (text) speechSocket!.send(JSON.stringify({ type: "transcript", text, elapsedMs: 0 }));
    await t.waitFor(() => assert.ok(spoken.slice(count).some(phrase => pattern.test(phrase)) || (!text && spoken.some(phrase => pattern.test(phrase)))));
    await t.waitFor(() => assert.ok(frames >= before + 3 || (!text && frames >= 3)));
  }

  await reply(undefined, /May I have your name/);
  await reply("This is Pat Lee. My email is pat at example dot com. Please check tomorrow's calendar for a meeting.", /Which opening/);
  await reply("I choose the earlier opening.", /Say yes if these details are correct/);
  assert.deepEqual(writes, []);
  await reply("Yes.", /I've booked your meeting/);
  assert.equal(writes[0]?.path, "/book");
  assert.equal(writes[0]?.body.email, "pat@example.com");

  await reply("This is Pat Lee. Please ask the owner to call me at 212-555-0102 about the project proposal.", /Is that correct/);
  assert.equal(writes.length, 1);
  await reply("Yes, that is my name and number.", /I've saved your message/);
  assert.equal(writes[1]?.path, "/notes");
  assert.equal(writes[1]?.body.callbackNumber, "+12125550102");
  assert.equal(writes[1]?.body.template, "meeting-watch");
  assert.equal(new Set(writes.map(write => write.operation)).size, 2);
  assert.ok(writes.every(write => /^[a-f0-9-]{36}$/.test(write.operation)));
  ended?.("test_done");
});
