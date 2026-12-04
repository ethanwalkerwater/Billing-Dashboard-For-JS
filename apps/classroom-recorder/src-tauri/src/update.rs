use crate::engine::{now_ms, snooze_until, Core, MIN};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri_plugin_updater::{Update, UpdaterExt};

/// 更新：启动、打开主窗口时查一次 latest.json（24 小时内查过就不再查），每天早上 7 点拉课表时也顺便查一次；
/// 设置里「检查更新」随时手动查。latest.json 是 CloudBase 静态文件，不走云函数，不花资源点。
/// 有新版就在后台下载好，老师空闲时（不在课前 30 分钟到下课后 40 分钟、没在录、没在传）屏幕中间弹窗，点「立即更新」才装，可以点「稍后」。
/// 安装包用发版私钥签名，App 内置公钥校验，签名不对不会装。
static PENDING: Mutex<Option<(Update, Vec<u8>)>> = Mutex::new(None);
static CHECKED_AT: AtomicI64 = AtomicI64::new(0);
static CHECKING: AtomicBool = AtomicBool::new(false);
const EVERY: i64 = 24 * 60 * MIN;

/// 启动时：等 30 秒（开机自启时网络可能还没好）再查
pub async fn on_start(core: Arc<Core>) {
    tokio::time::sleep(Duration::from_secs(30)).await;
    on_open(&core);
}

/// 打开主窗口时：24 小时内查过（或已下载好新版）就跳过
pub fn on_open(core: &Arc<Core>) {
    if now_ms() - CHECKED_AT.load(Ordering::Relaxed) < EVERY {
        return;
    }
    daily(core);
}

/// 每天早上 7 点拉课表时：不看 24 小时节流（昨天 7 点多查的，今天 7 点还不满 24 小时）
pub fn daily(core: &Arc<Core>) {
    if core.lock().update_ready.is_some() {
        return;
    }
    let c = core.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = check(&c).await {
            eprintln!("[update] {e}");
        }
    });
}

/// 查一次，有新版就下载好等老师点。返回给设置里显示的一句话。
pub async fn check(core: &Arc<Core>) -> Result<String, String> {
    if let Some(v) = core.lock().update_ready.clone() {
        return Ok(format!("新版本 {v} 已下载好"));
    }
    if CHECKING.swap(true, Ordering::SeqCst) {
        return Ok("正在检查…".into());
    }
    let res = download(core).await;
    CHECKING.store(false, Ordering::SeqCst);
    res
}

async fn download(core: &Arc<Core>) -> Result<String, String> {
    let e = |e: tauri_plugin_updater::Error| e.to_string();
    let update = core.app.updater().map_err(e)?.check().await.map_err(|_| "连不上更新服务器，请稍后再试")?;
    let Some(update) = update else {
        CHECKED_AT.store(now_ms(), Ordering::Relaxed);
        return Ok("已是最新版本".into());
    };
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|_| "新版本下载失败，请稍后再试")?;
    CHECKED_AT.store(now_ms(), Ordering::Relaxed);
    let v = update.version.clone();
    let notes = parse_notes(update.body.as_deref(), &v);
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some((update, bytes));
    {
        let mut g = core.lock();
        g.update_ready = Some(v.clone());
        g.update_notes = notes;
        g.update_phase = "";
    }
    core.publish();
    Ok(format!("新版本 {v} 已下载好"))
}

/// latest.json 的 notes：一行一条，去掉开头的「-」「·」；发版脚本没写更新内容时是「菁仕课堂 x」，不显示
fn parse_notes(body: Option<&str>, version: &str) -> Vec<String> {
    let default = format!("菁仕课堂 {version}");
    body.unwrap_or_default()
        .lines()
        .map(|l| l.trim().trim_start_matches(['-', '*', '·', '•']).trim())
        .filter(|l| !l.is_empty() && *l != default)
        .take(4)
        .map(String::from)
        .collect()
}

/// 「立即更新」（弹窗、标题栏、菜单栏）：上课前后、录课、填主题、上传、分人时不装；装完重启（Windows 安装程序会自己关掉并重开 App）。
/// 装失败时新版本还留着，弹窗显示「没有更新成功」，可以重试
pub fn install(core: &Arc<Core>) -> Result<(), String> {
    if !core.can_update_now() {
        return Err("正在上课或整理录音，下课后再更新".into());
    }
    let pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let (update, bytes) = pending.as_ref().ok_or("没有待安装的新版本")?;
    {
        let mut g = core.lock();
        g.update_phase = "installing";
        g.cfg.just_updated = Some((update.version.clone(), g.update_notes.clone()));
        core.save_cfg(&g.cfg);
    }
    core.publish();
    if let Err(err) = update.install(bytes) {
        drop(pending);
        let mut g = core.lock();
        g.update_phase = "failed";
        g.cfg.just_updated = None;
        core.save_cfg(&g.cfg);
        drop(g);
        core.publish();
        return Err(format!("安装失败：{err}"));
    }
    drop(pending);
    core.shutdown();
    core.app.restart();
}

/// 弹窗里的「稍后」：下一节课下课 40 分钟后再弹，今天没课了就明早
pub fn snooze(core: &Arc<Core>) {
    {
        let mut g = core.lock();
        let now = now_ms();
        g.update_snooze = snooze_until(now, &g.lessons);
        g.update_phase = "";
    }
    core.publish();
}

/// 启动时：刚从「立即更新」重启过来、已经是新版本，右上角提示「已更新到 x」
pub fn after_restart(core: &Arc<Core>) {
    let mut g = core.lock();
    let Some((v, notes)) = g.cfg.just_updated.take() else { return };
    if v == core.app.package_info().version.to_string() {
        g.toast = Some(json!({ "lessonId": "", "kind": "updated", "title": format!("已更新到 {v}"), "body": notes.join(" · ") }));
    }
    core.save_cfg(&g.cfg);
}

#[cfg(test)]
#[test]
fn notes_one_per_line_without_default() {
    assert_eq!(parse_notes(Some("菁仕课堂 0.1.21"), "0.1.21"), Vec::<String>::new());
    assert_eq!(parse_notes(None, "0.1.21"), Vec::<String>::new());
    assert_eq!(parse_notes(Some("- 网课能录到电脑声音\n\n· 录完马上能回放\n断网后自动补传"), "0.1.21"), ["网课能录到电脑声音", "录完马上能回放", "断网后自动补传"]);
}
