//! G.711 µ-law (PCMU) and A-law (PCMA) to and from 16-bit linear PCM (ITU-T G.711).

const BIAS: i32 = 0x84;
const CLIP: i32 = 32635;

pub fn ulaw_to_linear(u: u8) -> i16 {
    let u = !u;
    let sign = u & 0x80;
    let exponent = ((u >> 4) & 0x07) as i32;
    let mantissa = (u & 0x0f) as i32;
    let sample = (((mantissa << 3) + BIAS) << exponent) - BIAS;
    (if sign != 0 { -sample } else { sample }) as i16
}

pub fn linear_to_ulaw(sample: i16) -> u8 {
    let mut s = sample as i32;
    let sign: i32 = if s < 0 { 0x80 } else { 0 };
    if sign != 0 {
        s = -s;
    }
    if s > CLIP {
        s = CLIP;
    }
    s += BIAS;
    let mut exponent = 7;
    let mut mask = 0x4000;
    while s & mask == 0 && exponent > 0 {
        exponent -= 1;
        mask >>= 1;
    }
    let mantissa = (s >> (exponent + 3)) & 0x0f;
    !((sign | (exponent << 4) | mantissa) as u8)
}

pub fn alaw_to_linear(a: u8) -> i16 {
    let a = a ^ 0x55;
    let sign = a & 0x80;
    let exponent = ((a >> 4) & 0x07) as i32;
    let mantissa = (a & 0x0f) as i32;
    let sample = if exponent == 0 {
        (mantissa << 4) + 8
    } else {
        ((mantissa << 4) + 0x108) << (exponent - 1)
    };
    (if sign != 0 { sample } else { -sample }) as i16
}

pub fn linear_to_alaw(sample: i16) -> u8 {
    const SEG_END: [i32; 8] = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];
    let mut s = sample as i32;
    let mask: u8 = if s >= 0 {
        0xd5
    } else {
        s = -s - 1;
        0x55
    };
    let mut seg = 0usize;
    while seg < 8 && s > SEG_END[seg] {
        seg += 1;
    }
    if seg >= 8 {
        return 0x7f ^ mask;
    }
    let mut aval = (seg as i32) << 4;
    aval |= if seg < 2 { (s >> 4) & 0x0f } else { (s >> (seg + 3)) & 0x0f };
    (aval as u8) ^ mask
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ulaw_known_values() {
        assert_eq!(linear_to_ulaw(0), 0xff);
        assert_eq!(ulaw_to_linear(0xff), 0);
        assert_eq!(ulaw_to_linear(0x00), -32124);
        assert_eq!(ulaw_to_linear(0x80), 32124);
    }

    #[test]
    fn ulaw_round_trip_every_code() {
        for code in 0..=255u8 {
            let lin = ulaw_to_linear(code);
            let back = linear_to_ulaw(lin);
            // 0x7f and 0xff both decode to 0 (negative/positive zero).
            assert_eq!(ulaw_to_linear(back), lin, "code {code:#x}");
        }
    }

    #[test]
    fn alaw_round_trip_every_code() {
        for code in 0..=255u8 {
            let lin = alaw_to_linear(code);
            assert_eq!(linear_to_alaw(lin), code, "code {code:#x}");
        }
    }

    #[test]
    fn ulaw_error_is_bounded() {
        for s in (-32000i32..32000).step_by(7) {
            let s = s as i16;
            let err = (ulaw_to_linear(linear_to_ulaw(s)) as i32 - s as i32).abs();
            // Companding step at the top segment is 1024; error is at most half a step + bias slop.
            assert!(err <= 1100, "sample {s} err {err}");
        }
    }
}
