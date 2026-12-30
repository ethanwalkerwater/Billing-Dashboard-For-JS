use crate::{
    engine::{safe_id, Inner},
    recorder, St,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri_plugin_dialog::DialogExt;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub file_name: String,
    pub target_key: String,
}

fn canonical_target_key(dir: &Path, file_name: &str) -> String {
    let base = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let full = base.join(file_name).to_string_lossy().into_owned();
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        full.to_lowercase()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        full
    }
}

static EXPORT_DIR: OnceLock<Mutex<Option<(String, PathBuf)>>> = OnceLock::new();

fn export_dir_slot() -> &'static Mutex<Option<(String, PathBuf)>> {
    EXPORT_DIR.get_or_init(|| Mutex::new(None))
}

fn decode_percent_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn sanitize_wav_filename(raw: Option<&str>, fallback: &str) -> String {
    let decoded = raw.map(decode_percent_utf8).unwrap_or_default();
    let mut clean: String = decoded
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    clean = clean.trim_matches('.').trim().to_string();
    if clean.ends_with(".wav") || clean.ends_with(".WAV") {
        clean.truncate(clean.len() - 4);
        clean = clean.trim_matches('.').trim().to_string();
    }
    // 预留空间给 " (999)" 防重名后缀，并在截断后再清尾部句点与空格，避免 Windows/重存路径漂移
    let mut stem: String = clean.chars().take(72).collect();
    let max_bytes = 255 - " (999).wav".len();
    stem.truncate(stem.floor_char_boundary(max_bytes.min(stem.len())));
    let stem = stem.trim_matches('.').trim().to_string();
    if stem.is_empty() {
        format!("{fallback}.wav")
    } else {
        format!("{stem}.wav")
    }
}

fn validate_exact_wav_filename(raw: Option<&str>) -> Result<String, String> {
    let decoded = raw.map(decode_percent_utf8).unwrap_or_default();
    if decoded.is_empty()
        || decoded.chars().any(|c| {
            matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control()
        })
        || !(decoded.ends_with(".wav") || decoded.ends_with(".WAV"))
    {
        return Err("无效的覆写文件名".into());
    }
    let mut comps = Path::new(&decoded).components();
    match (comps.next(), comps.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(decoded),
        _ => Err("无效的覆写文件名".into()),
    }
}

fn validate_wav<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    let InvokeBody::Raw(wav) = request.body() else {
        return Err("缺少音轨".into());
    };
    if wav.len() <= 44 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err("无效的 WAV 音轨".into());
    }
    Ok(wav)
}

fn write_atomic_wav(
    core: &St<'_>,
    who: &str,
    dir: &Path,
    file_name: &str,
    allow_overwrite: bool,
    wav: &[u8],
) -> Result<ExportResult, String> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    tmp.write_all(wav)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    if owner(&core.lock())? != who {
        return Err("登录已切换，导出已取消".into());
    }
    persist_export(tmp, dir, file_name, allow_overwrite)
}

fn persist_export(
    mut tmp: tempfile::NamedTempFile,
    dir: &Path,
    file_name: &str,
    allow_overwrite: bool,
) -> Result<ExportResult, String> {
    if allow_overwrite {
        tmp.persist(dir.join(file_name))
            .map_err(|e| e.error.to_string())?;
        return Ok(ExportResult {
            file_name: file_name.to_string(),
            target_key: canonical_target_key(dir, file_name),
        });
    }
    let stem = file_name
        .strip_suffix(".wav")
        .or_else(|| file_name.strip_suffix(".WAV"))
        .unwrap_or(file_name);
    for n in 1..1000u32 {
        let candidate = if n == 1 {
            file_name.to_string()
        } else {
            format!("{stem} ({n}).wav")
        };
        match tmp.persist_noclobber(dir.join(&candidate)) {
            Ok(_) => {
                return Ok(ExportResult {
                    target_key: canonical_target_key(dir, &candidate),
                    file_name: candidate,
                })
            }
            Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
                tmp = err.file;
            }
            Err(err) => return Err(err.error.to_string()),
        }
    }
    Err("该文件夹内同名文件过多，请更换保存目录".into())
}

pub fn owner(g: &Inner) -> Result<String, String> {
    let who = g.owner_now();
    if who.is_empty() || g.cfg.token.is_none() {
        return Err("请先登录".into());
    }
    Ok(who)
}

#[tauri::command]
pub async fn review_identity(core: St<'_>) -> Result<String, String> {
    owner(&core.lock())
}

fn local_audio(dir: &Path, who: &str, now: i64) -> Option<Vec<u8>> {
    let lf = recorder::read(dir).ok()?;
    let end = lf.ended_at?;
    if lf.owner != who
        || lf.meta.as_ref().is_some_and(|m| m.kind == "meeting")
        || lf.failed.is_some()
        || lf.segments.is_empty()
        || now - lf.finished_at.unwrap_or(end) > 7 * 24 * 60 * crate::engine::MIN
    {
        return None;
    }
    let audio = recorder::playable(dir, &lf);
    (!audio.bytes.is_empty() && recorder::local_note(&lf, &audio.bad).is_empty())
        .then_some(audio.bytes)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sources {
    urls: Vec<String>,
    audio_source: Option<String>,
    #[serde(default)]
    audio_version: u32,
}

impl Sources {
    fn prefer_cloud(&self) -> bool {
        self.audio_source.as_deref() == Some("manual") || self.audio_version > 1
    }
}

#[tauri::command]
pub async fn review_audio(core: St<'_>, lesson_id: String) -> Result<Response, String> {
    if !safe_id(&lesson_id) || !(lesson_id.starts_with("rec") || lesson_id.starts_with("adhoc-")) {
        return Err("无效的原课程编号".into());
    }
    let who = owner(&core.lock())?;
    let dir = core.lesson_dir(&lesson_id).ok_or("课程编号无效")?;
    let sources = match core
        .call(
            Method::GET,
            &format!("/lessons/{lesson_id}/review-audio"),
            |rb| rb,
        )
        .await
    {
        Ok(r) => r
            .json::<Sources>()
            .await
            .map_err(|_| "无法读取原录音清单".to_string()),
        Err(e) => Err(String::from(e)),
    };
    if owner(&core.lock())? != who {
        return Err("登录已切换".into());
    }
    // 本机只有 App 原录音。云端缺段或离线时仍可用本机复核。
    let local = if sources.as_ref().is_ok_and(|s| s.prefer_cloud()) {
        None
    } else {
        let identity = who.clone();
        tauri::async_runtime::spawn_blocking(move || {
            local_audio(&dir, &identity, crate::engine::now_ms())
        })
        .await
        .map_err(|e| e.to_string())?
    };
    let bytes = match local {
        Some(bytes) => bytes,
        None => {
            let manifest = sources?;
            if manifest.urls.is_empty() {
                return Err("没有可用原录音".into());
            }
            let mut data = Vec::new();
            for url in manifest.urls {
                if owner(&core.lock())? != who {
                    return Err("登录已切换".into());
                }
                let mut response = core
                    .http
                    .get(&url)
                    .send()
                    .await
                    .and_then(|r| r.error_for_status())
                    .map_err(|_| "原录音下载失败，可能已过期")?;
                if let Some(size) = response.content_length() {
                    data.try_reserve_exact(size.min(180 * 1024 * 1024) as usize)
                        .map_err(|_| "内存不足，无法载入原录音")?;
                }
                while let Some(chunk) = response.chunk().await.map_err(|_| "原录音下载中断")? {
                    data.extend_from_slice(&chunk);
                }
            }
            data
        }
    };
    if owner(&core.lock())? != who {
        return Err("登录已切换".into());
    }
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn export_slice(core: St<'_>, request: Request<'_>) -> Result<Option<ExportResult>, String> {
    let who = owner(&core.lock())?;
    if request
        .headers()
        .get("x-review-owner")
        .and_then(|v| v.to_str().ok())
        != Some(who.as_str())
    {
        return Err("登录已切换，请重新打开原录音".into());
    }
    let part = request
        .headers()
        .get("x-review-part")
        .and_then(|v| v.to_str().ok()?.parse::<u32>().ok())
        .filter(|n| *n > 0)
        .ok_or("分课编号无效")?;
    let default_name = sanitize_wav_filename(
        request
            .headers()
            .get("x-review-filename")
            .and_then(|v| v.to_str().ok()),
        &format!("分课录音-第{part}节"),
    );
    let wav = validate_wav(&request)?;
    let app = core.app.clone();
    let file = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(default_name)
            .add_filter("WAV 音频", &["wav"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(file) = file else {
        return Ok(None);
    };
    if owner(&core.lock())? != who {
        return Err("登录已切换".into());
    }
    let dest = file.into_path().map_err(|e| e.to_string())?;
    let parent = dest.parent().ok_or("请选择保存目录")?;
    let name = dest
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("无效的保存文件名")?;
    let written = write_atomic_wav(&core, &who, parent, name, true, wav)?;
    Ok(Some(written))
}

#[derive(Serialize)]
pub struct ExportDirectory {
    name: String,
    key: String,
}

#[tauri::command]
pub async fn pick_export_dir(core: St<'_>) -> Result<Option<ExportDirectory>, String> {
    let who = owner(&core.lock())?;
    let app = core.app.clone();
    let folder = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择分课音频保存文件夹")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(folder) = folder else {
        return Ok(None);
    };
    if owner(&core.lock())? != who {
        return Err("登录已切换".into());
    }
    let path = folder.into_path().map_err(|e| e.to_string())?;
    let display = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let key = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone()).to_string_lossy().into_owned();
    *export_dir_slot().lock().map_err(|_| "状态锁异常")? = Some((who, path));
    Ok(Some(ExportDirectory { name: display, key }))
}

#[cfg(test)]
fn persist_noclobber_in_dir(dir: &Path, file_name: &str, allow_overwrite: bool, data: &[u8]) -> Result<String, String> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    tmp.write_all(data).map_err(|e| e.to_string())?;
    persist_export(tmp, dir, file_name, allow_overwrite).map(|result| result.file_name)
}

#[tauri::command]
pub async fn export_slice_to_dir(core: St<'_>, request: Request<'_>) -> Result<ExportResult, String> {
    let who = owner(&core.lock())?;
    if request
        .headers()
        .get("x-review-owner")
        .and_then(|v| v.to_str().ok())
        != Some(who.as_str())
    {
        return Err("登录已切换，请重新打开原录音".into());
    }
    let part = request
        .headers()
        .get("x-review-part")
        .and_then(|v| v.to_str().ok()?.parse::<u32>().ok())
        .filter(|n| *n > 0)
        .ok_or("分课编号无效")?;
    let allow_overwrite = request
        .headers()
        .get("x-review-overwrite")
        .and_then(|v| v.to_str().ok())
        == Some("1");
    let raw_name = request
        .headers()
        .get("x-review-filename")
        .and_then(|v| v.to_str().ok());
    let file_name = if allow_overwrite {
        validate_exact_wav_filename(raw_name)?
    } else {
        sanitize_wav_filename(raw_name, &format!("分课录音-第{part}节"))
    };
    let wav = validate_wav(&request)?;
    let dir = {
        let guard = export_dir_slot().lock().map_err(|_| "状态锁异常")?;
        match guard.as_ref() {
            Some((dir_owner, path)) if dir_owner == &who => path.clone(),
            _ => return Err("请先选择保存文件夹".into()),
        }
    };
    write_atomic_wav(&core, &who, &dir, &file_name, allow_overwrite, wav)
}

#[tauri::command]
pub async fn open_export_dir(core: St<'_>) -> Result<(), String> {
    let who = owner(&core.lock())?;
    let dir = {
        let guard = export_dir_slot().lock().map_err(|_| "状态锁异常")?;
        match guard.as_ref() {
            Some((dir_owner, path)) if dir_owner == &who => path.clone(),
            _ => return Err("尚未选择保存文件夹".into()),
        }
    };
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(&dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg(&dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    std::process::Command::new("xdg-open")
        .arg(&dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recorder::Segment;
    #[test]
    fn newer_or_manual_cloud_audio_takes_precedence() {
        for (json, cloud) in [
            (r#"{"urls":["old"]}"#, false),
            (
                r#"{"urls":["app"],"audioSource":"app","audioVersion":1}"#,
                false,
            ),
            (
                r#"{"urls":["phone"],"audioSource":"manual","audioVersion":1}"#,
                true,
            ),
            (
                r#"{"urls":["rollback"],"audioSource":"app","audioVersion":2}"#,
                true,
            ),
        ] {
            assert_eq!(
                serde_json::from_str::<Sources>(json)
                    .unwrap()
                    .prefer_cloud(),
                cloud
            );
        }
    }

    #[test]
    fn only_complete_ended_owned_audio_is_read() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let data = b"segment";
        std::fs::write(recorder::seg_path(dir, 1), data).unwrap();
        recorder::update(dir, |lf| {
            lf.owner = "owner".into();
            lf.segments.push(Segment {
                seq: 1,
                sha256: recorder::sha256_hex(data),
                bytes: data.len() as u64,
                uploaded: false,
                lv: Vec::new(),
            });
        })
        .unwrap();
        assert!(local_audio(dir, "owner", 200).is_none());
        recorder::end(dir, 100).unwrap();
        assert_eq!(
            local_audio(dir, "owner", 200).as_deref(),
            Some(data.as_slice())
        );
        assert!(local_audio(dir, "someone-else", 200).is_none());
        assert!(local_audio(dir, "owner", 100 + 8 * 24 * 60 * crate::engine::MIN).is_none());
        std::fs::write(recorder::seg_path(dir, 1), b"changed").unwrap();
        assert!(local_audio(dir, "owner", 200).is_none());
    }

    #[test]
    fn long_unicode_title_fits_even_after_collision() {
        let root = tempfile::tempdir().unwrap();
        let suggested = sanitize_wav_filename(Some(&"🎓".repeat(80)), "第1节");
        assert!(suggested.len() + " (999)".len() <= 255);
        std::fs::write(root.path().join(&suggested), b"first").unwrap();
        let actual = persist_noclobber_in_dir(root.path(), &suggested, false, b"second").unwrap();
        assert!(actual.ends_with(" (2).wav"));
        assert_eq!(std::fs::read(root.path().join(suggested)).unwrap(), b"first");
        assert_eq!(std::fs::read(root.path().join(actual)).unwrap(), b"second");
    }

    #[test]
    fn filename_sanitizes_paths_and_decodes_utf8() {
        assert_eq!(
            sanitize_wav_filename(
                Some("2026-12-06_14-00_%E9%98%85%E8%AF%BB%E7%B2%BE%E8%AE%B2.wav"),
                "fallback",
            ),
            "2026-12-06_14-00_阅读精讲.wav"
        );
        assert_eq!(
            sanitize_wav_filename(Some("../../evil:name?.wav"), "fallback"),
            "evil name.wav"
        );
        assert_eq!(sanitize_wav_filename(Some("..."), "第1节"), "第1节.wav");

        // 截断恰好落在句点处：首次清理去掉尾部句点；显式重存逐字校验保留原名与 (2) 后缀
        let dot_boundary = format!("{}.{}.wav", "课".repeat(71), "后".repeat(20));
        let first_dot = sanitize_wav_filename(Some(&dot_boundary), "fallback");
        assert!(!first_dot.ends_with("..wav"));
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join(&first_dot), b"other").unwrap();
        let assigned = persist_noclobber_in_dir(root.path(), &first_dot, false, b"v1").unwrap();
        assert!(assigned.ends_with(" (2).wav"));
        let exact = validate_exact_wav_filename(Some(&assigned)).unwrap();
        assert_eq!(exact, assigned);
        let rewritten = persist_noclobber_in_dir(root.path(), &exact, true, b"v2").unwrap();
        assert_eq!(rewritten, assigned);
        assert_eq!(std::fs::read(root.path().join(&assigned)).unwrap(), b"v2");
        assert_eq!(std::fs::read(root.path().join(&first_dot)).unwrap(), b"other");

        // 即使已有旧名含尾点，显式覆写校验也逐字保留绝不漂移，并拦截路径穿越
        assert_eq!(validate_exact_wav_filename(Some("legacy..wav")).unwrap(), "legacy..wav");
        assert!(validate_exact_wav_filename(Some("../escape.wav")).is_err());
        assert!(validate_exact_wav_filename(Some("not-wav.txt")).is_err());

        // 同目录不同表示路径生成完全一致的 target_key，保证单存覆盖批存文件时能精确识别并失效旧记录
        let k1 = canonical_target_key(root.path(), &assigned);
        let k2 = canonical_target_key(&root.path().join("."), &assigned);
        assert_eq!(k1, k2);
    }
}
