//! Nemotron 3 streaming diarization state machine. Mirrors `nemotron.py::Stream.accept` and `compress`.
use crate::mel::{Mel, FFT, HOP, MELS};
use ort::session::Session;
use ort::value::TensorRef;
use std::path::Path;

pub const CHUNK: usize = 340;
pub const LOOKAHEAD: usize = 40;
pub const FIFO: usize = 40;
pub const CACHE: usize = 264;
pub const SUBSAMPLE: usize = 8;
pub const SPEAKERS: usize = 8;
pub const DIM: usize = 512;

/// A loaded model; `.ort` files are memory-mapped and their initializers used in place.
pub type Model = Box<dyn std::ops::DerefMut<Target = Session>>;

/// Loads `<models>/<stem>.ort` (mmap, zero-copy) when present, else `<stem>.onnx`.
/// The macOS pack ships `.ort` (converted on arm64 at the "extended" level); the Windows pack ships `.onnx`, optimized at the
/// same level on the teacher's own x64 CPU (int8 graph rewrites depend on the CPU architecture, so arm64 `.ort` files are not reused).
/// Prepacking stays on (default): it matches the prototype's frames; the user lifted the 360 MB memory cap for it.
pub fn session(models: &Path, stem: &str) -> Result<Model, String> {
    let ort_path = models.join(format!("{stem}.ort"));
    let path = if ort_path.exists() { ort_path } else { models.join(format!("{stem}.onnx")) };
    let e = |x: ort::Error| format!("{}: {x}", path.display());
    let builder = Session::builder()
        .map_err(e)?
        .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level2)
        .map_err(|x| e(x.into()))?
        .with_intra_threads(1)
        .map_err(|x| e(x.into()))?
        .with_inter_threads(1)
        .map_err(|x| e(x.into()))?
        .with_parallel_execution(false)
        .map_err(|x| e(x.into()))?
        // Measured on a 10-min lesson (.ort, extended): arena on + memory pattern off has the lowest peak RSS.
        .with_memory_pattern(false)
        .map_err(|x| e(x.into()))?
        .with_execution_providers([ort::ep::CPU::default().with_arena_allocator(true).build()])
        .map_err(|x| e(x.into()))?;
    if path.extension().is_some_and(|x| x == "ort") {
        let file = std::fs::File::open(&path).map_err(|x| format!("{}: {x}", path.display()))?;
        // SAFETY: the model package is read-only once verified; the worker is a one-shot process, so the map lives until exit.
        let map: &'static memmap2::Mmap = Box::leak(Box::new(unsafe { memmap2::Mmap::map(&file) }.map_err(|x| format!("{}: {x}", path.display()))?));
        Ok(Box::new(builder.commit_from_memory_directly(map).map_err(|x| e(x.into()))?))
    } else {
        Ok(Box::new(Box::new(builder.commit_from_file(&path).map_err(|x| e(x.into()))?)))
    }
}

pub struct Stream {
    embed: Model,
    step: Model,
    silence: Vec<f32>,
    mel: Mel,
    cache: Vec<f32>,
    fifo: Vec<f32>,
    stored: Vec<f32>,
    compressed: bool,
    pcm: Vec<f32>,
    offset: usize,
    frame: usize,
    finished: bool,
    /// Debug hooks: first three mel blocks and every compress selection.
    pub mels: Vec<Vec<f32>>,
    pub picks: Vec<Vec<i32>>,
}

impl Stream {
    pub fn new(models: &Path) -> Result<Self, String> {
        let bytes = std::fs::read(models.join("silence_embeds.bin")).map_err(|e| format!("silence_embeds.bin: {e}"))?;
        let silence: Vec<f32> = bytes.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        if silence.len() != DIM || !silence.iter().all(|x| x.is_finite()) {
            return Err("silence_embeds.bin: expected 512 finite f32".into());
        }
        Ok(Stream {
            embed: session(models, "embed")?,
            step: session(models, "step.int8")?,
            silence,
            mel: Mel::new(),
            cache: vec![],
            fifo: vec![],
            stored: vec![],
            compressed: false,
            pcm: vec![],
            offset: 0,
            frame: 0,
            finished: false,
            mels: vec![],
            picks: vec![],
        })
    }

    /// Feed PCM (f32, 16 kHz); returns newly final probabilities, row-major frames × 8.
    pub fn accept(&mut self, pcm: &[f32], last: bool) -> Result<Vec<f32>, String> {
        if self.finished {
            return Err("stream already finished".into());
        }
        self.finished = last;
        self.pcm.extend_from_slice(pcm);
        let available = self.offset + self.pcm.len();
        let frames = 1 + available / HOP;
        let mut scores = vec![];
        while self.frame < frames {
            let end = (self.frame + CHUNK * SUBSAMPLE).min(frames);
            let right = (end + LOOKAHEAD * SUBSAMPLE).min(frames);
            if !last
                && (end - self.frame != CHUNK * SUBSAMPLE
                    || right - end != LOOKAHEAD * SUBSAMPLE
                    || (right - 1) * HOP + FFT / 2 > available)
            {
                break;
            }
            let origin = self.offset / HOP;
            let mel = self.mel.features(&self.pcm, self.frame - origin, right - origin);
            let rows = mel.len() / MELS;
            let chunk = run(&mut self.embed, "features", &mel, rows, MELS, "embeds")?;
            if self.mels.len() < 3 {
                self.mels.push(mel);
            }
            let length = (end - self.frame).div_ceil(SUBSAMPLE);
            let mut inputs = Vec::with_capacity(self.cache.len() + self.fifo.len() + chunk.len());
            inputs.extend_from_slice(&self.cache);
            inputs.extend_from_slice(&self.fifo);
            inputs.extend_from_slice(&chunk);
            let n_in = inputs.len() / DIM;
            let logits = run(&mut self.step, "embeds", &inputs, n_in, DIM, "logits")?;
            if logits.len() != n_in * SUBSAMPLE * SPEAKERS {
                return Err(format!("step output {} != {}", logits.len(), n_in * SUBSAMPLE * SPEAKERS));
            }
            let prob: Vec<f32> = logits.iter().map(|&x| (1.0 / (1.0 + (-(x as f64)).exp())) as f32).collect();
            let cache_rows = self.cache.len() / DIM;
            let context = cache_rows + self.fifo.len() / DIM;
            let s = context * SUBSAMPLE * SPEAKERS;
            scores.extend_from_slice(&prob[s..s + (end - self.frame) * SPEAKERS]);
            let mut queued = std::mem::take(&mut self.fifo);
            queued.extend_from_slice(&chunk[..length * DIM]);
            // Mean over the 8 sub-frames of each embedding row (numpy reduces this axis sequentially).
            let mut pooled = vec![0f32; n_in * SPEAKERS];
            for r in 0..n_in {
                for j in 0..SPEAKERS {
                    let mut acc = 0f32;
                    for k in 0..SUBSAMPLE {
                        acc += prob[(r * SUBSAMPLE + k) * SPEAKERS + j];
                    }
                    pooled[r * SPEAKERS + j] = acc / SUBSAMPLE as f32;
                }
            }
            let q_rows = queued.len() / DIM;
            if q_rows > FIFO {
                let popped = (q_rows - FIFO).max(300).min(q_rows);
                if !self.compressed {
                    self.stored = pooled[..cache_rows * SPEAKERS].to_vec();
                }
                self.stored.extend_from_slice(&pooled[cache_rows * SPEAKERS..(cache_rows + popped) * SPEAKERS]);
                self.cache.extend_from_slice(&queued[..popped * DIM]);
                queued.drain(..popped * DIM);
                if self.cache.len() / DIM > CACHE {
                    let (c, p, frames) = compress(&self.cache, &self.stored, &self.silence);
                    self.cache = c;
                    self.stored = p;
                    self.picks.push(frames);
                    self.compressed = true;
                }
            }
            self.fifo = queued;
            self.frame = end;
        }
        if last {
            self.pcm = vec![];
        } else {
            // Keep the FFT left edge and the pre-emphasis predecessor for the next block.
            let keep = self.frame.saturating_sub((FFT / 2 + HOP) / HOP) * HOP;
            if keep > self.offset {
                self.pcm.drain(..keep - self.offset);
                self.offset = keep;
            }
        }
        Ok(scores)
    }
}

pub fn run(s: &mut Session, input: &str, data: &[f32], rows: usize, cols: usize, output: &str) -> Result<Vec<f32>, String> {
    let t = TensorRef::from_array_view(([1usize, rows, cols], data)).map_err(|e| e.to_string())?;
    let out = s.run(ort::inputs![input => t]).map_err(|e| e.to_string())?;
    let (_, v) = out[output].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
    Ok(v.to_vec())
}

fn ln32(x: f32) -> f32 {
    (x as f64).ln() as f32
}

/// numpy pairwise sum for exactly 8 contiguous f32.
fn sum8(a: &[f32]) -> f32 {
    ((a[0] + a[1]) + (a[2] + a[3])) + ((a[4] + a[5]) + (a[6] + a[7]))
}

/// Indices of the `k` largest values (ties broken by index; numpy's choice among exact ties is unspecified).
fn top_k(values: &[f32], k: usize) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..values.len()).collect();
    idx.sort_by(|&a, &b| values[b].total_cmp(&values[a]).then(a.cmp(&b)));
    idx.truncate(k);
    idx
}

/// AOSC speaker-cache compression → (embeds, probs, selected frame per output row).
pub fn compress(embeds: &[f32], probs: &[f32], silence: &[f32]) -> (Vec<f32>, Vec<f32>, Vec<i32>) {
    let n = probs.len() / SPEAKERS;
    let ln2 = 2f64.ln() as f32;
    let mut score = vec![0f32; n * SPEAKERS];
    for r in 0..n {
        let p = &probs[r * SPEAKERS..(r + 1) * SPEAKERS];
        let off: Vec<f32> = p.iter().map(|&x| ln32((1.0 - x).max(0.25))).collect();
        let total = sum8(&off);
        for j in 0..SPEAKERS {
            score[r * SPEAKERS + j] = ln32(p[j].max(0.25)) - off[j] + total + ln2;
        }
    }
    for j in 0..SPEAKERS {
        let enough = (0..n).filter(|&r| score[r * SPEAKERS + j] > 0.0).count() >= 16;
        for r in 0..n {
            let s = &mut score[r * SPEAKERS + j];
            if probs[r * SPEAKERS + j] <= 0.5 || (*s <= 0.0 && enough) {
                *s = f32::NEG_INFINITY;
            }
            if r >= CACHE {
                *s += 0.05f32;
            }
        }
    }
    for (count, boost) in [(24usize, 4f64.ln()), (48, 2f64.ln())] {
        for j in 0..SPEAKERS {
            let col: Vec<f32> = (0..n).map(|r| score[r * SPEAKERS + j]).collect();
            for r in top_k(&col, count) {
                // numpy adds the float64 scalar in float64, then stores float32
                let s = &mut score[r * SPEAKERS + j];
                *s = (*s as f64 + boost) as f32;
            }
        }
    }
    // Speaker-major flat scores with a +inf silence slot at the end of each speaker block.
    let mut flat = Vec::with_capacity((n + 1) * SPEAKERS);
    for j in 0..SPEAKERS {
        flat.extend((0..n).map(|r| score[r * SPEAKERS + j]));
        flat.push(f32::INFINITY);
    }
    let mut keyed: Vec<(usize, i32)> = top_k(&flat, CACHE)
        .into_iter()
        .map(|t| if flat[t] == f32::NEG_INFINITY { (flat.len(), n as i32) } else { (t, (t % (n + 1)) as i32) })
        .collect();
    keyed.sort_by_key(|&(key, _)| key);
    let frames: Vec<i32> = keyed.into_iter().map(|(_, f)| f).collect();
    let mut e = Vec::with_capacity(frames.len() * DIM);
    let mut p = Vec::with_capacity(frames.len() * SPEAKERS);
    for &f in &frames {
        let f = f as usize;
        if f == n {
            e.extend_from_slice(silence);
            p.extend_from_slice(&[0.0; SPEAKERS]);
        } else {
            e.extend_from_slice(&embeds[f * DIM..(f + 1) * DIM]);
            p.extend_from_slice(&probs[f * SPEAKERS..(f + 1) * SPEAKERS]);
        }
    }
    (e, p, frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silent_cache_compresses_to_silence() {
        let silence: Vec<f32> = (0..DIM).map(|i| i as f32).collect();
        let (e, p, f) = compress(&vec![0f32; 300 * DIM], &vec![0f32; 300 * SPEAKERS], &silence);
        assert_eq!(f.len(), CACHE);
        assert!(f.iter().all(|&x| x == 300));
        assert!(e.chunks(DIM).all(|row| row == silence.as_slice()));
        assert!(p.iter().all(|&x| x == 0.0));
    }

    #[test]
    fn active_frames_stay_chronological_per_speaker() {
        let n = 300;
        let mut probs = vec![0f32; n * SPEAKERS];
        for r in (0..n).step_by(3) {
            probs[r * SPEAKERS] = 0.9;
        }
        let (_, _, f) = compress(&vec![0f32; n * DIM], &probs, &vec![0f32; DIM]);
        let first: Vec<i32> = f.iter().copied().take_while(|&x| x != n as i32).collect();
        assert_eq!(first.len(), 100);
        assert!(first.windows(2).all(|w| w[0] < w[1]));
        assert_eq!(f[100], n as i32); // speaker 0's +inf silence slot follows its frames
    }
}
