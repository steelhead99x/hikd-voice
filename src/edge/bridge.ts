/**
 * Thin Telnyx ↔ moq.pro edge for a plain VPS (Node, Docker or systemd).
 * No Cloudflare compute. The home GPU is never inbound; this process has the
 * public webhook/media sockets and publishes/subscribes ciphertext on cdn.moq.pro.
 *
 * Do not point production Telnyx routing or DNS at this service until Kyle approves
 * the cutover. This module does not change routing by itself.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { frameworkForNumber, parseFrameworkBindings, type AssistantFramework } from "../assistant/frameworks.ts";
import type { Config } from "../config.ts";
import { BACKUP_GPU, PRIMARY_GPU, pickGpu, type GpuHealth } from "../gpu/health.ts";
import { verifyTelnyxSignature } from "../security/ed25519.ts";
import { jsonLogger, type Logger } from "../security/redact.ts";
import { TelnyxClient } from "../telnyx/client.ts";
import { parseWebhook } from "../telnyx/events.ts";
import { RateLimiter } from "../security/rate-limit.ts";
import { admitCall, type AdmitPolicy } from "../transport/admit.ts";
import { incomingFromTelnyxEvent } from "../transport/telnyx.ts";

const MAX_BODY = 64 * 1024;

export interface EdgeBridge {
  listen(): Promise<Server>;
  close(): Promise<void>;
  handleWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): Promise<{ status: number; body: string }>;
  pick(framework: AssistantFramework, now?: number): ReturnType<typeof pickGpu>;
  noteHealth(health: GpuHealth): void;
}

const header = (h: Record<string, string | string[] | undefined>, k: string) => {
  const v = h[k] ?? h[k.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

export async function createEdgeBridge(cfg: Config, opts: { log?: Logger; telnyx?: TelnyxClient; now?: () => number } = {}): Promise<EdgeBridge> {
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: false });
  const telnyx = opts.telnyx ?? new TelnyxClient(cfg.telnyx.apiKey, cfg.telnyx.apiBase);
  const frameworks = parseFrameworkBindings(cfg.frameworks?.numberBindingsRaw);
  const limiter = new RateLimiter(cfg.security.callsPerMinutePerCaller);
  const snapshots = new Map<string, GpuHealth>();
  let server: Server | undefined;
  const policy = (): AdmitPolicy => ({
    allowedDestinations: new Set(),
    allowedNumbers: cfg.security.allowedNumbers,
    templateFor: (to) => (to && cfg.templates.numberBindings.get(to)) || cfg.templates.defaultId,
    activeCalls: 0,
    maxConcurrentCalls: cfg.security.maxConcurrentCalls,
    takeCallerSlot: (from) => limiter.take(from),
  });

  async function handleWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>) {
    const v = await verifyTelnyxSignature({
      payload: rawBody,
      signature: header(headers, "telnyx-signature-ed25519") ?? "",
      timestamp: header(headers, "telnyx-timestamp") ?? "",
      publicKey: cfg.telnyx.publicKey,
      toleranceSec: cfg.security.webhookToleranceSec,
    });
    if (!v.ok) return { status: 401, body: "unauthorized" };
    let parsed: unknown = rawBody;
    try { parsed = JSON.parse(rawBody); } catch { return { status: 400, body: "bad json" }; }
    const ev = parseWebhook(parsed);
    if (!ev || ev.eventType !== "call.initiated") return { status: 200, body: "ok" };
    const incoming = incomingFromTelnyxEvent({
      eventType: ev.eventType,
      direction: ev.direction,
      callControlId: ev.callControlId,
      from: ev.from,
      to: ev.to,
    });
    if (!incoming) return { status: 200, body: "ok" };
    const decision = admitCall(policy(), incoming);
    if (!decision.ok) {
      await telnyx.reject(ev.callControlId, decision.reason === "busy" ? "USER_BUSY" : "CALL_REJECTED").catch(() => {});
      return { status: 200, body: "rejected" };
    }
    const framework = frameworkForNumber(ev.to, frameworks);
    if (!framework) {
      await telnyx.reject(ev.callControlId).catch(() => {});
      return { status: 200, body: "unassigned" };
    }
    const chosen = pickGpu(framework, snapshots, (opts.now ?? Date.now)());
    if (!chosen.gpuId) {
      log("warn", "no warm gpu, rejecting call", { framework, primary: PRIMARY_GPU, backup: BACKUP_GPU });
      await telnyx.reject(ev.callControlId, "USER_BUSY").catch(() => {});
      return { status: 200, body: "no_warm_gpu" };
    }
    log("info", "admitted to gpu", { framework, gpu: chosen.gpuId, template: decision.templateId });
    return { status: 200, body: JSON.stringify({ ok: true, framework, gpu: chosen.gpuId }) };
  }

  return {
    noteHealth(health) {
      snapshots.set(`${health.gpuId}/${health.framework}`, health);
    },
    pick(framework, now) {
      return pickGpu(framework, snapshots, now ?? Date.now());
    },
    handleWebhook,
    async listen(): Promise<Server> {
      const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const path = new URL(req.url ?? "/", "http://local").pathname;
        if (req.method === "GET" && path === "/healthz") {
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end("ok");
          return;
        }
        if (req.method === "POST" && path === "/telnyx/webhook") {
          const chunks: Buffer[] = [];
          let n = 0;
          for await (const c of req as AsyncIterable<Buffer>) {
            n += c.length;
            if (n > MAX_BODY) {
              res.writeHead(413);
              res.end("too large");
              return;
            }
            chunks.push(c);
          }
          const r = await handleWebhook(Buffer.concat(chunks).toString("utf8"), req.headers);
          res.writeHead(r.status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end(r.body);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      server = httpServer;
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(cfg.port, cfg.host, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
      log("info", "edge listening", { port: cfg.port, note: "do not point production Telnyx or DNS here until cutover is approved" });
      return httpServer;
    },
    async close() {
      const s = server;
      server = undefined;
      if (!s) return;
      await new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

export { pickGpu, PRIMARY_GPU, BACKUP_GPU };
