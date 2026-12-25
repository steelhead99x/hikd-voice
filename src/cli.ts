#!/usr/bin/env node
import { loadConfig, ConfigError } from "./config.ts";
import { createMemory, pruneOldThreads } from "./memory/index.ts";
import { createVoiceService } from "./service.ts";
import { startGpuRuntime } from "./gpu/runtime.ts";
import { startKeepWarm } from "./gpu/warmup.ts";

async function main() {
  const cfg = loadConfig();
  // The MoQ client traces track paths, which contain full call control ids, to console.debug.
  if (cfg.logLevel !== "debug") console.debug = () => {};
  const cmd = process.argv[2] ?? "serve";
  if (cmd === "prune") {
    const days = Number(process.argv[3] ?? 180);
    const n = await pruneOldThreads(createMemory(cfg), days);
    console.log(JSON.stringify({ pruned: n, olderThanDays: days }));
    return;
  }
  if (cmd !== "serve") throw new ConfigError(`unknown command ${cmd} (serve | prune [days])`);
  const gpu = cfg.gpu?.id && cfg.e2eeRootSecret
    ? await startGpuRuntime(cfg, { echo: process.env.GPU_ECHO === "1" })
    : undefined;
  const svc = cfg.gpu?.id && cfg.e2eeRootSecret ? undefined : createVoiceService(cfg);
  if (svc) await svc.listen();
  const warm = !gpu && cfg.gpu?.id
    ? startKeepWarm(cfg, (status) => {
        console.error(JSON.stringify({ warmup: status, gpu: cfg.gpu?.id }));
      }, cfg.gpu.keepWarmMs)
    : undefined;
  const stop = async () => {
    warm?.stop();
    await gpu?.stop();
    await svc?.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? `config error: ${err.message}` : err);
  process.exit(1);
});
