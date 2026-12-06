use crate::{
    engine::{safe_id, Inner},
    recorder, St,
};
use reqwest::Method;
use serde::Deserialize;
use std::{io::Write, path::Path};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri_plugin_dialog::DialogExt;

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
struct Sources {
    urls: Vec<String>,
}

#[tauri::command]
pub async fn review_audio(core: St<'_>, lesson_id: String) -> Result<Response, String> {
    if !safe_id(&lesson_id) || !(lesson_id.starts_with("rec") || lesson_id.starts_with("adhoc-")) {
        return Err("无效的原课程编号".into());
    }
    let who = owner(&core.lock())?;
    let dir = core.lesson_dir(&lesson_id).ok_or("课程编号无效")?;
    let identity = who.clone();
    let local = tauri::async_runtime::spawn_blocking(move || {
        local_audio(&dir, &identity, crate::engine::now_ms())
    })
    .await
    .map_err(|e| e.to_string())?;
    let bytes = match local {
        Some(bytes) => bytes,
        None => {
            if owner(&core.lock())? != who {
                return Err("登录已切换".into());
            }
            let r = core
                .call(
                    Method::GET,
                    &format!("/lessons/{lesson_id}/review-audio"),
                    |rb| rb,
                )
                .await
                .map_err(String::from)?;
            let manifest: Sources = r.json().await.map_err(|_| "无法读取原录音清单")?;
            if manifest.urls.is_empty() {
                return Err("没有可用原录音".into());
            }
            let mut data = Vec::new();
            for url in manifest.urls {
                if owner(&core.lock())? != who {
                    return Err("登录已切换".into());
                }
                let part = core
                    .http
                    .get(&url)
                    .send()
                    .await
                    .and_then(|r| r.error_for_status())
                    .map_err(|_| "原录音下载失败，可能已过期")?
                    .bytes()
                    .await
                    .map_err(|_| "原录音下载中断")?;
                data.extend_from_slice(&part);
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
pub async fn export_slice(core: St<'_>, request: Request<'_>) -> Result<bool, String> {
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
    let InvokeBody::Raw(wav) = request.body() else {
        return Err("缺少音轨".into());
    };
    if wav.len() <= 44 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err("无效的 WAV 音轨".into());
    }
    let app = core.app.clone();
    let file = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(format!("分课录音-第{part}节.wav"))
            .add_filter("WAV 音频", &["wav"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(file) = file else {
        return Ok(false);
    };
    if owner(&core.lock())? != who {
        return Err("登录已切换".into());
    }
    let dest = file.into_path().map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dest.parent().ok_or("请选择保存目录")?)
        .map_err(|e| e.to_string())?;
    tmp.write_all(wav)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    if owner(&core.lock())? != who {
        return Err("登录已切换，导出已取消".into());
    }
    tmp.persist(dest).map_err(|e| e.error.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recorder::Segment;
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
}
