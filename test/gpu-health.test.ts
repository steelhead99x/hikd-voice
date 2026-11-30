import { test } from "node:test";
import assert from "node:assert/strict";
import { loadRind } from "../src/crypto/rind.ts";
import { BACKUP_GPU, PRIMARY_GPU, decodeHealth, encodeHealth, pickGpu, type GpuHealth } from "../src/gpu/health.ts";
import { parseRootSecret } from "../src/transport/rind-e2ee.ts";

function warm(partial: Partial<GpuHealth> & Pick<GpuHealth, "gpuId" | "framework">): GpuHealth {
  return { warm: true, stt: true, llm: true, tts: true, activeCalls: 0, ts: Date.now(), ...partial };
}

test("edge prefers a warm gaming-001 and fails over to Alienware, then rejects cleanly", () => {
  const map = new Map<string, GpuHealth>();
  assert.equal(pickGpu("mastra", map).gpuId, undefined);
  map.set("alienware/mastra", warm({ gpuId: "alienware", framework: "mastra" }));
  assert.equal(pickGpu("mastra", map).gpuId, BACKUP_GPU);
  map.set("gaming-001/mastra", warm({ gpuId: "gaming-001", framework: "mastra" }));
  assert.equal(pickGpu("mastra", map).gpuId, PRIMARY_GPU);
  map.set("gaming-001/mastra", warm({ gpuId: "gaming-001", framework: "mastra", warm: false }));
  assert.equal(pickGpu("mastra", map).gpuId, BACKUP_GPU);
  map.set("gaming-001/mastra", warm({ gpuId: "gaming-001", framework: "mastra", ts: Date.now() - 60_000 }));
  assert.equal(pickGpu("mastra", map).gpuId, BACKUP_GPU);
});

test("GPU health heartbeats are rind-encrypted and authentic", async () => {
  const rind = await loadRind();
  const root = parseRootSecret("health-root-secret-not-for-production-0001");
  const health = warm({ gpuId: "gaming-001", framework: "mastra", activeCalls: 1 });
  const packed = encodeHealth(rind, root, health);
  assert.notEqual(new TextDecoder().decode(packed).includes("gaming-001"), true);
  const opened = decodeHealth(rind, root, "gaming-001", "mastra", packed);
  assert.equal(opened.warm, true);
  assert.equal(opened.activeCalls, 1);
  const flip = new Uint8Array(packed);
  flip[flip.length - 1] ^= 1;
  assert.throws(() => decodeHealth(rind, root, "gaming-001", "mastra", flip));
});
