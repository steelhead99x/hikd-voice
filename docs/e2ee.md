# MoQ end-to-end encryption

## Goal
Every hop that isn't the phone network can run over MoQ (Media over QUIC) relays, and every MoQ
track (audio, transcripts/data, avatar visemes or video) is end-to-end encrypted so a relay only
ever sees ciphertext. Keys live only in env vars or secret stores.

## Trust boundary
```
caller ──PSTN (not E2EE)──▶ Telnyx ──TLS media stream──▶ hikd-voice  ══MoQ, E2EE══▶ subscribers
                                                        (plaintext here: it must transcribe)
```
The phone leg is necessarily decrypted at this service. hikd-voice is a trusted endpoint: it holds
call audio, transcripts and caller memory. A MoQ relay is not trusted with content.

## Intended design (rind)
[rind](https://github.com/kixel-ai/rind) is a pure-Rust crypto library (a ring / aws-lc-rs
compatible API) that builds for `wasm32-unknown-unknown`, so it fits the same Rust→wasm path as
the audio core. It provides the pieces, not a MoQ protocol:

- **Group keys:** `rind-openmls`, an OpenMLS crypto provider (ciphersuite
  `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`). An MLS group per broadcast: the agent and every
  authorized subscriber are members; adding or removing a member rotates the epoch.
- **Per-object encryption:** derive a per-track key from the MLS exporter secret, encrypt each MoQ
  object with an AEAD, with the track name, group id and object id as associated data
  (`objectAad()` in `src/transport/e2ee.ts`).

## What's built today
- `src/transport/e2ee.ts`: the `E2eeProvider` / `TrackCipher` seam and a **fail-closed** policy.
  The provider lookup rejects required encryption when no provider is registered. The phone service
  rejects `MOQ_MIRROR_URL` at startup while its media adapter is pending.
- No cipher, key schedule or key exchange is implemented here, on purpose.

## Gaps (why it isn't on yet)
1. **rind has no MoQ track-encryption profile, session or key-exchange API.** It ships primitives,
   rustls/ring/aws-lc-rs/OpenMLS providers. Wiring OpenMLS exporter → per-object AEAD is a
   protocol (key derivation labels, nonce construction, epoch handling, replay protection). That
   should follow a published MoQ secure-objects / E2EE spec and get review, not be invented in an
   application repo.
2. **Delivery service.** MLS needs somewhere to exchange KeyPackages, Welcome and Commit messages
   (could itself be an E2EE-agnostic MoQ track, but it has to be designed).
3. **Browser clients** need the same profile compiled to wasm.

The [encrypted WAV loopback demo](https://github.com/steelhead99x/moq/tree/codex/hikd-voice-local-demo/demo/hikd-voice) exercises a separate rind-backed experimental profile with one local publisher and subscriber. The phone service still needs a publisher adapter, shared wire profile and subscriber key distribution. The provider registration supplies the cipher interface.
