//! 麦克风 → 单声道 → WebRTC 声音处理（sonora：高通、低档降噪、自动增益、降到 16 kHz）→ MP3 32 kbps，每 30 秒落盘一段；外加 lesson.json 读写。
//! cpal::Stream 不是 Send，所以整个录音器跑在一条专用线程里，用 channel 收命令和音频。
//! cpal 0.16 在 release（opt-level s + lto）下枚举设备会在 CoreAudio 里段错误，必须 ≥ 0.17。
//! 设备仍按 name() 匹配（设置里存的是名字）；0.17 起它被标为 deprecated，改用 id() 时要迁移已存的麦克风设置。
#![allow(deprecated)]

use crate::engine::Lesson;
use crate::sysaudio;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use mp3lame_encoder::{Bitrate, Builder, Encoder, FlushGap, FlushNoGap, MonoPcm, Quality};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sonora::config::{EchoCanceller, GainController2, HighPassFilter, NoiseSuppression, NoiseSuppressionLevel};
use sonora::{AudioProcessing, Config, StreamConfig};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const OUT_RATE: u32 = 16_000;
const SEGMENT_SAMPLES: usize = 30 * OUT_RATE as usize;
// ponytail: 固定阈值（约 -42 dBFS）判断「听到声音」，教室底噪偏高/麦克风很灵敏时调这里。
const HEARD_RMS: f32 = 0.008;
// ponytail: 固定阈值（约 -40 dBFS）判断「有人在说话」，连续 2 块（0.25 秒）才算，滤掉键盘、关门这类单下的响声。
// 拖堂时该停不停 → 调高；老师小声讲课被问「是否结束」→ 调低。真实课堂录音攒够后按底噪实测再定。
const VOICE_RMS: f32 = 0.01;

pub enum Msg {
    /// sys = 网课：麦克风之外再录电脑声音（失败不影响录麦克风）
    /// diar = 本机分人的段缓冲（面对面课、模型包就绪时才有，见 diar.rs）
    Start { dir: PathBuf, seq: u32, sys: bool, diar: Option<crate::diar::Feed>, reply: Sender<Result<(), String>> },
    /// 回执：最后一段写盘成功（或本来就没剩下没写的）为 true
    Stop { reply: Sender<bool> },
    Mic(String),
    Preview(bool),
    /// 交错的多声道采样、采样率、声道数、采集时是否在暂停（在回调里就记下：排队到「继续录」之后才处理的暂停时声音也写静音）
    /// 第几个麦克风流（换麦克风、重开后旧流晚到的块不认）、交错的多声道采样、采样率、声道数、采集时间区间
    Audio(u64, Vec<f32>, u32, usize, Span),
    /// 麦克风流报错（带流编号：旧流关掉后才报的错不认，免得把刚打开的新流也关了）
    StreamError(u64, String),
    /// 电脑声音：第几次打开、单声道样本、采样率、采集时是否在暂停
    Sys(u64, Vec<f32>, u32, Span),
    SysError(u64, String),
    /// worker 线程打开电脑声音的结果：第几次打开、Ok(实际打开的输出设备) / Err(原因)
    SysOpened(u64, Result<String, String>),
    /// 课表里第一次出现网课：先开一下电脑声音再关，让 macOS 在上课前就弹「录制电脑音频」授权
    SysProbe,
    /// 老师点了提醒里的「去设置」：去系统设置里改完授权回来，十几秒后重开一次
    SysRetry,
}

/// 一块声音的采集时间区间（ms，和 engine::now_ms 同一个钟）。设备给的采集时间（WASAPI GetBuffer 的 QPC、Core Audio 的 inputTime）
/// 指的是这块的**第一帧**：开头 = 回调时间 − 采集延迟，结尾 = 开头 + 块长。延迟 5–30 秒（说不准）放宽成「设备说的采集时刻 → 交付时刻」；
/// 没有有效时间戳（lag = 0）或延迟超过 30 秒（驱动错值）就当这块刚采完：开头 = 回调时间 − 块长。
/// 暂停按它判断（排队、一次交付好几个包都不影响），断麦后接回麦克风也按它去掉和电脑声音已替写的重叠
pub type Span = (i64, i64);

pub fn span_of(len: usize, rate: u32, lag: f64) -> Span {
    let dur = (len as f64 * 1000.0 / rate as f64).round() as i64;
    let now = crate::engine::now_ms();
    match lag {
        // 5 秒以内照实算（卡顿后一次交付的旧包也落在它真正的采集时间上）
        l if l > 0.0 && l <= 5.0 => {
            let start = now - (l * 1000.0).round() as i64;
            (start, start + dur)
        }
        // 5–30 秒：说不准是哪一刻采的，区间放宽到「设备说的采集时刻」到「交付时刻」，中间碰到暂停就整块静音（宁可少录，不录进暂停）
        l if l > 5.0 && l <= 30.0 => (now - (l * 1000.0).round() as i64, now),
        // 没有时间戳、或离谱到几十秒以上（驱动的错值）：当这块刚采完
        _ => (now - dur, now),
    }
}

/// 录音线程与引擎共享的少量状态（不经过 Inner 锁，避免互相等待）。
#[derive(Default)]
pub struct Shared {
    pub heard: AtomicBool,
    /// 最近一次听到有人说话的时间（ms）；开录、老师点「继续录」时也会刷新
    pub voice_at: AtomicI64,
    /// 老师点了暂停：照常切段（时间轴不断），但写进去的是静音；音量照看，用来提醒「好像开始讲课了」
    pub paused: AtomicBool,
    /// 这节课的暂停时段（ms，正在暂停的结束是 i64::MAX）：录音线程按每块声音的采集时间对照它，和这块落在哪个回调里无关
    pub pauses: Mutex<Vec<(i64, i64)>>,
    pub mic: Mutex<String>, // 实际打开的设备名
    pub kick_upload: tokio::sync::Notify,
    /// 网课：上次重新判断（开录、换设备、电脑声音断了）之后第一次听到电脑里声音的时间，0 = 还没听到
    /// （没授权 / 会议不在这台电脑上，胶囊提醒）。暂停时的声音不算
    pub sys_heard_at: AtomicI64,
    /// 网课：最近一次听到电脑里的声音（很久没有就不说「也在录」）
    pub sys_last_at: AtomicI64,
    /// 网课：上次重新判断的时间
    pub sys_reset_at: AtomicI64,
    /// 网课：电脑声音打不开的原因（系统太旧等），空 = 正常
    pub sys_err: Mutex<String>,
}

/// 两头各放宽 20 ms：设备报的采集延迟有误差时宁可多静音一点
const PAUSE_MARGIN: i64 = 20;

impl Shared {
    /// 这块声音采集的时候有没有碰到暂停（碰到一点就整块写静音）
    pub fn paused_during(&self, (a, b): Span) -> bool {
        self.pauses.lock().unwrap().iter().any(|&(s, e)| s < b + PAUSE_MARGIN && e > a - PAUSE_MARGIN)
    }
}

pub fn list_mics() -> (Vec<String>, String) {
    let host = cpal::default_host();
    let names = host
        .input_devices()
        .map(|it| it.filter_map(|d| d.name().ok()).collect())
        .unwrap_or_default();
    let default = host.default_input_device().and_then(|d| d.name().ok()).unwrap_or_default();
    (names, default)
}

pub fn spawn(app: AppHandle, shared: Arc<Shared>, mic: String) -> Sender<Msg> {
    let (tx, rx) = std::sync::mpsc::channel();
    let me = tx.clone();
    std::thread::Builder::new()
        .name("recorder".into())
        .spawn(move || {
            let (stx, otx) = (me.clone(), me.clone());
            let worker = sysaudio::worker(
                Box::new(move |n| {
                    let (tx, etx) = (stx.clone(), stx.clone());
                    let sink = move |x: &[f32], rate: u32, lag: f64| drop(tx.send(Msg::Sys(n, x.to_vec(), rate, span_of(x.len(), rate, lag))));
                    (Box::new(sink), Box::new(move |e| drop(etx.send(Msg::SysError(n, e)))))
                }),
                Box::new(move |n, r| drop(otx.send(Msg::SysOpened(n, r)))),
            );
            let now = Instant::now();
            Rec { app: Some(app), shared, tx: me, mic, stream: None, session: None, preview: false, lvl: (0.0, 0), voiced: 0, mic_gen: 0, mic_silent: false, mic_down: false, fill_until: 0.0, gap_frac: 0.0, sys_boost: None, sys: worker, sys_n: 0, sys_state: SysState::Off, sys_dev: String::new(), sys_at: None, sys_msg_at: now, sys_retries: 0, sys_lvl: (0.0, 0) }.run(rx)
        })
        .expect("spawn recorder thread");
    tx
}

struct Session {
    // 录制期间阻止系统睡眠。放在录音线程里创建/释放：Windows 的 SetThreadExecutionState 按线程生效
    _awake: Option<keepawake::KeepAwake>,
    dir: PathBuf,
    seq: u32,
    enc: Encoder,
    mp3: Vec<u8>,
    samples: usize,
    clean: Cleaner,
    probe: Probe,
    /// 还在缓冲里、没写进分段的音频的每秒电平（随分段一起落盘，写盘失败时和音频一起留着重试）
    lv: Vec<u8>,
    /// 当前这一秒的峰值和样本数
    peak: (f32, usize),
    /// 网课：混进电脑声音
    sys: bool,
    mix: SysMix,
    /// 电脑声音的平方和、样本数（随 finish 报平均音量，-120 dB = 一直没声音）
    sys_sq: (f64, u64),
    /// 编码器收到过样本（跨切段保留）：一个样本都没录的会话停录时不刷，免得刷出一段空 MP3 被当成录音上传
    fed: bool,
    /// 本机分人的段缓冲：和 mp3 同生同灭，add_segment 成功才交出去
    diar: Option<crate::diar::Feed>,
}

struct Rec {
    /// 发电平给界面；单元测试里没有
    app: Option<AppHandle>,
    shared: Arc<Shared>,
    tx: Sender<Msg>,
    mic: String,
    stream: Option<cpal::Stream>,
    session: Option<Session>,
    preview: bool,
    lvl: (f64, usize),
    voiced: u32,
    /// 第几个麦克风流：换麦克风、流报错重开后，旧流晚到的块不认（免得提前当成「麦克风回来了」）
    mic_gen: u64,
    /// 上一块麦克风是否写的静音：变了就丢掉不满 10 ms 的尾巴，暂停时的声音不跨过边界
    mic_silent: bool,
    /// 麦克风断了（流报错、换麦克风、打不开），到新流送来第一块之前：由电脑声音推着时间轴写盘，学生的话不丢、录音不变短。
    /// 只认明确的断开，不按「多久没来」猜：大块送数据的设备、消息成批到都不会误判
    mic_down: bool,
    /// 断麦期间替写进去的电脑声音采集到了哪个时刻（ms，= 最后写出的那个样本的采集时间；电脑声音中间停送也不会多算）：
    /// 麦克风回来后，采集时间在这之前的部分都已经由电脑声音写过，逐块去掉，直到麦克风追上这个时刻（一次送大块、分成很多小块送都一样）
    fill_until: f64,
    /// 断麦又在暂停时补静音，16 kHz 样本数的小数部分
    gap_frac: f64,
    /// 老师点了「去设置」：这之前重试都按 15 秒一次（改授权快慢不一，头两分钟勤着点）
    sys_boost: Option<Instant>,
    /// 开关电脑声音的线程（打开可能卡在授权弹窗上）
    sys: std::sync::mpsc::Sender<sysaudio::Cmd>,
    /// 第几次打开电脑声音：旧的回执、数据、错误（上一节课、上一次打开的）一律不认
    sys_n: u64,
    sys_state: SysState,
    /// 打开电脑声音时的默认输出设备和采样率（变了就重开）
    sys_dev: String,
    /// 上次打开 / 尝试打开电脑声音的时间
    sys_at: Option<Instant>,
    /// 最近一次收到电脑声音（macOS 的 tap 安静时也一直回调，5 秒没有 = 断了）
    sys_msg_at: Instant,
    /// 打开了但一直没声音时已经重开了几次（间隔 1、2、4、5 分钟……，刚授权、会议刚开能接上）
    sys_retries: u32,
    sys_lvl: (f64, usize),
}

#[derive(PartialEq, Clone, Copy)]
enum SysState {
    Off,
    Opening,
    Open,
}

impl Rec {
    fn run(mut self, rx: Receiver<Msg>) {
        let mut tick = Instant::now();
        loop {
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(Msg::Start { dir, seq, sys, diar, reply }) => {
                    let awake = keepawake::Builder::default().idle(true).reason("正在录制课堂").app_name("菁仕课堂").app_reverse_domain("asia.jsjy.classroom").create();
                    // 网课不跑分人（断麦替写不经过主处理链，响度对不上样本）
                    let diar = diar.filter(|_| !sys);
                    let mut clean = Cleaner::with(true, sys);
                    if diar.is_some() {
                        clean.loud = Some(Vec::new());
                    }
                    let r = new_encoder().map(|enc| Session { _awake: awake.ok(), dir, seq, enc, mp3: Vec::new(), samples: 0, clean, probe: Probe::default(), lv: Vec::new(), peak: (0.0, 0), sys, mix: SysMix::default(), sys_sq: (0.0, 0), fed: false, diar });
                    let r = r.and_then(|s| {
                        self.session = Some(s);
                        self.sync_stream()
                    });
                    if r.is_err() {
                        self.session = None;
                    }
                    let _ = reply.send(r);
                    (self.mic_silent, self.mic_down, self.fill_until, self.gap_frac) = (false, self.stream.is_none(), 0.0, 0.0);
                    self.sys_boost = None;
                    self.shared.sys_err.lock().unwrap().clear();
                    self.sys_at = None; // 上一节的打开失败不拖累这节开场
                    self.sys_reset();
                    self.sync_sys();
                }
                Ok(Msg::Stop { reply }) => {
                    self.flush_sys();
                    let mut saved = true;
                    if let Some(mut s) = self.session.take() {
                        s.flush_level();
                        // 最后一段：编码器里还没成帧的样本也补零刷出来（中间切段用 NoGap，留着接下一段；最后不刷就丢几十毫秒尾音）。
                        // 恰好整 30 秒切段后停录时，刷出来的是一小段只有编码器尾帧、没有电平的段，outline 认得它，不会因此丢整节的波形
                        let mut flushed = true;
                        if s.fed {
                            s.mp3.reserve(7200);
                            flushed = s.enc.flush_to_vec::<FlushGap>(&mut s.mp3).is_ok();
                        }
                        // 最后一段写盘失败（磁盘一时忙、满）：缓冲还在，隔一会儿再试两次，免得丢掉最后半分钟
                        saved = self.cut(&mut s);
                        for _ in 0..2 {
                            if saved {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(300));
                            saved = self.cut(&mut s);
                        }
                        saved &= flushed; // 最后刷编码器失败也算尾段没写全，回执如实报
                        // 本机分人：已落盘的段都交过了（尾段没写成就以最后成功落盘的段收尾），通知 worker 收尾
                        if let Some(d) = s.diar.take() {
                            d.end();
                        }
                    }
                    let _ = self.sync_stream();
                    self.sync_sys();
                    let _ = reply.send(saved);
                }
                Ok(Msg::Mic(name)) => {
                    self.mic = name;
                    self.stream = None;
                    self.mic_down = true;
                    let _ = self.sync_stream();
                }
                Ok(Msg::Preview(on)) => {
                    self.preview = on;
                    let _ = self.sync_stream();
                }
                Ok(Msg::Audio(g, buf, rate, ch, span)) if g == self.mic_gen => self.on_audio(&buf, rate, ch, span),
                Ok(Msg::Audio(..)) => {}
                Ok(Msg::StreamError(g, _)) if g != self.mic_gen => {}
                Ok(Msg::StreamError(_, e)) => {
                    // 设备断开等：丢掉旧流，按名字重开，找不到就落到系统默认麦克风，录音会话不中断。
                    eprintln!("[recorder] stream error: {e}");
                    self.stream = None;
                    self.mic_down = true;
                    std::thread::sleep(Duration::from_millis(300));
                    let _ = self.sync_stream();
                }
                Ok(Msg::Sys(n, buf, rate, span)) if n == self.sys_n => self.on_sys(&buf, rate, span),
                Ok(Msg::Sys(..)) => {}
                Ok(Msg::SysError(n, e)) => self.on_sys_error(n, &e),
                Ok(Msg::SysOpened(n, r)) => self.on_sys_opened(n, r),
                Ok(Msg::SysRetry) => {
                    // 老师去系统设置里改授权：接下来 2 分钟每 15 秒试一次（第一次也在 15 秒后，给老师改完的时间）
                    self.sys_retries = 0;
                    self.sys_boost = Some(Instant::now() + Duration::from_secs(120));
                    if self.sys_state != SysState::Opening {
                        self.sys_at = Some(Instant::now());
                    }
                }
                Ok(Msg::SysProbe) => {
                    if self.session.is_none() && self.sys_state == SysState::Off {
                        let _ = self.sys.send(sysaudio::Cmd::Probe);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            // 每 2 秒：没有可用麦克风时重试；网课的电脑声音按需重开。
            // 不能只放在超时分支里：网课时电脑声音的消息一直在来，麦克风断了也要能重试
            if tick.elapsed() >= Duration::from_secs(2) {
                tick = Instant::now();
                if self.stream.is_none() {
                    let _ = self.sync_stream();
                }
                self.sync_sys();
            }
        }
    }

    /// 网课录电脑声音（打开、关掉都交给 worker 线程，这里只发命令）：没开就开，失败 30 秒后再试；
    /// 默认输出设备或采样率变了就重开并重新判断有没有声音；macOS 上 5 秒没收到回调（tap 断了）重开，最多 30 秒一次（录到过声音的第一次断时重新观察，之后不再推后提醒）；
    /// 开着一直没听到声音（刚在系统设置里给了授权、会议刚开）按 1、2、4 分钟……最长 5 分钟的间隔重开。失败只记原因，不影响录麦克风。
    fn sync_sys(&mut self) {
        if !self.session.as_ref().is_some_and(|s| s.sys) {
            if self.sys_state != SysState::Off {
                let _ = self.sys.send(sysaudio::Cmd::Close);
                self.sys_state = SysState::Off;
            }
            return;
        }
        let since = self.sys_at.map(|t| t.elapsed());
        let boost = self.sys_boost.is_some_and(|t| Instant::now() < t);
        let long = |d: Duration| since.is_none_or(|s| s >= if boost { Duration::from_secs(15) } else { d });
        match self.sys_state {
            SysState::Opening => return,
            SysState::Off if !long(Duration::from_secs(30)) => return,
            SysState::Off => {}
            SysState::Open => {
                let moved = sysaudio::default_output() != self.sys_dev;
                let dead = cfg!(target_os = "macos") && self.sys_msg_at.elapsed() >= Duration::from_secs(5) && long(Duration::from_secs(30));
                let heard = self.shared.sys_heard_at.load(Ordering::Relaxed) != 0;
                let quiet = !heard && long(Duration::from_secs((60u64 << self.sys_retries.min(3)).min(300)));
                match (moved, dead, quiet) {
                    (true, ..) => self.sys_reset(),
                    // tap 断了：录到过声音的，第一次断时重新开始观察（之后一直断 / 一直没声音照样会提醒）；
                    // 还没录到过的，提醒照原来的起点算，不往后推
                    (_, true, _) if heard => self.sys_reset(),
                    (_, true, _) => {}
                    (_, _, true) => self.sys_retries += 1,
                    _ => return,
                }
            }
        }
        self.sys_at = Some(Instant::now());
        self.sys_state = SysState::Opening;
        self.sys_n += 1;
        let _ = self.sys.send(sysaudio::Cmd::Open(self.sys_n));
    }

    fn on_sys_opened(&mut self, n: u64, r: Result<String, String>) {
        if self.sys_state != SysState::Opening || n != self.sys_n {
            return; // 已经不要了（课结束了、又重开了），worker 按后来的命令关掉或换掉
        }
        match r {
            Ok(dev) => {
                (self.sys_state, self.sys_dev, self.sys_msg_at) = (SysState::Open, dev, Instant::now());
                self.shared.sys_err.lock().unwrap().clear();
            }
            Err(e) => {
                eprintln!("[recorder] sys open: {e}");
                self.sys_state = SysState::Off;
                *self.shared.sys_err.lock().unwrap() = e;
            }
        }
    }

    /// 电脑声音的流报错（Windows 设备失效等）：下一个 2 秒重开。录到过声音的重新开始观察；
    /// 还没录到过的提醒照原来的起点算，「打开成功 → 报错 → 重开」反复也不会把提醒一直往后推。
    /// 打开回执还没到就先报错（WASAPI 的 play 只是把启动交给音频线程）也算这次打开失败，迟到的成功回执不再认
    fn on_sys_error(&mut self, n: u64, e: &str) {
        eprintln!("[recorder] sys stream error: {e}");
        if n == self.sys_n && self.sys_state != SysState::Off {
            let _ = self.sys.send(sysaudio::Cmd::Close); // 下课了也不留着坏掉的流
            (self.sys_state, self.sys_at) = (SysState::Off, None);
            if self.shared.sys_heard_at.load(Ordering::Relaxed) != 0 {
                self.sys_reset();
            }
        }
    }

    /// 停录前把还在队列里的电脑声音写完（学生最后一个字可能还在里面）。队列里只有没碰到暂停的声音（碰到的不排队）
    fn flush_sys(&mut self) {
        let Some(s) = self.session.as_mut().filter(|s| s.sys) else { return };
        let rest = s.mix.take_all();
        self.write(rest, false);
    }

    /// 重新判断「有没有电脑声音」：开录、换设备、电脑声音断了的时候
    fn sys_reset(&mut self) {
        self.sys_lvl = (0.0, 0);
        self.shared.sys_heard_at.store(0, Ordering::Relaxed);
        self.shared.sys_last_at.store(0, Ordering::Relaxed);
        self.shared.sys_reset_at.store(crate::engine::now_ms(), Ordering::Relaxed);
        self.sys_retries = 0;
    }

    /// 电脑声音：喂给回声消除当参考、排进混音队列。采集时在暂停的不排队（继续录后不能冒出暂停时的声音）。
    /// 电脑里的声音不算「还在上课」（voice_at 只看麦克风）：按声音停只在下课后起作用，下课后电脑里放视频、开下一个会不能拖着不停。
    /// 麦克风断了（mic_down）就用电脑声音推着时间轴写盘：在录写混音，暂停写等长静音。
    fn on_sys(&mut self, x: &[f32], rate: u32, span: Span) {
        let silent = self.shared.paused_during(span);
        let Some(s) = self.session.as_mut().filter(|s| s.sys) else { return };
        self.sys_msg_at = Instant::now();
        let sq: f64 = x.iter().map(|&v| (v * v) as f64).sum();
        s.clean.render(x, rate);
        if silent {
            s.mix.clear();
        } else {
            s.sys_sq = (s.sys_sq.0 + sq, s.sys_sq.1 + x.len() as u64);
            s.mix.push(x, rate);
        }
        // 「听到过」只算没暂停时的声音：暂停时清掉没凑满的电平窗口，免得暂停时的声音混进恢复后的判断
        self.sys_lvl = if silent { (0.0, 0) } else { (self.sys_lvl.0 + sq, self.sys_lvl.1 + x.len()) };
        if self.sys_lvl.1 >= (rate / 8) as usize {
            let rms = (self.sys_lvl.0 / self.sys_lvl.1 as f64).sqrt() as f32;
            self.sys_lvl = (0.0, 0);
            if rms >= HEARD_RMS {
                let now = crate::engine::now_ms();
                self.shared.sys_last_at.store(now, Ordering::Relaxed);
                let _ = self.shared.sys_heard_at.compare_exchange(0, now, Ordering::Relaxed, Ordering::Relaxed);
            }
        }
        if !self.mic_down {
            return;
        }
        let out = if silent {
            self.gap_frac += x.len() as f64 * OUT_RATE as f64 / rate as f64;
            let n = self.gap_frac as usize;
            self.gap_frac -= n as f64;
            vec![0.0; n]
        } else {
            let mut out = vec![0.0; s.mix.backlog()];
            s.mix.mix_into(&mut out);
            out
        };
        // 写出的最后一个电脑声音样本的采集时刻：这块结尾减去还留在队列里的（暂停时队列是空的）。这次一个样本都没写出就不登记
        if !out.is_empty() {
            self.fill_until = self.fill_until.max(span.1 as f64 - s.mix.queued() as f64 * 1000.0 / OUT_RATE as f64);
        }
        self.write(out, silent);
    }

    fn sync_stream(&mut self) -> Result<(), String> {
        let want = self.session.is_some() || self.preview;
        if !want {
            self.stream = None;
            return Ok(());
        }
        if self.stream.is_some() {
            return Ok(());
        }
        self.mic_gen += 1;
        let (stream, name) = open_stream(&self.mic, self.tx.clone(), self.mic_gen)?;
        self.stream = Some(stream);
        *self.shared.mic.lock().unwrap() = name;
        Ok(())
    }

    fn on_audio(&mut self, raw: &[f32], rate: u32, ch: usize, span: Span) {
        let buf: Vec<f32> = raw.chunks(ch).map(|f| f.iter().sum::<f32>() / ch as f32).collect();
        // 电平：约 8 Hz 发一次 level，同时记录「听到声音」。看的是处理前的原始音量，自动结束、空录音判断不受增益影响。
        for &x in &buf {
            self.lvl.0 += (x * x) as f64;
        }
        self.lvl.1 += buf.len();
        if self.lvl.1 >= (rate / 8) as usize {
            let rms = (self.lvl.0 / self.lvl.1 as f64).sqrt() as f32;
            self.lvl = (0.0, 0);
            if rms >= HEARD_RMS {
                self.shared.heard.store(true, Ordering::Relaxed);
            }
            self.voiced = if rms >= VOICE_RMS { self.voiced.saturating_add(1) } else { 0 };
            if self.voiced >= 2 {
                self.shared.voice_at.store(crate::engine::now_ms(), Ordering::Relaxed);
            }
            if let Some(app) = &self.app {
                let _ = app.emit("level", level_of(rms));
            }
        }
        // 断麦后麦克风回来了：采集时间落在已替写那段里的部分不再写第二遍，逐块去掉直到追上。
        // 在原始样本上裁（进处理链之前），裁多少就少出多少，不受处理链 10 ms 分帧的影响
        // 整块都在已替写之前就整块不要（采集区间按整毫秒记，按毫秒算会每包漏几个样本）；只有跨过的那一块按时长裁
        let skip = if span.1 as f64 <= self.fill_until {
            buf.len()
        } else {
            (((self.fill_until - span.0 as f64).max(0.0) / 1000.0 * rate as f64).round() as usize).min(buf.len())
        };
        if span.1 as f64 >= self.fill_until {
            self.fill_until = 0.0;
        }
        let back = self.mic_down;
        (self.mic_down, self.gap_frac) = (false, 0.0);
        let block = buf.len() as f64 / rate as f64;
        // 采集时碰到暂停的块整块写静音（按采集时间判断：排队到继续录之后才到、一次交付好几个包，都按它们自己的采集时间）
        let silent = self.shared.paused_during(span);
        let Some(s) = self.session.as_mut() else { return };
        s.probe.add(raw, rate, ch);
        if silent != self.mic_silent || back {
            // 暂停 / 继续的边界、断麦后接回的第一块：上一块没处理完的尾巴（不到 10 ms）不跨过去，时间轴才对得上
            s.clean.drop_pending();
            self.mic_silent = silent;
        }
        // 暂停时给处理链喂静音（降噪、回声消除、自动增益都有跨帧记忆，暂停时的声音不能带进继续录之后）；电平和「好像开始讲课了」看的是上面的原声
        let quiet;
        let input = if silent { quiet = vec![0.0; buf.len() - skip]; &quiet[..] } else { &buf[skip..] };
        let mut out = Vec::with_capacity(input.len() * OUT_RATE as usize / rate as usize + 160);
        s.clean.process(input, rate, &mut out);
        if s.sys {
            // 电脑声音比麦克风多攒了（两边时钟慢慢差开），每次多取 1 个样本慢慢追平，听不出来
            s.mix.high = MIX_PRIME + 2 * (block * OUT_RATE as f64) as usize + 160;
            s.mix.mix_into(&mut out);
        }
        self.write(out, silent);
    }

    /// 处理好的 16 kHz 样本写进 MP3（采集时在暂停就写静音），满 30 秒切一段
    fn write(&mut self, mut out: Vec<f32>, paused: bool) {
        let Some(s) = self.session.as_mut() else { return };
        if paused {
            out.fill(0.0);
        }
        if let (Some(d), Some(loud)) = (s.diar.as_mut(), s.clean.loud.as_mut()) {
            d.push(&out, loud, paused);
        }
        s.measure(&out);
        s.fed |= !out.is_empty();
        s.mp3.reserve(out.len() * 5 / 4 + 7200);
        if let Err(e) = s.enc.encode_to_vec(MonoPcm(&out[..]), &mut s.mp3) {
            eprintln!("[recorder] encode: {e:?}");
        }
        s.samples += out.len();
        if s.samples >= SEGMENT_SAMPLES {
            let mut s = self.session.take().unwrap();
            self.cut(&mut s);
            self.session = Some(s);
        }
    }

    /// 把当前缓冲刷成一个 MP3 段：先写文件（tmp + rename），再记进 lesson.json。返回缓冲里的录音是否都已落盘。
    fn cut(&mut self, s: &mut Session) -> bool {
        s.mp3.reserve(7200);
        let _ = s.enc.flush_to_vec::<FlushNoGap>(&mut s.mp3);
        if s.mp3.is_empty() {
            return true;
        }
        let bytes = std::mem::take(&mut s.mp3);
        s.samples = 0;
        let mut mic = s.probe.stats(&self.shared.mic.lock().unwrap());
        if let (true, Some(m)) = (s.sys, mic.as_mut()) {
            m.sys_db = Some(if s.sys_sq.1 == 0 { -120.0 } else { (10.0 * (s.sys_sq.0 / s.sys_sq.1 as f64).log10()).max(-120.0) as f32 });
            m.sys_err = self.shared.sys_err.lock().unwrap().clone();
        }
        match add_segment(&s.dir, s.seq, &bytes, mic, &s.lv) {
            Ok(()) => {
                if let Some(d) = s.diar.as_mut() {
                    d.saved(s.seq, bytes.len());
                }
                s.seq += 1;
                s.lv.clear();
                self.shared.kick_upload.notify_one();
                true
            }
            // 写盘失败（磁盘满等）就把数据留在缓冲里，30 秒后下一次切段时一起再试。
            Err(e) => {
                eprintln!("[recorder] save segment {}: {e}", s.seq);
                s.mp3 = bytes;
                if let Some(d) = s.diar.as_mut() {
                    d.unsaved();
                }
                false
            }
        }
    }
}

impl Session {
    /// 按实际写进 MP3 的样本（处理后、暂停时是静音）每秒记一个峰值，和录音时间轴严格对齐
    fn measure(&mut self, out: &[f32]) {
        for &x in out {
            self.peak.0 = self.peak.0.max(x.abs());
            self.peak.1 += 1;
            if self.peak.1 >= OUT_RATE as usize {
                self.flush_level();
            }
        }
    }

    /// 停录时最后不满一秒的也记上
    fn flush_level(&mut self) {
        if self.peak.1 > 0 {
            self.lv.push(peak_level(self.peak.0));
            self.peak = (0.0, 0);
        }
    }
}

pub fn new_encoder() -> Result<Encoder, String> {
    let mut b = Builder::new().ok_or("无法初始化 MP3 编码器")?;
    b.set_num_channels(1).map_err(|e| format!("{e:?}"))?;
    b.set_sample_rate(OUT_RATE).map_err(|e| format!("{e:?}"))?;
    b.set_brate(Bitrate::Kbps32).map_err(|e| format!("{e:?}"))?;
    b.set_quality(Quality::Good).map_err(|e| format!("{e:?}"))?;
    b.set_to_write_vbr_tag(false).map_err(|e| format!("{e:?}"))?; // 分段直接拼接，不要开头的 Xing/Info 占位帧
    b.build().map_err(|e| format!("{e:?}"))
}

/// 峰值 → 0–100：-60 dBFS 及以下为 0，0 dBFS 为 100
pub fn peak_level(peak: f32) -> u8 {
    if peak <= 0.0 {
        return 0;
    }
    ((20.0 * peak.log10() + 60.0) / 60.0 * 100.0).clamp(0.0, 100.0).round() as u8
}

fn level_of(rms: f32) -> f32 {
    if rms <= 0.0 {
        return 0.0;
    }
    ((20.0 * rms.log10() + 60.0) / 50.0).clamp(0.0, 1.0) // -60 dBFS → 0，-10 dBFS → 1
}

fn open_stream(mic: &str, tx: Sender<Msg>, gen: u64) -> Result<(cpal::Stream, String), String> {
    let host = cpal::default_host();
    let found = if mic.is_empty() {
        None
    } else {
        host.input_devices().ok().and_then(|mut it| it.find(|d| d.name().is_ok_and(|n| n == mic)))
    };
    let dev = found.or_else(|| host.default_input_device()).ok_or("没有找到可用的麦克风")?;
    let name = dev.name().unwrap_or_default();
    let cfg = dev.default_input_config().map_err(|e| format!("麦克风不可用：{e}"))?;
    let (rate, ch, fmt) = (cfg.sample_rate(), cfg.channels() as usize, cfg.sample_format());
    let cfg: cpal::StreamConfig = cfg.into();
    let stream = match fmt {
        SampleFormat::F32 => build::<f32>(&dev, &cfg, ch, rate, tx, gen),
        SampleFormat::I16 => build::<i16>(&dev, &cfg, ch, rate, tx, gen),
        SampleFormat::U16 => build::<u16>(&dev, &cfg, ch, rate, tx, gen),
        SampleFormat::I32 => build::<i32>(&dev, &cfg, ch, rate, tx, gen),
        f => return Err(format!("不支持的采样格式 {f:?}")),
    }?;
    stream.play().map_err(|e| format!("麦克风启动失败：{e}"))?;
    Ok((stream, name))
}

fn build<T: SizedSample + Send + 'static>(
    dev: &cpal::Device,
    cfg: &cpal::StreamConfig,
    ch: usize,
    rate: u32,
    tx: Sender<Msg>,
    gen: u64,
) -> Result<cpal::Stream, String>
where
    f32: FromSample<T>,
{
    let etx = tx.clone();
    dev.build_input_stream(
        cfg,
        move |data: &[T], info: &cpal::InputCallbackInfo| {
            let span = span_of(data.len() / ch.max(1), rate, sysaudio::lag_of(info));
            let _ = tx.send(Msg::Audio(gen, data.iter().map(|&s| s.to_sample::<f32>()).collect(), rate, ch, span));
        },
        move |e| {
            let _ = etx.send(Msg::StreamError(gen, e.to_string()));
        },
        None,
    )
    .map_err(|e| format!("无法打开麦克风：{e}"))
}

/// WebRTC 声音处理（Chrome 同款，sonora 是它的纯 Rust 移植）：高通去低频轰鸣、低档降噪只去风扇空调这类持续底噪、
/// 自动增益 AGC2（RNN 判断有人说话时才调，默认最多 +50 dB、底噪不超过 -50 dBFS，自带限幅），同时降到 16 kHz。
/// 每节课新建一个，增益从头适应。
pub struct Cleaner {
    apm: AudioProcessing,
    cap: Frames,
    /// 网课回声消除的参考：电脑正在放的声音
    render: Frames,
    rout: Vec<f32>,
    /// 本机分人的响度：Some 时每个 APM 输入帧（10 ms，处理前原声）记一个线性均方能量，与 10 ms 输出帧一一对应；None = 不算
    pub loud: Option<Vec<f32>>,
}

/// 把任意大小的块攒成 APM 要的 10 ms 一帧。
/// 采样率不是 100 的整数倍（如 22050）时，10 ms 凑不成整数个采样，先线性降到 16 kHz 再处理
#[derive(Default)]
struct Frames {
    rate: u32,
    pre: Option<Resampler>,
    pend: Vec<f32>,
}

impl Frames {
    /// 追加样本，返回攒出来的帧的格式和每帧样本数
    fn push(&mut self, input: &[f32], rate: u32) -> (StreamConfig, usize) {
        if rate != self.rate {
            *self = Frames { rate, pre: (rate % 100 != 0).then(|| Resampler::new(rate, OUT_RATE)), pend: Vec::new() };
        }
        match &mut self.pre {
            Some(r) => r.process(input, &mut self.pend),
            None => self.pend.extend_from_slice(input),
        }
        let cfg = StreamConfig::new(if self.pre.is_some() { OUT_RATE } else { rate }, 1);
        (cfg, cfg.num_frames())
    }
}

impl Cleaner {
    /// mic = false：电脑声音（会议软件已经降过噪）只做自动增益和降采样（APM 自带的重采样有抗混叠，比线性插值干净）。
    /// aec = true：网课的麦克风开回声消除（WebRTC AEC3），参考信号由 render() 喂电脑正在放的声音：
    /// 外放时学生的声音会被麦克风再录一遍，和电脑声音那路叠成回声。走正式链路的合成测试（aec_experiment）：外放学生单说时回声比电脑那路学生声低约 31 dB，
    /// 老师单说不受影响；两人同时说是弱项：外放时老师被压约 6 dB、只比残留高约 1 dB，戴耳机时只被压约 1 dB（数字见 README）
    pub fn with(mic: bool, aec: bool) -> Self {
        let config = Config {
            high_pass_filter: mic.then(HighPassFilter::default),
            echo_canceller: aec.then(EchoCanceller::default),
            noise_suppression: mic.then(|| NoiseSuppression { level: NoiseSuppressionLevel::Low, ..Default::default() }),
            gain_controller2: Some(GainController2 { adaptive_digital: Some(Default::default()), ..Default::default() }),
            ..Default::default()
        };
        let apm = AudioProcessing::builder().config(config).capture_config(StreamConfig::new(OUT_RATE, 1)).render_config(StreamConfig::new(OUT_RATE, 1)).build();
        Self { apm, cap: Frames::default(), render: Frames::default(), rout: Vec::new(), loud: None }
    }

    /// 单声道 `rate` Hz 进，处理好的 16 kHz 出（追加到 out）；不满 10 ms 的尾巴留到下一次。
    pub fn process(&mut self, input: &[f32], rate: u32, out: &mut Vec<f32>) {
        let (in_cfg, n) = self.cap.push(input, rate);
        let out_cfg = StreamConfig::new(OUT_RATE, 1);
        let m = out_cfg.num_frames();
        let mut done = 0;
        while self.cap.pend.len() - done >= n {
            if let Some(l) = self.loud.as_mut() {
                l.push(self.cap.pend[done..done + n].iter().map(|x| x * x).sum::<f32>() / n as f32);
            }
            let at = out.len();
            out.resize(at + m, 0.0);
            if let Err(e) = self.apm.process_capture_f32_with_config(&[&self.cap.pend[done..done + n]], &in_cfg, &out_cfg, &mut [&mut out[at..]]) {
                eprintln!("[recorder] apm: {e}");
            }
            done += n;
        }
        self.cap.pend.drain(..done);
    }

    /// 丢掉不满 10 ms、还没处理的麦克风尾巴
    pub fn drop_pending(&mut self) {
        self.cap.pend.clear();
    }

    /// 回声消除的参考信号：电脑声音一到就喂（比麦克风录到的回声早），AEC3 自己估延迟
    pub fn render(&mut self, input: &[f32], rate: u32) {
        let (cfg, n) = self.render.push(input, rate);
        self.rout.resize(n, 0.0);
        let mut done = 0;
        while self.render.pend.len() - done >= n {
            if let Err(e) = self.apm.process_render_f32_with_config(&[&self.render.pend[done..done + n]], &cfg, &cfg, &mut [&mut self.rout[..]]) {
                eprintln!("[recorder] apm render: {e}");
            }
            done += n;
        }
        self.render.pend.drain(..done);
    }
}

/// 网课的电脑声音排队等麦克风来取：麦克风是时钟，电脑声音处理成 16 kHz 跟着它走，两路相加（软限幅）。
/// 不够就补静音（Windows 电脑没出声时根本不给数据）；电脑声音多攒了（两边时钟慢慢差开）每次多取 1 个样本追平，
/// 攒过 0.2 秒才扔超出的部分（再多扔 1 ms）。麦克风断开的空档由 on_sys 用电脑声音推着写，停录时 take_all 把剩下的写完。
pub struct SysMix {
    clean: Cleaner,
    q: VecDeque<f32>,
    tmp: Vec<f32>,
    primed: bool,
    /// 超过它就每次多取 1 个样本追平（样本）
    pub high: usize,
}

/// 先攒 40 ms 再开始取，吸收两边回调节奏不齐，免得每块都缺一点、补一点静音
const MIX_PRIME: usize = OUT_RATE as usize / 25;
const MIX_MAX: usize = OUT_RATE as usize / 5;

/// 两路各自自动增益后相加，同时大声说话可能超过 1：0.8 以下原样，以上平滑压到 1 以内，不硬削波
fn soft_limit(v: f32) -> f32 {
    let a = v.abs();
    if a <= 0.8 {
        v
    } else {
        v.signum() * (0.8 + 0.2 * ((a - 0.8) / 0.2).tanh())
    }
}

impl Default for SysMix {
    fn default() -> Self {
        Self { clean: Cleaner::with(false, false), q: VecDeque::new(), tmp: Vec::new(), primed: false, high: usize::MAX }
    }
}

impl SysMix {
    pub fn push(&mut self, x: &[f32], rate: u32) {
        self.tmp.clear();
        self.clean.process(x, rate, &mut self.tmp);
        self.q.extend(&self.tmp);
        if self.q.len() > MIX_MAX {
            let drop = self.q.len() - MIX_MAX + OUT_RATE as usize / 1000;
            self.q.drain(..drop);
        }
    }

    /// 暂停时清空：继续录后不能冒出暂停时的声音
    pub fn clear(&mut self) {
        self.q.clear();
        self.primed = false;
    }

    /// 停录时剩下的全部取出（混在静音上）
    pub fn take_all(&mut self) -> Vec<f32> {
        self.primed = false;
        self.q.drain(..).map(soft_limit).collect()
    }

    pub fn queued(&self) -> usize {
        self.q.len()
    }

    /// 麦克风断了时能直接写盘的量（留 40 ms 垫底）
    pub fn backlog(&self) -> usize {
        self.q.len().saturating_sub(MIX_PRIME)
    }

    pub fn mix_into(&mut self, out: &mut [f32]) {
        if !self.primed {
            if self.q.len() < MIX_PRIME {
                return;
            }
            self.primed = true;
        }
        if self.q.len() > self.high {
            self.q.pop_front();
        }
        for o in out.iter_mut() {
            let Some(v) = self.q.pop_front() else {
                self.primed = false;
                return;
            };
            *o = soft_limit(*o + v);
        }
    }
}

/// 每个声道的原始音量和前两路的相关性，随 finish 报给云端：
/// Windows 阵列麦有一路是空的（某路 dB 很低）或两路反相（corr≈-1）时，取平均会让声音变小甚至抵消。
#[derive(Default)]
struct Probe {
    rate: u32,
    sq: Vec<f64>,
    cross: f64,
    frames: u64,
}

impl Probe {
    fn add(&mut self, raw: &[f32], rate: u32, ch: usize) {
        if self.sq.len() != ch || self.rate != rate {
            *self = Probe { rate, sq: vec![0.0; ch], ..Default::default() };
        }
        for f in raw.chunks_exact(ch) {
            self.sq.iter_mut().zip(f).for_each(|(s, &x)| *s += (x * x) as f64);
            if ch > 1 {
                self.cross += (f[0] * f[1]) as f64;
            }
        }
        self.frames += (raw.len() / ch) as u64;
    }

    fn stats(&self, name: &str) -> Option<MicStats> {
        if self.frames == 0 {
            return None;
        }
        let db = |s: f64| (10.0 * (s / self.frames as f64).log10()).max(-120.0) as f32;
        let corr = (self.sq.len() > 1 && self.sq[0] > 0.0 && self.sq[1] > 0.0).then(|| (self.cross / (self.sq[0] * self.sq[1]).sqrt()) as f32);
        Some(MicStats {
            name: name.into(),
            os: std::env::consts::OS.into(),
            rate: self.rate,
            ch_db: self.sq.iter().map(|&s| db(s)).collect(),
            corr,
            sys_db: None,
            sys_err: String::new(),
        })
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MicStats {
    pub name: String,
    pub os: String,
    pub rate: u32,
    /// 每个声道整节课的平均音量（dBFS，处理前）
    pub ch_db: Vec<f32>,
    /// 第 1、2 路的相关系数：≈1 两路一样，≈0 一路空/各录各的，≈-1 反相
    pub corr: Option<f32>,
    /// 网课：电脑声音整节课的平均音量（dBFS），-120 = 一直没声音（没授权 / 会议不在这台电脑上）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sys_db: Option<f32>,
    /// 网课：电脑声音打不开的原因
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sys_err: String,
}

/// 线性插值重采样，跨块保持相位。
pub struct Resampler {
    step: f64,
    pos: f64,
    prev: f32,
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        Self { step: from as f64 / to as f64, pos: 0.0, prev: 0.0 }
    }
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        // 虚拟缓冲 = [prev, input...]，下标 i 与 i+1 之间插值
        let n = input.len() as f64;
        while self.pos < n {
            let i = self.pos as usize;
            let f = (self.pos - i as f64) as f32;
            let a = if i == 0 { self.prev } else { input[i - 1] };
            out.push(a + (input[i] - a) * f);
            self.pos += self.step;
        }
        self.pos -= n;
        if let Some(&l) = input.last() {
            self.prev = l;
        }
    }
}

// ---------- lesson.json ----------

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LessonFile {
    pub lesson: Lesson,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub stop_at: i64,
    pub segments: Vec<Segment>,
    pub finished: bool,
    pub finished_at: Option<i64>,
    /// 云端永久拒收（NOT_YOUR_LESSON / LESSON_NOT_FOUND）：不再重试，文件保留 7 天备查
    pub failed: Option<String>,
    /// 随时录制结束时老师填的主题和类型；填好（或 10 分钟后按默认）才提交 finish
    pub meta: Option<AdhocMeta>,
    /// 老师点了暂停的时段（ms），finish 时报给云端，档案里标成「暂停」
    pub pauses: Vec<(i64, i64)>,
    /// 正在暂停（开始时间）：崩溃重启后续录时接着暂停，不能悄悄录上真声音
    pub paused_at: Option<i64>,
    /// 0.1.12 起：停止后整节课拼成一个 MP3 直传成功、还没 finish；云端说没收全就清掉重传
    pub audio: Option<Audio>,
    /// 0.1.13 的保险上传时间；0.1.14 起改成分块上传，不再用，只为读旧文件保留
    pub early_at: Option<i64>,
    /// 上传连着失败了几次、最后一次的原因（下次要签名时报给云端，方便查）
    pub upload_fails: u32,
    pub upload_error: String,
    /// 0.1.14 起上课时每 5 分钟传一块：云端已收到的块。字节数和本机这一块的分段加起来对不上（续录后最后一块变长）就重传
    pub parts: Vec<Part>,
    /// 第一块签名成功 = 云端已建档，之后的块签名不查库
    pub parts_registered: bool,
    /// 有块没能一次传上 = 网不好：下课后不再整段直传，直接让云端用块拼
    pub part_trouble: bool,
    /// 合上的课第一块被云端拒了（另一位老师先建了档）的时间：录音先留在本机，过一阵再问一次（见 cloud::shared_done）
    pub shared_at: Option<i64>,
    /// 麦克风各声道音量，每次切段刷新（0.1.15 起）
    pub mic: Option<MicStats>,
    /// 开录的老师（登录给的稳定账号标识，0.1.16 起）；同一台电脑换账号时只认自己的录音
    pub owner: String,
    /// 停录时最后一段没能写进硬盘（0.1.16 起）
    pub tail_lost: bool,
    /// 本机分人（见 diar.rs）；功能关着时没有，不写进文件
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diar: Option<crate::diar::Diar>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Part {
    pub n: u32,
    pub bytes: u64,
}

/// 一块 = 10 个 30 秒分段（5 分钟，32 kbps 约 1.2 MB）；第 n 块是分段 n*10+1 … n*10+10
pub const PART_SEGS: u32 = 10;

pub fn part_of(seq: u32) -> u32 {
    seq.saturating_sub(1) / PART_SEGS
}

/// 本机这一块的分段加起来多少字节（不读文件）
pub fn part_bytes(lf: &LessonFile, n: u32) -> u64 {
    lf.segments.iter().filter(|s| part_of(s.seq) == n).map(|s| s.bytes).sum()
}

/// 能传的块：录完的课全部；还在录的只要满 10 段的（最后一块还在长）
pub fn ready_parts(lf: &LessonFile) -> Vec<u32> {
    let Some(max) = lf.segments.iter().map(|s| s.seq).max() else { return vec![] };
    let mut ns: Vec<u32> = lf.segments.iter().map(|s| part_of(s.seq)).collect();
    ns.sort_unstable();
    ns.dedup();
    ns.retain(|&n| lf.ended_at.is_some() || max >= (n + 1) * PART_SEGS);
    ns
}

/// 还没传、或内容变了的块
pub fn pending_parts(lf: &LessonFile) -> Vec<u32> {
    ready_parts(lf).into_iter().filter(|&n| !lf.parts.iter().any(|p| p.n == n && p.bytes == part_bytes(lf, n))).collect()
}

/// (云端已有的字节, 本机一共的字节)：整段直传成功了就算全有
pub fn cloud_bytes(lf: &LessonFile) -> (u64, u64) {
    let total = lf.segments.iter().map(|s| s.bytes).sum();
    if lf.audio.is_some() || lf.finished {
        return (total, total);
    }
    let up = lf.parts.iter().filter(|p| p.bytes == part_bytes(lf, p.n)).map(|p| p.bytes).sum::<u64>();
    (up.min(total), total)
}

/// 第 n 块的内容：这一块的分段按序号拼接，和整节拼接一样校验
pub fn part_audio(dir: &Path, lf: &LessonFile, n: u32) -> std::io::Result<Vec<u8>> {
    concat_segs(dir, lf.segments.iter().filter(|s| part_of(s.seq) == n))
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Audio {
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct AdhocMeta {
    pub topic: String,
    /// "adhoc" = 课程（出家长总结 + 学情报告）；"meeting" = 会议（出会议纪要）
    pub kind: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Segment {
    pub seq: u32,
    pub sha256: String,
    pub bytes: u64,
    pub uploaded: bool,
    /// 这一段每秒的峰值电平 0–100（0.1.16 起；旧分段没有 = 未知）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lv: Vec<u8>,
}

// ponytail: 所有 lesson.json 共用一把全局锁，写入频率很低（每 30 秒级），够用。
static STORE: Mutex<()> = Mutex::new(());

pub fn seg_path(dir: &Path, seq: u32) -> PathBuf {
    dir.join(format!("{seq:05}.mp3"))
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    std::fs::rename(&tmp, path)
}

/// 读 lesson.json；不存在 → 默认值；存在但解析失败 → 报错（绝不拿空记录覆盖）。
pub fn read(dir: &Path) -> std::io::Result<LessonFile> {
    match std::fs::read(dir.join("lesson.json")) {
        Ok(b) => serde_json::from_slice(&b).map_err(std::io::Error::other),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(LessonFile::default()),
        Err(e) => Err(e),
    }
}

pub fn update<R>(dir: &Path, f: impl FnOnce(&mut LessonFile) -> R) -> std::io::Result<R> {
    let _g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let mut lf = read(dir)?;
    let r = f(&mut lf);
    std::fs::create_dir_all(dir)?;
    write_atomic(&dir.join("lesson.json"), &serde_json::to_vec_pretty(&lf)?)?;
    Ok(r)
}

/// 只改已有的 lesson.json，内容没变不写（课程目录已删不建回来，不碰 mtime）；返回 None = 没有这个文件
pub fn update_if_exists<R>(dir: &Path, f: impl FnOnce(&mut LessonFile) -> R) -> std::io::Result<Option<R>> {
    let _g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    if !dir.join("lesson.json").exists() {
        return Ok(None);
    }
    let mut lf = read(dir)?;
    let before = lf.clone();
    let r = f(&mut lf);
    if lf != before {
        write_atomic(&dir.join("lesson.json"), &serde_json::to_vec_pretty(&lf)?)?;
    }
    Ok(Some(r))
}

/// 本机回放：按序号拼接**校验通过**的分段（坏段、丢了的段跳过，上传仍走 `concat` 的严格校验）。
#[derive(Debug, Default, PartialEq)]
pub struct Playable {
    pub bytes: Vec<u8>,
    /// 可播秒数（32 kbps：4000 字节 = 1 秒）
    pub sec: i64,
    /// 读不出来或校验不过的段
    pub bad: Vec<u32>,
    /// 每秒峰值电平；有任何一段没有电平（旧版本录的）就整体为空 = 未知
    pub levels: Vec<u8>,
}

pub fn playable(dir: &Path, lf: &LessonFile) -> Playable {
    let mut segs: Vec<&Segment> = lf.segments.iter().collect();
    segs.sort_by_key(|s| s.seq);
    let mut bytes = Vec::with_capacity(segs.iter().map(|s| s.bytes as usize).sum());
    let mut bad = Vec::new();
    for s in segs {
        match std::fs::read(seg_path(dir, s.seq)) {
            Ok(b) if b.len() as u64 == s.bytes && sha256_hex(&b) == s.sha256 => bytes.extend_from_slice(&b),
            _ => bad.push(s.seq),
        }
    }
    Playable { bytes, ..outline(lf, &bad) }
}

/// 只看 lesson.json（不读音频）：去掉已知坏段后的可播秒数和每秒电平。打开详情时用它，读一遍 2 小时录音要留到真按 ▶ 的时候
pub fn outline(lf: &LessonFile, bad: &[u32]) -> Playable {
    let mut segs: Vec<&Segment> = lf.segments.iter().filter(|s| !bad.contains(&s.seq)).collect();
    segs.sort_by_key(|s| s.seq);
    // 没有电平的旧分段（0.1.16 以前）= 波形未知；不到 1 秒的（停录时编码器刷出的尾帧）没有电平是正常的，不算
    let known = segs.iter().all(|s| !s.lv.is_empty() || s.bytes < 4000);
    Playable {
        bytes: Vec::new(),
        sec: (segs.iter().map(|s| s.bytes).sum::<u64>() / 4000) as i64,
        bad: bad.to_vec(),
        levels: if known { segs.iter().flat_map(|s| s.lv.iter().copied()).collect() } else { Vec::new() },
    }
}

/// 本机录音哪里不完整（只看 lesson.json，不读音频；bad = 回放时发现的坏段）。空 = 没发现问题。
/// tail = 停录时最后一段没写成；bad = 有段读不出来；gap = 序号不连续，或录音时长比「结束 − 开始」少一分钟以上（崩溃续录、合盖睡眠）
pub fn local_note(lf: &LessonFile, bad: &[u32]) -> &'static str {
    let sec = (lf.segments.iter().map(|s| s.bytes).sum::<u64>() / 4000) as i64;
    let mut seqs: Vec<u32> = lf.segments.iter().map(|s| s.seq).collect();
    seqs.sort_unstable();
    let contiguous = seqs.iter().enumerate().all(|(i, &q)| q == i as u32 + 1);
    let wall = lf.ended_at.map(|e| (e - lf.started_at) / 1000);
    if lf.tail_lost {
        "tail"
    } else if !bad.is_empty() {
        "bad"
    } else if !contiguous || wall.is_some_and(|w| w - sec > 60) {
        "gap"
    } else {
        ""
    }
}

/// 已录的分段按序号直接拼成一个 MP3（帧可直接拼接，云端原来也是这么合并的）
pub fn concat(dir: &Path, lf: &LessonFile) -> std::io::Result<Vec<u8>> {
    concat_segs(dir, lf.segments.iter())
}

fn concat_segs<'a>(dir: &Path, segs: impl Iterator<Item = &'a Segment>) -> std::io::Result<Vec<u8>> {
    let mut segs: Vec<&Segment> = segs.collect();
    segs.sort_by_key(|s| s.seq);
    let mut out = Vec::with_capacity(segs.iter().map(|s| s.bytes as usize).sum());
    for s in segs {
        let bytes = std::fs::read(seg_path(dir, s.seq))?;
        if bytes.len() as u64 != s.bytes || sha256_hex(&bytes) != s.sha256 {
            return Err(std::io::Error::other(format!("录音分段 {} 校验失败", s.seq)));
        }
        out.extend_from_slice(&bytes);
    }
    Ok(out)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn add_segment(dir: &Path, seq: u32, bytes: &[u8], mic: Option<MicStats>, lv: &[u8]) -> std::io::Result<()> {
    write_atomic(&seg_path(dir, seq), bytes)?;
    let seg = Segment { seq, sha256: sha256_hex(bytes), bytes: bytes.len() as u64, uploaded: false, lv: lv.to_vec() };
    update(dir, |lf| {
        lf.segments.retain(|s| s.seq != seq);
        lf.segments.push(seg);
        lf.mic = mic.or(lf.mic.take());
    })
}

/// 补登记崩溃时已落盘（mp3 已改名）但还没写进 lesson.json 的段。
fn adopt_disk(dir: &Path, lf: &mut LessonFile) {
    let on_disk: Vec<u32> = std::fs::read_dir(dir)
        .map(|it| it.filter_map(|e| e.ok()?.file_name().to_str()?.strip_suffix(".mp3")?.parse().ok()).collect())
        .unwrap_or_default();
    for seq in on_disk {
        if !lf.segments.iter().any(|s| s.seq == seq) {
            if let Ok(b) = std::fs::read(seg_path(dir, seq)) {
                lf.segments.push(Segment { seq, sha256: sha256_hex(&b), bytes: b.len() as u64, uploaded: false, lv: Vec::new() });
            }
        }
    }
    lf.segments.sort_by_key(|s| s.seq);
}

/// 崩溃遗留的录音收尾：先补登记磁盘上的段，再记结束时间交给上传。
pub fn end(dir: &Path, ended_at: i64) -> std::io::Result<()> {
    update(dir, |lf| {
        adopt_disk(dir, lf);
        lf.ended_at = Some(ended_at);
    })
}

/// 开始/续录一节课：写入课程信息，补登记磁盘上的段，返回下一个序号和首次开录时间。
pub fn begin(dir: &Path, lesson: &Lesson, owner: &str, now: i64, stop_at: i64) -> std::io::Result<(u32, i64)> {
    std::fs::create_dir_all(dir)?;
    update(dir, |lf| {
        adopt_disk(dir, lf);
        lf.lesson = lesson.clone();
        // 只给新录的课记归属；升级前崩溃留下的旧目录续录时不认领（旧段是谁录的说不清）
        if lf.owner.is_empty() && lf.segments.is_empty() {
            lf.owner = owner.into();
        }
        lf.tail_lost = false;
        lf.ended_at = None;
        lf.audio = None; // 续录了，之前传的整段不算数
        lf.stop_at = lf.stop_at.max(stop_at); // 续录时保留之前「再录 15 分钟」
        if lf.started_at == 0 {
            lf.started_at = now;
        }
        (lf.segments.last().map_or(1, |s| s.seq + 1), lf.started_at)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("jingshi-rec-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn seg(dir: &Path, seq: u32, bytes: &[u8], lv: Vec<u8>) -> Segment {
        std::fs::write(seg_path(dir, seq), bytes).unwrap();
        Segment { seq, sha256: sha256_hex(bytes), bytes: bytes.len() as u64, uploaded: false, lv }
    }

    #[test]
    fn sys_mix_primes_pads_and_clamps() {
        let mut m = SysMix::default();
        let mut out = vec![0.1f32; 160];
        m.mix_into(&mut out); // 还没有电脑声音：麦克风原样
        assert!(out.iter().all(|&x| x == 0.1));
        m.q.extend(std::iter::repeat_n(0.2f32, MIX_PRIME - 1));
        m.mix_into(&mut out); // 不够 40 ms 先不取
        assert!(out.iter().all(|&x| x == 0.1) && !m.primed);
        m.q.extend([0.2f32, 0.95]);
        let mut out = vec![0.1f32; MIX_PRIME + 10];
        m.mix_into(&mut out); // 攒够了就加上；中途取空：后面补静音（保持麦克风原样），重新攒
        assert!((out[0] - 0.3).abs() < 1e-6);
        assert!(out[MIX_PRIME] > 0.95 && out[MIX_PRIME] < 1.0, "{}", out[MIX_PRIME]); // 0.1 + 0.95 软限幅到 1 以内
        assert_eq!(out[MIX_PRIME + 1], 0.1);
        assert!(!m.primed && m.q.is_empty());
    }

    /// 手动跑：`cargo test sys_mix_live -- --ignored --nocapture`，同时用 afplay 放声音。
    /// 真实电脑声音 → SysMix，麦克风用 48 kHz 静音按 10 ms 一块模拟，看混出来的每秒音量和队列长度。
    #[test]
    #[ignore]
    fn sys_mix_live() {
        let (tx, rx) = std::sync::mpsc::channel::<(Vec<f32>, u32)>();
        let _tap = sysaudio::open(Box::new(move |x, r, _| drop(tx.send((x.to_vec(), r)))), Box::new(|_| {})).expect("open");
        let (mut m, mut mic) = (SysMix::default(), Cleaner::with(true, false));
        let (t0, mut fed) = (Instant::now(), 0usize);
        for sec in 0..std::env::var("SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(6u64) {
            let (mut sq, mut n, mut most, mut raw) = (0f64, 0usize, 0usize, 0f64);
            while t0.elapsed() < Duration::from_secs(sec + 1) {
                std::thread::sleep(Duration::from_millis(10));
                while let Ok((x, r)) = rx.try_recv() {
                    raw = raw.max((x.iter().map(|&v| (v * v) as f64).sum::<f64>() / x.len().max(1) as f64).sqrt());
                    m.push(&x, r);
                }
                // 按真实经过的时间给麦克风样本，模拟麦克风时钟
                let due = (t0.elapsed().as_secs_f64() * 48_000.0) as usize;
                let mut out = Vec::new();
                mic.process(&vec![0.0; due.saturating_sub(fed)], 48_000, &mut out);
                fed = due;
                m.mix_into(&mut out);
                sq += out.iter().map(|&v| (v * v) as f64).sum::<f64>();
                n += out.len();
                most = most.max(m.q.len());
            }
            println!("sec {sec}: out {n} samples, mixed rms {:.4}, sys peak-block rms {raw:.4}, queue max {most}", (sq / n.max(1) as f64).sqrt());
        }
    }

    /// 回声消除实验（手动跑，走正式录制链路：麦克风 Cleaner（高通 + 回声消除 + 降噪 + 自动增益）+ 电脑声音 SysMix + 混音）：
    /// `AEC_DIR=… cargo test --release aec_experiment -- --ignored --nocapture`。AEC_DIR 里 a.wav = 学生（电脑放出来的）、
    /// b.wav = 老师，48 kHz 单声道 f32。0–6 秒只有学生，6–12 秒只有老师，12–18 秒两人同时说。
    /// 外放：麦克风 = 老师 + 学生延迟 40 / 90 ms 的回声（带低通）；戴耳机：麦克风 = 老师。成品写回 AEC_DIR/mix-*.wav 供回听。
    #[test]
    #[ignore]
    fn aec_experiment() {
        let dir = std::env::var("AEC_DIR").expect("AEC_DIR");
        let wav = |n: &str| -> Vec<f32> {
            let b = std::fs::read(format!("{dir}/{n}")).unwrap();
            let at = b.windows(4).position(|w| w == b"data").unwrap() + 8;
            b[at..].chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
        };
        let save = |n: &str, x: &[f32]| {
            let data: Vec<u8> = x.iter().flat_map(|v| ((v.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes()).collect();
            let mut h = Vec::new();
            for part in [&b"RIFF"[..], &(36 + data.len() as u32).to_le_bytes(), b"WAVEfmt ", &16u32.to_le_bytes(), &1u16.to_le_bytes(), &1u16.to_le_bytes(), &16_000u32.to_le_bytes(), &32_000u32.to_le_bytes(), &2u16.to_le_bytes(), &16u16.to_le_bytes(), b"data", &(data.len() as u32).to_le_bytes()] {
                h.extend_from_slice(part);
            }
            h.extend(data);
            std::fs::write(format!("{dir}/{n}"), h).unwrap();
        };
        let (a, b) = (wav("a.wav"), wav("b.wav"));
        let sr = 48_000usize;
        let len = 18 * sr;
        let at = |v: &Vec<f32>, i: usize| v.get(i).map_or(0.0, |x| x * 0.5);
        let render: Vec<f32> = (0..len).map(|i| if i < 6 * sr { at(&a, i) } else if i >= 12 * sr { at(&a, i - 6 * sr) } else { 0.0 }).collect();
        let near: Vec<f32> = (0..len).map(|i| if i < 6 * sr { 0.0 } else if i < 12 * sr { at(&b, i - 6 * sr) } else { at(&b, i - 6 * sr) }).collect();
        let (d1, d2) = (40 * sr / 1000, 90 * sr / 1000);
        let mut lp = 0.0f32;
        let speaker: Vec<f32> = (0..len)
            .map(|i| {
                let x = if i >= d1 { render[i - d1] } else { 0.0 } * 0.6 + if i >= d2 { render[i - d2] } else { 0.0 } * 0.25;
                lp += 0.5 * (x - lp); // 扬声器 + 房间的一点低通
                near[i] + lp
            })
            .collect();
        // 返回（麦克风那路处理后, 混好的成品），都是 16 kHz
        let run = |mic: &[f32], aec: bool| -> (Vec<f32>, Vec<f32>) {
            let (mut c, mut m) = (Cleaner::with(true, aec), SysMix::default());
            let (mut mic_out, mut mix) = (Vec::new(), Vec::new());
            for (r, x) in render.chunks(480).zip(mic.chunks(480)) {
                c.render(r, 48_000);
                m.push(r, 48_000);
                let mut out = Vec::new();
                c.process(x, 48_000, &mut out);
                mic_out.extend_from_slice(&out);
                m.mix_into(&mut out);
                mix.extend(out);
            }
            (mic_out, mix)
        };
        let e = |v: &[f32], s: usize, t: usize| v[s * 16_000..(t * 16_000).min(v.len())].iter().map(|&x| (x * x) as f64).sum::<f64>().max(1e-12);
        let db = |x: f64| 10.0 * x.log10();
        let (sys_only, _) = { let (_, mix) = run(&vec![0.0; len], false); (mix, ()) };
        let (teacher_ref, _) = run(&near, false); // 老师的声音单独走麦克风链路，当基准
        for (name, mic, aec, file) in [("外放 不开回声消除", &speaker, false, "mix-speaker-noaec.wav"), ("外放 开回声消除", &speaker, true, "mix-speaker-aec.wav"), ("戴耳机 开回声消除", &near, true, "mix-headphone-aec.wav")] {
            let (mic_out, mix) = run(mic, aec);
            save(file, &mix);
            // 两人同时说：把麦克风那路投影到「老师单独走同一条链路」的输出上（先对齐延迟），
            // g = 老师的声音还剩多少；余量 = 残留回声 + 失真。分开看，不混成一个数
            let (s0, s1) = (13 * 16_000, 18 * 16_000);
            let dot = |l: usize| (s0..s1).map(|i| (mic_out.get(i + l).copied().unwrap_or(0.0) * teacher_ref[i]) as f64).sum::<f64>();
            let lag = (0..400usize).max_by(|&x, &y| dot(x).total_cmp(&dot(y))).unwrap();
            let rr = (s0..s1).map(|i| (teacher_ref[i] * teacher_ref[i]) as f64).sum::<f64>();
            let g = dot(lag) / rr;
            let res: f64 = (s0..s1).map(|i| { let d = mic_out.get(i + lag).copied().unwrap_or(0.0) as f64 - g * teacher_ref[i] as f64; d * d }).sum();
            println!(
                "{name}：学生单说时麦克风那路比电脑那路的学生声低 {:.1} dB；老师单说音量 {:+.1} dB；两人同时说：老师的声音 {:+.1} dB，比残留（回声 + 失真）高 {:.1} dB",
                db(e(&sys_only, 3, 6) / e(&mic_out, 3, 6)),
                db(e(&mic_out, 7, 12) / e(&teacher_ref, 7, 12)),
                20.0 * g.abs().max(1e-6).log10(),
                db(g * g * rr / res.max(1e-12)),
            );
        }
    }

    #[test]
    fn online_cleaner_cancels_speaker_echo() {
        // 电脑放噪声（16 kHz 生成、线性升到 48 kHz，没有 8 kHz 以上的成分，降采样不混叠），麦克风录到它延迟 30 ms、减半的回声；
        // 按块交替喂参考和麦克风（块大小故意不齐），后 2 秒看压掉多少
        let mut x = 12345u32;
        let base: Vec<f32> = (0..16_000 * 5).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; (x as f32 / u32::MAX as f32 - 0.5) * 0.4 }).collect();
        let noise: Vec<f32> = (0..base.len() * 3).map(|i| { let (j, f) = (i / 3, (i % 3) as f32 / 3.0); base[j] + (base.get(j + 1).copied().unwrap_or(0.0) - base[j]) * f }).collect();
        // 麦克风 48 kHz（内置麦）和 16 kHz（蓝牙耳机通话模式）各试一次，电脑声音都是 48 kHz
        for mic_rate in [48_000usize, 16_000] {
            let src = if mic_rate == 48_000 { &noise } else { &base };
            let d = 30 * mic_rate / 1000;
            let mic: Vec<f32> = (0..src.len()).map(|i| if i >= d { src[i - d] * 0.5 } else { 0.0 }).collect();
            let step = 512 * mic_rate / 48_000;
            let energy = |aec: bool| {
                let mut c = Cleaner::with(true, aec);
                let mut out = Vec::new();
                for (r, m) in noise.chunks(512).zip(mic.chunks(step)) {
                    if aec {
                        c.render(r, 48_000);
                    }
                    c.process(m, mic_rate as u32, &mut out);
                }
                out[out.len() - 32_000..].iter().map(|&v| (v * v) as f64).sum::<f64>()
            };
            let (plain, aec) = (energy(false), energy(true));
            assert!(plain > 0.0 && aec < plain / 100.0, "麦克风 {mic_rate} Hz：回声只压掉 {:.1} dB", 10.0 * (plain / aec.max(1e-12)).log10());
        }
    }

    /// 不开真设备的录音线程：直接调 on_sys / on_audio
    /// 测试里的暂停时段是 0–10 秒：PAUSE 在里面，RUN 在外面
    const PAUSE: Span = (1000, 1010);
    const RUN: Span = (20_000, 20_010);

    fn test_rec(dir: &Path) -> Rec {
        let (tx, _) = std::sync::mpsc::channel();
        let (sys, _) = std::sync::mpsc::channel();
        let now = Instant::now();
        let session = Session { _awake: None, dir: dir.into(), seq: 1, enc: new_encoder().unwrap(), mp3: vec![], samples: 0, clean: Cleaner::with(true, true), probe: Probe::default(), lv: vec![], peak: (0.0, 0), sys: true, mix: SysMix::default(), sys_sq: (0.0, 0), fed: false, diar: None };
        let shared = Arc::new(Shared::default());
        *shared.pauses.lock().unwrap() = vec![(0, 10_000)];
        Rec { app: None, shared, tx, mic: String::new(), stream: None, session: Some(session), preview: false, lvl: (0.0, 0), voiced: 0, mic_gen: 0, mic_silent: false, mic_down: false, fill_until: 0.0, gap_frac: 0.0, sys_boost: None, sys, sys_n: 1, sys_state: SysState::Open, sys_dev: String::new(), sys_at: None, sys_msg_at: now, sys_retries: 0, sys_lvl: (0.0, 0) }
    }

    fn tone(n: usize) -> Vec<f32> {
        (0..n).map(|i| (i as f32 * 0.0576).sin() * 0.3).collect() // 440 Hz @ 48 kHz
    }

    /// 从 t0（ms）起第 i 块 10 ms 的采集区间
    fn at(t0: i64, i: i64, ms: i64) -> Span {
        (t0 + i * ms, t0 + (i + 1) * ms)
    }

    /// 本机分人取音：写进 MP3 的同一批样本（暂停已置零）+ 每 10 ms 一个处理前响度（暂停 NaN），add_segment 成功才交；
    /// 写盘失败的那段并进下一段，序号是写上的那段
    #[test]
    fn diar_tap_follows_written_segments() {
        let dir = tmp("diartap");
        let pending = |dir: &Path| update(dir, |lf| lf.diar = Some(crate::diar::Diar { state: "pending".into(), rid: "r".into(), ..Default::default() })).unwrap();
        begin(&dir, &Lesson { id: "recTap".into(), ..Default::default() }, "o", 1, 2).unwrap();
        pending(&dir);
        let mut r = test_rec(&dir);
        let (feed, rx) = crate::diar::test_feed(&dir, "r");
        {
            let s = r.session.as_mut().unwrap();
            (s.sys, s.clean, s.diar) = (false, Cleaner::with(true, false), Some(feed));
            s.clean.loud = Some(Vec::new());
        }
        // test_rec 的暂停是 0–10 秒：先 1 秒采在暂停里，再 30 秒在录（48 kHz，10 ms 一块）
        for i in 0..100 {
            r.on_audio(&tone(480), 48_000, 1, at(0, i, 10));
        }
        for i in 0..3000 {
            r.on_audio(&tone(480), 48_000, 1, at(20_000, i, 10));
        }
        let s = rx.try_recv().expect("满 30 秒切段后交给 worker");
        let lf = read(&dir).unwrap();
        assert_eq!((s.seq, s.mp3_bytes as u64), (1, lf.segments[0].bytes));
        assert_eq!(s.pcm.len(), SEGMENT_SAMPLES);
        assert_eq!(s.pcm.len(), s.loud.len() * 160, "10 ms 一个响度");
        assert!(s.loud[..100].iter().all(|x| x.is_nan()) && s.loud[100..].iter().all(|x| x.is_finite() && *x > 0.0));
        assert!(s.pcm[..100 * 160].iter().all(|&x| x == 0) && s.pcm[100 * 160..].iter().any(|&x| x != 0));
        assert!(rx.try_recv().is_err(), "剩下的 1 秒还在缓冲里");
        // 第 2 段写盘失败：不交，并进第 3 段
        std::fs::remove_dir_all(&dir).unwrap();
        for i in 3000..6000 {
            r.on_audio(&tone(480), 48_000, 1, at(20_000, i, 10));
        }
        assert!(rx.try_recv().is_err());
        begin(&dir, &Lesson { id: "recTap".into(), ..Default::default() }, "o", 1, 2).unwrap();
        pending(&dir);
        for i in 6000..9000 {
            r.on_audio(&tone(480), 48_000, 1, at(20_000, i, 10));
        }
        let s = rx.try_recv().expect("写上了就连同上一段一起交");
        assert_eq!((s.seq, s.pcm.len(), s.loud.len()), (2, 2 * SEGMENT_SAMPLES, 2 * SEGMENT_SAMPLES / 160));
        assert_eq!(read(&dir).unwrap().diar.unwrap().state, "pending");
    }

    #[test]
    fn mic_gap_is_filled_by_computer_audio() {
        let dir = tmp("micgap");
        begin(&dir, &Lesson { id: "recGap".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        r.mic_down = true; // 拔了耳机，麦克风流报错、在重开：电脑里学生连续说了 2 秒
        for i in 0..200 {
            r.on_sys(&[0.1; 480], 48_000, at(20_000, i, 10));
        }
        let written = r.session.as_ref().unwrap().samples;
        assert!(written >= 2 * OUT_RATE as usize - MIX_PRIME - 480, "麦克风断开的 2 秒只写了 {written} 个样本");
        // 新流送来第一块（采集在替写之后）：不去掉什么，之后时间轴又由麦克风推，电脑声音只排队
        r.on_audio(&[0.0; 480], 48_000, 1, at(20_000, 200, 10));
        let before = r.session.as_ref().unwrap().samples;
        assert!(before >= written + 160 - 16);
        r.on_sys(&[0.1; 480], 48_000, at(20_000, 201, 10));
        assert_eq!(r.session.as_ref().unwrap().samples, before);
    }

    #[test]
    fn mic_coming_back_does_not_repeat_the_filled_time() {
        let dir = tmp("reopen");
        begin(&dir, &Lesson { id: "recReopen".into(), ..Default::default() }, "o", 1, 2).unwrap();
        // 先正常录 500 ms（队列里攒着几十毫秒电脑声音），然后麦克风断了：200 ms 电脑声音被替写；
        // 麦克风回来，送来覆盖同一段时间的 200 ms：一次一大块、分成 20 小块都只算 200 ms
        // （断麦前学生比老师晚的那几十毫秒随替写一起写出，接回时录音最多多出这么一点）
        for big in [true, false] {
            let mut r = test_rec(&dir);
            let n = |r: &Rec| r.session.as_ref().unwrap().samples as i64;
            for i in 0..50 {
                r.on_sys(&[0.0; 480], 48_000, at(20_000, i, 10));
                r.on_audio(&tone(480), 48_000, 1, at(20_000, i, 10));
            }
            let before = n(&r);
            let lagging = r.session.as_ref().unwrap().mix.queued() as i64;
            assert!((320..=800).contains(&lagging), "队列里攒着 {lagging} 个样本");
            r.mic_down = true;
            for i in 0..20 {
                r.on_sys(&[0.0; 480], 48_000, at(20_500, i, 10));
            }
            if big {
                r.on_audio(&tone(9600), 48_000, 1, (20_500, 20_700));
            } else {
                for i in 0..20 {
                    r.on_audio(&tone(480), 48_000, 1, at(20_500, i, 10));
                }
            }
            let added = n(&r) - before;
            assert!((added - 3200 - lagging).abs() <= 160, "大块={big}：这 200 ms 写成了 {added} 个样本（另有 {lagging} 是断麦前攒着的）");
            // 追上以后照常写
            let before = n(&r);
            r.on_audio(&tone(480), 48_000, 1, at(20_700, 0, 10));
            assert!((n(&r) - before - 160).abs() <= 16);
        }
    }

    #[test]
    fn computer_audio_pausing_during_the_gap_is_not_counted_twice() {
        let dir = tmp("sysgap");
        begin(&dir, &Lesson { id: "recSysGap".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        let n = |r: &Rec| r.session.as_ref().unwrap().samples as i64;
        r.mic_down = true;
        // 断麦后电脑有 1 秒没送数据（Windows 电脑没出声），然后来了 200 ms；麦克风回来送同一段 200 ms：只算 200 ms
        for i in 0..20 {
            r.on_sys(&[0.0; 480], 48_000, at(21_500, i, 10));
        }
        let filled = n(&r);
        r.on_audio(&tone(9600), 48_000, 1, (21_500, 21_700));
        assert!((n(&r) - 3200).abs() <= 160, "替写 {filled} 后一共写成了 {} 个样本", n(&r));
    }

    #[test]
    fn paused_gap_fill_with_odd_packets_keeps_exact_time() {
        let dir = tmp("oddpkt");
        begin(&dir, &Lesson { id: "recOdd".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        r.mic_down = true;
        // 暂停中断麦，电脑声音每包 512 帧（10.67 ms）：150 包 = 1600 ms；麦克风回来送同一段：不重复、不漏
        let mut t = 1000.0f64;
        for _ in 0..150 {
            let a = t.round() as i64;
            t += 512.0 * 1000.0 / 48_000.0;
            r.on_sys(&[0.3; 512], 48_000, (a, t.round() as i64));
        }
        let filled = r.session.as_ref().unwrap().samples as i64;
        assert!((filled - 25_600).abs() <= 16, "1600 ms 写了 {filled}");
        r.on_audio(&tone(76_800), 48_000, 1, (1000, 2600));
        assert!((r.session.as_ref().unwrap().samples as i64 - 25_600).abs() <= 32);
    }

    #[test]
    fn tail_only_segment_keeps_the_waveform() {
        // 整 30 秒切段后停录：最后刷出 576 字节、没有电平的尾帧段，回放仍有整节波形；没有电平的整段（旧录音）仍算未知
        let seg = |seq, bytes, lv: Vec<u8>| Segment { seq, sha256: String::new(), bytes, uploaded: false, lv };
        let lf = LessonFile { segments: vec![seg(1, 120_000, vec![50; 30]), seg(2, 576, vec![])], ..Default::default() };
        assert_eq!(outline(&lf, &[]).levels.len(), 30);
        let old = LessonFile { segments: vec![seg(1, 120_000, vec![50; 30]), seg(2, 120_000, vec![])], ..Default::default() };
        assert!(outline(&old, &[]).levels.is_empty());
    }

    #[test]
    fn mic_coming_back_in_odd_packets_is_not_written_twice() {
        let dir = tmp("oddback");
        begin(&dir, &Lesson { id: "recOddBack".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        r.mic_down = true;
        // 断麦替写 1.6 秒（512 帧一包），麦克风回来也是 512 帧一包送同一段：不多写
        let pkt = 512.0 * 1000.0 / 48_000.0;
        let mut t = 21_000.0f64;
        for _ in 0..150 {
            let a = t.round() as i64;
            t += pkt;
            r.on_sys(&[0.0; 512], 48_000, (a, t.round() as i64));
        }
        let filled = r.session.as_ref().unwrap().samples as i64;
        let mut t = 21_000.0f64;
        for _ in 0..150 {
            let a = t.round() as i64;
            t += pkt;
            r.on_audio(&tone(512), 48_000, 1, (a, t.round() as i64));
        }
        let total = r.session.as_ref().unwrap().samples as i64;
        assert!(total - filled <= MIX_PRIME as i64 + 160, "替写 {filled} 后麦克风又多写了 {}", total - filled);
    }

    #[test]
    fn nothing_filled_means_nothing_trimmed() {
        let dir = tmp("nofill");
        begin(&dir, &Lesson { id: "recNoFill".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        r.mic_down = true;
        r.on_sys(&[0.1; 480], 48_000, (21_500, 21_510)); // 队列不到 40 ms，一个样本都没替写
        assert_eq!(r.session.as_ref().unwrap().samples, 0);
        r.on_audio(&tone(9600), 48_000, 1, (21_300, 21_500)); // 这段老师的话和电脑声音不重叠：整段保留
        let n = r.session.as_ref().unwrap().samples as i64;
        assert!((n - 3200).abs() <= 160, "老师的 200 ms 只写了 {n}");
    }

    #[test]
    fn empty_session_writes_no_segment() {
        let mut enc = new_encoder().unwrap();
        let mut mp3 = Vec::new();
        mp3.reserve(7200);
        enc.flush_to_vec::<FlushGap>(&mut mp3).unwrap();
        // LAME 对空会话也会刷出几百字节：所以停录只在收到过样本时才刷（Session.fed）
        assert!(!mp3.is_empty());
        let dir = tmp("emptystop");
        let r = test_rec(&dir);
        assert!(!r.session.as_ref().unwrap().fed);
    }

    #[test]
    fn span_starts_at_the_first_frame() {
        // 设备说这块的第一帧是 100 ms 前采的、块长 100 ms：区间是 [now−100, now)
        let (a, b) = span_of(4800, 48_000, 0.1);
        let now = crate::engine::now_ms();
        assert!((now - 100 - a).abs() <= 5 && b - a == 100, "{a} {b} {now}");
        // 没有有效时间戳：当这块刚采完
        let (a, b) = span_of(4800, 48_000, 0.0);
        assert!((now - 100 - a).abs() <= 5 && b - a == 100);
        // 卡顿后交付的旧包（800 ms 前采的）照实算；离谱的（两分钟）不信，当刚采完
        let (a, _) = span_of(480, 48_000, 0.8);
        assert!((now - 800 - a).abs() <= 5);
        let (a, b) = span_of(480, 48_000, 120.0);
        assert!((now - 10 - a).abs() <= 5 && b - a == 10);
        // 5–30 秒说不准：区间放宽到设备说的采集时刻 → 交付时刻，中间有暂停就静音
        let (a, b) = span_of(480, 48_000, 5.1);
        assert!((now - 5100 - a).abs() <= 5 && (b - now).abs() <= 5);
    }

    #[test]
    fn mic_gap_while_paused_keeps_the_timeline() {
        let dir = tmp("pausegap");
        begin(&dir, &Lesson { id: "recPauseGap".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        r.mic_down = true; // 暂停中麦克风断了 2 秒：时间轴照样往前走（写静音），恢复后录音不比课堂短
        for i in 0..200 {
            r.on_sys(&[0.3; 480], 48_000, at(1000, i, 10));
        }
        let s = r.session.as_mut().unwrap();
        assert!((s.samples as i64 - 2 * OUT_RATE as i64).abs() <= 16, "暂停中断麦 2 秒写了 {} 个样本", s.samples);
        s.flush_level();
        assert!(s.lv.iter().all(|&l| l == 0), "暂停时写进了声音：{:?}", s.lv);
    }

    #[test]
    fn audio_captured_while_paused_stays_silent_even_if_handled_after_resume() {
        let dir = tmp("pausetag");
        begin(&dir, &Lesson { id: "recPauseTag".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        // 老师已经点了「继续录」（暂停时段已收尾），排队里还有暂停时采集的麦克风和电脑声音；
        // WASAPI 一次唤醒交付好几个包也一样：每个包按自己的采集时间判断
        for i in 0..50 {
            r.on_sys(&[0.3; 480], 48_000, at(1000, i, 10));
            r.on_audio(&tone(480), 48_000, 1, at(1000, i, 10));
        }
        let s = r.session.as_mut().unwrap();
        assert!(s.samples > 0);
        assert_eq!(s.mix.backlog(), 0);
        s.flush_level();
        assert!(s.lv.iter().all(|&l| l == 0), "暂停时采集的声音写进了录音：{:?}", s.lv);
    }

    #[test]
    fn big_or_batched_mic_blocks_are_never_mistaken_for_a_gap() {
        let dir = tmp("lateblock");
        begin(&dir, &Lesson { id: "recLate".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        let n = |r: &Rec| r.session.as_ref().unwrap().samples as i64;
        // 一次送 200 ms 的麦克风：电脑声音先到 20 块，麦克风这一块迟到，每 200 ms 正好写 200 ms，老师整块保留
        for k in 0..3 {
            let before = n(&r);
            for i in 0..20 {
                r.on_sys(&[0.0; 480], 48_000, at(20_000 + k * 200, i, 10));
            }
            r.on_audio(&tone(9600), 48_000, 1, at(20_000, k, 200));
            assert!((n(&r) - before - 3200).abs() <= 160, "200 ms 写成了 {} 个样本", n(&r) - before);
        }
        // 消息成批到：20 块电脑声音、再 20 块 10 ms 麦克风，连续 10 轮，2 秒仍是 2 秒
        let before = n(&r);
        for k in 0..10 {
            for i in 0..20 {
                r.on_sys(&[0.0; 480], 48_000, at(30_000 + k * 200, i, 10));
            }
            for i in 0..20 {
                r.on_audio(&tone(480), 48_000, 1, at(30_000 + k * 200, i, 10));
            }
        }
        assert!((n(&r) - before - 32_000).abs() <= 320, "2 秒写成了 {} 个样本", n(&r) - before);
    }

    #[test]
    fn blocks_touching_a_pause_are_written_silent() {
        let dir = tmp("straddle");
        begin(&dir, &Lesson { id: "recStraddle".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let sec = tone(48_000);
        let mut r = test_rec(&dir);
        r.session.as_mut().unwrap().sys = false;
        *r.shared.pauses.lock().unwrap() = vec![(1500, 1600)]; // 两次回调之间暂停又继续了 100 ms
        r.on_audio(&sec, 48_000, 1, (0, 1000)); // 暂停前
        r.on_audio(&sec, 48_000, 1, (1000, 2000)); // 采集区间盖住了这次暂停：整块写静音
        r.on_audio(&sec, 48_000, 1, (2000, 3000)); // 之后正常录
        let s = r.session.as_mut().unwrap();
        s.flush_level();
        assert!(s.lv.len() >= 3 && s.lv[0] > 0 && s.lv[1] == 0 && s.lv[s.lv.len() - 1] > 0, "{:?}", s.lv);
    }

    #[test]
    fn stop_writes_out_the_queued_computer_audio() {
        let dir = tmp("flush");
        begin(&dir, &Lesson { id: "recFlush".into(), ..Default::default() }, "o", 1, 2).unwrap();
        let mut r = test_rec(&dir);
        for i in 0..10 {
            r.on_sys(&[0.1; 480], 48_000, at(20_000, i, 10)); // 学生最后 100 ms 还在队列里
        }
        r.flush_sys();
        let s = r.session.as_ref().unwrap();
        assert!(s.samples >= 1600 - 160 && s.mix.backlog() == 0, "停录只写了 {} 个样本", s.samples);
    }

    #[test]
    fn final_flush_keeps_the_last_tail_of_the_recording() {
        // 最后 20 ms 才有声音：中间切段的 NoGap 刷不出来，停录用 FlushGap 补零刷出
        let mut enc = new_encoder().unwrap();
        let mut pcm = vec![0.0f32; 16_000];
        for (i, x) in pcm[16_000 - 320..].iter_mut().enumerate() {
            *x = (i as f32 * 0.196).sin() * 0.5;
        }
        let mut mp3 = Vec::new();
        mp3.reserve(pcm.len() * 5 / 4 + 7200);
        enc.encode_to_vec(MonoPcm(&pcm[..]), &mut mp3).unwrap();
        let before = mp3.len();
        mp3.reserve(7200);
        enc.flush_to_vec::<FlushGap>(&mut mp3).unwrap();
        assert!(mp3.len() > before, "最后一帧没刷出来");
    }

    #[test]
    fn stream_errors_before_any_sound_do_not_postpone_the_reminder() {
        let dir = tmp("syserr");
        let mut r = test_rec(&dir);
        r.shared.sys_reset_at.store(1000, Ordering::Relaxed);
        r.on_sys_error(1, "device invalidated"); // 打开成功 → 报错，还没录到过声音
        assert!(r.sys_state == SysState::Off && r.shared.sys_reset_at.load(Ordering::Relaxed) == 1000);
        (r.sys_state, r.sys_n) = (SysState::Open, 2);
        r.shared.sys_heard_at.store(5000, Ordering::Relaxed);
        r.on_sys_error(1, "old"); // 上一次打开的错误：不认
        assert!(r.sys_state == SysState::Open);
        r.on_sys_error(2, "device invalidated"); // 录到过声音后断了：重新开始观察
        assert!(r.sys_state == SysState::Off && r.shared.sys_heard_at.load(Ordering::Relaxed) == 0);
        // WASAPI：启动失败的报错先于打开成功的回执到，这次打开算失败，迟到的成功回执不认
        (r.sys_state, r.sys_n) = (SysState::Opening, 3);
        r.on_sys_error(3, "start failed");
        r.on_sys_opened(3, Ok("dev".into()));
        assert!(r.sys_state == SysState::Off && r.sys_at.is_none());
    }

    #[test]
    fn paused_computer_audio_never_counts_as_heard() {
        let dir = tmp("pauseheard");
        let mut r = test_rec(&dir);
        // 暂停时 120 ms 有声，继续录后 10 ms 全零：不能算「听到过」
        for _ in 0..12 {
            r.on_sys(&[0.1; 480], 48_000, PAUSE);
        }
        r.on_sys(&[0.0; 480], 48_000, RUN);
        for _ in 0..12 {
            r.on_sys(&[0.0; 480], 48_000, RUN);
        }
        assert_eq!(r.shared.sys_heard_at.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn tap_dying_after_sound_starts_a_new_observation() {
        let dir = tmp("tapdead");
        let mut r = test_rec(&dir);
        r.sys_dev = sysaudio::default_output();
        r.shared.sys_heard_at.store(123, Ordering::Relaxed);
        r.sys_msg_at = Instant::now() - Duration::from_secs(6);
        r.sys_at = Some(Instant::now() - Duration::from_secs(31));
        r.sync_sys();
        if cfg!(target_os = "macos") {
            // 录到过声音后 tap 断了：重开，并重新开始观察（没声音 5 分钟后会提醒）
            assert!(r.sys_state == SysState::Opening && r.shared.sys_heard_at.load(Ordering::Relaxed) == 0);
            // 重开后还是没回调：照样重开，但提醒起点不再往后推
            let reset = r.shared.sys_reset_at.load(Ordering::Relaxed);
            (r.sys_state, r.sys_msg_at, r.sys_at) = (SysState::Open, Instant::now() - Duration::from_secs(6), Some(Instant::now() - Duration::from_secs(31)));
            std::thread::sleep(Duration::from_millis(5));
            r.sync_sys();
            assert!(r.sys_state == SysState::Opening && r.shared.sys_reset_at.load(Ordering::Relaxed) == reset);
        }
    }

    #[test]
    fn quiet_retries_back_off_and_settings_click_speeds_them_up() {
        let dir = tmp("backoff");
        let mut r = test_rec(&dir);
        r.sys_dev = sysaudio::default_output();
        let open_after = |r: &mut Rec, secs: u64| {
            (r.sys_state, r.sys_msg_at, r.sys_at) = (SysState::Open, Instant::now(), Some(Instant::now() - Duration::from_secs(secs)));
            r.sync_sys();
            r.sys_state == SysState::Opening
        };
        // 一直没声音：1、2、4、5、5 分钟重开
        for (i, gap) in [60u64, 120, 240, 300, 300].into_iter().enumerate() {
            assert!(!open_after(&mut r, gap - 5), "第 {i} 次不该这么早重开");
            assert!(open_after(&mut r, gap), "第 {i} 次该在 {gap} 秒后重开");
        }
        // 点了「去设置」：之后 2 分钟每 15 秒试一次
        r.sys_retries = 0;
        r.sys_boost = Some(Instant::now() + Duration::from_secs(120));
        assert!(!open_after(&mut r, 10) && open_after(&mut r, 15));
        (r.sys_state, r.sys_at) = (SysState::Off, Some(Instant::now() - Duration::from_secs(15)));
        r.sync_sys();
        assert!(r.sys_state == SysState::Opening, "打不开的也 15 秒重试");
    }

    #[test]
    fn stale_open_reply_from_previous_lesson_is_ignored() {
        let dir = tmp("stale");
        let mut r = test_rec(&dir);
        (r.sys_state, r.sys_n) = (SysState::Opening, 2);
        r.on_sys_opened(1, Ok("old".into())); // 上一节课那次打开的回执晚到了
        assert!(r.sys_state == SysState::Opening && r.sys_dev.is_empty());
        r.on_sys_opened(2, Err("boom".into()));
        assert!(r.sys_state == SysState::Off && *r.shared.sys_err.lock().unwrap() == "boom");
    }

    #[test]
    fn computer_audio_during_pause_never_reaches_the_file() {
        let dir = tmp("syspause");
        let mut r = test_rec(&dir);
        for _ in 0..20 {
            r.on_sys(&[0.3; 480], 48_000, PAUSE);
        }
        // 点了「继续录」
        assert_eq!(r.session.as_ref().unwrap().mix.backlog(), 0);
        let mut out = vec![0.0f32; 160];
        r.session.as_mut().unwrap().mix.mix_into(&mut out);
        assert!(out.iter().all(|&x| x == 0.0), "暂停时的电脑声音漏进了继续录之后");
    }

    #[test]
    fn sys_mix_drops_backlog() {
        let mut m = SysMix::default();
        m.push(&vec![0.0; 48_000], 48_000); // 麦克风那边一直没来取
        assert!(m.q.len() <= MIX_MAX && m.q.len() >= MIX_MAX - 32, "{}", m.q.len());
        // 时钟漂移：每次只多一点，就只扔 1 ms，不会一下扔掉一大段
        let before = m.q.len();
        m.push(&vec![0.0; 480], 48_000);
        assert!(m.q.len() + 32 >= before, "{} -> {}", before, m.q.len());
        m.clear();
        assert_eq!(m.backlog(), 0);
    }

    #[test]
    fn peak_level_scale() {
        assert_eq!(peak_level(0.0), 0);
        assert_eq!(peak_level(0.0005), 0); // 约 -66 dBFS
        assert_eq!(peak_level(1.0), 100);
        assert_eq!(peak_level(0.1), 67); // -20 dBFS
    }

    #[test]
    fn levels_follow_written_samples_and_pause_is_zero() {
        let mut s = Session { _awake: None, dir: PathBuf::new(), seq: 1, enc: new_encoder().unwrap(), mp3: vec![], samples: 0, clean: Cleaner::with(true, false), probe: Probe::default(), lv: vec![], peak: (0.0, 0), sys: false, mix: SysMix::default(), sys_sq: (0.0, 0), fed: false, diar: None };
        let rate = OUT_RATE as usize;
        s.measure(&vec![0.1; rate + rate / 2]); // 1.5 秒有声
        s.measure(&vec![0.0; rate]); // 暂停写进去的静音
        assert_eq!(s.lv, vec![67, 67]); // 第 2 秒前半有声、后半静音，峰值仍是有声的
        s.flush_level(); // 停录：最后不满一秒的也记上
        assert_eq!(s.lv, vec![67, 67, 0]);
        s.flush_level();
        assert_eq!(s.lv.len(), 3, "没有新样本时不多记");
    }

    #[test]
    fn playable_skips_bad_segments_and_levels_need_all() {
        let dir = tmp("playable");
        let mut lf = LessonFile { segments: vec![seg(&dir, 1, &[1; 8000], vec![10, 20]), seg(&dir, 2, &[2; 4000], vec![30]), seg(&dir, 3, &[3; 4000], vec![40])], ..Default::default() };
        std::fs::write(seg_path(&dir, 2), [9; 4000]).unwrap(); // 第 2 段被改坏
        let p = playable(&dir, &lf);
        assert_eq!((p.sec, p.bad.clone(), p.bytes.len()), (3, vec![2], 12000));
        assert_eq!(p.levels, vec![10, 20, 40]);
        assert_eq!(outline(&lf, &[]).sec, 4, "没读过音频时按清单算");
        assert_eq!(outline(&lf, &[2]), Playable { bytes: vec![], ..p }, "读过一次后，坏段从概况里去掉");
        lf.segments[2].lv.clear(); // 旧版本录的段没有电平：整体未知
        assert!(outline(&lf, &[]).levels.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn local_note_cases() {
        let dir = tmp("note");
        let segs = vec![seg(&dir, 1, &[0; 120_000], vec![]), seg(&dir, 2, &[0; 120_000], vec![])]; // 60 秒
        let ok = LessonFile { segments: segs.clone(), started_at: 0, ended_at: Some(62_000), ..Default::default() };
        assert_eq!(local_note(&ok, &[]), "");
        assert_eq!(local_note(&LessonFile { tail_lost: true, ..ok.clone() }, &[]), "tail");
        assert_eq!(local_note(&ok, &[2]), "bad");
        assert_eq!(local_note(&LessonFile { ended_at: Some(200_000), ..ok.clone() }, &[]), "gap", "合盖睡了两分多钟");
        assert_eq!(local_note(&LessonFile { segments: vec![segs[1].clone()], ended_at: Some(31_000), ..ok.clone() }, &[]), "gap", "第 1 段丢了");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn begin_keeps_first_owner_and_clears_tail() {
        let dir = tmp("owner");
        let l = Lesson { id: "adhoc-0000000000000001".into(), ..Default::default() };
        begin(&dir, &l, "a1", 1, 2).unwrap();
        update(&dir, |lf| lf.tail_lost = true).unwrap();
        begin(&dir, &l, "b2", 3, 4).unwrap(); // 续录：归属不变，停录回执重新算
        let lf = read(&dir).unwrap();
        assert_eq!((lf.owner.as_str(), lf.tail_lost), ("a1", false));
        // 升级前崩溃留下的旧目录（有段、没有 owner）续录：不认领
        let old = tmp("owner-old");
        std::fs::write(seg_path(&old, 1), b"abc").unwrap();
        begin(&old, &l, "b2", 1, 2).unwrap();
        assert_eq!(read(&old).unwrap().owner, "");
        std::fs::remove_dir_all(&old).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 验收用：按录音线程同样的编码和切段方式编 2 小时 MP3（每 10 分钟整点一声 1 kHz 标记音），拼好写到 LISTEN_MP3 指定的文件。
    /// LISTEN_MP3=/tmp/x.mp3 cargo test --release make_two_hour_mp3 -- --ignored
    #[test]
    #[ignore]
    fn make_two_hour_mp3() {
        let out = std::env::var("LISTEN_MP3").expect("LISTEN_MP3");
        let mut enc = new_encoder().unwrap();
        let mut all = Vec::new();
        let rate = OUT_RATE as usize;
        let mut buf = Vec::with_capacity(SEGMENT_SAMPLES);
        for seg in 0..240 {
            buf.clear();
            for i in 0..SEGMENT_SAMPLES {
                let t = (seg * SEGMENT_SAMPLES + i) as f32 / rate as f32;
                let mark = (t as u32) % 600 == 0; // 每 10 分钟整点那一秒
                let f = if mark { 1000.0 } else { 220.0 + 60.0 * (t * 0.5).sin() };
                let a = if mark { 0.5 } else { 0.15 * (1.0 + (t * 2.3).sin()) };
                buf.push(a * (2.0 * std::f32::consts::PI * f * t).sin());
            }
            let mut mp3 = Vec::new();
            mp3.reserve(buf.len() * 5 / 4 + 7200);
            enc.encode_to_vec(MonoPcm(&buf[..]), &mut mp3).unwrap();
            mp3.reserve(7200);
            enc.flush_to_vec::<FlushNoGap>(&mut mp3).unwrap();
            all.extend_from_slice(&mp3);
        }
        std::fs::write(out, all).unwrap();
    }

    /// 验收用：2 小时录音（240 段）从本机读出、逐段校验、拼好要多久（release 下跑）。
    /// cargo test --release read_two_hours_timing -- --ignored --nocapture
    #[test]
    #[ignore]
    fn read_two_hours_timing() {
        let dir = tmp("two-hours");
        let mut enc = new_encoder().unwrap();
        let mut lf = LessonFile::default();
        let pcm: Vec<f32> = (0..SEGMENT_SAMPLES).map(|i| 0.2 * (i as f32 * 0.07).sin()).collect();
        for seq in 1..=240 {
            let mut mp3 = Vec::new();
            mp3.reserve(pcm.len() * 5 / 4 + 7200);
            enc.encode_to_vec(MonoPcm(&pcm[..]), &mut mp3).unwrap();
            mp3.reserve(7200);
            enc.flush_to_vec::<FlushNoGap>(&mut mp3).unwrap();
            lf.segments.push(seg(&dir, seq, &mp3, vec![60; 30]));
        }
        let t = std::time::Instant::now();
        let p = playable(&dir, &lf);
        println!("2 小时：{} 段、{:.1} MB，读出 + 校验 + 拼接 {:?}", lf.segments.len(), p.bytes.len() as f64 / 1e6, t.elapsed());
        let t = std::time::Instant::now();
        let o = outline(&lf, &[]);
        println!("打开详情的概况（只看 lesson.json）{:?}，{} 秒、{} 个电平", t.elapsed(), o.sec, o.levels.len());
        assert!(p.bad.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn old_lesson_json_still_reads() {
        let old = r#"{"lesson":{"id":"x","startAt":0,"endAt":0,"status":"processing"},"startedAt":1,"segments":[{"seq":1,"sha256":"ab","bytes":3,"uploaded":false}]}"#;
        let lf: LessonFile = serde_json::from_str(old).unwrap();
        assert_eq!((lf.owner.as_str(), lf.tail_lost, lf.segments[0].lv.len()), ("", false, 0));
    }
}
