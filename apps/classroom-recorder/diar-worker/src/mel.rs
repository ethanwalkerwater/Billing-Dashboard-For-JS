//! Nemotron front end: 0.97 pre-emphasis, reflect padding, Hann(400) zero-padded to 512,
//! hop 160, Slaney mel 128, log(+2^-24). Mirrors `nemotron.py::features` / `mel_filters`; the FFT, power,
//! mel product and log run in f64 and round once to f32, as in the golden reference (`work/diar_ref.py::features64`).
use realfft::{RealFftPlanner, RealToComplex};
use std::sync::Arc;

pub const HOP: usize = 160;
pub const FFT: usize = 512;
pub const BINS: usize = FFT / 2 + 1;
pub const MELS: usize = 128;
const RATE: f64 = 16000.0;

/// numpy.linspace (step multiply, exact endpoint).
pub fn linspace(start: f64, stop: f64, num: usize) -> Vec<f64> {
    let step = (stop - start) / (num - 1) as f64;
    let mut v: Vec<f64> = (0..num).map(|i| i as f64 * step + start).collect();
    v[num - 1] = stop;
    v
}

/// 257 × 128, row-major by FFT bin.
pub fn mel_filters() -> Vec<f32> {
    let log_step = 6.4f64.ln() / 27.0;
    let mel = linspace(0.0, 15.0 + 8f64.ln() / log_step, MELS + 2);
    let hz: Vec<f64> = mel
        .iter()
        .map(|&m| if m < 15.0 { m * (200.0 / 3.0) } else { 1000.0 * (log_step * (m - 15.0)).exp() })
        .collect();
    let freqs = linspace(0.0, RATE / 2.0, BINS);
    let mut out = vec![0f32; BINS * MELS];
    for m in 0..MELS {
        let (lw, rw) = (hz[m + 1] - hz[m], hz[m + 2] - hz[m + 1]);
        let norm = 2.0 / (hz[m + 2] - hz[m]);
        for (k, &f) in freqs.iter().enumerate() {
            let tri = (-(hz[m] - f) / lw).min((hz[m + 2] - f) / rw).max(0.0);
            out[k * MELS + m] = (tri * norm) as f32;
        }
    }
    out
}

fn hann() -> Vec<f32> {
    let mut w = vec![0f32; FFT];
    for i in 0..400 {
        w[56 + i] = (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / 399.0).cos()) as f32;
    }
    w
}

pub struct Mel {
    filters: Vec<f32>,
    window: Vec<f32>,
    fft: Arc<dyn RealToComplex<f64>>,
}

impl Mel {
    pub fn new() -> Self {
        Mel { filters: mel_filters(), window: hann(), fft: RealFftPlanner::<f64>::new().plan_fft_forward(FFT) }
    }

    /// Log-mel for frames `first..last` of `audio` (frame f centred at sample f*HOP). Row-major (last-first) × 128.
    pub fn features(&self, audio: &[f32], first: usize, last: usize) -> Vec<f32> {
        let left = first as i64 * HOP as i64 - (FFT / 2) as i64;
        let right = (last as i64 - 1) * HOP as i64 + (FFT / 2) as i64;
        let low = left.max(0) as usize;
        let high = (right.min(audio.len() as i64)) as usize;
        let emph: Vec<f32> = (low..high)
            .map(|k| audio[k] - 0.97f32 * if k == 0 { 0.0 } else { audio[k - 1] })
            .collect();
        let m = emph.len() as i64;
        let pad = low as i64 - left;
        // numpy reflect padding (edge not repeated), periodic for pads wider than the signal.
        let at = |j: i64| -> f32 {
            let mut i = j - pad;
            if i < 0 || i >= m {
                let period = 2 * (m - 1);
                i = i.rem_euclid(period);
                if i >= m {
                    i = period - i;
                }
            }
            emph[i as usize]
        };
        let n = last - first;
        let mut out = vec![0f32; n * MELS];
        let mut input = self.fft.make_input_vec();
        let mut spectrum = self.fft.make_output_vec();
        let mut power = [0f64; BINS];
        let mut acc = [0f64; MELS];
        for f in 0..n {
            let base = (f * HOP) as i64;
            for (i, x) in input.iter_mut().enumerate() {
                *x = (at(base + i as i64) * self.window[i]) as f64;
            }
            self.fft.process(&mut input, &mut spectrum).expect("fft");
            for (p, c) in power.iter_mut().zip(&spectrum) {
                *p = c.re * c.re + c.im * c.im;
            }
            acc.fill(0.0);
            for (k, &p) in power.iter().enumerate() {
                let row = &self.filters[k * MELS..(k + 1) * MELS];
                for (a, &w) in acc.iter_mut().zip(row) {
                    *a += p * w as f64;
                }
            }
            for (o, &a) in out[f * MELS..(f + 1) * MELS].iter_mut().zip(&acc) {
                *o = (a + 2f64.powi(-24)).ln() as f32;
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silence_is_floor() {
        let mel = Mel::new();
        let f = mel.features(&vec![0f32; 16000], 0, 100);
        assert!(f.iter().all(|&x| (x - 2f32.powi(-24).ln()).abs() < 1e-6));
    }

    #[test]
    fn linspace_matches_numpy() {
        assert_eq!(linspace(0.0, 1.0, 5), vec![0.0, 0.25, 0.5, 0.75, 1.0]);
    }
}
