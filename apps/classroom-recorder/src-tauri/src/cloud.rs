//! classroom-api：飞书登录轮询、拉课表、下课后整节课直传 + finish（升级前录了一半的课仍按分段传）、总结保存。

use crate::engine::{now_ms, Core, Lesson, MIN, NAME_WAIT};
use crate::recorder;
use reqwest::{Method, RequestBuilder, Response};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

const KEEP_LOCAL: i64 = 7 * 24 * 60 * MIN;

tokio::task_local! {
    /// 上传一节课时的登录代数：途中退出 / 换了账号，后面的请求一律不发（不能用新账号的 token 认领上一位老师的录音）
    static UPLOAD_GEN: u32;
    /// 本机分人：这节课开录时定下的 x-diar（1 = 模型包就绪，0 = 支持但没就绪）；功能关着录的课没有，不带头
    static DIAR_HINT: Option<&'static str>;
}

pub enum ApiError {
    Net,
    Upload(&'static str),
    Auth,
    Status(u16, String),
    Local(String),
}

impl From<ApiError> for String {
    fn from(e: ApiError) -> String {
        match e {
            ApiError::Upload(reason) => reason.into(),
            ApiError::Net => "网络连接失败，请稍后再试".into(),
            ApiError::Auth => "登录已失效，请重新使用飞书登录".into(),
            ApiError::Status(_, m) | ApiError::Local(m) => m,
        }
    }
}

fn local(e: std::io::Error) -> ApiError {
    ApiError::Local(e.to_string())
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_default()
}

// 签名和收尾也优先直连。只有建连失败才能换线路重试，避免重复提交已送达的 POST。
async fn send_upload(rb: RequestBuilder, direct: &reqwest::Client) -> reqwest::Result<Response> {
    let Some(copy) = rb.try_clone() else { return rb.send().await };
    match direct.execute(copy.build()?).await {
        Err(e) if e.is_connect() => rb.send().await,
        result => result,
    }
}

impl Core {
    /// 带登录态的请求：顺手维护 online 标记，401 清掉 token。
    pub async fn call(self: &Arc<Self>, method: Method, path: &str, f: impl FnOnce(RequestBuilder) -> RequestBuilder) -> Result<Response, ApiError> {
        let (token, device) = {
            let g = self.lock();
            if UPLOAD_GEN.try_with(|gen| *gen != g.login_gen).unwrap_or(false) {
                return Err(ApiError::Auth);
            }
            (g.cfg.token.clone().ok_or(ApiError::Auth)?, g.cfg.device.clone())
        };
        let rb = self.http.request(method, format!("{}{path}", self.api)).bearer_auth(&token).header("x-device", device).header("x-classroom-signed-session", "1");
        let rb = match DIAR_HINT.try_with(|h| *h).ok().flatten() {
            Some(h) => rb.header("x-diar", h),
            None => rb,
        };
        let res = if UPLOAD_GEN.try_with(|_| ()).is_ok() {
            send_upload(f(rb), &self.http_direct).await
        } else {
            f(rb).send().await
        };
        self.set_online(matches!(&res, Ok(r) if r.status().as_u16() < 500));
        let res = res.map_err(|_| ApiError::Net)?;
        match res.status().as_u16() {
            401 => {
                self.expire_token(&token);
                Err(ApiError::Auth)
            }
            s if s >= 400 => {
                let msg = res.json::<Value>().await.ok().and_then(|v| v["message"].as_str().map(String::from));
                Err(ApiError::Status(s, msg.unwrap_or_else(|| format!("服务暂时不可用（{s}）"))))
            }
            _ => {
                if let Some(renewed) = res.headers().get("x-classroom-session").and_then(|value| value.to_str().ok()) {
                    let mut g = self.lock();
                    if g.cfg.token.as_deref() == Some(token.as_str()) {
                        g.cfg.token = Some(renewed.into());
                        self.save_cfg(&g.cfg);
                    }
                }
                Ok(res)
            }
        }
    }
}

// ---------- 登录 ----------

pub async fn login(core: Arc<Core>) -> Result<(), String> {
    let start: Value = async { core.http.get(format!("{}/auth/start", core.api)).send().await?.error_for_status()?.json().await }
        .await
        .map_err(|_| "无法连接登录服务，请检查网络")?;
    let (Some(state), Some(url)) = (start["state"].as_str(), start["url"].as_str()) else {
        return Err("登录服务返回异常".into());
    };
    core.app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())?;
    let gen = {
        let mut g = core.lock();
        g.login_gen += 1;
        g.logging_in = true;
        g.login_gen
    };
    core.publish();
    let state = state.to_string();
    tauri::async_runtime::spawn(poll_login(core, state, gen));
    Ok(())
}

async fn poll_login(core: Arc<Core>, state: String, gen: u32) {
    let deadline = now_ms() + 10 * MIN;
    while now_ms() < deadline {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if core.lock().login_gen != gen {
            return; // 用户重新点了登录或退出
        }
        let Ok(res) = core.http.get(format!("{}/auth/poll", core.api)).query(&[("state", &state)]).header("x-classroom-signed-session", "1").send().await else { continue };
        match res.status().as_u16() {
            200 => {
                let Ok(v) = res.json::<Value>().await else { break };
                let Some(token) = v["token"].as_str() else { break };
                {
                    let mut g = core.lock();
                    if g.login_gen != gen {
                        return;
                    }
                    g.login_gen += 1;
                    g.lessons.clear();
                    g.cfg.token = Some(token.into());
                    g.cfg.teacher = Some(v["teacher"].clone());
                    g.cfg.session_nonce = crate::engine::nonce();
                    g.logging_in = false;
                    core.save_cfg(&g.cfg);
                }
                core.take_back_held();
                core.request_status();
                core.shared.kick_upload.notify_one();
                core.publish();
                if let Some(w) = core.app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
                return;
            }
            s if s == 202 || s >= 500 => continue,
            _ => break, // 410 过期 / 403 不是老师：浏览器页面已经给了说明
        }
    }
    {
        let mut g = core.lock();
        if g.login_gen == gen {
            g.logging_in = false;
        }
    }
    core.publish();
}

// ---------- 课表 ----------

/// 老师主动打开窗口、刷新时一起取录音与报告状态。
pub async fn fetch_once(core: &Arc<Core>) -> Result<(), String> {
    fetch_lessons(core, true).await
}

async fn fetch_lessons(core: &Arc<Core>, with_status: bool) -> Result<(), String> {
    let _request = core.fetch_lock.lock().await;
    let generation = core.lock().login_gen;
    let path = if with_status { "/lessons" } else { "/schedule" };
    let mut v: Value = core.call(Method::GET, path, |rb| rb).await?.json().await.map_err(|_| "课表数据异常，请稍后再试")?;
    let lessons = serde_json::from_value::<Vec<Lesson>>(v["lessons"].take()).map_err(|_| "课表数据异常，请稍后再试")?;
    core.set_lessons(generation, lessons, with_status);
    Ok(())
}

/// 0.1.16 起登录结果带稳定账号标识；之前登录的老师启动时补一次
pub async fn fetch_teacher_id(core: Arc<Core>) {
    {
        let g = core.lock();
        if g.cfg.token.is_none() || !g.teacher_id().is_empty() {
            drop(g);
            core.take_back_held(); // 已经知道是谁：启动时把这位老师被挪开的录音放回来
            return;
        }
    }
    let gen = core.lock().login_gen;
    for wait in [0u64, 30, 120, 600] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        let Ok(res) = core.call(Method::GET, "/me", |rb| rb).await else { continue };
        let Ok(v) = res.json::<Value>().await else { continue };
        if v["teacher"]["id"].as_str().is_none_or(str::is_empty) {
            return; // 云端还是旧版本
        }
        {
            let mut g = core.lock();
            if g.login_gen != gen {
                return;
            }
            g.cfg.teacher = Some(v["teacher"].clone());
            core.save_cfg(&g.cfg);
        }
        core.claim_session();
        core.take_back_held();
        core.publish();
        return;
    }
}

/// 后台启动、每天早上和错过刷新后的唤醒只拉课表；状态由老师打开主窗口时请求。
pub async fn fetch_loop(core: Arc<Core>) {
    use std::sync::atomic::Ordering::Relaxed;
    loop {
        let with_status = core.foreground_fetch.swap(false, Relaxed);
        let now = now_ms();
        let last = core.last_fetch.load(Relaxed);
        let due = last == 0 || now >= crate::engine::next_morning(last);
        if (with_status || due) && core.lock().cfg.token.is_some() {
            match fetch_lessons(&core, with_status).await {
                Ok(()) => {
                    discard_pending(&core).await;
                    // 每天早上拉到课表时顺便查一次新版本（静态文件，不花资源点）；拉失败 5 分钟重试时不跟着查
                    if due {
                        crate::update::daily(&core);
                    }
                }
                Err(e) => eprintln!("[lessons] {e}"),
            }
            let c = core.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || c.refresh_mics()).await;
        }
        let wait = crate::engine::fetch_wait(now_ms(), core.last_fetch.load(Relaxed));
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(wait as u64)) => {}
            _ = core.kick_fetch.notified() => {}
        }
    }
}

/// 通知云端放弃老师在 App 里删掉的课（不再转写、不出总结）；断网没发出去的，下次拉课表时再发。
pub async fn discard_pending(core: &Arc<Core>) {
    // 只发当前老师自己删的（旧版本记下的没有归属，照旧发）
    let ids: Vec<String> = {
        let g = core.lock();
        let (me, now) = (g.teacher_id(), g.owner_now());
        g.cfg.discard.iter().filter(|id| g.cfg.discard_owner.get(*id).is_none_or(|o| o.is_empty() || *o == me || *o == now)).cloned().collect()
    };
    for id in ids {
        match core.call(Method::POST, &format!("/lessons/{id}/discard"), |rb| rb).await {
            Ok(_) | Err(ApiError::Status(400..=499, _)) => {
                let mut g = core.lock();
                g.cfg.discard.retain(|d| *d != id);
                g.cfg.discard_owner.remove(&id);
                core.save_cfg(&g.cfg);
            }
            Err(e) => eprintln!("[discard] {id}: {}", String::from(e)),
        }
    }
}

// ---------- 上传 ----------

/// 扫描本机所有课的目录：上课时每满 5 分钟传一块 → 下课后补传最后一块并 finish → 已完成 7 天的删除。
/// 块直传云存储、签名不查库（第一块除外），云端整节到齐才拼起来转写；网好时下课后再整段直传一次，省掉云端拼接。
/// 每节课各自退避 1s→2s→…→5min；状态全在 lesson.json，重启后接着传。
pub async fn upload_loop(core: Arc<Core>) {
    loop {
        let now = now_ms();
        if core.lock().cfg.token.is_some() {
            let dirs: Vec<_> = std::fs::read_dir(core.dir.join("recordings")).map(|it| it.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()).unwrap_or_default();
            for dir in dirs {
                let id = dir.file_name().unwrap_or_default().to_string_lossy().to_string();
                if core.lock().upload_backoff.get(&id).is_some_and(|b| now < b.0) {
                    continue;
                }
                let gen = core.lock().login_gen;
                // 本机分人的请求头只在功能开着时去读（关着时与原来一样，不多读文件）
                let hint = if crate::diar::enabled() { recorder::read(&dir).ok().and_then(|lf| crate::diar::hint(&lf)) } else { None };
                let res = UPLOAD_GEN.scope(gen, DIAR_HINT.scope(hint, upload_lesson(&core, &dir, &id))).await;
                if let Ok(lf) = recorder::read(&dir) {
                    core.set_progress(&id, recorder::cloud_bytes(&lf));
                }
                match res {
                    Ok(()) => {
                        let changed = core.lock().upload_backoff.remove(&id).is_some();
                        if changed {
                            core.publish();
                        }
                    }
                    Err(ApiError::Auth) => break,
                    // 403 = 不是当前登录老师的课（换过账号）：原账号再登录还能传，只是先不打扰
                    Err(ApiError::Status(403, msg)) => {
                        eprintln!("[upload] {id}: {msg}, retry in 1h");
                        core.lock().upload_backoff.insert(id, (now_ms() + 60 * MIN, 3600, "请核对登录账号和课程归属"));
                        core.publish();
                    }
                    Err(ApiError::Status(404 | 409, msg)) => {
                        eprintln!("[upload] {id}: permanently rejected: {msg}");
                        let _ = recorder::update(&dir, |lf| lf.failed = Some(msg));
                        core.lock().upload_backoff.remove(&id);
                        core.sent(&id, false);
                    }
                    Err(e) => {
                        let reason = match &e {
                            ApiError::Status(..) => "云端暂未接收",
                            ApiError::Local(_) => "本机录音处理未完成",
                            ApiError::Upload(reason) => *reason,
                            ApiError::Net => "上传连接未确认",
                            ApiError::Auth => unreachable!(),
                        };
                        let secs = core.lock().upload_backoff.get(&id).map_or(1, |b| (b.1 * 2).min(300));
                        eprintln!("[upload] {id}: {} (retry in {secs}s)", String::from(e));
                        core.lock().upload_backoff.insert(id, (now_ms() + secs * 1000, secs, reason));
                        core.publish();
                    }
                }
            }
        }
        let wait = core.lock().upload_backoff.values().map(|b| b.0 - now_ms()).filter(|ms| *ms > 0).min().unwrap_or(15_000).clamp(200, 15_000);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(wait as u64)) => {}
            _ = core.shared.kick_upload.notified() => {}
        }
    }
}

/// 云端说这节课已经不要录音了（已经在用别的录音出报告）：本机记完成
fn mark_done(core: &Arc<Core>, dir: &Path, id: &str) -> Result<(), ApiError> {
    recorder::update(dir, |lf| {
        lf.finished = true;
        lf.finished_at = Some(now_ms());
    })
    .map_err(local)?;
    core.sent(id, true);
    Ok(())
}

/// 云端接管窗口是 10 分钟（classroom-api 的 TAKEOVER_IDLE_MS）；赢的那台的 partsAt 可能比这台被拒晚一点才盖上，多等 1 分钟
pub const SHARED_RETRY: i64 = 11 * MIN;

/// 合上的课在等另一位老师：上次被拒还没过 SHARED_RETRY，不发请求、不交 finish
pub fn shared_waiting(lf: &recorder::LessonFile, now: i64) -> bool {
    lf.shared_at.is_some_and(|t| now < t + SHARED_RETRY)
}

/// 第一块（first=1）云端回 done：多半是合上的课另一位老师先建了档。第一次只记时间、录音留在本机，过 SHARED_RETRY 再问——
/// 对方一直没传上录音，云端会把课交给这台（takeOver）；再问还是 done 才说明对方确实在传。返回 true = 本机记完成
pub fn shared_done(lf: &mut recorder::LessonFile, now: i64) -> bool {
    if lf.shared_at.is_some() {
        return true;
    }
    lf.shared_at = Some(now);
    false
}

async fn upload_lesson(core: &Arc<Core>, dir: &Path, id: &str) -> Result<(), ApiError> {
    if !crate::engine::safe_id(id) {
        return Ok(());
    }
    let lf = recorder::read(dir).map_err(local)?;
    if lf.finished || lf.failed.is_some() {
        if lf.finished_at.or(lf.ended_at).is_some_and(|t| now_ms() - t > KEEP_LOCAL) {
            std::fs::remove_dir_all(dir).map_err(local)?;
            let mut g = core.lock();
            g.adhoc.remove(id);
            g.local.remove(id);
        }
        return Ok(());
    }
    {
        // 别的老师在这台电脑上录的：等他登录再传；升级前录的见 Inner::may_upload
        if !core.lock().may_upload(id, &lf.owner) {
            return Ok(());
        }
    }
    // 升级到 0.1.12 前已经按分段传过一部分的课：照旧按分段传完，云端合并
    let legacy = lf.segments.iter().any(|s| s.uploaded);
    for seg in lf.segments.iter().filter(|s| legacy && !s.uploaded) {
        let bytes = match std::fs::read(recorder::seg_path(dir, seg.seq)) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // 文件没了就没法补传，从清单里去掉，免得整节课卡住
                recorder::update(dir, |lf| lf.segments.retain(|s| s.seq != seg.seq)).map_err(local)?;
                continue;
            }
            Err(e) => return Err(local(e)),
        };
        core.call(Method::POST, &format!("/lessons/{id}/segments/{}", seg.seq), |rb| {
            rb.header("x-sha256", &seg.sha256).header(reqwest::header::CONTENT_TYPE, "audio/mpeg").body(bytes)
        })
        .await?;
        recorder::update(dir, |lf| lf.segments.iter_mut().filter(|s| s.seq == seg.seq).for_each(|s| s.uploaded = true)).map_err(local)?;
        core.publish();
    }
    // 上课时满 5 分钟就传一块，下课后补传最后一块（整段直传成功过的不用再传块）
    if !legacy && lf.audio.is_none() {
        if shared_waiting(&lf, now_ms()) {
            return Ok(());
        }
        for n in recorder::pending_parts(&lf) {
            if !put_part(core, dir, id, n).await? {
                if recorder::update(dir, |lf| shared_done(lf, now_ms())).map_err(local)? {
                    return mark_done(core, dir, id);
                }
                core.set_shared(id, true);
                return Ok(());
            }
            core.lock().upload_backoff.remove(id);
            core.set_progress(id, recorder::cloud_bytes(&recorder::read(dir).map_err(local)?));
            core.publish();
        }
    }
    let mut lf = recorder::read(dir).map_err(local)?;
    let Some(ended_at) = lf.ended_at else { return Ok(()) };
    if legacy && lf.segments.iter().any(|s| !s.uploaded) {
        return Ok(());
    }
    // 一段都没录到的照旧报空清单，云端记「未录制」
    let direct = !legacy && !lf.segments.is_empty();
    // 网好（上课时每块都一次传上）：整段再直传一次，云端不用拼（拼要花云函数流量）；2 分钟传不完就交给云端用块拼
    if direct && lf.audio.is_none() && !lf.part_trouble {
        let bytes = recorder::concat(dir, &lf).map_err(local)?;
        let audio = recorder::Audio { sha256: recorder::sha256_hex(&bytes), bytes: bytes.len() as u64 };
        match put_audio(core, dir, id, bytes).await {
            Ok(true) => recorder::update(dir, |lf| lf.audio = Some(audio)).map_err(local)?,
            Ok(false) => return mark_done(core, dir, id),
            Err(ApiError::Net | ApiError::Local(_)) => recorder::update(dir, |lf| lf.part_trouble = true).map_err(local)?,
            Err(e) => return Err(e),
        }
        lf = recorder::read(dir).map_err(local)?;
    }
    // 随时录制：等老师填主题（录音照传），10 分钟没填按默认
    if crate::engine::is_adhoc(id) && lf.meta.is_none() {
        if now_ms() < ended_at + NAME_WAIT {
            return Ok(());
        }
        core.name_if_unnamed(id);
        lf = recorder::read(dir).map_err(local)?;
        if lf.meta.is_none() {
            return Ok(()); // 正在等的那段由 tick 按默认填，下一轮再提交
        }
    }
    // 本机分人收尾中（下课 60 秒内）：先不交 finish，worker 交回时间线或到了截止再交；过了截止还没结果就记失败照常交
    if let Some(d) = lf.diar.clone().filter(|d| direct && d.state == "pending") {
        if crate::diar::waiting(&d, ended_at, now_ms()) {
            return Ok(());
        }
        crate::diar::expire(dir, id, &d);
        lf = recorder::read(dir).map_err(local)?;
    }
    let mut body = json!({ "startedAt": iso(lf.started_at), "endedAt": iso(ended_at) });
    match (&lf.audio, direct) {
        (Some(a), true) => body["audio"] = json!({ "sha256": a.sha256, "bytes": a.bytes }),
        (None, true) => {
            // 按块拼：清单按本机分段算，整节的校验值给云端拼完核对
            let bytes = recorder::concat(dir, &lf).map_err(local)?;
            body["audio"] = json!({ "sha256": recorder::sha256_hex(&bytes), "bytes": bytes.len() });
            body["parts"] = json!(recorder::ready_parts(&lf).iter().map(|&n| json!({ "n": n, "bytes": recorder::part_bytes(&lf, n) })).collect::<Vec<_>>());
        }
        _ => body["segments"] = json!(lf.segments.iter().map(|s| json!({ "seq": s.seq, "sha256": s.sha256, "bytes": s.bytes })).collect::<Vec<_>>()),
    }
    // 本机分人：时间线先传到签名地址，finish 只带它的 sha256 和字节数；传不上或本节失败带原因
    if let (Some(d), Some(sha)) = (lf.diar.clone(), body["audio"]["sha256"].as_str().map(str::to_owned)) {
        let up = if d.state == "done" { put_timeline(core, dir, id, &d, &sha).await? } else { Some(Err(crate::diar::NOT_UPLOADED)) };
        if let Some(v) = up.and_then(|up| crate::diar::finish_value(&d, up.as_deref().map_err(|e| *e))) {
            body["diar"] = v;
        }
    }
    if let Some(m) = &lf.mic {
        body["mic"] = json!(m);
    }
    if let Some(m) = &lf.meta {
        body["topic"] = json!(m.topic);
        body["kind"] = json!(m.kind);
    }
    // 崩溃时正暂停着、之后没再续录的：暂停算到结束
    let pauses: Vec<(i64, i64)> = lf.pauses.iter().copied().chain(lf.paused_at.filter(|p| *p < ended_at).map(|p| (p, ended_at))).collect();
    if !pauses.is_empty() {
        body["pauses"] = json!(pauses.iter().map(|(a, b)| json!({ "start": iso(*a), "end": iso(*b) })).collect::<Vec<_>>());
    }
    let v: Value = core.call(Method::POST, &format!("/lessons/{id}/finish"), |rb| rb.json(&body)).await?.json().await.map_err(|_| ApiError::Net)?;
    if direct && v["reupload"].as_bool() == Some(true) {
        // 整段没传全：改成让云端用块拼
        recorder::update(dir, |lf| (lf.audio, lf.part_trouble) = (None, true)).map_err(local)?;
        return Err(ApiError::Local("云端没有收到完整录音，改用分块".into()));
    }
    let missing: Vec<u32> = v["missing"].as_array().map(|a| a.iter().filter_map(|x| x.as_u64().map(|n| n as u32)).collect()).unwrap_or_default();
    let n = lf.segments.len();
    let parts_mode = direct && lf.audio.is_none();
    let done = recorder::update(dir, |lf| {
        if !missing.is_empty() && parts_mode {
            lf.parts.retain(|p| !missing.contains(&p.n)); // 云端说这几块没到：重传
        } else if !missing.is_empty() {
            lf.segments.iter_mut().filter(|s| missing.contains(&s.seq)).for_each(|s| s.uploaded = false);
        } else if lf.ended_at == Some(ended_at) && lf.segments.len() == n {
            lf.finished = true;
            lf.finished_at = Some(now_ms());
        }
        lf.finished
    })
    .map_err(local)?;
    if !missing.is_empty() {
        core.shared.kick_upload.notify_one();
    }
    if done {
        core.sent(id, true);
        crate::diar::maybe_download(core); // 传完了：模型包还没下好就趁空补下
    }
    core.publish();
    Ok(())
}

/// 本机分人的时间线（state = done）：要签名地址（按整段录音的 sha256）、PUT 上去，共试 3 次。
/// Ok(None) = 云端说这节不走本机分人（finish 不带 diar）；Ok(Some(Err(原因))) = 没传上，finish 照发
async fn put_timeline(core: &Arc<Core>, dir: &Path, id: &str, d: &crate::diar::Diar, sha: &str) -> Result<Option<Result<Vec<u8>, &'static str>>, ApiError> {
    let bytes = match std::fs::read(dir.join(&d.file)) {
        Ok(b) if b.is_empty() => return Ok(Some(Err(crate::diar::EMPTY))),
        Ok(b) => b,
        Err(_) => return Ok(Some(Err(crate::diar::NOT_UPLOADED))),
    };
    for attempt in 0..3u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(2 * attempt)).await;
        }
        let v: Value = match core.call(Method::POST, &format!("/lessons/{id}/diar-url?sha={sha}"), |rb| rb).await {
            Ok(res) => res.json().await.unwrap_or_default(),
            // 登录失效、不是这位老师的课：交给上传循环按原规则处理
            Err(e @ (ApiError::Auth | ApiError::Status(403 | 404 | 409, _))) => return Err(e),
            Err(_) => continue,
        };
        if v["done"].as_bool() == Some(true) {
            return Ok(None);
        }
        let Some(url) = v["url"].as_str() else { continue };
        if send_audio(core, url, bytes.clone(), Duration::from_secs(60), "diar").await.is_none() {
            return Ok(Some(Ok(bytes)));
        }
    }
    Ok(Some(Err(crate::diar::NOT_UPLOADED)))
}

/// 传第 n 块：要一个签名地址（服务端固定 60 秒内开始传，实测慢速传 100 秒也收），直连存储，连不上再走系统代理。
/// 第一块带 first=1，云端借这次建档；之后的块签名不查库。Ok(false) = 云端已经不要这节课的录音了。
async fn put_part(core: &Arc<Core>, dir: &Path, id: &str, n: u32) -> Result<bool, ApiError> {
    let lf = recorder::read(dir).map_err(local)?;
    let bytes = recorder::part_audio(dir, &lf, n).map_err(local)?;
    let len = bytes.len() as u64;
    let mut path = format!("/lessons/{id}/part-url?n={n}");
    if !lf.parts_registered {
        path += "&first=1";
    }
    if lf.upload_fails > 0 {
        path += &format!("&fails={}&last={}", lf.upload_fails, lf.upload_error);
    }
    let v: Value = core.call(Method::POST, &path, |rb| rb).await?.json().await.map_err(|_| ApiError::Net)?;
    if v["done"].as_bool() == Some(true) {
        return Ok(false);
    }
    let url = v["url"].as_str().ok_or(ApiError::Net)?.to_string();
    // 等过另一位老师、这次云端把课交给了这台（接管）：照常传
    recorder::update(dir, |lf| (lf.parts_registered, lf.shared_at) = (true, None)).map_err(local)?;
    if lf.shared_at.is_some() {
        core.set_shared(id, false);
    }
    // 一块约 1.2 MB：20 KB/s 的烂网也只要 1 分钟
    let error = send_audio(core, &url, bytes, Duration::from_secs(5 * 60), &format!("part{n}")).await;
    recorder::update(dir, |lf| match &error {
        None => {
            (lf.upload_fails, lf.upload_error) = (0, String::new());
            lf.parts.retain(|p| p.n != n);
            lf.parts.push(recorder::Part { n, bytes: len });
        }
        Some(e) => {
            (lf.upload_fails, lf.upload_error) = (lf.upload_fails + 1, e.clone());
            lf.part_trouble = true;
        }
    })
    .map_err(local)?;
    match error {
        None => Ok(true),
        Some(e) => {
            eprintln!("[upload] {id}: {e}");
            Err(ApiError::Upload(if e.contains("-timeout-") || e.contains("-http504-") {
                "录音上传超时"
            } else if e.contains("-http") {
                "存储服务未接收"
            } else {
                "上传连接中断"
            }))
        }
    }
}

/// 网好时下课后整段直传一次（云端不用再花流量拼块）。只给 2 分钟：传不完说明网不够好，改由云端用已到的块拼。
/// Ok(false) = 云端已经不要这份录音了（已经在用别的录音出报告）。
async fn put_audio(core: &Arc<Core>, dir: &Path, id: &str, bytes: Vec<u8>) -> Result<bool, ApiError> {
    let lf = recorder::read(dir).map_err(local)?;
    let mut path = format!("/lessons/{id}/upload-url?kind=final");
    if lf.upload_fails > 0 {
        path += &format!("&fails={}&last={}", lf.upload_fails, lf.upload_error);
    }
    let v: Value = core.call(Method::POST, &path, |rb| rb).await?.json().await.map_err(|_| ApiError::Net)?;
    if v["done"].as_bool() == Some(true) {
        return Ok(false);
    }
    let url = v["url"].as_str().ok_or(ApiError::Net)?.to_string();
    let error = send_audio(core, &url, bytes, Duration::from_secs(120), "final").await;
    recorder::update(dir, |lf| match &error {
        Some(e) => (lf.upload_fails, lf.upload_error) = (lf.upload_fails + 1, e.clone()),
        None => (lf.upload_fails, lf.upload_error) = (0, String::new()),
    })
    .map_err(local)?;
    match error {
        None => Ok(true),
        Some(e) => {
            eprintln!("[upload] {id}: {e}");
            Err(ApiError::Net)
        }
    }
}

/// PUT 到签名地址。存储在上海，先直连（绕开老师的 VPN 代理）；直连连不上（极少数网络只能走代理）再走系统代理。
/// 返回 None = 成功；否则是查询参数里放得下的失败原因（标签-线路-原因-秒数），下次签名时报给云端。
async fn send_audio(core: &Arc<Core>, url: &str, bytes: Vec<u8>, timeout: Duration, label: &str) -> Option<String> {
    let started = now_ms();
    let put = |client: &reqwest::Client, bytes: Vec<u8>| {
        client.put(url).header(reqwest::header::CONTENT_TYPE, "audio/mpeg").header("x-upsert", "true").timeout(timeout).body(bytes).send()
    };
    let (mut res, mut route) = (put(&core.http_direct, bytes.clone()).await, "direct");
    if res.as_ref().is_err_and(|e| e.is_connect()) {
        (res, route) = (put(&core.http, bytes).await, "proxy");
    }
    let secs = (now_ms() - started) / 1000;
    match &res {
        Ok(r) if r.status().is_success() => None,
        // 存储的报错（签名过期等）一律按网络问题退避重试，不能当成云端拒收（403/404/409 在上面有别的含义）
        Ok(r) => Some(format!("{label}-{route}-http{}-{secs}s", r.status().as_u16())),
        Err(e) => {
            core.set_online(false);
            Some(format!("{label}-{route}-{}-{secs}s", upload_error_kind(e)))
        }
    }
}

/// reqwest 错误 → 查询参数里放得下的短词，带上最底层的原因（connection reset、timed out 之类）
fn upload_error_kind(e: &reqwest::Error) -> String {
    let kind = if e.is_timeout() { "timeout" } else if e.is_connect() { "connect" } else if e.is_body() { "body" } else { "net" };
    let mut cause: &dyn std::error::Error = e;
    while let Some(next) = cause.source() {
        cause = next;
    }
    let cause: String = cause.to_string().chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' }).take(40).collect();
    format!("{kind}-{cause}")
}

// ---------- 合并反馈 ----------

/// 选好的几节课交给云端合并成一份反馈（约 15 秒，云端在这次请求里做完），然后重新拉一次课表，列表里就有了。
/// 同一个编号再提交 = 「重新选课程」。生成失败时那一项已经建好，列表里显示「整理中」，云端会自动重试。
pub async fn merge(core: &Arc<Core>, id: &str, lessons: &[String]) -> Result<(), String> {
    if !crate::engine::is_merged(id) || !crate::engine::safe_id(id) || !lessons.iter().all(|l| crate::engine::safe_id(l)) {
        return Err("课程编号无效".into());
    }
    let res = core.call(Method::POST, &format!("/merges/{id}"), |rb| rb.json(&json!({ "lessonIds": lessons })).timeout(Duration::from_secs(150))).await;
    let _ = fetch_once(core).await;
    res.map(|_| ()).map_err(String::from)
}

// ---------- 总结 ----------

pub async fn save_summary(core: &Arc<Core>, id: &str, text: &str) -> Result<(), String> {
    if !crate::engine::safe_id(id) {
        return Err("课程编号无效".into());
    }
    core.call(Method::PUT, &format!("/lessons/{id}/summary"), |rb| rb.json(&json!({ "text": text }))).await?;
    {
        let mut g = core.lock();
        g.lessons.iter_mut().filter(|l| l.id == id).for_each(|l| l.summary = Some(text.into()));
    }
    core.publish();
    Ok(())
}

pub async fn mark_copied(core: &Arc<Core>, id: &str) -> Result<(), String> {
    core.call(Method::POST, &format!("/lessons/{id}/copied"), |rb| rb).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn upload_bypasses_proxy_and_does_not_replay_http_errors() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/finish", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0; 1024];
            assert!(stream.read(&mut buf).unwrap() > 0);
            stream.write_all(b"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        });
        let direct = reqwest::Client::builder().no_proxy().build().unwrap();
        let proxy = reqwest::Client::builder().proxy(reqwest::Proxy::all("http://127.0.0.1:0").unwrap()).build().unwrap();
        let res = send_upload(proxy.post(url).json(&json!({"parts": []})), &direct).await.unwrap();
        assert_eq!(res.status(), 503);
        server.join().unwrap();
    }
    use crate::recorder::{LessonFile, Segment};

    #[test]
    fn parts_ready_every_ten_segments_and_join_back_to_whole() {
        let dir = std::env::temp_dir().join(format!("classroom-parts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut lf = LessonFile::default();
        for seq in 1..=23u32 {
            let bytes = format!("seg{seq};").into_bytes();
            std::fs::write(recorder::seg_path(&dir, seq), &bytes).unwrap();
            lf.segments.push(Segment { seq, sha256: recorder::sha256_hex(&bytes), bytes: bytes.len() as u64, uploaded: false, lv: vec![] });
        }
        // 还在录：只有满 10 段的块能传，第 3 块（21–23 段）还在长
        assert_eq!(recorder::ready_parts(&lf), [0, 1]);
        lf.ended_at = Some(1);
        assert_eq!(recorder::ready_parts(&lf), [0, 1, 2]);
        // 三块按序号拼起来必须和整节一模一样：云端拼完要和这个校验值对上
        let joined: Vec<u8> = (0..3).flat_map(|n| recorder::part_audio(&dir, &lf, n).unwrap()).collect();
        assert_eq!(joined, recorder::concat(&dir, &lf).unwrap());
        // 传过的块内容没变就不重传；续录后最后一块变长了要重传
        lf.parts = vec![recorder::Part { n: 0, bytes: recorder::part_bytes(&lf, 0) }, recorder::Part { n: 2, bytes: recorder::part_bytes(&lf, 2) }];
        assert_eq!(recorder::pending_parts(&lf), [1]);
        let (up, total) = recorder::cloud_bytes(&lf);
        assert_eq!(total - up, recorder::part_bytes(&lf, 1));
        let extra = b"seg24;".to_vec();
        std::fs::write(recorder::seg_path(&dir, 24), &extra).unwrap();
        lf.segments.push(Segment { seq: 24, sha256: recorder::sha256_hex(&extra), bytes: 6, uploaded: false, lv: vec![] });
        assert_eq!(recorder::pending_parts(&lf), [1, 2]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn shared_lesson_keeps_local_audio_until_cloud_says_no_twice() {
        const T: i64 = 1_760_515_200_000;
        let mut lf = LessonFile::default();
        assert!(!shared_waiting(&lf, T), "没被拒过：照常传");
        // 两台 App 同时开录、这台抢输了：第一次 done 不记完成，录音留在本机
        assert!(!shared_done(&mut lf, T));
        assert!(!lf.finished && lf.shared_at == Some(T));
        // 云端接管窗口（对方建档 / 签第一块后 10 分钟）内不再问；对方的 partsAt 可能比这次晚一点盖上，多等 1 分钟
        assert!(shared_waiting(&lf, T + 10 * MIN));
        assert!(SHARED_RETRY > 10 * MIN && !shared_waiting(&lf, T + SHARED_RETRY));
        // 再问还是 done：对方确实在传，这时才记完成
        assert!(shared_done(&mut lf, T + SHARED_RETRY));
        // 旧的 lesson.json 没有这个字段也能读
        let old: LessonFile = serde_json::from_str("{}").unwrap();
        assert_eq!(old.shared_at, None);
    }

    #[test]
    fn concat_in_seq_order_checks_source_files() {
        let dir = std::env::temp_dir().join(format!("classroom-concat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(recorder::seg_path(&dir, 2), b"bb").unwrap();
        std::fs::write(recorder::seg_path(&dir, 1), b"a").unwrap();
        let seg = |seq, bytes: &[u8]| Segment { seq, sha256: recorder::sha256_hex(bytes), bytes: bytes.len() as u64, uploaded: false, lv: vec![] };
        let lf = LessonFile { segments: vec![seg(2, b"bb"), seg(1, b"a")], ..Default::default() };
        assert_eq!(recorder::concat(&dir, &lf).unwrap(), b"abb");
        std::fs::write(recorder::seg_path(&dir, 2), b"bc").unwrap();
        assert!(recorder::concat(&dir, &lf).is_err());
        std::fs::remove_file(recorder::seg_path(&dir, 2)).unwrap();
        assert!(recorder::concat(&dir, &lf).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
