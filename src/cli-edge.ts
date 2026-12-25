#!/usr/bin/env node
/**
 * VPS entrypoint: Telnyx webhooks on this host. Does not change DNS or Telnyx routing.
 * Require E2EE_ROOT_SECRET. See docs/runbook-moq-outbound.md.
 */
import { loadConfig, ConfigError } from "./config.ts";
import { createEdgeBridge } from "./edge/bridge.ts";

async function main() {
  const cfg = loadConfig();
  // The MoQ client traces track paths, which contain full call control ids, to console.debug.
  if (cfg.logLevel !== "debug") console.debug = () => {};
  if (!cfg.e2eeRootSecret) throw new ConfigError("E2EE_ROOT_SECRET is required on the edge so moq.pro only sees ciphertext");
  const edge = await createEdgeBridge(cfg);
  const server = await edge.listen();
  const stop = async () => {
    await edge.close();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? `config error: ${err.message}` : err);
  process.exit(1);
});
