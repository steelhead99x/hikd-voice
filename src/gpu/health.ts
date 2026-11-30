/**
 * Outbound GPU liveness. gaming-001 and Alienware publish an encrypted heartbeat
 * on moq.pro; the edge decrypts it (root secret never goes to the relay) and
 * fails over if the primary is stale or not warm.
 */
import type { AssistantFramework } from "../assistant/frameworks.ts";
import type { RindCrypto } from "../crypto/rind.ts";
import { deriveCallKey, packSealed, unpackSealed } from "../transport/rind-e2ee.ts";

export type GpuId = "gaming-001" | "alienware";
export const PRIMARY_GPU: GpuId = "gaming-001";
export const BACKUP_GPU: GpuId = "alienware";
export const HEALTH_STALE_MS = 8_000;

export interface GpuHealth {
  gpuId: GpuId;
  framework: AssistantFramework;
  warm: boolean;
  stt: boolean;
  llm: boolean;
  tts: boolean;
  activeCalls: number;
  ts: number;
}

export function healthBroadcastPath(gpuId: string, framework: AssistantFramework): string {
  return `hikd-voice/gpu/${gpuId}/${framework}/health`;
}

export function encodeHealth(rind: RindCrypto, rootSecret: Uint8Array, health: GpuHealth): Uint8Array {
  const callKey = deriveCallKey(rind, rootSecret, `health/${health.gpuId}/${health.framework}`);
  const key = rind.hkdfSha256(callKey, new Uint8Array(0), new TextEncoder().encode("hikd-rind-track-01/health"), 16);
  const nonce = rind.randomBytes(12);
  const pt = new TextEncoder().encode(JSON.stringify(health));
  const ct = rind.seal(key, nonce, new TextEncoder().encode("health"), pt);
  return packSealed(0, nonce, ct);
}

export function decodeHealth(rind: RindCrypto, rootSecret: Uint8Array, gpuId: GpuId, framework: AssistantFramework, payload: Uint8Array): GpuHealth {
  const { nonce, ciphertextAndTag } = unpackSealed(payload);
  const callKey = deriveCallKey(rind, rootSecret, `health/${gpuId}/${framework}`);
  const key = rind.hkdfSha256(callKey, new Uint8Array(0), new TextEncoder().encode("hikd-rind-track-01/health"), 16);
  const pt = rind.open(key, nonce, new TextEncoder().encode("health"), ciphertextAndTag);
  const parsed = JSON.parse(new TextDecoder().decode(pt)) as GpuHealth;
  if (parsed.gpuId !== gpuId || parsed.framework !== framework) throw new Error("health payload identity mismatch");
  return parsed;
}

export function pickGpu(
  framework: AssistantFramework,
  snapshots: Map<string, GpuHealth>,
  now = Date.now(),
  staleMs = HEALTH_STALE_MS,
): { gpuId: GpuId; health: GpuHealth } | { gpuId: undefined; reason: "no_warm_gpu" } {
  const fresh = (id: GpuId) => {
    const h = snapshots.get(`${id}/${framework}`);
    if (!h) return undefined;
    if (now - h.ts > staleMs) return undefined;
    if (!h.warm || !h.stt || !h.llm || !h.tts) return undefined;
    return h;
  };
  const primary = fresh(PRIMARY_GPU);
  if (primary) return { gpuId: PRIMARY_GPU, health: primary };
  const backup = fresh(BACKUP_GPU);
  if (backup) return { gpuId: BACKUP_GPU, health: backup };
  return { gpuId: undefined, reason: "no_warm_gpu" };
}
