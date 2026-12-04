//! CAM++ speaker embeddings with sherpa-onnx's kaldi fbank (80 bins, 25/10 ms, povey, dither 0,
//! snip_edges=false, DC removal, global mean), plus the 3 s grid and the teacher enrolment.
use crate::nemo::{session, Model};
use crate::post::{centroid, pick_even};
use ort::value::TensorRef;
use realfft::{RealFftPlanner, RealToComplex};
use std::path::Path;
use std::sync::Arc;

pub const DIM: usize = 192;
pub const GRID: usize = 48000;
const BINS: usize = 80;
const RATE: f64 = 16000.0;

fn kaldi_mel(f: f64) -> f64 {
    1127.0 * (1.0 + f / 700.0).ln()
}

/// 80 × 256 kaldi mel weights (20–7600 Hz, 512-point FFT).
fn mel_banks() -> Vec<f64> {
    let (lo, hi) = (kaldi_mel(20.0), kaldi_mel(7600.0));
    let delta = (hi - lo) / (BINS + 1) as f64;
    let mut w = vec![0f64; BINS * 256];
    for b in 0..BINS {
        let (l, c, r) = (lo + b as f64 * delta, lo + (b + 1) as f64 * delta, lo + (b + 2) as f64 * delta);
        for i in 0..256 {
            let m = kaldi_mel(i as f64 * RATE / 512.0);
            if m > l && m < r {
                w[b * 256 + i] = if m <= c { (m - l) / (c - l) } else { (r - m) / (r - c) };
            }
        }
    }
    w
}

pub struct Campp {
    session: Model,
    banks: Vec<f64>,
    window: Vec<f64>,
    fft: Arc<dyn RealToComplex<f64>>,
}

impl Campp {
    pub fn new(models: &Path) -> Result<Self, String> {
        let window = (0..400).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / 399.0).cos()).powf(0.85)).collect();
        Ok(Campp {
            session: session(models, "campplus")?,
            banks: mel_banks(),
            window,
            fft: RealFftPlanner::<f64>::new().plan_fft_forward(512),
        })
    }

    /// Mean-normalised log-mel, row-major frames × 80.
    pub fn fbank(&self, x: &[f32]) -> Vec<f32> {
        let n = x.len() as i64;
        let frames = (x.len() + 80) / 160;
        let mut out = vec![0f32; frames * BINS];
        let mut input = self.fft.make_input_vec();
        let mut spec = self.fft.make_output_vec();
        let mut frame = [0f64; 400];
        for t in 0..frames {
            for (i, v) in frame.iter_mut().enumerate() {
                let mut s = t as i64 * 160 - 120 + i as i64;
                if s < 0 {
                    s = -s - 1;
                }
                if s >= n {
                    s = 2 * n - 1 - s;
                }
                *v = x[s.clamp(0, n - 1) as usize] as f64;
            }
            let mean = frame.iter().sum::<f64>() / 400.0;
            frame.iter_mut().for_each(|v| *v -= mean);
            for i in (1..400).rev() {
                frame[i] -= 0.97 * frame[i - 1];
            }
            frame[0] -= 0.97 * frame[0];
            input.fill(0.0);
            for i in 0..400 {
                input[i] = frame[i] * self.window[i];
            }
            self.fft.process(&mut input, &mut spec).expect("fft");
            for b in 0..BINS {
                let e: f64 = (0..256).map(|i| (spec[i].re * spec[i].re + spec[i].im * spec[i].im) * self.banks[b * 256 + i]).sum();
                out[t * BINS + b] = e.max(f32::EPSILON as f64).ln() as f32;
            }
        }
        for b in 0..BINS {
            let mean = (0..frames).map(|t| out[t * BINS + b] as f64).sum::<f64>() / frames.max(1) as f64;
            (0..frames).for_each(|t| out[t * BINS + b] -= mean as f32);
        }
        out
    }

    /// L2-normalised 192-d embedding of 16 kHz PCM in [-1, 1].
    pub fn embed(&mut self, x: &[f32]) -> Result<Vec<f64>, String> {
        let feats = self.fbank(x);
        let t = TensorRef::from_array_view(([1usize, feats.len() / BINS, BINS], feats.as_slice())).map_err(|e| e.to_string())?;
        let out = self.session.run(ort::inputs!["x" => t]).map_err(|e| e.to_string())?;
        let (_, v) = out["embedding"].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let mut v: Vec<f64> = v.iter().map(|&x| x as f64).collect();
        let norm = v.iter().map(|x| x * x).sum::<f64>().sqrt();
        v.iter_mut().for_each(|x| *x /= norm);
        Ok(v)
    }
}

/// Streaming 3 s grid: one embedding per complete 48000-sample window of the lesson PCM.
pub struct Grid {
    pending: Vec<f32>,
    pub vectors: Vec<Vec<f64>>,
}

impl Grid {
    pub fn new() -> Self {
        Grid { pending: Vec::with_capacity(GRID), vectors: vec![] }
    }

    pub fn push(&mut self, cam: &mut Campp, pcm: &[f32]) -> Result<(), String> {
        for chunk in pcm.chunks(GRID) {
            let room = GRID - self.pending.len();
            let (a, b) = chunk.split_at(room.min(chunk.len()));
            self.pending.extend_from_slice(a);
            if self.pending.len() == GRID {
                self.vectors.push(cam.embed(&self.pending)?);
                self.pending.clear();
            }
            self.pending.extend_from_slice(b);
        }
        Ok(())
    }
}

pub const MIN_ENROLL: usize = 20 * 60 * 16000;

fn to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect()
}

/// Prototype `teacher_print` for one online lesson (s16le file): loudest 40% of half-second frames →
/// ≤ 80 windows of ≤ 3 s → centroid. Streams the file twice so memory stays at the model size.
pub fn enroll(cam: &mut Campp, path: &Path) -> Result<Vec<f64>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let err = |e: std::io::Error| format!("{}: {e}", path.display());
    let mut file = std::fs::File::open(path).map_err(err)?;
    let n = file.metadata().map_err(err)?.len() as usize / 2;
    if n < MIN_ENROLL {
        return Err(format!("need ≥ 20 min of audio, got {:.1} min", n as f64 / 960000.0));
    }
    let half = 8000;
    let mut buf = vec![0u8; half * 2];
    let mut db = Vec::with_capacity(n / half);
    for _ in 0..n / half {
        file.read_exact(&mut buf).map_err(err)?;
        let e = to_f32(&buf).iter().map(|&x| (x as f64) * (x as f64)).sum::<f64>() / half as f64;
        db.push(10.0 * (e + 1e-10).log10());
    }
    let mut sorted = db.clone();
    sorted.sort_by(f64::total_cmp);
    let pos = 0.6 * (sorted.len() - 1) as f64; // np.quantile, linear
    let (i, frac) = (pos.floor() as usize, pos - pos.floor());
    let threshold = sorted[i] + (sorted[(i + 1).min(sorted.len() - 1)] - sorted[i]) * frac;
    let mut spans = vec![];
    let mut start = None;
    for (i, on) in db.iter().map(|&d| d >= threshold).chain([false]).enumerate() {
        match (on, start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                spans.push((s * half, i * half));
                start = None;
            }
            _ => {}
        }
    }
    let mut windows = vec![];
    for (a, b) in spans {
        if b - a < 24000 {
            continue;
        }
        for k in 0..=(b - a) / GRID {
            let (s, e) = (a + k * GRID, (a + (k + 1) * GRID).min(b));
            if e >= s + 24000 {
                windows.push((s, e));
            }
        }
    }
    if windows.is_empty() {
        return Err("no speech windows for enrolment".into());
    }
    let vectors = pick_even(windows.len(), 80)
        .into_iter()
        .map(|i| {
            let (s, e) = windows[i];
            let mut bytes = vec![0u8; (e - s) * 2];
            file.seek(SeekFrom::Start(s as u64 * 2)).and_then(|_| file.read_exact(&mut bytes)).map_err(err)?;
            cam.embed(&to_f32(&bytes))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(centroid(&vectors, vectors.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mel_banks_are_triangles() {
        let w = mel_banks();
        for b in 0..BINS {
            let row = &w[b * 256..(b + 1) * 256];
            assert!(row.iter().all(|&x| (0.0..=1.0).contains(&x)));
            assert!(row.iter().any(|&x| x > 0.0), "bin {b} empty");
        }
    }
}
