# MoQ end-to-end encryption (rind)

## What rind is

[rind](https://github.com/kixel-ai/rind) (`kixel-ai/rind`, also https://rind.kixel.ai) is Kyle's pure-Rust cryptography library (a ring / aws-lc-rs compatible API): AES-GCM, HKDF, X25519, Ed25519, and more. It is not itself a MoQ protocol. Kyle also has a bot teammate named rind (skills in rind-agent / rind-agent-lite); this document is about the **library**.

This repo binds rind 0.4 through `crates/hikd-rind` compiled to `wasm/hikd_rind.wasm`. Every MoQ audio and control payload between the VPS edge and the GPU is sealed with rind AES-128-GCM. Keys are derived with rind HKDF-SHA256. Optional browser handshake uses rind X25519, signed with rind Ed25519.

Profile: **hikd-rind-track-01** (application profile). This is not yet the full draft-lcurley-moq-e2ee wire format (encrypted track names). Relays still only see ciphertext on media/control tracks.

## Trust and coverage map

| Leg | Protection | Plaintext? |
|---|---|---|
| PSTN caller ↔ Telnyx | Telnyx SRTP / carrier | **Plaintext at Telnyx.** Telnyx decrypts the phone leg. True E2EE to the handset is impossible on PSTN. |
| Telnyx ↔ VPS edge | TLS (HTTPS webhook + WSS media) | **Plaintext at the edge.** The edge is a trusted endpoint: it must decode Telnyx media to publish it. |
| VPS edge ↔ moq.pro ↔ GPU (gaming-001 or Alienware) | **rind E2EE** (hikd-rind-track-01) over MoQ, plus TLS to the relay | The relay sees only ciphertext. Per-call keys are derived from `E2EE_ROOT_SECRET` (env on edge and GPU only) or from an X25519 agreement. **Keys never go through the relay in the clear.** |
| Browser / moq.pro-native caller ↔ GPU | **rind E2EE** client↔GPU | True end-to-end where the caller can run rind (or the wasm bindings). Public keys may travel on a handshake track; the shared secret does not. |
| GPU process (STT / LLM / TTS, booking tools) | process memory | **Plaintext at the assistant.** It must transcribe and speak. |
| Booking / SMS / UC (`uc.hikd.ai`) | HTTPS | TLS only (today a Cloudflare Worker). Not live audio. |
| DNS (`voice.hikd.ai`) | Cloudflare DNS/routing only | No voice media in CF compute in the recommended path. |

```
PSTN (not E2EE) ──▶ Telnyx ──TLS──▶ VPS edge  ══MoQ + rind E2EE══▶  GPU (gaming-001 / Alienware)
                                      trusted                      trusted (must transcribe)
```

## Key schedule

- `E2EE_ROOT_SECRET` lives only in env/secret storage on the edge and GPUs.
- Per-call key = HKDF-SHA256(root, salt=callId, info=`hikd-rind-track-01/call`)
- Per-track, per-epoch key = HKDF-SHA256(callKey, info=`.../track/<name>/epoch/<n>`)
- `rotate()` advances the epoch. Replays and bit-flips are rejected.

For a native MoQ caller, perform X25519 (public values may be signed with a long-term Ed25519 identity) and derive the call key from the shared secret instead of the root. The root (or identity keys) still authenticates the peer so the relay cannot MITM.

## Tests

See `test/rind-e2ee.test.ts` (unit: seal/open, rotation, replay and tamper rejection) and `MOQ_LIVE=1` `test/moq-e2ee.live.test.ts`.

Measured from the box against `https://cdn.moq.pro/anon` at **8:10 PM PT on 29 November 2026**, 3/3 rounds, synthetic audio only, WebSocket moq-lite-06, no JWT:

| Path | RTT median | First-byte median | Relay saw plaintext? |
|---|---:|---:|---|
| Plain HKV1 envelope | 358 ms | 260 ms | yes (control) |
| rind hikd-rind-track-01 | 375 ms | 306 ms | **no** (0 leaks; decryptedOk) |

E2EE overhead: **+17 ms** median RTT. These times include the box's DNS/proxy hop and are not Alienware or caller RTT.
