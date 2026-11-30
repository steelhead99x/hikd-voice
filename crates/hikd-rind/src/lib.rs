//! Thin C ABI around rind for hikd-voice MoQ track encryption.
//!
//! Builds to a dependency-light wasm32 module (same pattern as hikd-audio).
//! Randomness is supplied by the host: this crate never calls rind::rand, so
//! it does not need a wasm getrandom backend.

use rind::aead::{AES_128_GCM, Key, Nonce};
use rind::agreement::{PrivateKey, X25519};
use rind::ed25519;
use rind::hkdf::{self, HKDF_SHA256};

pub const TAG_LEN: usize = 16;
pub const KEY_LEN: usize = 16;
pub const NONCE_LEN: usize = 12;
pub const X25519_LEN: usize = 32;
pub const ED25519_SEED_LEN: usize = 32;
pub const ED25519_PUB_LEN: usize = 32;
pub const ED25519_SIG_LEN: usize = 64;


#[cfg(all(target_arch = "wasm32", getrandom_backend = "custom"))]
mod host_rng {
    #[link(wasm_import_module = "env")]
    extern "C" {
        pub fn hikd_rind_host_random(ptr: *mut u8, len: usize) -> i32;
    }
}

/// Host-supplied randomness for wasm (Node/browser `crypto.getRandomValues`).
#[cfg(all(target_arch = "wasm32", getrandom_backend = "custom"))]
#[no_mangle]
unsafe extern "Rust" fn __getrandom_v03_custom(dest: *mut u8, len: usize) -> Result<(), getrandom::Error> {
    if host_rng::hikd_rind_host_random(dest, len) == 0 {
        Ok(())
    } else {
        Err(getrandom::Error::UNSUPPORTED)
    }
}

pub const OK: i32 = 0;
pub const ERR: i32 = -1;
pub const ERR_LEN: i32 = -2;
pub const ERR_AUTH: i32 = -3;

/// # Safety
/// Caller frees with [`hikd_rind_free`] using the same length.
#[no_mangle]
pub extern "C" fn hikd_rind_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` must come from [`hikd_rind_alloc`] with the same `len`.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
    }
}

unsafe fn slice<'a>(ptr: *const u8, n: usize) -> &'a [u8] {
    if n == 0 || ptr.is_null() {
        &[]
    } else {
        core::slice::from_raw_parts(ptr, n)
    }
}

unsafe fn slice_mut<'a>(ptr: *mut u8, n: usize) -> &'a mut [u8] {
    if n == 0 || ptr.is_null() {
        &mut []
    } else {
        core::slice::from_raw_parts_mut(ptr, n)
    }
}

/// HKDF-SHA256 extract+expand. `out` must have room for `out_len` bytes.
///
/// # Safety
/// Pointers must be valid for the given lengths.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_hkdf(
    ikm: *const u8,
    ikm_len: usize,
    salt: *const u8,
    salt_len: usize,
    info: *const u8,
    info_len: usize,
    out: *mut u8,
    out_len: usize,
) -> i32 {
    if out_len == 0 {
        return ERR_LEN;
    }
    let salt = hkdf::Salt::new(&HKDF_SHA256, slice(salt, salt_len));
    let Ok(prk) = salt.extract(slice(ikm, ikm_len)) else {
        return ERR;
    };
    match prk.fill(&[slice(info, info_len)], slice_mut(out, out_len)) {
        Ok(()) => OK,
        Err(_) => ERR,
    }
}

/// AES-128-GCM seal. `out` must be `pt_len + 16`. Returns ciphertext length or a negative error.
///
/// # Safety
/// Pointers must be valid for the given lengths. `key` is 16 bytes, `nonce` is 12.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_aead_seal(
    key: *const u8,
    nonce: *const u8,
    aad: *const u8,
    aad_len: usize,
    pt: *const u8,
    pt_len: usize,
    out: *mut u8,
    out_cap: usize,
) -> i32 {
    let need = pt_len.saturating_add(TAG_LEN);
    if out_cap < need {
        return ERR_LEN;
    }
    let key_bytes = slice(key, KEY_LEN);
    let nonce_bytes = slice(nonce, NONCE_LEN);
    if key_bytes.len() != KEY_LEN || nonce_bytes.len() != NONCE_LEN {
        return ERR_LEN;
    }
    let Ok(aead_key) = Key::new(&AES_128_GCM, key_bytes) else {
        return ERR;
    };
    let mut nonce_arr = [0u8; NONCE_LEN];
    nonce_arr.copy_from_slice(nonce_bytes);
    let dest = slice_mut(out, need);
    dest[..pt_len].copy_from_slice(slice(pt, pt_len));
    match aead_key.seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce_arr), slice(aad, aad_len), &mut dest[..pt_len]) {
        Ok(tag) => {
            dest[pt_len..need].copy_from_slice(tag.as_ref());
            need as i32
        }
        Err(_) => ERR,
    }
}

/// AES-128-GCM open. `ct` is ciphertext||tag. Returns plaintext length or a negative error.
///
/// # Safety
/// Pointers must be valid for the given lengths.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_aead_open(
    key: *const u8,
    nonce: *const u8,
    aad: *const u8,
    aad_len: usize,
    ct: *const u8,
    ct_len: usize,
    out: *mut u8,
    out_cap: usize,
) -> i32 {
    if ct_len < TAG_LEN {
        return ERR_LEN;
    }
    let pt_len = ct_len - TAG_LEN;
    if out_cap < pt_len {
        return ERR_LEN;
    }
    let key_bytes = slice(key, KEY_LEN);
    let nonce_bytes = slice(nonce, NONCE_LEN);
    if key_bytes.len() != KEY_LEN || nonce_bytes.len() != NONCE_LEN {
        return ERR_LEN;
    }
    let Ok(aead_key) = Key::new(&AES_128_GCM, key_bytes) else {
        return ERR;
    };
    let mut nonce_arr = [0u8; NONCE_LEN];
    nonce_arr.copy_from_slice(nonce_bytes);
    let mut buf = slice(ct, ct_len).to_vec();
    match aead_key.open_in_place(Nonce::assume_unique_for_key(nonce_arr), slice(aad, aad_len), &mut buf) {
        Ok(pt) => {
            slice_mut(out, pt.len()).copy_from_slice(pt);
            pt.len() as i32
        }
        Err(_) => ERR_AUTH,
    }
}

/// Derive the X25519 public key from a 32-byte scalar into `out` (32 bytes).
///
/// # Safety
/// Pointers must be valid.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_x25519_public(secret: *const u8, out: *mut u8) -> i32 {
    let Ok(sk) = PrivateKey::from_scalar(&X25519, slice(secret, X25519_LEN)) else {
        return ERR;
    };
    let pub_bytes = sk.public_key().as_ref();
    if pub_bytes.len() != X25519_LEN {
        return ERR;
    }
    slice_mut(out, X25519_LEN).copy_from_slice(pub_bytes);
    OK
}

/// X25519 agreement into `out` (32 bytes).
///
/// # Safety
/// Pointers must be valid 32-byte buffers.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_x25519_agree(secret: *const u8, peer: *const u8, out: *mut u8) -> i32 {
    let Ok(sk) = PrivateKey::from_scalar(&X25519, slice(secret, X25519_LEN)) else {
        return ERR;
    };
    let Ok(shared) = sk.agree(slice(peer, X25519_LEN)) else {
        return ERR;
    };
    let bytes = shared.as_ref();
    if bytes.len() != X25519_LEN {
        return ERR;
    }
    slice_mut(out, X25519_LEN).copy_from_slice(bytes);
    OK
}

/// Ed25519 public key from a 32-byte seed.
///
/// # Safety
/// Pointers must be valid.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_ed25519_public(seed: *const u8, out: *mut u8) -> i32 {
    let Ok(kp) = ed25519::KeyPair::from_seed(slice(seed, ED25519_SEED_LEN)) else {
        return ERR;
    };
    slice_mut(out, ED25519_PUB_LEN).copy_from_slice(kp.public_key().as_ref());
    OK
}

/// Ed25519 sign. `out` must be 64 bytes.
///
/// # Safety
/// Pointers must be valid.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_ed25519_sign(
    seed: *const u8,
    msg: *const u8,
    msg_len: usize,
    out: *mut u8,
) -> i32 {
    let Ok(kp) = ed25519::KeyPair::from_seed(slice(seed, ED25519_SEED_LEN)) else {
        return ERR;
    };
    slice_mut(out, ED25519_SIG_LEN).copy_from_slice(kp.sign(slice(msg, msg_len)).as_ref());
    OK
}

/// Ed25519 verify. Returns 0 if the signature is valid.
///
/// # Safety
/// Pointers must be valid.
#[no_mangle]
pub unsafe extern "C" fn hikd_rind_ed25519_verify(
    public: *const u8,
    msg: *const u8,
    msg_len: usize,
    sig: *const u8,
) -> i32 {
    let Ok(pk) = ed25519::PublicKey::new(slice(public, ED25519_PUB_LEN)) else {
        return ERR;
    };
    match pk.verify(slice(msg, msg_len), slice(sig, ED25519_SIG_LEN)) {
        Ok(()) => OK,
        Err(_) => ERR_AUTH,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aead_round_trip_and_tamper() {
        let key = [7u8; 16];
        let nonce = [9u8; 12];
        let pt = b"hello rind";
        let aad = b"track/1";
        let mut ct = vec![0u8; pt.len() + 16];
        unsafe {
            let n = hikd_rind_aead_seal(key.as_ptr(), nonce.as_ptr(), aad.as_ptr(), aad.len(), pt.as_ptr(), pt.len(), ct.as_mut_ptr(), ct.len());
            assert!(n > 0);
            ct.truncate(n as usize);
            let mut out = vec![0u8; pt.len()];
            let m = hikd_rind_aead_open(key.as_ptr(), nonce.as_ptr(), aad.as_ptr(), aad.len(), ct.as_ptr(), ct.len(), out.as_mut_ptr(), out.len());
            assert_eq!(m, pt.len() as i32);
            assert_eq!(&out, pt);
            ct[0] ^= 1;
            let bad = hikd_rind_aead_open(key.as_ptr(), nonce.as_ptr(), aad.as_ptr(), aad.len(), ct.as_ptr(), ct.len(), out.as_mut_ptr(), out.len());
            assert_eq!(bad, ERR_AUTH);
        }
    }
}
