/** Resample between any two rates whose LCM is reachable with integer steps (e.g. 24k → 16k via 48k). */
import type { AudioCore, Resampler } from "./core.ts";

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

export function createChain(core: AudioCore, from: number, to: number): Resampler {
  if (from === to) return { from, to, process: (p) => p, free() {} };
  if (to % from === 0 || from % to === 0) return core.createResampler(from, to);
  const mid = (from / gcd(from, to)) * to;
  if (mid > 192_000) throw new Error(`no resampling path ${from} → ${to}`);
  const up = core.createResampler(from, mid);
  const down = core.createResampler(mid, to);
  return {
    from,
    to,
    process: (p) => down.process(up.process(p)),
    free() {
      up.free();
      down.free();
    },
  };
}
