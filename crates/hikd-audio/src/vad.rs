//! Energy-based voice activity detection with an adaptive noise floor.
//!
//! Each call to [`Vad::process`] takes one frame (typically 20 ms) and returns whether that
//! frame is speech. A frame is speech when its RMS level sits a margin above the tracked noise
//! floor *and* above an absolute minimum. Turn-level decisions (start after N ms of speech,
//! end after M ms of silence) are left to the caller so they can be tuned per deployment.

#[derive(Debug, Clone, Copy)]
pub struct VadConfig {
    /// Speech must be this many dB above the noise floor.
    pub margin_db: f32,
    /// Absolute floor in dBFS below which nothing is speech.
    pub min_dbfs: f32,
    /// How fast the noise floor follows quieter frames (0..1, per frame).
    pub floor_down: f32,
    /// How fast the noise floor creeps up on louder non-speech frames (0..1, per frame).
    pub floor_up: f32,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self { margin_db: 9.0, min_dbfs: -45.0, floor_down: 0.2, floor_up: 0.005 }
    }
}

#[derive(Debug, Clone)]
pub struct Vad {
    cfg: VadConfig,
    floor_db: f32,
    last_db: f32,
}

pub fn frame_dbfs(frame: &[i16]) -> f32 {
    if frame.is_empty() {
        return -100.0;
    }
    let sum: f64 = frame.iter().map(|&s| (s as f64) * (s as f64)).sum();
    let rms = (sum / frame.len() as f64).sqrt();
    if rms < 1.0 {
        return -100.0;
    }
    (20.0 * (rms / 32768.0).log10()) as f32
}

impl Vad {
    pub fn new(cfg: VadConfig) -> Self {
        Self { cfg, floor_db: -70.0, last_db: -100.0 }
    }

    pub fn process(&mut self, frame: &[i16]) -> bool {
        let db = frame_dbfs(frame);
        self.last_db = db;
        let speech = db >= self.cfg.min_dbfs && db >= self.floor_db + self.cfg.margin_db;
        if db < self.floor_db {
            self.floor_db += (db - self.floor_db) * self.cfg.floor_down;
        } else {
            // Creep up slowly on everything, five times slower during speech, so a steady hum
            // is eventually absorbed but a long utterance is not.
            let rate = if speech { self.cfg.floor_up * 0.2 } else { self.cfg.floor_up };
            self.floor_db += (db - self.floor_db) * rate;
        }
        speech
    }

    pub fn last_dbfs(&self) -> f32 {
        self.last_db
    }

    pub fn noise_floor_dbfs(&self) -> f32 {
        self.floor_db
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(amp: f32, n: usize) -> Vec<i16> {
        (0..n).map(|i| ((i as f32 * 0.35).sin() * amp) as i16).collect()
    }

    #[test]
    fn silence_is_not_speech() {
        let mut v = Vad::new(VadConfig::default());
        for _ in 0..50 {
            assert!(!v.process(&vec![0i16; 320]));
        }
    }

    #[test]
    fn tone_over_noise_is_speech_and_floor_adapts() {
        let mut v = Vad::new(VadConfig::default());
        let noise: Vec<i16> = (0..320).map(|i| if i % 2 == 0 { 40 } else { -40 }).collect();
        for _ in 0..100 {
            assert!(!v.process(&noise));
        }
        assert!(v.process(&tone(8000.0, 320)));
        // Constant hum well above min_dbfs but not speech-like gets absorbed into the floor.
        let hum = tone(600.0, 320);
        let mut speech_frames = 0;
        for _ in 0..2000 {
            if v.process(&hum) {
                speech_frames += 1;
            }
        }
        assert!(v.noise_floor_dbfs() > -45.0, "floor {}", v.noise_floor_dbfs());
        assert!(speech_frames < 2000);
    }
}
