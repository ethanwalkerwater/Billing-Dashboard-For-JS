//! diar-worker: local teacher/student diarization for 菁仕课堂.
//!   diar-worker run --models <dir> --out <dir> [--print <teacher.f32>]
//!   diar-worker enroll --models <dir> --pcm <s16le file> --out <print.f32>
//! `run` reads SEGMENT/END frames on stdin, prints JSON lines on stdout and writes `<out>/timeline.bin`.
//! DIAR_DEBUG=<dir> additionally dumps probabilities, the first 3 mel blocks, compress picks and grid embeddings.
mod campp;
mod mel;
mod nemo;
mod post;
mod proto;

use serde_json::json;
use std::fs::File;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

const MODEL_VERSION: &str = "nemotron3-int8+campplus-zh_en-1";

fn emit(v: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str)
}

fn need<'a>(args: &'a [String], name: &str) -> Result<&'a str, String> {
    flag(args, name).ok_or_else(|| format!("missing {name}"))
}

/// (peak RSS MB, user+sys CPU seconds) of this process.
#[cfg(unix)]
fn usage() -> (f64, f64) {
    let mut u: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut u) };
    let scale = if cfg!(target_os = "macos") { 1e6 } else { 1e3 }; // bytes on macOS, KiB on Linux
    let t = |v: libc::timeval| v.tv_sec as f64 + v.tv_usec as f64 / 1e6;
    (u.ru_maxrss as f64 / scale, t(u.ru_utime) + t(u.ru_stime))
}

#[cfg(not(unix))]
fn usage() -> (f64, f64) {
    (f64::NAN, f64::NAN) // shortcut: Windows needs GetProcessMemoryInfo / GetProcessTimes, add with the win-x64 build
}

fn read_print(path: &str) -> Result<Vec<f64>, String> {
    let b = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let v: Vec<f64> = b.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap()) as f64).collect();
    if v.len() != campp::DIM || !v.iter().all(|x| x.is_finite()) {
        return Err(format!("{path}: expected {} finite f32", campp::DIM));
    }
    Ok(v)
}

fn write_f32(path: &Path, v: impl IntoIterator<Item = f32>) -> Result<(), String> {
    let mut w = BufWriter::new(File::create(path).map_err(|e| e.to_string())?);
    for x in v {
        w.write_all(&x.to_le_bytes()).map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())
}

fn run(args: &[String]) -> Result<(), String> {
    let models = PathBuf::from(need(args, "--models")?);
    let out = PathBuf::from(need(args, "--out")?);
    let print = flag(args, "--print").map(read_print).transpose()?;
    let debug = std::env::var_os("DIAR_DEBUG").map(PathBuf::from);
    let mut stream = nemo::Stream::new(&models)?;
    let mut cam = match print {
        Some(_) => Some(campp::Campp::new(&models)?),
        None => None,
    };
    let mut grid = campp::Grid::new();
    let mut probs_dump = match &debug {
        Some(d) => Some(BufWriter::new(File::create(d.join("probs.f32")).map_err(|e| e.to_string())?)),
        None => None,
    };
    emit(json!({"type": "ready"}));

    let mut stdin = BufReader::new(std::io::stdin().lock());
    let (mut segments, mut bitmap, mut loud) = (vec![], vec![], vec![]);
    let mut n_samples = 0u64;
    let (_, cpu0) = usage();
    let mut feed = |pcm: &[f32], last: bool, bitmap: &mut Vec<u8>| -> Result<(), String> {
        let scores = stream.accept(pcm, last)?;
        for row in scores.chunks_exact(nemo::SPEAKERS) {
            bitmap.push(row.iter().enumerate().fold(0u8, |b, (j, &p)| b | (((p >= 0.5) as u8) << j)));
        }
        if let Some(w) = probs_dump.as_mut() {
            scores.iter().try_for_each(|x| w.write_all(&x.to_le_bytes())).map_err(|e| e.to_string())?;
        }
        Ok(())
    };
    loop {
        match proto::read_frame(&mut stdin)? {
            proto::Frame::Segment(s) => {
                let (_, c0) = usage();
                let pcm: Vec<f32> = s.pcm.iter().map(|&x| x as f32 / 32768.0).collect();
                feed(&pcm, false, &mut bitmap)?;
                if let Some(cam) = cam.as_mut() {
                    grid.push(cam, &pcm)?;
                }
                // Loudness frames are placed on the PCM sample clock, so a short or missing array cannot shift later ticks.
                loud.resize((n_samples / 160) as usize, f32::NAN);
                loud.extend_from_slice(&s.loud);
                n_samples += pcm.len() as u64;
                segments.push([s.seq, s.mp3_bytes, pcm.len() as u32]);
                let (_, c1) = usage();
                let rtf = if pcm.is_empty() { 0.0 } else { (c1 - c0) / (pcm.len() as f64 / 16000.0) };
                emit(json!({"type": "progress", "seq": s.seq, "rtf": (rtf * 1000.0).round() / 1000.0}));
            }
            proto::Frame::End => break,
        }
    }
    // 一段都没收到（开录马上停、全部写盘失败）：没有可分的声音，按「时间线为空」交回，App 转腾讯
    if n_samples < 16000 {
        return Err("时间线为空".into());
    }
    feed(&[], true, &mut bitmap)?;
    drop(feed);
    if bitmap.len() as u64 != 1 + n_samples / 160 {
        return Err(format!("frame count {} != {}", bitmap.len(), 1 + n_samples / 160));
    }

    let turns = post::stitch(&post::exclusive(&post::roles(&bitmap, n_samples)));
    let named = post::name(turns, &loud, print.as_deref().map(|p| (grid.vectors.as_slice(), p)));
    let silences = post::silences(&bitmap, n_samples);
    let (rss, cpu1) = usage();
    let rtf = (cpu1 - cpu0) / (n_samples.max(1) as f64 / 16000.0);
    let header = json!({
        "modelVersion": MODEL_VERSION,
        "naming": named.how,
        "sims": named.sims.map(|[t, s]| json!({"teacher": t, "student": s})),
        "loudGapDb": named.loud_gap_db,
        "rtf": rtf,
        "rssPeakMB": rss,
        "nSamples": n_samples,
    });
    let timeline = proto::Timeline { header, segments, turns: named.turns, silences };
    if let Some(d) = &debug {
        if let Some(mut w) = probs_dump.take() {
            w.flush().map_err(|e| e.to_string())?;
        }
        std::fs::write(d.join("bitmap.bin"), &bitmap).map_err(|e| e.to_string())?;
        write_f32(&d.join("mel3.f32"), stream.mels.iter().flatten().copied())?;
        let picks: Vec<u8> = stream.picks.iter().flatten().flat_map(|x| x.to_le_bytes()).collect();
        std::fs::write(d.join("picks.i32"), picks).map_err(|e| e.to_string())?;
        write_f32(&d.join("grid.f32"), grid.vectors.iter().flatten().map(|&x| x as f32))?;
    }
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let path = out.join("timeline.bin");
    let tmp = out.join("timeline.bin.tmp");
    std::fs::write(&tmp, proto::encode(&timeline)).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    emit(json!({"type": "done", "timeline": path, "naming": named.how, "rssPeakMB": (rss * 10.0).round() / 10.0, "rtf": rtf}));
    Ok(())
}

fn enroll(args: &[String]) -> Result<(), String> {
    let models = PathBuf::from(need(args, "--models")?);
    let pcm_path = need(args, "--pcm")?;
    let out = need(args, "--out")?;
    let mut cam = campp::Campp::new(&models)?;
    let print = campp::enroll(&mut cam, Path::new(pcm_path))?;
    write_f32(Path::new(out), print.iter().map(|&x| x as f32))?;
    let (rss, _) = usage();
    emit(json!({"type": "done", "print": out, "rssPeakMB": (rss * 10.0).round() / 10.0}));
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let result = match args.get(1).map(String::as_str) {
        Some("run") => run(&args[2..]),
        Some("enroll") => enroll(&args[2..]),
        _ => Err("usage: diar-worker run --models <dir> --out <dir> [--print <f32>] | enroll --models <dir> --pcm <s16le> --out <f32>".into()),
    };
    if let Err(reason) = result {
        emit(json!({"type": "error", "reason": reason}));
        std::process::exit(1);
    }
}
