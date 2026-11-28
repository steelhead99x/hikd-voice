//! hikd-audio: the telephony audio hot path for hikd-voice.
//!
//! Pure Rust with no dependencies. The `cdylib` target compiles to a small wasm32 module with
//! a C ABI (see the `extern "C"` functions below) that the TypeScript side loads in Node or any
//! other WebAssembly host. Memory is shared through `hikd_alloc` / `hikd_free`.

pub mod g711;
pub mod resample;
pub mod vad;

use resample::Resampler;
use vad::{Vad, VadConfig};

/// Big-endian (RTP, RFC 3551) or little-endian 16-bit PCM bytes to samples.
pub fn l16_decode(bytes: &[u8], big_endian: bool, out: &mut [i16]) -> usize {
    let n = (bytes.len() / 2).min(out.len());
    for i in 0..n {
        let b = [bytes[2 * i], bytes[2 * i + 1]];
        out[i] = if big_endian { i16::from_be_bytes(b) } else { i16::from_le_bytes(b) };
    }
    n
}

pub fn l16_encode(samples: &[i16], big_endian: bool, out: &mut [u8]) -> usize {
    let n = samples.len().min(out.len() / 2);
    for i in 0..n {
        let b = if big_endian { samples[i].to_be_bytes() } else { samples[i].to_le_bytes() };
        out[2 * i] = b[0];
        out[2 * i + 1] = b[1];
    }
    n * 2
}

// ---------------------------------------------------------------------------------------------
// C ABI for wasm hosts. Pointers are offsets into this module's linear memory.
// ---------------------------------------------------------------------------------------------

/// # Safety
/// Caller frees with [`hikd_free`] using the same length.
#[no_mangle]
pub extern "C" fn hikd_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` must come from [`hikd_alloc`] with the same `len`.
#[no_mangle]
pub unsafe extern "C" fn hikd_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
    }
}

unsafe fn slice<'a, T>(ptr: *const T, n: usize) -> &'a [T] {
    if n == 0 { &[] } else { core::slice::from_raw_parts(ptr, n) }
}

unsafe fn slice_mut<'a, T>(ptr: *mut T, n: usize) -> &'a mut [T] {
    if n == 0 { &mut [] } else { core::slice::from_raw_parts_mut(ptr, n) }
}

/// # Safety
/// `input` holds `n` bytes; `out` has room for `n` i16 samples.
#[no_mangle]
pub unsafe extern "C" fn hikd_ulaw_decode(input: *const u8, n: usize, out: *mut i16) {
    let (i, o) = (slice(input, n), slice_mut(out, n));
    for k in 0..n {
        o[k] = g711::ulaw_to_linear(i[k]);
    }
}

/// # Safety
/// `input` holds `n` samples; `out` has room for `n` bytes.
#[no_mangle]
pub unsafe extern "C" fn hikd_ulaw_encode(input: *const i16, n: usize, out: *mut u8) {
    let (i, o) = (slice(input, n), slice_mut(out, n));
    for k in 0..n {
        o[k] = g711::linear_to_ulaw(i[k]);
    }
}

/// # Safety
/// As [`hikd_ulaw_decode`].
#[no_mangle]
pub unsafe extern "C" fn hikd_alaw_decode(input: *const u8, n: usize, out: *mut i16) {
    let (i, o) = (slice(input, n), slice_mut(out, n));
    for k in 0..n {
        o[k] = g711::alaw_to_linear(i[k]);
    }
}

/// # Safety
/// As [`hikd_ulaw_encode`].
#[no_mangle]
pub unsafe extern "C" fn hikd_alaw_encode(input: *const i16, n: usize, out: *mut u8) {
    let (i, o) = (slice(input, n), slice_mut(out, n));
    for k in 0..n {
        o[k] = g711::linear_to_alaw(i[k]);
    }
}

/// Decode `n_bytes` of L16 into samples; returns the sample count.
///
/// # Safety
/// `out` has room for `n_bytes / 2` samples.
#[no_mangle]
pub unsafe extern "C" fn hikd_l16_decode(input: *const u8, n_bytes: usize, big_endian: u32, out: *mut i16) -> usize {
    l16_decode(slice(input, n_bytes), big_endian != 0, slice_mut(out, n_bytes / 2))
}

/// Encode `n` samples to L16; returns the byte count.
///
/// # Safety
/// `out` has room for `2 * n` bytes.
#[no_mangle]
pub unsafe extern "C" fn hikd_l16_encode(input: *const i16, n: usize, big_endian: u32, out: *mut u8) -> usize {
    l16_encode(slice(input, n), big_endian != 0, slice_mut(out, n * 2))
}

/// A resampler handle, or 0 if the ratio between the rates is not an integer.
#[no_mangle]
pub extern "C" fn hikd_resampler_new(from: u32, to: u32) -> *mut Resampler {
    match Resampler::new(from, to) {
        Some(r) => Box::into_raw(Box::new(r)),
        None => core::ptr::null_mut(),
    }
}

/// Resample `n` samples; writes at most `out_cap` samples and returns how many were written.
///
/// # Safety
/// `h` is a live handle from [`hikd_resampler_new`].
#[no_mangle]
pub unsafe extern "C" fn hikd_resampler_process(
    h: *mut Resampler,
    input: *const i16,
    n: usize,
    out: *mut i16,
    out_cap: usize,
) -> usize {
    let r = &mut *h;
    let mut tmp = Vec::with_capacity(n * 6);
    r.process(slice(input, n), &mut tmp);
    let m = tmp.len().min(out_cap);
    slice_mut(out, m).copy_from_slice(&tmp[..m]);
    m
}

/// # Safety
/// `h` came from [`hikd_resampler_new`] and is not used again.
#[no_mangle]
pub unsafe extern "C" fn hikd_resampler_free(h: *mut Resampler) {
    if !h.is_null() {
        drop(Box::from_raw(h));
    }
}

#[no_mangle]
pub extern "C" fn hikd_vad_new(margin_db: f32, min_dbfs: f32) -> *mut Vad {
    let cfg = VadConfig { margin_db, min_dbfs, ..VadConfig::default() };
    Box::into_raw(Box::new(Vad::new(cfg)))
}

/// 1 if the frame is speech, else 0.
///
/// # Safety
/// `h` is a live handle from [`hikd_vad_new`].
#[no_mangle]
pub unsafe extern "C" fn hikd_vad_process(h: *mut Vad, frame: *const i16, n: usize) -> u32 {
    (*h).process(slice(frame, n)) as u32
}

/// # Safety
/// `h` is a live handle.
#[no_mangle]
pub unsafe extern "C" fn hikd_vad_last_dbfs(h: *const Vad) -> f32 {
    (*h).last_dbfs()
}

/// # Safety
/// `h` is a live handle.
#[no_mangle]
pub unsafe extern "C" fn hikd_vad_noise_floor_dbfs(h: *const Vad) -> f32 {
    (*h).noise_floor_dbfs()
}

/// # Safety
/// `h` came from [`hikd_vad_new`] and is not used again.
#[no_mangle]
pub unsafe extern "C" fn hikd_vad_free(h: *mut Vad) {
    if !h.is_null() {
        drop(Box::from_raw(h));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn l16_round_trip_both_endians() {
        let s = [0i16, 1, -1, 12345, -32768, 32767];
        for be in [true, false] {
            let mut bytes = [0u8; 12];
            assert_eq!(l16_encode(&s, be, &mut bytes), 12);
            let mut back = [0i16; 6];
            assert_eq!(l16_decode(&bytes, be, &mut back), 6);
            assert_eq!(back, s);
        }
        let mut bytes = [0u8; 2];
        l16_encode(&[0x0102], true, &mut bytes);
        assert_eq!(bytes, [1, 2]);
    }
}
