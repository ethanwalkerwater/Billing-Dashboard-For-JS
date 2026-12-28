#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cloud;
mod diar;
mod engine;
mod recorder;
mod review;
mod sysaudio;
mod update;

use engine::Core;
use serde_json::Value;
use std::sync::Arc;
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, WebviewWindow, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

type St<'a> = tauri::State<'a, Arc<Core>>;
type R<T = ()> = Result<T, String>;

// 所有 command 都是 async：跑在 tokio 线程上，不占主线程（见 engine.rs 的锁规则）。

#[tauri::command]
async fn get_state(core: St<'_>) -> R<Value> {
    Ok(core.state_now())
}

#[tauri::command]
async fn login(core: St<'_>) -> R {
    cloud::login(core.inner().clone()).await
}

#[tauri::command]
async fn logout(core: St<'_>) -> R {
    core.logout();
    Ok(())
}

/// 设置里的「检查更新」：有新版就下载好，返回给老师看的一句话
#[tauri::command]
async fn check_update(core: St<'_>) -> R<String> {
    update::check(core.inner()).await
}

/// 「立即更新」
#[tauri::command]
async fn install_update(core: St<'_>) -> R {
    update::install(core.inner())
}

/// 新版本弹窗里的「稍后」
#[tauri::command]
async fn snooze_update(core: St<'_>) -> R {
    update::snooze(core.inner());
    Ok(())
}

/// 新版本弹窗按内容定高，保持在屏幕中间
#[tauri::command]
async fn fit_update(app: AppHandle, height: f64) -> R {
    let w = app.get_webview_window("update").ok_or("没有更新窗口")?;
    let e = |e: tauri::Error| e.to_string();
    w.set_size(LogicalSize::new(w.inner_size().map_err(e)?.to_logical::<f64>(w.scale_factor().map_err(e)?).width, height)).map_err(e)?;
    w.center().map_err(e)
}

/// 手动刷新课表
#[tauri::command]
async fn refresh_lessons(core: St<'_>) -> R {
    cloud::fetch_once(core.inner()).await
}

#[tauri::command]
fn retry_upload(core: St<'_>, lesson_id: String) -> R {
    let mut g = core.lock();
    if !g.local_mine(&lesson_id) || !g.unsent.contains(&lesson_id) {
        return Err("没有待补传的本机录音".into());
    }
    g.upload_backoff.remove(&lesson_id);
    drop(g);
    core.shared.kick_upload.notify_one();
    core.publish();
    Ok(())
}

#[tauri::command]
async fn delete_lesson(core: St<'_>, lesson_id: String) -> R {
    core.delete_lesson(&lesson_id)?;
    let c = core.inner().clone();
    tauri::async_runtime::spawn(async move { cloud::discard_pending(&c).await });
    Ok(())
}

#[tauri::command]
async fn start_recording(core: St<'_>, lesson_id: String) -> R {
    core.start_recording(&lesson_id)
}

#[tauri::command]
async fn start_adhoc(core: St<'_>) -> R {
    core.start_adhoc()
}

#[tauri::command]
async fn name_adhoc(core: St<'_>, lesson_id: String, topic: String, kind: String) -> R {
    {
        let mut g = core.lock();
        core.set_name(&mut g, &lesson_id, &topic, &kind, engine::now_ms())?;
    }
    core.publish();
    Ok(())
}

#[tauri::command]
async fn set_fab(core: St<'_>, enabled: bool) -> R {
    core.set_fab(enabled);
    Ok(())
}

/// 悬浮按钮悬停展开 / 收起：保持右边缘不动
#[tauri::command]
async fn resize_fab(app: AppHandle, width: f64, height: f64) -> R {
    let w = app.get_webview_window("fab").ok_or("没有悬浮按钮窗口")?;
    let e = |e: tauri::Error| e.to_string();
    let (scale, old, pos) = (w.scale_factor().map_err(e)?, w.outer_size().map_err(e)?, w.outer_position().map_err(e)?);
    let new_w = (width * scale).round() as i32;
    w.set_size(LogicalSize::new(width, height)).map_err(e)?;
    w.set_position(PhysicalPosition::new(pos.x + old.width as i32 - new_w, pos.y)).map_err(e)
}

#[tauri::command]
async fn request_stop(core: St<'_>) -> R {
    core.with_active(|_, g, _| g.active.iter_mut().for_each(|a| a.confirm = true));
    Ok(())
}

/// 继续录：收起「结束？」确认；暂停着的接着录
#[tauri::command]
async fn resume_recording(core: St<'_>) -> R {
    core.with_active(|c, g, now| c.unpause(g, now));
    Ok(())
}

/// 暂停着点了「结束」又反悔：只收起确认，接着暂停
#[tauri::command]
async fn cancel_stop(core: St<'_>) -> R {
    core.with_active(|_, g, _| g.active.iter_mut().for_each(|a| a.confirm = false));
    Ok(())
}

#[tauri::command]
async fn pause_recording(core: St<'_>) -> R {
    core.with_active(|c, g, now| c.pause(g, now));
    Ok(())
}

/// 网课「没录到电脑里的声音」提醒点了「知道了」
#[tauri::command]
async fn dismiss_sys(core: St<'_>) -> R {
    core.with_active(|c, g, _| c.dismiss_sys(g));
    Ok(())
}

/// 网课提醒里的「去设置」：打开 macOS「隐私与安全性 → 录屏与系统录音」，老师在那里打开菁仕课堂
#[tauri::command]
async fn open_sys_settings(app: AppHandle, core: St<'_>) -> R {
    core.retry_sys();
    app.opener().open_url("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture", None::<&str>).map_err(|e| e.to_string())
}

/// 暂停提醒里点了「还在聊」
#[tauri::command]
async fn still_chatting(core: St<'_>) -> R {
    core.with_active(|c, g, _| c.still_chatting(g));
    Ok(())
}

/// 选几节课合并一份反馈；merge_id 由前端生成（重新选课程时沿用原来的）
#[tauri::command]
async fn merge_lessons(core: St<'_>, merge_id: String, lesson_ids: Vec<String>) -> R {
    cloud::merge(core.inner(), &merge_id, &lesson_ids).await
}

#[tauri::command]
async fn end_recording(core: St<'_>) -> R {
    core.with_active(|c, g, now| c.stop_session(g, now));
    Ok(())
}

#[tauri::command]
async fn keep_recording(core: St<'_>) -> R {
    core.with_active(|c, g, now| c.keep_going(g, now));
    Ok(())
}

#[tauri::command]
async fn switch_mic(core: St<'_>, name: String) -> R {
    core.switch_mic(name);
    Ok(())
}

#[tauri::command]
async fn save_summary(core: St<'_>, lesson_id: String, text: String) -> R {
    cloud::save_summary(core.inner(), &lesson_id, &text).await
}

/// 先写剪贴板并在本地标记已复制（立即生效），再同步到云端；云端失败会返回错误，但剪贴板已经有内容。
#[tauri::command]
async fn copy_summary(app: AppHandle, core: St<'_>, lesson_id: String, text: String) -> R {
    if text.trim().is_empty() {
        return Err("总结内容为空".into());
    }
    let url = core.lock().lessons.iter().find(|l| l.id == lesson_id).and_then(|l| l.report_url.clone());
    app.clipboard().write_text(with_report_link(&text, url.as_deref())).map_err(|e| e.to_string())?;
    {
        let mut g = core.lock();
        g.lessons.iter_mut().filter(|l| l.id == lesson_id).for_each(|l| {
            l.copied = true;
            l.summary = Some(text.clone());
        });
    }
    core.publish();
    cloud::save_summary(core.inner(), &lesson_id, &text).await?;
    cloud::mark_copied(core.inner(), &lesson_id).await
}

/// 剪贴板里的文字和飞书私信一样，末尾带完整报告链接，老师复制后直接发家长；保存的总结本身不带链接
fn with_report_link(text: &str, url: Option<&str>) -> String {
    match url {
        Some(u) if !text.contains(u) => format!("{}\n\n完整报告：{u}", text.trim_end()),
        _ => text.to_string(),
    }
}

#[cfg(test)]
#[test]
fn report_link_appended_once() {
    let u = "https://app.jsjy.asia/classroom/report.html?t=abc";
    assert_eq!(with_report_link("总结\n", Some(u)), format!("总结\n\n完整报告：{u}"));
    assert_eq!(with_report_link(&format!("总结 {u}"), Some(u)), format!("总结 {u}"));
    assert_eq!(with_report_link("总结", None), "总结");
}

#[tauri::command]
async fn open_report(app: AppHandle, core: St<'_>, lesson_id: String) -> R {
    let url = core.lock().lessons.iter().find(|l| l.id == lesson_id).and_then(|l| l.report_url.clone()).ok_or("报告还没生成")?;
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("报告链接无效".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// 打开网页端「课堂回看」：从 core.api 解析受信任 origin（支持本地/自托管且杜绝任意外链）；
/// 传 lesson_id 时严格校验格式与当前课程列表存在性，并清掉匹配的 toast。
#[tauri::command]
async fn open_risks(app: AppHandle, core: St<'_>, lesson_id: Option<String>) -> R {
    let origin = engine::origin_of_api(&core.api).ok_or("服务地址配置无效")?;
    let url = match lesson_id {
        Some(id) => {
            if !engine::is_risk_lesson_id(&id) {
                return Err("课程编号无效".into());
            }
            let mut should_publish = false;
            {
                let mut g = core.lock();
                if !g.lessons.iter().any(|l| l.id == id) {
                    return Err("课程不在当前列表中".into());
                }
                if g.toast.as_ref().is_some_and(|t| t["lessonId"] == id) {
                    g.toast = None;
                    should_publish = true;
                }
            }
            if should_publish {
                core.publish();
            }
            format!("{origin}/classroom/admin/#/risks/{id}")
        }
        None => format!("{origin}/classroom/admin/#/risks"),
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// 通知窗口按实测内容定高、右上角精准定位后再显示（避免 48px 透明区、DPI 错位与先亮后缩闪跳）
#[tauri::command]
async fn fit_toast(app: AppHandle, core: St<'_>, height: f64) -> R {
    if !height.is_finite() || core.lock().toast.is_none() {
        return Ok(());
    }
    let w = app.get_webview_window("toast").ok_or("没有通知窗口")?;
    let e = |e: tauri::Error| e.to_string();
    let logical_w = 400.0;
    let logical_h = height.clamp(80.0, 320.0);
    w.set_size(LogicalSize::new(logical_w, logical_h)).map_err(e)?;
    if let Some(m) = w.primary_monitor().map_err(e)? {
        let wa = m.work_area();
        let scale = m.scale_factor();
        let margin = (12.0 * scale).round() as i32;
        let phys_w = (logical_w * scale).round() as i32;
        let x = wa.position.x + wa.size.width as i32 - phys_w - margin / 3;
        let y = wa.position.y + margin / 3;
        w.set_position(PhysicalPosition::new(x, y)).map_err(e)?;
    }
    if core.lock().toast.is_some() {
        w.show().map_err(e)?;
    }
    Ok(())
}

#[tauri::command]
async fn open_main(app: AppHandle, core: St<'_>, lesson_id: Option<String>) -> R {
    core.lock().selected = lesson_id;
    core.publish();
    show_main(&app);
    Ok(())
}

/// 本机回放要读的目录：课程编号合法、录音是当前老师的（见 Inner::owns_local）
fn own_lesson_dir(core: &Core, lesson_id: &str) -> R<std::path::PathBuf> {
    let dir = core.lesson_dir(lesson_id).ok_or("课程编号无效")?;
    let owner = recorder::read(&dir).map_err(|_| "读不到本机录音")?.owner;
    if !core.lock().owns_local(lesson_id, &owner) {
        return Err("这台电脑上没有你的这节课录音".into());
    }
    Ok(dir)
}

/// 本机回放的整节 MP3（只拼校验通过的分段）。读盘和校验放在阻塞线程里，不占引擎锁；二进制直接返回，不走 JSON
#[tauri::command]
async fn local_audio(core: St<'_>, lesson_id: String) -> Result<tauri::ipc::Response, String> {
    let dir = own_lesson_dir(&core, &lesson_id)?;
    let (p, segs) = tauri::async_runtime::spawn_blocking(move || recorder::read(&dir).map(|lf| (recorder::playable(&dir, &lf), lf.segments.len())))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "读不到本机录音")?;
    // 这次读的时候校验出的坏段记下来，local_info 不用再读一遍
    core.lock().verified.insert(lesson_id, (segs, p.bad.clone()));
    if p.bytes.is_empty() {
        return Err("读不到本机录音".into());
    }
    Ok(tauri::ipc::Response::new(p.bytes))
}

/// 录音条要的概况：可播秒数、每秒电平（旧录音为空）、坏段、不完整类型。只读 lesson.json；坏段用最近一次真读录音时的校验结果
#[tauri::command]
async fn local_info(core: St<'_>, lesson_id: String) -> R<Value> {
    let dir = own_lesson_dir(&core, &lesson_id)?;
    let verified = core.lock().verified.get(&lesson_id).cloned();
    tauri::async_runtime::spawn_blocking(move || {
        let lf = recorder::read(&dir).map_err(|_| "读不到本机录音")?;
        let bad = verified.filter(|(n, _)| *n == lf.segments.len()).map(|(_, b)| b).unwrap_or_default();
        let p = recorder::outline(&lf, &bad);
        // 暂停时段换成录音里的秒（录音中途断过时会有偏差，只用来在「声音很小」的判断里排除暂停）
        let pauses: Vec<(i64, i64)> = lf.pauses.iter().map(|(a, b)| ((a - lf.started_at) / 1000, (b - lf.started_at) / 1000)).collect();
        Ok(serde_json::json!({ "sec": p.sec, "levels": p.levels, "bad": p.bad, "note": recorder::local_note(&lf, &p.bad), "pauses": pauses }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 老师点开一节「整理中」的课：同切回窗口的规则
#[tauri::command]
async fn peek_status(core: St<'_>) -> R {
    core.inner().status_if_stale();
    Ok(())
}

#[tauri::command]
async fn hide_toast(core: St<'_>) -> R {
    core.lock().toast = None;
    core.publish();
    Ok(())
}

#[tauri::command]
async fn set_autostart(app: AppHandle, core: St<'_>, enabled: bool) -> R {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(|e| e.to_string())?;
    core.lock().autostart = al.is_enabled().unwrap_or(enabled);
    core.publish();
    Ok(())
}

/// 逻辑像素的整窗尺寸；保持窗口水平中心不动（用户拖过也不跳）。
#[tauri::command]
async fn resize_pill(app: AppHandle, width: f64, height: f64) -> R {
    let w = app.get_webview_window("pill").ok_or("没有胶囊窗口")?;
    let e = |e: tauri::Error| e.to_string();
    let (scale, old, pos) = (w.scale_factor().map_err(e)?, w.outer_size().map_err(e)?, w.outer_position().map_err(e)?);
    let new_w = (width * scale).round() as i32;
    w.set_size(LogicalSize::new(width, height)).map_err(e)?;
    w.set_position(PhysicalPosition::new(pos.x + old.width as i32 / 2 - new_w / 2, pos.y)).map_err(e)
}

#[tauri::command]
async fn start_level_preview(core: St<'_>) -> R {
    core.lock().preview_ui = true;
    core.refresh_mics();
    Ok(())
}

#[tauri::command]
async fn stop_level_preview(core: St<'_>) -> R {
    core.lock().preview_ui = false;
    core.publish();
    Ok(())
}

/// 打开主窗口（菜单栏 / 托盘、Dock、通知「查看」、重复启动）：顺带拉一次课表（10 分钟内拉过就不拉）、查一次更新（24 小时一次）
fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    if let Some(core) = app.try_state::<Arc<Core>>() {
        let last = core.last_status_fetch.load(std::sync::atomic::Ordering::Relaxed);
        if engine::now_ms() - last > 10 * engine::MIN {
            core.request_status();
        }
        update::on_open(core.inner());
        diar::maybe_download(core.inner());
    }
}

#[derive(Clone, Copy)]
enum Spot {
    TopCenter,
    TopRight,
    RightMiddle,
}

/// 胶囊：主屏工作区（菜单栏下方）顶部居中；通知：右上角；悬浮按钮：右侧中间。
fn place(w: &WebviewWindow, spot: Spot) -> tauri::Result<()> {
    let Some(m) = w.primary_monitor()? else { return Ok(()) };
    let (wa, scale, size) = (m.work_area(), m.scale_factor(), w.outer_size()?);
    let margin = (12.0 * scale) as i32;
    let right = wa.position.x + wa.size.width as i32 - size.width as i32;
    let (x, y) = match spot {
        Spot::TopCenter => (wa.position.x + (wa.size.width as i32 - size.width as i32) / 2, wa.position.y + margin),
        Spot::TopRight => (right - margin / 3, wa.position.y + margin / 3),
        Spot::RightMiddle => (right - margin / 2, wa.position.y + (wa.size.height as i32 - size.height as i32) / 2),
    };
    w.set_position(PhysicalPosition::new(x, y))
}

fn on_menu(app: AppHandle, id: String) {
    let core = app.state::<Arc<Core>>().inner().clone();
    match id.as_str() {
        "open" => show_main(&app),
        "risks" => {
            if let Some(origin) = engine::origin_of_api(&core.api) {
                let _ = app.opener().open_url(format!("{origin}/classroom/admin/#/risks"), None::<&str>);
            }
        }
        "stop" => core.with_active(|_, g, _| g.active.iter_mut().for_each(|a| a.confirm = true)),
        "pause" => core.with_active(|c, g, now| c.pause(g, now)),
        "resume" => core.with_active(|c, g, now| c.unpause(g, now)),
        "adhoc" => {
            if let Err(e) = core.start_adhoc() {
                eprintln!("[menu] adhoc: {e}");
                show_main(&app); // 多半是没登录，打开主窗口让老师看到
            }
        }
        "settings" => {
            show_main(&app);
            let _ = app.emit("open-settings", ());
        }
        "install" => {
            if let Err(e) = update::install(&core) {
                eprintln!("[menu] install: {e}");
            }
        }
        "quit" => confirm_quit(&app),
        _ => {}
    }
}

/// macOS 菜单栏「菁仕课堂 → 退出」（Cmd+Q）：系统自带的退出项直接结束进程、拦不住，换成自己的，同样先问
#[cfg(target_os = "macos")]
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(first)) = menu.items()?.into_iter().next() {
        let n = first.items()?.len();
        first.remove_at(n.saturating_sub(1))?; // 默认菜单里最后一项是「退出」
        first.append(&MenuItem::with_id(app, "app-quit", "退出菁仕课堂", true, Some("CmdOrCtrl+Q"))?)?;
    }
    Ok(menu)
}

/// 老师点了「退出」并确认过（或没有要传的）：ExitRequested 里不再拦
static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 弹窗已经开着：再按 Cmd+Q 不叠第二个
static ASKING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 退出前：正在录或还有录音没传到云端，弹窗问一下，点「仍然退出」才退。录音都在本机，下次打开接着传。
fn confirm_quit(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let quit = {
        let (app, core) = (app.clone(), core.clone());
        move || {
            QUITTING.store(true, std::sync::atomic::Ordering::Relaxed);
            core.shutdown(); // 先把最后一段写盘、记 endedAt
            app.exit(0);
        }
    };
    let Some((recording, minutes)) = core.unsent_minutes() else { return quit() };
    if ASKING.swap(true, std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let left = if minutes > 0 { format!("还有约 {minutes} 分钟录音没传到云端") } else { "还有录音没传到云端".into() };
    let text = if recording {
        format!("正在录制这节课，退出会结束录制。{left}，录音保存在这台电脑上，下次打开菁仕课堂会接着上传，传完才出报告。")
    } else {
        format!("{left}。录音保存在这台电脑上，下次打开菁仕课堂会接着上传，传完才出报告。")
    };
    app.dialog()
        .message(text)
        .title(if recording { "正在录制" } else { "录音还没传完" })
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("仍然退出".into(), "先不退出".into()))
        .show(move |ok| {
            ASKING.store(false, std::sync::atomic::Ordering::Relaxed);
            if ok {
                quit();
            }
        });
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_menu);
    builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .on_menu_event(|app, e| {
            if e.id().as_ref() == "app-quit" {
                confirm_quit(app);
            }
        })
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--autostart"])))
        .invoke_handler(tauri::generate_handler![
            get_state,
            login,
            logout,
            refresh_lessons,
            retry_upload,
            check_update,
            install_update,
            snooze_update,
            fit_update,
            delete_lesson,
            start_recording,
            start_adhoc,
            name_adhoc,
            set_fab,
            resize_fab,
            request_stop,
            resume_recording,
            pause_recording,
            cancel_stop,
            still_chatting,
            dismiss_sys,
            open_sys_settings,
            merge_lessons,
            end_recording,
            keep_recording,
            switch_mic,
            save_summary,
            copy_summary,
            open_report,
            open_risks,
            fit_toast,
            open_main,
            local_audio,
            review::review_identity,
            review::review_audio,
            review::export_slice,
            review::pick_export_dir,
            review::export_slice_to_dir,
            review::open_export_dir,
            local_info,
            peek_status,
            hide_toast,
            set_autostart,
            resize_pill,
            start_level_preview,
            stop_level_preview
        ])
        .setup(|app| {
            let core = Core::new(app.handle().clone())?;
            app.manage(core.clone());
            update::after_restart(&core);

            // 首次运行默认开机自启（开发构建不注册，免得把 debug 二进制加进登录项）
            let al = app.autolaunch();
            {
                let mut g = core.lock();
                if !g.cfg.autostart_init && !cfg!(debug_assertions) {
                    let _ = al.enable();
                    g.cfg.autostart_init = true;
                    core.save_cfg(&g.cfg);
                }
                g.autostart = al.is_enabled().unwrap_or(false);
            }

            for (label, spot) in [("pill", Spot::TopCenter), ("toast", Spot::TopRight), ("fab", Spot::RightMiddle)] {
                if let Some(w) = app.get_webview_window(label) {
                    place(&w, spot)?;
                }
            }

            #[cfg(target_os = "macos")]
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
            #[cfg(not(target_os = "macos"))]
            let icon = app.default_window_icon().cloned().ok_or("missing app icon")?;
            TrayIconBuilder::with_id("main")
                .icon(icon)
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip("菁仕课堂")
                .show_menu_on_left_click(true)
                .on_menu_event(|app, e| {
                    let (app, id) = (app.clone(), e.id().as_ref().to_string());
                    tauri::async_runtime::spawn(async move { on_menu(app, id) });
                })
                .build(app)?;

            let logged_in = core.lock().cfg.token.is_some();
            if !logged_in || !std::env::args().any(|a| a == "--autostart") {
                show_main(app.handle());
            }

            let c = core.clone();
            tauri::async_runtime::spawn(async move {
                let mut iv = tokio::time::interval(std::time::Duration::from_secs(1));
                loop {
                    iv.tick().await;
                    c.tick();
                }
            });
            tauri::async_runtime::spawn(cloud::fetch_loop(core.clone()));
            tauri::async_runtime::spawn(update::on_start(core.clone()));
            // 本机分人模型包：启动 1 分钟后补下一次（功能关着时什么都不做）；之后只在打开主窗口、一节课传完时再试
            if diar::enabled() {
                let c = core.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    diar::maybe_download(&c);
                });
            }
            tauri::async_runtime::spawn(cloud::fetch_teacher_id(core.clone()));
            tauri::async_runtime::spawn(cloud::upload_loop(core));
            Ok(())
        })
        .on_window_event(|w, e| {
            // 关主窗口只是收进菜单栏 / 托盘
            if let (WindowEvent::CloseRequested { api, .. }, "main") = (e, w.label()) {
                api.prevent_close();
                let _ = w.hide();
            }
            // 切回主窗口：有课在整理就看一眼（总结可能先出来了），30 秒内拉过不拉。不定时查
            if let (WindowEvent::Focused(true), "main") = (e, w.label()) {
                if let Some(core) = w.try_state::<Arc<Core>>() {
                    core.inner().status_if_stale();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building 菁仕课堂")
        .run(|app, e| match e {
            RunEvent::ExitRequested { api, code, .. } => {
                // Cmd+Q、Dock 退出也先问：还有录音没传完时拦下来弹窗
                let pending = app.try_state::<Arc<Core>>().is_some_and(|core| core.unsent_minutes().is_some());
                if code.is_none() && pending && !QUITTING.load(std::sync::atomic::Ordering::Relaxed) {
                    api.prevent_exit();
                    confirm_quit(app);
                } else if let Some(core) = app.try_state::<Arc<Core>>() {
                    core.shutdown();
                }
            }
            // 普通前台 App：点 Dock 图标重新打开主窗口
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main(app),
            _ => {}
        });
}
