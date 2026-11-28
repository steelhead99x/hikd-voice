/**
 * End-to-end encryption for MoQ tracks (any MoQ relay).
 *
 * Policy: MoQ is the transport for every hop that isn't the phone network, and the relay must
 * only ever see ciphertext. This module is the seam for that. It does NOT implement a cipher or
 * a key exchange: rolling our own track-encryption scheme is exactly what we don't want.
 *
 * Status: the intended provider is `rind` (pure-Rust crypto, ring/aws-lc-rs compatible API).
 * rind supplies the primitives (AEAD, HKDF, X25519, Ed25519, HPKE, ML-KEM) but, as of this
 * writing, no MoQ track-encryption profile, session or key-exchange API. Until a reviewed
 * profile exists (for example the MoQ secure-objects / E2EE draft implemented on top of rind),
 * `requireE2ee` defaults to true and every MoQ publisher refuses to start without a provider:
 * fail closed rather than send plaintext to a relay. See docs/e2ee.md.
 */
export interface TrackCipher {
  /** Encrypt one MoQ object payload. `aad` binds it to track name, group and object ids. */
  seal(plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  open(ciphertext: Uint8Array, aad: Uint8Array): Uint8Array;
}

export interface E2eeProvider {
  readonly name: string;
  /** A cipher for one track, keyed from the broadcast's session secret. */
  trackCipher(broadcast: string, track: string): Promise<TrackCipher>;
}

export class E2eeUnavailableError extends Error {
  constructor() {
    super("MoQ E2EE is required but no E2EE provider is configured; refusing to publish plaintext to the relay");
  }
}

let provider: E2eeProvider | undefined;

/** Register an E2EE provider (e.g. a rind-backed wasm/napi module). */
export function setE2eeProvider(p: E2eeProvider | undefined): void {
  provider = p;
}

export function e2eeProvider(requireE2ee: boolean): E2eeProvider | undefined {
  if (!provider && requireE2ee) throw new E2eeUnavailableError();
  return provider;
}

/** AAD for an object: "<broadcast>/<track>/<group>/<object>". */
export function objectAad(broadcast: string, track: string, group: number, object: number): Uint8Array {
  return new TextEncoder().encode(`${broadcast}/${track}/${group}/${object}`);
}
