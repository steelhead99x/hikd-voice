/**
 * TypeScript bindings for the Rust audio core (crates/hikd-audio → wasm/hikd_audio.wasm).
 *
 * The module has no imports, so it instantiates the same way in Node, Deno, Bun, browsers and
 * Cloudflare Workers. Pass a precompiled `WebAssembly.Module` where runtime compilation is not
 * allowed (Workers: `import mod from "hikd-voice/wasm/hikd_audio.wasm"`).
 */

interface Exports {
  memory: WebAssembly.Memory;
  hikd_alloc(len: number): number;
  hikd_free(ptr: number, len: number): void;
  hikd_ulaw_decode(i: number, n: number, o: number): void;
  hikd_ulaw_encode(i: number, n: number, o: number): void;
  hikd_alaw_decode(i: number, n: number, o: number): void;
  hikd_alaw_encode(i: number, n: number, o: number): void;
  hikd_l16_decode(i: number, nBytes: number, be: number, o: number): number;
  hikd_l16_encode(i: number, n: number, be: number, o: number): number;
  hikd_resampler_new(from: number, to: number): number;
  hikd_resampler_process(h: number, i: number, n: number, o: number, cap: number): number;
  hikd_resampler_free(h: number): void;
  hikd_vad_new(marginDb: number, minDbfs: number): number;
  hikd_vad_process(h: number, i: number, n: number): number;
  hikd_vad_last_dbfs(h: number): number;
  hikd_vad_noise_floor_dbfs(h: number): number;
  hikd_vad_free(h: number): void;
}

export interface Resampler {
  readonly from: number;
  readonly to: number;
  process(pcm: Int16Array): Int16Array;
  free(): void;
}

export interface Vad {
  /** True if this frame is speech. */
  process(frame: Int16Array): boolean;
  readonly lastDbfs: number;
  readonly noiseFloorDbfs: number;
  free(): void;
}

export interface AudioCore {
  ulawDecode(bytes: Uint8Array): Int16Array;
  ulawEncode(pcm: Int16Array): Uint8Array;
  alawDecode(bytes: Uint8Array): Int16Array;
  alawEncode(pcm: Int16Array): Uint8Array;
  l16Decode(bytes: Uint8Array, bigEndian: boolean): Int16Array;
  l16Encode(pcm: Int16Array, bigEndian: boolean): Uint8Array;
  createResampler(from: number, to: number): Resampler;
  createVad(opts?: { marginDb?: number; minDbfs?: number }): Vad;
}

export function instantiateAudioCore(module: WebAssembly.Module): AudioCore {
  const instance = new WebAssembly.Instance(module, {});
  const w = instance.exports as unknown as Exports;

  /** Run `fn` with a scratch buffer of `bytes`, freeing it afterwards. */
  const scratch = <T>(bytes: number, fn: (ptr: number) => T): T => {
    const ptr = w.hikd_alloc(bytes);
    try {
      return fn(ptr);
    } finally {
      w.hikd_free(ptr, bytes);
    }
  };
  // Views must be created after any allocation, since memory growth detaches old buffers.
  const u8 = () => new Uint8Array(w.memory.buffer);

  const putI16 = (ptr: number, pcm: Int16Array) =>
    u8().set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), ptr);
  const getI16 = (ptr: number, n: number) => {
    const out = new Int16Array(n);
    new Uint8Array(out.buffer).set(u8().subarray(ptr, ptr + n * 2));
    return out;
  };

  const g711Decode = (fn: (i: number, n: number, o: number) => void) => (bytes: Uint8Array) =>
    scratch(bytes.length * 3, (p) => {
      u8().set(bytes, p);
      fn(p, bytes.length, p + bytes.length + (bytes.length & 1));
      return getI16(p + bytes.length + (bytes.length & 1), bytes.length);
    });
  const g711Encode = (fn: (i: number, n: number, o: number) => void) => (pcm: Int16Array) =>
    scratch(pcm.length * 3, (p) => {
      putI16(p, pcm);
      fn(p, pcm.length, p + pcm.length * 2);
      return u8().slice(p + pcm.length * 2, p + pcm.length * 3);
    });

  return {
    ulawDecode: g711Decode(w.hikd_ulaw_decode),
    ulawEncode: g711Encode(w.hikd_ulaw_encode),
    alawDecode: g711Decode(w.hikd_alaw_decode),
    alawEncode: g711Encode(w.hikd_alaw_encode),
    l16Decode(bytes, bigEndian) {
      const even = bytes.length & ~1;
      return scratch(even * 2 + 2, (p) => {
        u8().set(bytes.subarray(0, even), p);
        const n = w.hikd_l16_decode(p, even, bigEndian ? 1 : 0, p + even);
        return getI16(p + even, n);
      });
    },
    l16Encode(pcm, bigEndian) {
      return scratch(pcm.length * 4 + 2, (p) => {
        putI16(p, pcm);
        const n = w.hikd_l16_encode(p, pcm.length, bigEndian ? 1 : 0, p + pcm.length * 2);
        return u8().slice(p + pcm.length * 2, p + pcm.length * 2 + n);
      });
    },
    createResampler(from, to) {
      let h = w.hikd_resampler_new(from, to);
      if (!h) throw new Error(`resampler: ${from} Hz → ${to} Hz is not an integer ratio`);
      const factor = Math.ceil(to / from);
      return {
        from,
        to,
        process(pcm) {
          if (!h) throw new Error("resampler freed");
          const cap = pcm.length * factor + 8;
          return scratch(pcm.length * 2 + cap * 2, (p) => {
            putI16(p, pcm);
            const n = w.hikd_resampler_process(h, p, pcm.length, p + pcm.length * 2, cap);
            return getI16(p + pcm.length * 2, n);
          });
        },
        free() {
          if (h) w.hikd_resampler_free(h);
          h = 0;
        },
      };
    },
    createVad(opts = {}) {
      let h = w.hikd_vad_new(opts.marginDb ?? 9, opts.minDbfs ?? -45);
      return {
        process(frame) {
          if (!h) throw new Error("vad freed");
          return scratch(frame.length * 2, (p) => {
            putI16(p, frame);
            return w.hikd_vad_process(h, p, frame.length) === 1;
          });
        },
        get lastDbfs() {
          return h ? w.hikd_vad_last_dbfs(h) : -100;
        },
        get noiseFloorDbfs() {
          return h ? w.hikd_vad_noise_floor_dbfs(h) : -100;
        },
        free() {
          if (h) w.hikd_vad_free(h);
          h = 0;
        },
      };
    },
  };
}

let cached: AudioCore | undefined;

/** Load the bundled wasm from disk (Node, Bun, Deno). */
export async function loadAudioCore(): Promise<AudioCore> {
  if (cached) return cached;
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(new URL("../../wasm/hikd_audio.wasm", import.meta.url));
  cached = instantiateAudioCore(new WebAssembly.Module(bytes));
  return cached;
}
