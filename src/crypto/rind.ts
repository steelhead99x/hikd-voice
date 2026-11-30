/**
 * TypeScript bindings for the rind wasm module (crates/hikd-rind → wasm/hikd_rind.wasm).
 *
 * Every AEAD, HKDF, X25519 and Ed25519 call goes through rind. The host only supplies
 * cryptographically secure random bytes via WebCrypto / node:crypto.
 */
export const RIND_KEY_LEN = 16;
export const RIND_NONCE_LEN = 12;
export const RIND_TAG_LEN = 16;
export const RIND_X25519_LEN = 32;
export const RIND_ED25519_PUB_LEN = 32;
export const RIND_ED25519_SIG_LEN = 64;
export const RIND_ED25519_SEED_LEN = 32;

interface Exports {
  memory: WebAssembly.Memory;
  hikd_rind_alloc(len: number): number;
  hikd_rind_free(ptr: number, len: number): void;
  hikd_rind_hkdf(ikm: number, ikmLen: number, salt: number, saltLen: number, info: number, infoLen: number, out: number, outLen: number): number;
  hikd_rind_aead_seal(key: number, nonce: number, aad: number, aadLen: number, pt: number, ptLen: number, out: number, outCap: number): number;
  hikd_rind_aead_open(key: number, nonce: number, aad: number, aadLen: number, ct: number, ctLen: number, out: number, outCap: number): number;
  hikd_rind_x25519_public(secret: number, out: number): number;
  hikd_rind_x25519_agree(secret: number, peer: number, out: number): number;
  hikd_rind_ed25519_public(seed: number, out: number): number;
  hikd_rind_ed25519_sign(seed: number, msg: number, msgLen: number, out: number): number;
  hikd_rind_ed25519_verify(publicKey: number, msg: number, msgLen: number, sig: number): number;
}

export class RindError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RindError";
  }
}

export interface RindCrypto {
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, outLen: number): Uint8Array;
  seal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  open(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, ciphertextAndTag: Uint8Array): Uint8Array;
  x25519Public(secret: Uint8Array): Uint8Array;
  x25519Agree(secret: Uint8Array, peerPublic: Uint8Array): Uint8Array;
  ed25519Public(seed: Uint8Array): Uint8Array;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  randomBytes(len: number): Uint8Array;
}

function fillRandom(buf: Uint8Array): void {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(buf);
    return;
  }
  throw new RindError("no CSPRNG available (crypto.getRandomValues)");
}

export function instantiateRind(module: WebAssembly.Module): RindCrypto {
  let memory: WebAssembly.Memory | undefined;
  const instance = new WebAssembly.Instance(module, {
    env: {
      hikd_rind_host_random(ptr: number, len: number): number {
        if (!memory) return -1;
        fillRandom(new Uint8Array(memory.buffer, ptr, len));
        return 0;
      },
    },
  });
  const w = instance.exports as unknown as Exports;
  memory = w.memory;
  const u8 = () => new Uint8Array(w.memory.buffer);

  const scratch = <T>(bytes: number, fn: (ptr: number) => T): T => {
    const ptr = w.hikd_rind_alloc(Math.max(bytes, 1));
    try {
      return fn(ptr);
    } finally {
      w.hikd_rind_free(ptr, Math.max(bytes, 1));
    }
  };

  const put = (ptr: number, data: Uint8Array) => {
    u8().set(data, ptr);
  };

  return {
    randomBytes(len) {
      const out = new Uint8Array(len);
      fillRandom(out);
      return out;
    },
    hkdfSha256(ikm, salt, info, outLen) {
      return scratch(ikm.length + salt.length + info.length + outLen, (p) => {
        let o = p;
        put(o, ikm);
        o += ikm.length;
        put(o, salt);
        o += salt.length;
        put(o, info);
        o += info.length;
        const outPtr = o;
        const rc = w.hikd_rind_hkdf(p, ikm.length, p + ikm.length, salt.length, p + ikm.length + salt.length, info.length, outPtr, outLen);
        if (rc !== 0) throw new RindError("rind hkdf failed");
        return u8().slice(outPtr, outPtr + outLen);
      });
    },
    seal(key, nonce, aad, plaintext) {
      if (key.length !== RIND_KEY_LEN || nonce.length !== RIND_NONCE_LEN) throw new RindError("AES-128-GCM key must be 16 bytes and nonce 12");
      const cap = plaintext.length + RIND_TAG_LEN;
      return scratch(key.length + nonce.length + aad.length + plaintext.length + cap, (p) => {
        put(p, key);
        put(p + 16, nonce);
        put(p + 28, aad);
        put(p + 28 + aad.length, plaintext);
        const outPtr = p + 28 + aad.length + plaintext.length;
        const n = w.hikd_rind_aead_seal(p, p + 16, p + 28, aad.length, p + 28 + aad.length, plaintext.length, outPtr, cap);
        if (n < 0) throw new RindError("rind aead seal failed");
        return u8().slice(outPtr, outPtr + n);
      });
    },
    open(key, nonce, aad, ciphertextAndTag) {
      if (key.length !== RIND_KEY_LEN || nonce.length !== RIND_NONCE_LEN) throw new RindError("AES-128-GCM key must be 16 bytes and nonce 12");
      if (ciphertextAndTag.length < RIND_TAG_LEN) throw new RindError("ciphertext too short");
      const ptLen = ciphertextAndTag.length - RIND_TAG_LEN;
      return scratch(key.length + nonce.length + aad.length + ciphertextAndTag.length + ptLen, (p) => {
        put(p, key);
        put(p + 16, nonce);
        put(p + 28, aad);
        put(p + 28 + aad.length, ciphertextAndTag);
        const outPtr = p + 28 + aad.length + ciphertextAndTag.length;
        const n = w.hikd_rind_aead_open(p, p + 16, p + 28, aad.length, p + 28 + aad.length, ciphertextAndTag.length, outPtr, ptLen);
        if (n === -3) throw new RindError("rind aead authentication failed");
        if (n < 0) throw new RindError("rind aead open failed");
        return u8().slice(outPtr, outPtr + n);
      });
    },
    x25519Public(secret) {
      if (secret.length !== RIND_X25519_LEN) throw new RindError("X25519 secret must be 32 bytes");
      return scratch(64, (p) => {
        put(p, secret);
        if (w.hikd_rind_x25519_public(p, p + 32) !== 0) throw new RindError("rind x25519 public failed");
        return u8().slice(p + 32, p + 64);
      });
    },
    x25519Agree(secret, peerPublic) {
      if (secret.length !== RIND_X25519_LEN || peerPublic.length !== RIND_X25519_LEN) throw new RindError("X25519 keys must be 32 bytes");
      return scratch(96, (p) => {
        put(p, secret);
        put(p + 32, peerPublic);
        if (w.hikd_rind_x25519_agree(p, p + 32, p + 64) !== 0) throw new RindError("rind x25519 agree failed");
        return u8().slice(p + 64, p + 96);
      });
    },
    ed25519Public(seed) {
      if (seed.length !== RIND_ED25519_SEED_LEN) throw new RindError("Ed25519 seed must be 32 bytes");
      return scratch(64, (p) => {
        put(p, seed);
        if (w.hikd_rind_ed25519_public(p, p + 32) !== 0) throw new RindError("rind ed25519 public failed");
        return u8().slice(p + 32, p + 64);
      });
    },
    ed25519Sign(seed, message) {
      if (seed.length !== RIND_ED25519_SEED_LEN) throw new RindError("Ed25519 seed must be 32 bytes");
      return scratch(seed.length + message.length + RIND_ED25519_SIG_LEN, (p) => {
        put(p, seed);
        put(p + 32, message);
        if (w.hikd_rind_ed25519_sign(p, p + 32, message.length, p + 32 + message.length) !== 0) throw new RindError("rind ed25519 sign failed");
        return u8().slice(p + 32 + message.length, p + 32 + message.length + RIND_ED25519_SIG_LEN);
      });
    },
    ed25519Verify(publicKey, message, signature) {
      if (publicKey.length !== RIND_ED25519_PUB_LEN || signature.length !== RIND_ED25519_SIG_LEN) return false;
      return scratch(publicKey.length + message.length + signature.length, (p) => {
        put(p, publicKey);
        put(p + 32, message);
        put(p + 32 + message.length, signature);
        return w.hikd_rind_ed25519_verify(p, p + 32, message.length, p + 32 + message.length) === 0;
      });
    },
  };
}

let cached: RindCrypto | undefined;

export async function loadRind(): Promise<RindCrypto> {
  if (cached) return cached;
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(new URL("../../wasm/hikd_rind.wasm", import.meta.url));
  cached = instantiateRind(new WebAssembly.Module(bytes));
  return cached;
}

/** Test hook. */
export function resetRindCache(): void {
  cached = undefined;
}
