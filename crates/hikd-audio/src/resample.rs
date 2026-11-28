//! Integer-ratio resampling between telephony rates (8/16 kHz) and model rates (16/24/48 kHz).
//!
//! Up: linear interpolation. Down: block average (a boxcar low-pass) then decimate. Both keep
//! state across calls so 20 ms chunks join without clicks. Telephony audio is band-limited,
//! which is what makes these short filters good enough for speech recognition and playback.

#[derive(Debug, Clone)]
pub struct Upsampler {
    factor: usize,
    prev: i32,
}

impl Upsampler {
    pub fn new(factor: usize) -> Self {
        assert!(factor >= 1);
        Self { factor, prev: 0 }
    }

    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        let f = self.factor as i32;
        out.reserve(input.len() * self.factor);
        for &cur in input {
            let cur = cur as i32;
            if f == 1 {
                out.push(cur as i16);
            } else {
                for k in 1..=f {
                    out.push((self.prev + (cur - self.prev) * k / f) as i16);
                }
            }
            self.prev = cur;
        }
    }
}

#[derive(Debug, Clone)]
pub struct Downsampler {
    factor: usize,
    acc: i32,
    n: usize,
}

impl Downsampler {
    pub fn new(factor: usize) -> Self {
        assert!(factor >= 1);
        Self { factor, acc: 0, n: 0 }
    }

    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        out.reserve(input.len() / self.factor + 1);
        for &s in input {
            self.acc += s as i32;
            self.n += 1;
            if self.n == self.factor {
                out.push((self.acc / self.factor as i32) as i16);
                self.acc = 0;
                self.n = 0;
            }
        }
    }
}

/// Converts between two rates whose ratio is an integer (either direction).
#[derive(Debug, Clone)]
pub enum Resampler {
    Same,
    Up(Upsampler),
    Down(Downsampler),
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Option<Self> {
        if from == 0 || to == 0 {
            return None;
        }
        if from == to {
            Some(Self::Same)
        } else if to % from == 0 {
            Some(Self::Up(Upsampler::new((to / from) as usize)))
        } else if from % to == 0 {
            Some(Self::Down(Downsampler::new((from / to) as usize)))
        } else {
            None
        }
    }

    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        match self {
            Self::Same => out.extend_from_slice(input),
            Self::Up(u) => u.process(input, out),
            Self::Down(d) => d.process(input, out),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn up_then_down_preserves_length_and_shape() {
        let input: Vec<i16> = (0..160).map(|i| ((i as f32 * 0.2).sin() * 8000.0) as i16).collect();
        let mut up = Upsampler::new(3);
        let mut mid = Vec::new();
        up.process(&input, &mut mid);
        assert_eq!(mid.len(), 480);
        let mut down = Downsampler::new(3);
        let mut back = Vec::new();
        down.process(&mid, &mut back);
        assert_eq!(back.len(), 160);
        // Linear-interp + boxcar introduces ~1 sample of lag and mild smoothing.
        let err: f64 = input[2..].iter().zip(&back[2..]).map(|(a, b)| ((*a as f64) - (*b as f64)).abs()).sum::<f64>()
            / 158.0;
        assert!(err < 1200.0, "mean abs err {err}");
    }

    #[test]
    fn downsampler_carries_partial_blocks() {
        let mut d = Downsampler::new(3);
        let mut out = Vec::new();
        d.process(&[3, 3], &mut out);
        assert!(out.is_empty());
        d.process(&[3, 6, 6, 6], &mut out);
        assert_eq!(out, vec![3, 6]);
    }

    #[test]
    fn resampler_rejects_non_integer_ratio() {
        assert!(Resampler::new(8000, 22050).is_none());
        assert!(matches!(Resampler::new(24000, 8000), Some(Resampler::Down(_))));
        assert!(matches!(Resampler::new(8000, 16000), Some(Resampler::Up(_))));
    }
}
