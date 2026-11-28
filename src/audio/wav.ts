/** Minimal WAV (RIFF PCM16) encode/decode for STT uploads and TTS responses. */

export function encodeWav(pcm: Int16Array, sampleRate: number, channels = 1): Uint8Array {
  const data = pcm.byteLength;
  const out = new Uint8Array(44 + data);
  const v = new DataView(out.buffer);
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  w(36, "data");
  v.setUint32(40, data, true);
  const le = new DataView(out.buffer, 44);
  for (let i = 0; i < pcm.length; i++) le.setInt16(i * 2, pcm[i]!, true);
  return out;
}

export interface DecodedWav {
  pcm: Int16Array;
  sampleRate: number;
  channels: number;
}

/** Decode PCM16 WAV. Tolerates streaming WAVs whose size fields are 0 or 0xFFFFFFFF. */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let off = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    let size = v.getUint32(off + 4, true);
    const body = off + 8;
    if (id === "fmt ") {
      const format = v.getUint16(body, true);
      channels = v.getUint16(body + 2, true);
      sampleRate = v.getUint32(body + 4, true);
      bits = v.getUint16(body + 14, true);
      if (format !== 1 && format !== 0xfffe) throw new Error(`unsupported WAV format ${format}`);
    } else if (id === "data") {
      if (!sampleRate || bits !== 16) throw new Error("WAV must be 16-bit PCM");
      if (size === 0 || size === 0xffffffff || body + size > bytes.length) size = bytes.length - body;
      size -= size % (2 * channels);
      const n = size / 2;
      const pcm = new Int16Array(n);
      const d = new DataView(bytes.buffer, bytes.byteOffset + body, size);
      for (let i = 0; i < n; i++) pcm[i] = d.getInt16(i * 2, true);
      return { pcm, sampleRate, channels };
    }
    off = body + size + (size & 1);
  }
  throw new Error("WAV has no data chunk");
}

/** Raw little-endian PCM16 bytes to samples. */
export function pcm16le(bytes: Uint8Array): Int16Array {
  const n = bytes.length >> 1;
  const out = new Int16Array(n);
  const d = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = d.getInt16(i * 2, true);
  return out;
}

export function downmix(pcm: Int16Array, channels: number): Int16Array {
  if (channels <= 1) return pcm;
  const n = Math.floor(pcm.length / channels);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += pcm[i * channels + c]!;
    out[i] = Math.round(s / channels);
  }
  return out;
}
