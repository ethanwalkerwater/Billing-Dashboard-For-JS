//! 本机分人（Apple Silicon Mac 与 Windows x64；Intel Mac 没有预编译 ORT，不开）：面对面课录音时把每段 16 kHz PCM 交给独立进程 diar-worker，下课收尾拿到时间线文件，
//! 上传后随 finish 交给云端（云端见 functions/classroom-api 的 diar-url、finish.diar、请求头 x-diar）。
//! 版本或 SHA-256 常量为空 = 整套功能关闭：lesson.json 不写 diar、请求不带 x-diar、finish 不带 diar、不起进程、不下载，与 0.1.19 逐字节一致。
//!
//! 模型包：`app_data_dir/models/<版本>/`，tar.gz 解开后根目录就是包根：`diar-worker`（Windows 为 `diar-worker.exe`）可执行文件、模型文件、`manifest.json`
//! （`{"files": {"<相对路径>": "<sha256 小写十六进制>", ...}}`，必须含 `diar-worker`）。整包的 SHA-256 写死在下面，清单由它担保；
//! 下载时全量校验、每次拉起 worker 前再校验 worker 本身。
//!
//! 线程：录音线程只往容量 2 的有界队列 try_send，满了就放弃本节（「电脑太慢被跳过」）并杀掉 worker；
//! 写管道在「diar-pipe」线程，读 worker 输出在「diar-out」线程。同一时间只跑一个 worker：上一节还在收尾就等它（最多到它的截止）。

use crate::engine::{now_ms, Core, Lesson};
use crate::recorder::{self, LessonFile, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// 模型包版本与各平台整包 SHA-256：发版前填；空 = 功能关闭
pub const MODEL_PACK_VERSION: &str = "2026.12.1";
pub const MODEL_PACK_SHA256_MAC_ARM64: &str = "a0f98c02c3b54893d3ea489cb52beb2c46b1e88b08c7f1d60336155e9f1f198f";
/// Intel Mac：ort 没有 x86_64-apple-darwin 的预编译 ORT，先不开（留空 = 这类电脑照旧走腾讯）
pub const MODEL_PACK_SHA256_MAC_X86_64: &str = "";
pub const MODEL_PACK_SHA256_WIN_X64: &str = "f306d6ea40305b88dc8f9f98ca8a14b457ba6befda33864b30fa426a7cd0da01";

const DOWNLOADS: &str = "https://app.jsjy.asia/downloads/classroom-diar";
/// 收尾截止 = 下课 + 60 秒
pub const WAIT: i64 = 60_000;
const MIN_FREE: u64 = 1 << 30;
const MAX_PACK: u64 = 1 << 30;
const QUEUE: usize = 2;
const WORKER: &str = if cfg!(windows) { "diar-worker.exe" } else { "diar-worker" };
const SEG_SAMPLES: usize = 30 * 16_000;
/// 下载失败后多久再试（只在启动、打开主窗口、一节课传完时才会试，不另加定时器）
const RETRY: i64 = 30 * 60_000;

// 失败原因只用这几个（与云端 APP_FAILURES 一致，别的字样云端一律记成「分人程序崩溃或超时」）
pub const NOT_READY: &str = "模型包没下好";
pub const TOO_SLOW: &str = "电脑太慢被跳过";
pub const CRASHED: &str = "分人程序崩溃或超时";
pub const EXITED: &str = "合盖睡着或 App 退出";
pub const NOT_UPLOADED: &str = "时间线没传上";
pub const EMPTY: &str = "时间线为空";
const REASONS: [&str; 6] = [NOT_READY, TOO_SLOW, CRASHED, EXITED, NOT_UPLOADED, EMPTY];

fn platform() -> (&'static str, &'static str) {
    if cfg!(windows) {
        ("win-x64", MODEL_PACK_SHA256_WIN_X64) // Windows 只发 x64 安装包（ARM 电脑走系统转译）
    } else if cfg!(target_arch = "aarch64") {
        ("mac-arm64", MODEL_PACK_SHA256_MAC_ARM64)
    } else {
        ("mac-x86_64", MODEL_PACK_SHA256_MAC_X86_64)
    }
}

/// macOS / Windows 且本平台的常量填了（没填的平台不带 x-diar，云端照旧走腾讯，不算兜底）
pub fn enabled() -> bool {
    (cfg!(target_os = "macos") || cfg!(windows)) && !MODEL_PACK_VERSION.is_empty() && !platform().1.is_empty()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------- lesson.json 里的分人状态与规则（纯函数，可测） ----------

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Diar {
    /// off（这节不跑）/ pending（在跑或收尾中）/ done（时间线在 file）/ failed（原因在 reason）
    pub state: String,
    /// 时间线文件，相对课程目录
    #[serde(skip_serializing_if = "String::is_empty")]
    pub file: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    /// 收尾截止（ms）= 下课 + 60 秒；0 = 还在录，或崩溃遗留（按 endedAt + 60 秒算）
    pub deadline: i64,
    /// 开录时模型包就绪：这节课的所有请求带 x-diar: 1，否则 x-diar: 0
    pub ready: bool,
    /// 本次录制 ID：worker 迟到的结果只认同一次录制
    pub rid: String,
}

/// 开录（含崩溃 / 退出后续录）时这节的分人状态。prev = lesson.json 里原来的；fresh = 还没有任何分段；
/// face = 面对面课（网课、随时录制不跑）
pub fn on_start(prev: Option<&Diar>, fresh: bool, enabled: bool, ready: bool, face: bool, rid: &str) -> Option<Diar> {
    if !fresh {
        // 续录：之前的 PCM 已经不在 worker 里了，时间线拼不全，本节记失败、不再起 worker；请求头沿用开录时的
        return prev.map(|d| match d.state.as_str() {
            "pending" | "done" => Diar { state: "failed".into(), reason: EXITED.into(), file: String::new(), ..d.clone() },
            _ => d.clone(),
        });
    }
    enabled.then(|| Diar { state: if ready && face { "pending" } else { "off" }.into(), ready, rid: rid.into(), ..Default::default() })
}

/// 这节课所有请求的 x-diar 头：开录时模型包就绪 1，支持但没就绪 0；功能关着录的课不带
pub fn hint(lf: &LessonFile) -> Option<&'static str> {
    lf.diar.as_ref().map(|d| if d.ready { "1" } else { "0" })
}

fn deadline_of(d: &Diar, ended_at: i64) -> i64 {
    if d.deadline > 0 { d.deadline } else { ended_at + WAIT }
}

/// 发 finish 前：还在收尾、没到截止 → 先不发
pub fn waiting(d: &Diar, ended_at: i64, now: i64) -> bool {
    d.state == "pending" && now < deadline_of(d, ended_at)
}

/// finish 里的 diar：成功带时间线的 sha256 和字节数；时间线没传上或本节失败带原因；没跑（off）不带。
/// timeline 只在 state = done 时有意义：Ok(时间线字节) = 已传上，Err(原因) = 没传上
pub fn finish_value(d: &Diar, timeline: Result<&[u8], &str>) -> Option<Value> {
    let allowed = |r: &str| if REASONS.contains(&r) { r.to_string() } else { CRASHED.to_string() };
    match (d.state.as_str(), timeline) {
        ("done", Ok(b)) => Some(json!({ "sha256": recorder::sha256_hex(b), "bytes": b.len() })),
        ("done", Err(r)) => Some(json!({ "failed": allowed(r) })),
        ("failed", _) => Some(json!({ "failed": allowed(&d.reason) })),
        _ => None,
    }
}

/// 把本次录制（rid）还在 pending 的分人状态定下来：Ok(时间线相对路径) = done，Err(原因) = failed。
/// 别的录制、已经定了的不动；课程目录已删（老师删课）不再建回来。返回是否改了
pub fn settle(dir: &Path, rid: &str, outcome: Result<String, &str>) -> bool {
    recorder::update_if_exists(dir, |lf| match lf.diar.as_mut() {
        Some(d) if d.rid == rid && d.state == "pending" => {
            match outcome {
                Ok(file) => (d.state, d.file) = ("done".into(), file),
                Err(reason) => (d.state, d.reason) = ("failed".into(), reason.into()),
            }
            true
        }
        _ => false,
    })
    .ok()
    .flatten()
    .unwrap_or(false)
}

/// upload_lesson 过了截止还在 pending：worker 自己的截止（按真实时钟）也过了 → 超时；
/// 没有 worker（App 退出、重启过）或它的截止还没到（合盖睡醒后停录，结束时间记在睡着那一刻）→ 合盖睡着或 App 退出。都杀掉
pub fn expire(dir: &Path, id: &str, d: &Diar) {
    let now = now_ms();
    let hit = matching(id, Some(&d.rid));
    let timed_out = hit.iter().any(|p| {
        let dl = p.deadline.load(SeqCst);
        dl > 0 && now >= dl
    });
    hit.iter().for_each(|p| p.kill());
    settle(dir, &d.rid, Err(if timed_out { CRASHED } else { EXITED }));
}

// ---------- worker 进程 ----------

/// 一节课的 worker：拉起前也登记（同一时间只跑一个、超时能杀）
#[derive(Default)]
pub struct Proc {
    id: String,
    rid: String,
    child: Mutex<Option<Child>>,
    /// 已经不要了（失败、被杀）：还没拉起的不再拉起
    dead: AtomicBool,
    /// 停录时置位：之后通道关了就发 END；没置位就关了 = 录音会话没正常结束，杀掉
    ended: AtomicBool,
    /// 收尾截止（ms），0 = 还在录
    deadline: AtomicI64,
}

impl Proc {
    fn kill(&self) {
        self.dead.store(true, SeqCst);
        if let Some(c) = lock(&self.child).as_mut() {
            let _ = c.kill();
        }
    }
    fn alive(&self) -> bool {
        lock(&self.child).is_some()
    }
}

static PROCS: Mutex<Vec<Arc<Proc>>> = Mutex::new(Vec::new());

fn unregister(p: &Arc<Proc>) {
    lock(&PROCS).retain(|x| !Arc::ptr_eq(x, p));
}

fn matching(id: &str, rid: Option<&str>) -> Vec<Arc<Proc>> {
    lock(&PROCS).iter().filter(|p| p.id == id && rid.is_none_or(|r| p.rid == r)).cloned().collect()
}

/// 杀掉这节课（rid 给了就只认这次录制）的 worker；有就返回 true
pub fn kill(id: &str, rid: Option<&str>) -> bool {
    let hit = matching(id, rid);
    hit.iter().for_each(|p| p.kill());
    !hit.is_empty()
}

/// 有 worker 在跑或收尾（没到截止）：「重启更新」先不装
pub fn busy(now: i64) -> bool {
    lock(&PROCS).iter().any(|p| !p.dead.load(SeqCst) && {
        let d = p.deadline.load(SeqCst);
        d == 0 || now < d
    })
}

/// 一段：add_segment 成功后连同序号、MP3 字节数交给写管道线程
pub struct Seg {
    pub(crate) seq: u32,
    pub(crate) mp3_bytes: u32,
    pub(crate) pcm: Vec<i16>,
    pub(crate) loud: Vec<f32>,
}

/// stdin 帧：`u8 type | u32 len | payload`（小端）；SEGMENT = `u32 seq, u32 mp3Bytes, u32 n, i16[n], u32 m, f32[m]`
fn frame(seg: &Seg) -> Vec<u8> {
    let len = 16 + seg.pcm.len() * 2 + seg.loud.len() * 4;
    let mut b = Vec::with_capacity(5 + len);
    b.push(1);
    b.extend((len as u32).to_le_bytes());
    for v in [seg.seq, seg.mp3_bytes, seg.pcm.len() as u32] {
        b.extend(v.to_le_bytes());
    }
    seg.pcm.iter().for_each(|x| b.extend(x.to_le_bytes()));
    b.extend((seg.loud.len() as u32).to_le_bytes());
    seg.loud.iter().for_each(|x| b.extend(x.to_le_bytes()));
    b
}

const END: [u8; 5] = [2, 0, 0, 0, 0];

fn to_i16(x: f32) -> i16 {
    (x * 32768.0).round().clamp(-32768.0, 32767.0) as i16
}

/// 录音线程这一侧：段缓冲与 Session 的 s.mp3 同生同灭
pub struct Feed {
    dir: PathBuf,
    rid: String,
    tx: Option<SyncSender<Seg>>,
    proc: Arc<Proc>,
    pcm: Vec<i16>,
    loud: Vec<f32>,
}

impl Feed {
    /// write() 里：暂停置零之后、送编码器之前的同一批 16 kHz 样本，加上这批对应的处理前响度（暂停帧记 NaN）
    pub fn push(&mut self, out: &[f32], loud: &mut Vec<f32>, paused: bool) {
        if self.tx.is_none() {
            loud.clear();
            return;
        }
        self.pcm.extend(out.iter().map(|&x| to_i16(x)));
        self.loud.extend(loud.drain(..).map(|e| if paused { f32::NAN } else { e }));
    }

    /// add_segment 成功：这段（含之前写盘失败并进来的）交给写管道线程；队列满 = 电脑太慢，放弃本节
    pub fn saved(&mut self, seq: u32, mp3_bytes: usize) {
        let Some(tx) = &self.tx else { return };
        let seg = Seg { seq, mp3_bytes: mp3_bytes as u32, pcm: std::mem::take(&mut self.pcm), loud: std::mem::take(&mut self.loud) };
        match tx.try_send(seg) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => self.fail(TOO_SLOW),
            Err(TrySendError::Disconnected(_)) => self.fail(CRASHED), // 写管道线程已经退出（它记过原因，这里只是兜底）
        }
    }

    /// 写盘失败：缓冲留着并进下一段；攒到 2 段还没写上就放弃本节、释放缓冲
    pub fn unsaved(&mut self) {
        if self.tx.is_some() && self.pcm.len() >= 2 * SEG_SAMPLES {
            self.fail(TOO_SLOW);
        }
    }

    /// 停录：最后一段已经交过（尾段写盘失败就以最后成功落盘的段收尾），关通道让写管道线程发 END
    pub fn end(mut self) {
        self.proc.deadline.store(now_ms() + WAIT, SeqCst);
        self.proc.ended.store(true, SeqCst);
        self.tx = None;
    }

    fn fail(&mut self, reason: &str) {
        (self.tx, self.pcm, self.loud) = (None, Vec::new(), Vec::new());
        settle(&self.dir, &self.rid, Err(reason));
        self.proc.kill();
    }
}

fn pack_dir(root: &Path) -> PathBuf {
    root.join("models").join(MODEL_PACK_VERSION)
}

/// 开录时（engine::start_session，持锁中，不等任何东西）：定下这节的分人状态写进 lesson.json；要跑就起写管道线程，返回段缓冲
pub fn start(root: &Path, dir: &Path, lesson: &Lesson, fresh: bool, shared: Arc<Shared>) -> Option<Feed> {
    if !enabled() {
        return None;
    }
    let prev = recorder::read(dir).ok().and_then(|lf| lf.diar);
    if !fresh && prev.as_ref().is_some_and(|d| d.state == "pending") {
        kill(&lesson.id, None); // 停录后紧接着续录：上一次的 worker 不要了
    }
    let pack = pack_dir(root);
    let face = !lesson.online_class && !crate::engine::is_adhoc(&lesson.id);
    let rid = crate::engine::nonce();
    let next = on_start(prev.as_ref(), fresh, true, pack_ready(&pack), face, &rid);
    if next != prev && recorder::update(dir, |lf| lf.diar = next.clone()).is_err() {
        return None;
    }
    next.filter(|d| d.state == "pending")?;
    spawn_feed(pack, dir.to_path_buf(), lesson.id.clone(), rid, shared)
}

fn spawn_feed(pack: PathBuf, dir: PathBuf, id: String, rid: String, shared: Arc<Shared>) -> Option<Feed> {
    let (tx, rx) = std::sync::mpsc::sync_channel(QUEUE);
    let proc = Arc::new(Proc { id, rid: rid.clone(), ..Default::default() });
    lock(&PROCS).push(proc.clone());
    let (p, d) = (proc.clone(), dir.clone());
    if std::thread::Builder::new().name("diar-pipe".into()).spawn(move || pipe(p, rx, pack, d, shared)).is_err() {
        unregister(&proc);
        settle(&dir, &rid, Err(CRASHED));
        return None;
    }
    Some(Feed { dir, rid, tx: Some(tx), proc, pcm: Vec::new(), loud: Vec::new() })
}

fn pipe(proc: Arc<Proc>, rx: Receiver<Seg>, pack: PathBuf, dir: PathBuf, shared: Arc<Shared>) {
    let mut spawned = false;
    if let Err(reason) = run_pipe(&proc, rx, &pack, &dir, &shared, &mut spawned) {
        settle(&dir, &proc.rid, Err(reason));
        proc.kill();
        if !spawned {
            unregister(&proc); // 拉起了的由读输出线程收尾
        }
        shared.kick_upload.notify_one();
    }
}

fn run_pipe(proc: &Arc<Proc>, rx: Receiver<Seg>, pack: &Path, dir: &Path, shared: &Arc<Shared>, spawned: &mut bool) -> Result<(), &'static str> {
    // 同一时间只跑一个：上一节还在收尾就等（这节的段在有界队列里排着），过了它的截止还没完就杀掉
    let since = now_ms();
    loop {
        if proc.dead.load(SeqCst) {
            return Err(CRASHED);
        }
        let others: Vec<Arc<Proc>> = lock(&PROCS).iter().filter(|p| !Arc::ptr_eq(p, proc) && p.alive()).cloned().collect();
        if others.is_empty() {
            break;
        }
        let now = now_ms();
        for p in &others {
            let d = p.deadline.load(SeqCst);
            if (d > 0 && now >= d) || now >= since + 2 * WAIT {
                p.kill();
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let worker = verify_worker(pack).map_err(|e| {
        eprintln!("[diar] {e}");
        let _ = std::fs::remove_dir_all(pack); // 包坏了：删掉，下次空闲时重新下载
        NOT_READY
    })?;
    let out = dir.join("diar").join(&proc.rid);
    let (mut stdin, stdout) = {
        let mut slot = lock(&proc.child);
        if proc.dead.load(SeqCst) {
            return Err(CRASHED);
        }
        // 低优先级、独立进程；stderr 不接（不读的管道会把它堵住）
        let mut child = low_priority(&worker)
            .arg("run")
            .arg("--models")
            .arg(pack)
            .arg("--out")
            .arg(&out)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                eprintln!("[diar] spawn: {e}");
                CRASHED
            })?;
        let (Some(i), Some(o)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CRASHED);
        };
        *slot = Some(child);
        (i, o)
    };
    let (p, d, s) = (proc.clone(), dir.to_path_buf(), shared.clone());
    let rel = format!("diar/{}/timeline.bin", proc.rid);
    if std::thread::Builder::new().name("diar-out".into()).spawn(move || read_out(p, stdout, d, out, rel, s)).is_err() {
        if let Some(mut c) = lock(&proc.child).take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        return Err(CRASHED);
    }
    *spawned = true;
    for seg in rx.iter() {
        stdin.write_all(&frame(&seg)).map_err(|_| CRASHED)?;
    }
    if !proc.ended.load(SeqCst) {
        return Err(CRASHED); // 录音会话没正常结束（段缓冲被丢掉）
    }
    stdin.write_all(&END).and_then(|_| stdin.flush()).map_err(|_| CRASHED)?;
    Ok(())
}

/// 读 worker 的 JSON 行：只认 END 之后的 done，时间线只认我们给的输出目录里的那个文件
/// macOS 用 nice；Windows 用低于正常的优先级，并且不弹黑色命令行窗口
#[cfg(unix)]
fn low_priority(worker: &Path) -> Command {
    let mut c = Command::new("/usr/bin/nice");
    c.args(["-n", "10"]).arg(worker);
    c
}

#[cfg(windows)]
fn low_priority(worker: &Path) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
    let mut c = Command::new(worker);
    c.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    c
}

fn read_out(proc: Arc<Proc>, stdout: ChildStdout, dir: PathBuf, out: PathBuf, rel: String, shared: Arc<Shared>) {
    let mut result: Result<String, &str> = Err(CRASHED);
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        match v["type"].as_str() {
            Some("done") if proc.ended.load(SeqCst) && out.join("timeline.bin").is_file() => result = Ok(rel.clone()),
            Some("error") => eprintln!("[diar] {}: {}", proc.id, v["reason"]),
            _ => {}
        }
    }
    settle(&dir, &proc.rid, result);
    // 关了输出还不退：给 5 秒，再不退就杀
    for _ in 0..50 {
        if lock(&proc.child).as_mut().is_none_or(|c| c.try_wait().is_ok_and(|s| s.is_some())) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if let Some(mut c) = lock(&proc.child).take() {
        let _ = c.kill();
        let _ = c.wait();
    }
    unregister(&proc);
    shared.kick_upload.notify_one();
}

// ---------- 模型包 ----------

fn file_sha(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let (mut h, mut buf) = (Sha256::new(), vec![0u8; 1 << 16]);
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn safe_rel(k: &str) -> bool {
    !k.is_empty() && !k.starts_with('/') && !k.contains('\\') && k.split('/').all(|p| !p.is_empty() && p != "." && p != "..")
}

fn manifest(pack: &Path) -> Option<HashMap<String, String>> {
    let v: Value = serde_json::from_slice(&std::fs::read(pack.join("manifest.json")).ok()?).ok()?;
    let files: HashMap<String, String> = serde_json::from_value(v["files"].clone()).ok()?;
    (files.contains_key(WORKER) && files.keys().all(|k| safe_rel(k))).then_some(files)
}

/// 开录时用：清单在、清单里的文件都在（不算哈希：下载时全量校验过，拉起前再单独校验 worker）
pub fn pack_ready(pack: &Path) -> bool {
    manifest(pack).is_some_and(|m| m.keys().all(|k| pack.join(k).is_file()))
}

fn verify_all(pack: &Path) -> Result<(), String> {
    let m = manifest(pack).ok_or("模型包清单缺失或格式不对")?;
    for (k, want) in m {
        if file_sha(&pack.join(&k)).map_err(|e| format!("{k}: {e}"))? != want.to_ascii_lowercase() {
            return Err(format!("模型包文件 {k} 校验失败"));
        }
    }
    Ok(())
}

/// 拉起前：worker 可执行文件的哈希与清单一致
fn verify_worker(pack: &Path) -> Result<PathBuf, String> {
    let want = manifest(pack).and_then(|m| m.get(WORKER).cloned()).ok_or("模型包清单缺失")?;
    let path = pack.join(WORKER);
    if file_sha(&path).map_err(|e| format!("{WORKER}: {e}"))? != want.to_ascii_lowercase() {
        return Err(format!("{WORKER} 校验失败"));
    }
    Ok(path)
}

/// 下载好的包：整包 SHA-256 对上 → 解压到临时目录 → 全量校验 → 原子改名成 models/<版本>。临时文件无论成败都删
pub fn install(models: &Path, ver: &str, got: &str, want: &str, archive: &Path) -> Result<PathBuf, String> {
    let res = (|| {
        if !got.eq_ignore_ascii_case(want) {
            return Err("模型包校验失败".to_string());
        }
        let tmp = models.join(format!(".tmp-{ver}"));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        // 进程内解压（不依赖系统 tar；tar 库会跳过越出目标目录的条目）
        let ok = std::fs::File::open(archive).and_then(|f| tar::Archive::new(flate2::read::GzDecoder::new(f)).unpack(&tmp)).is_ok();
        if let Err(e) = if ok { verify_all(&tmp) } else { Err("模型包解压失败".into()) } {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(e);
        }
        let dst = models.join(ver);
        let _ = std::fs::remove_dir_all(&dst);
        std::fs::rename(&tmp, &dst).map_err(|e| e.to_string())?;
        Ok(dst)
    })();
    let _ = std::fs::remove_file(archive);
    res
}

/// models/ 下没下完、没解完的临时文件（.dl-*、.tmp-*）都删；old = true 时连旧版本也删（只在当前版本就绪后）
fn clean_models(models: &Path, ver: &str, old: bool) {
    for e in std::fs::read_dir(models).into_iter().flatten().flatten() {
        let name = e.file_name();
        if name != ver && (old || name.to_string_lossy().starts_with('.')) {
            let p = e.path();
            let _ = std::fs::remove_dir_all(&p).or_else(|_| std::fs::remove_file(&p));
        }
    }
}

/// `df -Pk` 第二行第 4 列 = 可用 KB
#[cfg(any(unix, test))]
fn parse_df(s: &str) -> Option<u64> {
    s.lines().nth(1)?.split_whitespace().nth(3)?.parse::<u64>().ok().map(|k| k * 1024)
}

#[cfg(unix)]
fn free_bytes(path: &Path) -> Option<u64> {
    let out = Command::new("/bin/df").arg("-Pk").arg(path).output().ok()?;
    parse_df(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(windows)]
fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, avail: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    }
    let w: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut avail = 0u64;
    // SAFETY: w 以 0 结尾；只写 avail，另两个出参传空（API 允许）
    (unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut avail, std::ptr::null_mut(), std::ptr::null_mut()) } != 0).then_some(avail)
}

static DOWNLOADING: AtomicBool = AtomicBool::new(false);
static NEXT_TRY: AtomicI64 = AtomicI64::new(0);

/// 后台补下模型包：启动后、打开主窗口时、一节课传完时各试一次（不另加定时器）。只在没在录、本机录音都传完时下；失败 30 分钟内不再试
pub fn maybe_download(core: &Arc<Core>) {
    if !enabled() || now_ms() < NEXT_TRY.load(SeqCst) {
        return;
    }
    let models = core.dir.join("models");
    if pack_ready(&pack_dir(&core.dir)) {
        clean_models(&models, MODEL_PACK_VERSION, true);
        return;
    }
    {
        let g = core.lock();
        if g.active.is_some() || !g.unsent_mine().is_empty() {
            return;
        }
    }
    if DOWNLOADING.swap(true, SeqCst) {
        return;
    }
    let c = core.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = download(&c, &models).await {
            eprintln!("[diar] 模型包下载：{e}");
            NEXT_TRY.store(now_ms() + RETRY, SeqCst);
        }
        DOWNLOADING.store(false, SeqCst);
    });
}

async fn download(core: &Arc<Core>, models: &Path) -> Result<(), String> {
    let e = |e: reqwest::Error| e.to_string();
    std::fs::create_dir_all(models).map_err(|e| e.to_string())?;
    clean_models(models, MODEL_PACK_VERSION, false);
    if free_bytes(models).is_none_or(|f| f < MIN_FREE) {
        return Err("磁盘剩余不足 1 GB".into());
    }
    let (plat, want) = platform();
    let url = format!("{DOWNLOADS}/{MODEL_PACK_VERSION}/diar-{plat}.tar.gz");
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).read_timeout(Duration::from_secs(60)).build().map_err(e)?;
    let mut res = client.get(&url).send().await.map_err(e)?.error_for_status().map_err(e)?;
    let tmp = models.join(format!(".dl-{MODEL_PACK_VERSION}.tar.gz"));
    let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let (mut h, mut n) = (Sha256::new(), 0u64);
    let got: Result<(), String> = async {
        while let Some(chunk) = res.chunk().await.map_err(e)? {
            if core.lock().active.is_some() {
                return Err("开始录音了，下次空闲再下".into());
            }
            n += chunk.len() as u64;
            if n > MAX_PACK {
                return Err("模型包大小不对".into());
            }
            h.update(&chunk);
            f.write_all(&chunk).map_err(|e| e.to_string())?;
        }
        f.sync_all().map_err(|e| e.to_string())
    }
    .await;
    drop(f);
    if let Err(err) = got {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    let sha: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    let m = models.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || install(&m, MODEL_PACK_VERSION, &sha, want, &tmp)).await.map_err(|e| e.to_string())??;
    clean_models(models, MODEL_PACK_VERSION, true);
    Ok(())
}

/// 录音器测试用：不起进程的段缓冲
#[cfg(test)]
pub fn test_feed(dir: &Path, rid: &str) -> (Feed, Receiver<Seg>) {
    let (tx, rx) = std::sync::mpsc::sync_channel(QUEUE);
    (Feed { dir: dir.into(), rid: rid.into(), tx: Some(tx), proc: Arc::default(), pcm: vec![], loud: vec![] }, rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("jingshi-diar-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn pending(rid: &str) -> Diar {
        Diar { state: "pending".into(), ready: true, rid: rid.into(), ..Default::default() }
    }

    /// 建一节 diar = pending 的课目录
    fn lesson_dir(name: &str, rid: &str) -> PathBuf {
        let dir = tmp(name);
        recorder::update(&dir, |lf| lf.diar = Some(pending(rid))).unwrap();
        dir
    }

    fn diar_of(dir: &Path) -> Diar {
        recorder::read(dir).unwrap().diar.unwrap()
    }

    #[test]
    fn lesson_json_without_diar_reads_and_writes_unchanged() {
        // 旧文件（0.1.19）读得出来；功能关着时写出来没有 diar 键（与现在逐字节一致）
        let old = r#"{"lesson":{"id":"recA","startAt":1,"endAt":2,"status":"upcoming"},"startedAt":5,"segments":[]}"#;
        let lf: LessonFile = serde_json::from_str(old).unwrap();
        assert_eq!(lf.diar, None);
        assert!(serde_json::to_value(&lf).unwrap().get("diar").is_none());
        assert!(serde_json::to_value(LessonFile::default()).unwrap().get("diar").is_none());
        assert_eq!(hint(&lf), None);
        // 有 diar 的往返；缺字段按默认
        let lf = LessonFile { diar: Some(Diar { deadline: 9, ..pending("r1") }), ..Default::default() };
        let back: LessonFile = serde_json::from_slice(&serde_json::to_vec(&lf).unwrap()).unwrap();
        assert_eq!(back, lf);
        let partial: Diar = serde_json::from_str(r#"{"state":"done","file":"diar/x/timeline.bin"}"#).unwrap();
        assert_eq!((partial.state.as_str(), partial.ready, partial.deadline), ("done", false, 0));
        assert_eq!(hint(&LessonFile { diar: Some(Diar { ready: false, ..partial }), ..Default::default() }), Some("0"));
        assert_eq!(hint(&back), Some("1"));
    }

    #[test]
    fn start_rules() {
        // 功能关：什么都不写
        assert_eq!(on_start(None, true, false, true, true, "r"), None);
        // 就绪 + 面对面 → pending；没就绪 → off（请求头 0）；网课 / 随时录制 → off（请求头照实）
        assert_eq!(on_start(None, true, true, true, true, "r"), Some(pending("r")));
        assert_eq!(on_start(None, true, true, false, true, "r").map(|d| (d.state, d.ready)), Some(("off".into(), false)));
        assert_eq!(on_start(None, true, true, true, false, "r").map(|d| (d.state, d.ready)), Some(("off".into(), true)));
        // 续录（崩溃、退出后）：pending / done 改失败，原因「合盖睡着或 App 退出」，请求头不变；off、旧课（没有 diar）不动
        let resumed = on_start(Some(&pending("old")), false, true, true, true, "new").unwrap();
        assert_eq!((resumed.state.as_str(), resumed.reason.as_str(), resumed.rid.as_str(), resumed.ready), ("failed", EXITED, "old", true));
        let done = Diar { state: "done".into(), file: "diar/old/timeline.bin".into(), ..pending("old") };
        assert_eq!(on_start(Some(&done), false, true, true, true, "new").unwrap().file, "");
        let off = Diar { state: "off".into(), ..Default::default() };
        assert_eq!(on_start(Some(&off), false, true, true, true, "new"), Some(off));
        assert_eq!(on_start(None, false, true, true, true, "new"), None);
    }

    #[test]
    fn finish_waits_until_deadline_then_expires() {
        let d = Diar { deadline: 1_060_000, ..pending("r") };
        assert!(waiting(&d, 1_000_000, 1_059_999));
        assert!(!waiting(&d, 1_000_000, 1_060_000));
        // 崩溃遗留没记截止：按 endedAt + 60 秒
        assert!(waiting(&pending("r"), 1_000_000, 1_059_999) && !waiting(&pending("r"), 1_000_000, 1_060_000));
        for state in ["done", "failed", "off"] {
            assert!(!waiting(&Diar { state: state.into(), ..d.clone() }, 1_000_000, 0));
        }
        // 过了截止：这次运行里没有 worker（App 退出、重启过）→ 合盖睡着或 App 退出
        let dir = lesson_dir("expire", "r");
        expire(&dir, "recExpire", &pending("r"));
        assert_eq!((diar_of(&dir).state.as_str(), diar_of(&dir).reason.as_str()), ("failed", EXITED));
        // worker 还登记着、它自己的截止也过了 → 超时，杀掉
        let dir = lesson_dir("expire2", "r2");
        let p = Arc::new(Proc { id: "recExpire2".into(), rid: "r2".into(), deadline: AtomicI64::new(now_ms() - 1), ..Default::default() });
        lock(&PROCS).push(p.clone());
        expire(&dir, "recExpire2", &pending("r2"));
        unregister(&p);
        assert!(p.dead.load(SeqCst));
        assert_eq!(diar_of(&dir).reason, CRASHED);
        // 合盖睡醒后停录：结束时间记在睡着那一刻，课的截止早过了，worker 按真实时钟的截止还没到 → 合盖睡着或 App 退出
        let dir = lesson_dir("expire3", "r3");
        let p = Arc::new(Proc { id: "recExpire3".into(), rid: "r3".into(), deadline: AtomicI64::new(now_ms() + WAIT), ..Default::default() });
        lock(&PROCS).push(p.clone());
        expire(&dir, "recExpire3", &Diar { deadline: 1, ..pending("r3") });
        unregister(&p);
        assert!(p.dead.load(SeqCst));
        assert_eq!(diar_of(&dir).reason, EXITED);
    }

    #[test]
    fn finish_body() {
        let tl = b"JSDT-gzip";
        let done = Diar { state: "done".into(), file: "diar/r/timeline.bin".into(), ..pending("r") };
        assert_eq!(finish_value(&done, Ok(tl)), Some(json!({ "sha256": recorder::sha256_hex(tl), "bytes": tl.len() })));
        assert_eq!(finish_value(&done, Err(NOT_UPLOADED)), Some(json!({ "failed": "时间线没传上" })));
        assert_eq!(finish_value(&Diar { state: "failed".into(), reason: TOO_SLOW.into(), ..pending("r") }, Err(NOT_UPLOADED)), Some(json!({ "failed": "电脑太慢被跳过" })));
        // 不在云端名单里的原因一律报「分人程序崩溃或超时」
        assert_eq!(finish_value(&Diar { state: "failed".into(), reason: "收尾超时或 App 退出".into(), ..pending("r") }, Err("")), Some(json!({ "failed": CRASHED })));
        assert_eq!(finish_value(&Diar { state: "off".into(), ..Default::default() }, Ok(tl)), None);
        assert_eq!(finish_value(&pending("r"), Ok(tl)), None);
    }

    #[test]
    fn settle_only_touches_this_recording_and_never_recreates_a_deleted_lesson() {
        let dir = lesson_dir("settle", "r");
        assert!(!settle(&dir, "other", Ok("x".into())), "迟到的旧录制不认");
        assert!(settle(&dir, "r", Ok("diar/r/timeline.bin".into())));
        assert!(!settle(&dir, "r", Err(CRASHED)), "定了就不再改");
        assert_eq!(diar_of(&dir).file, "diar/r/timeline.bin");
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(!settle(&dir, "r", Err(CRASHED)));
        assert!(!dir.exists(), "老师删了课，不能把目录建回来");
    }

    fn feed(dir: &Path, rid: &str, cap: usize) -> (Feed, Receiver<Seg>, Arc<Proc>) {
        let (tx, rx) = std::sync::mpsc::sync_channel(cap);
        let proc = Arc::new(Proc { rid: rid.into(), ..Default::default() });
        (Feed { dir: dir.into(), rid: rid.into(), tx: Some(tx), proc: proc.clone(), pcm: vec![], loud: vec![] }, rx, proc)
    }

    #[test]
    fn queue_full_skips_the_lesson_and_frees_buffers() {
        let dir = lesson_dir("full", "r");
        let (mut f, rx, proc) = feed(&dir, "r", QUEUE);
        let mut loud = vec![0.5; 2];
        f.push(&[0.5; 320], &mut loud, false);
        assert!(loud.is_empty(), "响度交给段缓冲");
        f.saved(1, 100);
        f.push(&[0.0; 160], &mut vec![0.1], true);
        f.saved(2, 100);
        assert_eq!(diar_of(&dir).state, "pending");
        f.push(&[0.0; 160], &mut vec![0.1], false);
        f.saved(3, 100); // worker 没读走，第 3 段排不进
        assert_eq!((diar_of(&dir).state.as_str(), diar_of(&dir).reason.as_str()), ("failed", TOO_SLOW));
        assert!(f.tx.is_none() && f.pcm.is_empty() && proc.dead.load(SeqCst));
        // 之后的样本不再攒，响度照样取走（不在 Cleaner 里越堆越多）
        let mut loud = vec![1.0; 5];
        f.push(&[0.1; 800], &mut loud, false);
        assert!(f.pcm.is_empty() && loud.is_empty());
        let a = rx.recv().unwrap();
        assert_eq!((a.seq, a.mp3_bytes, a.pcm.len(), a.loud.clone()), (1, 100, 320, vec![0.5, 0.5]));
        assert_eq!(a.pcm[0], 16384);
        let b = rx.recv().unwrap();
        assert!(b.loud[0].is_nan(), "暂停帧记 NaN");
        assert!(rx.recv().is_err(), "失败后通道关闭");
    }

    #[test]
    fn write_failure_merges_into_next_segment_up_to_two() {
        let dir = lesson_dir("unsaved", "r");
        let (mut f, rx, _) = feed(&dir, "r", QUEUE);
        let mut loud = vec![0.2; SEG_SAMPLES / 160];
        f.push(&vec![0.1; SEG_SAMPLES], &mut loud, false);
        f.unsaved(); // 第 1 段没写上：留着
        assert_eq!(diar_of(&dir).state, "pending");
        f.push(&[0.1; 1600], &mut vec![0.2; 10], false);
        f.saved(1, 999); // 下一次写上：两段的样本一起交，序号是写上的那段
        let s = rx.recv().unwrap();
        assert_eq!((s.seq, s.mp3_bytes, s.pcm.len(), s.loud.len()), (1, 999, SEG_SAMPLES + 1600, SEG_SAMPLES / 160 + 10));
        // 连着两段写不上：超过 2 段上限，放弃本节
        f.push(&vec![0.1; SEG_SAMPLES], &mut vec![0.2; SEG_SAMPLES / 160], false);
        f.unsaved();
        f.unsaved(); // 停录时的重试：缓冲没变长，不算新的一段
        assert_eq!(diar_of(&dir).state, "pending");
        f.push(&vec![0.1; SEG_SAMPLES], &mut vec![0.2; SEG_SAMPLES / 160], false);
        f.unsaved();
        assert_eq!(diar_of(&dir).reason, TOO_SLOW);
        assert!(f.pcm.is_empty());
    }

    #[test]
    fn end_closes_the_queue_after_queued_segments() {
        let dir = lesson_dir("end", "r");
        let (mut f, rx, proc) = feed(&dir, "r", QUEUE);
        f.saved(7, 576); // 停录刷出来的尾帧：零新增样本也要交（段表字节数要和整段录音对上），不推进时钟
        f.end();
        assert!(proc.ended.load(SeqCst) && proc.deadline.load(SeqCst) > now_ms());
        let s = rx.recv().unwrap();
        assert_eq!((s.seq, s.mp3_bytes, s.pcm.len(), s.loud.len()), (7, 576, 0, 0));
        assert!(rx.recv().is_err());
    }

    #[test]
    fn frame_layout_matches_worker_protocol() {
        let b = frame(&Seg { seq: 3, mp3_bytes: 1234, pcm: vec![1, -2], loud: vec![0.5, f32::NAN] });
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        assert_eq!(b[0], 1);
        assert_eq!(u32_at(1) as usize, b.len() - 5);
        assert_eq!((u32_at(5), u32_at(9), u32_at(13)), (3, 1234, 2));
        assert_eq!((i16::from_le_bytes([b[17], b[18]]), i16::from_le_bytes([b[19], b[20]])), (1, -2));
        assert_eq!(u32_at(21), 2);
        assert_eq!(f32::from_le_bytes(b[25..29].try_into().unwrap()), 0.5);
        assert!(f32::from_le_bytes(b[29..33].try_into().unwrap()).is_nan());
        assert_eq!(b.len(), 33);
        assert_eq!((to_i16(1.5), to_i16(-1.5), to_i16(0.0)), (32767, -32768, 0));
    }

    #[cfg(unix)]
    /// 造一个模型包目录：worker 是 sh 脚本，清单记哈希
    fn make_pack(dir: &Path, worker: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(dir.join("models")).unwrap();
        std::fs::write(dir.join(WORKER), worker).unwrap();
        std::fs::set_permissions(dir.join(WORKER), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(dir.join("models/embed.onnx"), b"model").unwrap();
        let files: HashMap<String, String> = [WORKER, "models/embed.onnx"].iter().map(|k| (k.to_string(), file_sha(&dir.join(k)).unwrap())).collect();
        std::fs::write(dir.join("manifest.json"), serde_json::to_vec(&json!({ "files": files })).unwrap()).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn pack_install_checks_archive_and_every_file() {
        let root = tmp("pack");
        let src = root.join("src");
        make_pack(&src, "#!/bin/sh\n");
        let tar = |name: &str| {
            let a = root.join(name);
            assert!(Command::new("/usr/bin/tar").arg("-czf").arg(&a).arg("-C").arg(&src).arg(".").status().unwrap().success());
            let sha = file_sha(&a).unwrap();
            (a, sha)
        };
        let models = root.join("models");
        std::fs::create_dir_all(models.join("v0")).unwrap();
        std::fs::write(models.join(".dl-v0.tar.gz"), b"half").unwrap();
        // 整包哈希不对：不解压，临时文件删掉
        let (a, sha) = tar("a.tar.gz");
        assert!(install(&models, "v1", &sha, &"0".repeat(64), &a).is_err());
        assert!(!a.exists() && !models.join("v1").exists());
        // 对上：解压、全量校验、改名；之后开录判就绪、拉起前校验 worker
        let (a, sha) = tar("b.tar.gz");
        let pack = install(&models, "v1", &sha, &sha.to_uppercase(), &a).unwrap();
        assert!(pack_ready(&pack) && verify_worker(&pack).is_ok() && !a.exists());
        use std::os::unix::fs::PermissionsExt;
        assert_ne!(std::fs::metadata(pack.join(WORKER)).unwrap().permissions().mode() & 0o111, 0, "解压后 worker 仍可执行");
        clean_models(&models, "v1", false);
        let mut left: Vec<_> = std::fs::read_dir(&models).unwrap().flatten().map(|e| e.file_name()).collect();
        left.sort();
        assert_eq!(left, ["v0", "v1"], "下载前只清半截临时文件，旧版本留到新版本就绪");
        clean_models(&models, "v1", true);
        let left: Vec<_> = std::fs::read_dir(&models).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, ["v1"], "新版本就绪后删旧版本和半截下载");
        // worker 被改过：拉起前校验不过
        std::fs::write(pack.join(WORKER), "#!/bin/sh\necho evil\n").unwrap();
        assert!(verify_worker(&pack).is_err());
        // 清单里的文件和实际不符：解压后全量校验不过，不启用
        std::fs::write(src.join("models/embed.onnx"), b"tampered").unwrap();
        let (a, sha) = tar("c.tar.gz");
        assert!(install(&models, "v2", &sha, &sha, &a).is_err());
        assert!(!models.join("v2").exists() && !models.join(".tmp-v2").exists());
        // 清单缺 worker、路径越界：不算就绪
        std::fs::write(pack.join("manifest.json"), r#"{"files":{"../x":"00"}}"#).unwrap();
        assert!(!pack_ready(&pack));
        assert!(!pack_ready(&root.join("nope")));
        assert!(safe_rel("models/a.onnx") && !safe_rel("../a") && !safe_rel("/a") && !safe_rel("a//b"));
    }

    #[test]
    fn free_space_from_df() {
        let out = "Filesystem   1024-blocks      Used Available Capacity  Mounted on\n/dev/disk3s5   482797652 300000000 150000000    67%    /System/Volumes/Data\n";
        assert_eq!(parse_df(out), Some(150_000_000 * 1024));
        assert_eq!(parse_df(""), None);
    }

    fn wait_state(dir: &Path) -> Diar {
        for _ in 0..100 {
            let d = diar_of(dir);
            if d.state != "pending" {
                return d;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        diar_of(dir)
    }

    #[cfg(unix)]
    /// 用 sh 脚本当 worker 跑一遍真进程：拉起（nice）、写段、END、读 done、记进 lesson.json、提醒上传
    #[test]
    fn worker_process_end_to_end() {
        let root = tmp("proc");
        let pack = root.join("pack");
        // $5 = --out 目录；收到的字节数写进时间线，好核对 stdin 帧
        make_pack(&pack, "#!/bin/sh\necho '{\"type\":\"ready\"}'\nmkdir -p \"$5\"\nwc -c | tr -d ' ' > \"$5/timeline.bin\"\necho '{\"type\":\"done\",\"timeline\":\"/etc/passwd\"}'\n");
        let dir = lesson_dir("proc-lesson", "r");
        let shared = Arc::new(Shared::default());
        let mut f = spawn_feed(pack.clone(), dir.clone(), "recProc".into(), "r".into(), shared.clone()).unwrap();
        f.push(&[0.25; 160], &mut vec![0.1], false);
        f.saved(1, 50);
        f.end();
        let d = wait_state(&dir);
        assert_eq!((d.state.as_str(), d.file.as_str()), ("done", "diar/r/timeline.bin"), "只认我们给的输出目录");
        let got = std::fs::read_to_string(dir.join(&d.file)).unwrap();
        assert_eq!(got.trim(), (5 + 16 + 320 + 4 + 5).to_string(), "一帧 SEGMENT + END");
        let registered = || lock(&PROCS).iter().any(|p| p.id == "recProc");
        for _ in 0..100 {
            if !registered() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!registered(), "收尾后注销");

        // 不报 done 就退出 = 崩溃
        let pack2 = root.join("pack2");
        make_pack(&pack2, "#!/bin/sh\ncat > /dev/null\nexit 3\n");
        let dir = lesson_dir("proc-crash", "r");
        let f = spawn_feed(pack2.clone(), dir.clone(), "recCrash".into(), "r".into(), shared.clone()).unwrap();
        f.end();
        assert_eq!(wait_state(&dir).reason, CRASHED);

        // 录音会话没正常结束（段缓冲被丢掉）：杀掉、记崩溃
        let dir = lesson_dir("proc-drop", "r");
        drop(spawn_feed(pack2, dir.clone(), "recDrop".into(), "r".into(), shared.clone()).unwrap());
        assert_eq!(wait_state(&dir).reason, CRASHED);

        // worker 被改过：拉起前校验不过 → 模型包没下好，坏包删掉
        std::fs::write(pack.join(WORKER), "#!/bin/sh\n").unwrap();
        let dir = lesson_dir("proc-bad", "r");
        let f = spawn_feed(pack.clone(), dir.clone(), "recBad".into(), "r".into(), shared).unwrap();
        f.end();
        assert_eq!(wait_state(&dir).reason, NOT_READY);
        assert!(!pack.exists());
    }
}
