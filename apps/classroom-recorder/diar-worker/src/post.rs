//! End-of-lesson decoding on the 8-track bitmap, in 10 ms ticks. Mirrors `work/diar_ref.py`.
use std::cmp::Reverse;
use std::collections::BinaryHeap;

pub const TEACHER: u8 = 0;
pub const STUDENT: u8 = 1;
pub const SILENCE_MIN: u32 = 3000;
pub const GAP: u32 = 25;
const HOP: u64 = 160;

pub type Turn = (u32, u32, u8);

/// The prototype sorted role strings, where 学生 < 老师.
fn rank(role: u8) -> u8 {
    if role == STUDENT { 0 } else { 1 }
}

fn runs(len: usize, on: impl Fn(usize) -> bool) -> Vec<(u32, u32)> {
    let mut out = vec![];
    let mut start = None;
    for i in 0..=len {
        let v = i < len && on(i);
        match (v, start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                out.push((s as u32, i as u32));
                start = None;
            }
            _ => {}
        }
    }
    out
}

fn end_tick(n_samples: u64) -> u32 {
    n_samples.div_ceil(HOP) as u32
}

/// Two most active tracks; the one with more speech time is the teacher (duration naming).
pub fn roles(bitmap: &[u8], n_samples: u64) -> Vec<Turn> {
    let mut totals = [0usize; 8];
    for b in bitmap {
        for (j, t) in totals.iter_mut().enumerate() {
            *t += ((b >> j) & 1) as usize;
        }
    }
    let mut slots: Vec<usize> = (0..8).collect();
    slots.sort_by_key(|&j| Reverse(totals[j])); // stable, like np.argsort(kind="stable")
    let end = end_tick(n_samples);
    let mut segs = vec![];
    for &s in &slots[..2] {
        for (a, b) in runs(bitmap.len(), |i| (bitmap[i] >> s) & 1 == 1) {
            if (a as u64) * HOP < n_samples {
                segs.push((a, b.min(end), s));
            }
        }
    }
    let mut dur: Vec<(usize, u64)> = vec![]; // insertion order = first appearance
    for &(a, b, s) in &segs {
        match dur.iter_mut().find(|(x, _)| *x == s) {
            Some((_, d)) => *d += (b - a) as u64,
            None => dur.push((s, (b - a) as u64)),
        }
    }
    let Some(&(mut teacher, mut best)) = dur.first() else { return vec![] };
    for &(s, d) in &dur[1..] {
        if d > best {
            (teacher, best) = (s, d);
        }
    }
    let mut out: Vec<Turn> = segs.into_iter().map(|(a, b, s)| (a, b, if s == teacher { TEACHER } else { STUDENT })).collect();
    out.sort_by_key(|&(a, b, r)| (a, b, rank(r)));
    out
}

/// Overlaps go to the shorter active turn.
pub fn exclusive(segs: &[Turn]) -> Vec<Turn> {
    let mut edges: Vec<u32> = segs.iter().flat_map(|&(a, b, _)| [a, b]).collect();
    edges.sort_unstable();
    edges.dedup();
    let mut active = BinaryHeap::new();
    let mut result: Vec<Turn> = vec![];
    let mut i = 0;
    for w in edges.windows(2) {
        let (a, b) = (w[0], w[1]);
        while i < segs.len() && segs[i].0 == a {
            let (s, e, r) = segs[i];
            active.push(Reverse((e - s, s, e, rank(r), r)));
            i += 1;
        }
        while matches!(active.peek(), Some(Reverse(top)) if top.2 <= a) {
            active.pop();
        }
        if let Some(Reverse(top)) = active.peek() {
            let r = top.4;
            match result.last_mut() {
                Some(last) if last.1 == a && last.2 == r => last.1 = b,
                _ => result.push((a, b, r)),
            }
        }
    }
    result
}

/// Same-role turns separated by ≤ GAP ticks are joined.
pub fn stitch(segs: &[Turn]) -> Vec<Turn> {
    let mut result: Vec<Turn> = vec![];
    for &(a, b, r) in segs {
        match result.last_mut() {
            Some(last) if last.2 == r && a <= last.1 + GAP => last.1 = b,
            _ => result.push((a, b, r)),
        }
    }
    result
}

/// Runs of ≥ 30 s where all 8 tracks are silent.
pub fn silences(bitmap: &[u8], n_samples: u64) -> Vec<(u32, u32)> {
    let end = end_tick(n_samples);
    runs(bitmap.len(), |i| bitmap[i] == 0)
        .into_iter()
        .map(|(a, b)| (a, b.min(end)))
        .filter(|&(a, b)| b >= a + SILENCE_MIN)
        .collect()
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(f64::total_cmp);
    let m = v.len() / 2;
    if v.len() % 2 == 1 { v[m] } else { (v[m - 1] + v[m]) / 2.0 }
}

/// Median per-turn level (dB) of teacher and student over turns ≥ 1 s; NaN frames are skipped.
pub fn loud_levels(turns: &[Turn], loud: &[f32]) -> Option<(f64, f64)> {
    let mut level = [vec![], vec![]];
    for &(a, b, r) in turns {
        if b - a >= 100 {
            let e: Vec<f64> = loud[(a as usize).min(loud.len())..(b as usize).min(loud.len())]
                .iter()
                .filter(|x| !x.is_nan())
                .map(|&x| x as f64)
                .collect();
            if !e.is_empty() {
                level[r as usize].push(10.0 * (e.iter().sum::<f64>() / e.len() as f64 + 1e-10).log10());
            }
        }
    }
    if level[0].is_empty() || level[1].is_empty() {
        return None;
    }
    let [t, s] = level;
    Some((median(t), median(s)))
}

fn normalize(v: &mut [f64]) {
    let n = v.iter().map(|x| x * x).sum::<f64>().sqrt();
    v.iter_mut().for_each(|x| *x /= n);
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// `np.linspace(0, len - 1, min(take, len)).astype(int)`.
pub fn pick_even(len: usize, take: usize) -> Vec<usize> {
    let num = take.min(len);
    if num < 2 {
        return (0..num).collect();
    }
    let step = (len - 1) as f64 / (num - 1) as f64;
    (0..num).map(|i| if i == num - 1 { len - 1 } else { (i as f64 * step) as usize }).collect()
}

/// Mean of up to 60 evenly spaced vectors, drop the least similar 30%, mean again (normalised).
pub fn centroid(vectors: &[Vec<f64>], take: usize) -> Vec<f64> {
    let picked: Vec<&Vec<f64>> = pick_even(vectors.len(), take).into_iter().map(|i| &vectors[i]).collect();
    let mean = |rows: &[&Vec<f64>]| {
        let mut c = vec![0f64; rows[0].len()];
        for r in rows {
            c.iter_mut().zip(r.iter()).for_each(|(a, b)| *a += b);
        }
        c.iter_mut().for_each(|x| *x /= rows.len() as f64);
        normalize(&mut c);
        c
    };
    let c = mean(&picked);
    let mut order: Vec<usize> = (0..picked.len()).collect();
    order.sort_by(|&a, &b| dot(picked[b], &c).total_cmp(&dot(picked[a], &c)));
    let keep: Vec<&Vec<f64>> = order[..1.max(picked.len() * 7 / 10)].iter().map(|&i| picked[i]).collect();
    mean(&keep)
}

/// Similarity of each role's voice to the teacher print, from 3 s grid embeddings covered ≥ 80% by that role.
pub fn grid_sims(grid: &[Vec<f64>], turns: &[Turn], print: &[f64]) -> [Option<f64>; 2] {
    let mut sim = [None, None];
    for r in [TEACHER, STUDENT] {
        let segs: Vec<(u32, u32)> = turns.iter().filter(|t| t.2 == r).map(|t| (t.0, t.1)).collect();
        let picked: Vec<Vec<f64>> = grid
            .iter()
            .enumerate()
            .filter(|(k, _)| {
                let (lo, hi) = (*k as u32 * 300, *k as u32 * 300 + 300);
                segs.iter().map(|&(a, b)| hi.min(b).saturating_sub(lo.max(a))).sum::<u32>() >= 240
            })
            .map(|(_, e)| e.clone())
            .collect();
        if !picked.is_empty() {
            sim[r as usize] = Some(dot(&centroid(&picked, 60), print));
        }
    }
    sim
}

pub struct Naming {
    pub turns: Vec<Turn>,
    pub how: &'static str,
    /// [teacher, student] after naming; None when no print.
    pub sims: Option<[Option<f64>; 2]>,
    pub loud_gap_db: Option<f64>,
}

/// Voiceprint (≥ 0.6 and ≥ 0.2 ahead) → loudness (≥ 2 dB) → speech time.
pub fn name(turns: Vec<Turn>, loud: &[f32], voice: Option<(&[Vec<f64>], &[f64])>) -> Naming {
    let mut who = None;
    let mut how = "duration";
    let mut sims = None;
    if let Some((grid, print)) = voice {
        let sim = grid_sims(grid, &turns, print);
        let known: Vec<(u8, f64)> = sim.iter().enumerate().filter_map(|(r, s)| s.map(|s| (r as u8, s))).collect();
        // First maximum wins (Python max over dict order), unlike Iterator::max_by.
        if let Some(&(best, top)) = known.iter().fold(None, |m: Option<&(u8, f64)>, k| match m {
            Some(b) if b.1 >= k.1 => Some(b),
            _ => Some(k),
        }) {
            let other = if known.len() > 1 { known.iter().map(|k| k.1).fold(f64::INFINITY, f64::min) } else { 0.0 };
            if top >= 0.6 && top - other >= 0.2 {
                who = Some(best);
                how = "voiceprint";
            }
        }
        sims = Some(sim);
    }
    let levels = loud_levels(&turns, loud);
    if who.is_none() {
        if let Some((t, s)) = levels {
            if (t - s).abs() >= 2.0 {
                who = Some(if t > s { TEACHER } else { STUDENT });
                how = "loudness";
            }
        }
    }
    let swap = who == Some(STUDENT);
    let turns = if swap { turns.into_iter().map(|(a, b, r)| (a, b, 1 - r)).collect() } else { turns };
    Naming {
        turns,
        how,
        sims: sims.map(|[t, s]| if swap { [s, t] } else { [t, s] }),
        loud_gap_db: levels.map(|(t, s)| if swap { s - t } else { t - s }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: u8 = TEACHER;
    const S: u8 = STUDENT;

    #[test]
    fn exclusive_gives_overlap_to_shorter() {
        assert_eq!(
            exclusive(&[(0, 400, T), (100, 200, S), (500, 600, S)]),
            vec![(0, 100, T), (100, 200, S), (200, 400, T), (500, 600, S)]
        );
        // equal length and start: the prototype's string order puts 学生 first
        assert_eq!(exclusive(&[(0, 100, S), (0, 100, T)]), vec![(0, 100, S)]);
    }

    #[test]
    fn stitch_joins_short_gaps() {
        assert_eq!(stitch(&exclusive(&[(0, 400, T), (100, 200, S), (420, 600, T)])), vec![(0, 100, T), (100, 200, S), (200, 600, T)]);
        assert_eq!(stitch(&[(0, 100, T), (125, 200, T), (226, 300, T)]), vec![(0, 200, T), (226, 300, T)]);
    }

    #[test]
    fn silence_runs_of_30s() {
        let mut bm = vec![0u8; 7000];
        bm[100..200].fill(1);
        bm[3500..3600].fill(3);
        assert_eq!(silences(&bm, 7000 * 160), vec![(200, 3500), (3600, 7000)]);
        assert_eq!(silences(&bm, 6999 * 160 + 1), vec![(200, 3500), (3600, 7000)]);
        assert_eq!(silences(&bm[..3599], 3599 * 160), vec![(200, 3500)]);
    }

    #[test]
    fn roles_by_duration() {
        let mut bm = vec![0u8; 1000];
        bm[0..300].iter_mut().for_each(|b| *b |= 1 << 5);
        bm[400..500].iter_mut().for_each(|b| *b |= 1 << 2);
        bm[600..700].iter_mut().for_each(|b| *b |= 1);
        // tracks 0 and 2 tie on time: the stable sort keeps the lower index, like np.argsort(kind="stable")
        assert_eq!(roles(&bm, 1000 * 160), vec![(0, 300, T), (600, 700, S)]);
    }

    #[test]
    fn loudness_then_duration() {
        let turns = vec![(0, 100, S), (100, 200, T)];
        let loud: Vec<f32> = (0..200).map(|i| if i < 100 { 0.25 } else { 0.0025 }).collect();
        let n = name(turns.clone(), &loud, None);
        assert_eq!((n.how, n.turns), ("loudness", vec![(0, 100, T), (100, 200, S)]));
        let n = name(turns.clone(), &[0.01; 200], None);
        assert_eq!((n.how, n.turns), ("duration", turns));
    }
}
