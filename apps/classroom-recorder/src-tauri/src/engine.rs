//! 唯一状态源：课表 + 本机录制状态 → 录制决策 → app-state 快照 / 托盘 / 胶囊与通知窗口。
//!
//! 锁规则（防死锁）：持有 `inner` 时绝不调用会等主线程的 API（托盘、窗口 getter）；
//! 这些都在 `apply()` 里、释放 `inner` 之后做，而且 `publish()` 只在非主线程调用。

use crate::recorder::{self, Msg, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Manager, Wry};

pub const MIN: i64 = 60_000;
const PRE: i64 = 10 * MIN; // 开课前 10 分钟出胶囊
const AUTO_START: i64 = 3 * MIN; // 开课前 3 分钟自动开录
const MANUAL_EARLY: i64 = 30 * MIN; // 最早提前 30 分钟手动开录
const LATE_START: i64 = 10 * MIN; // 下课后 10 分钟内还能自动开录（崩溃 / 晚开 App）
// 新版本弹窗避开上课：课前 30 分钟起（Mac 更新后可能要重新允许麦克风，留出时间）到下课后 40 分钟（拖堂了但没在录也不打扰）
const UPDATE_BEFORE: i64 = 30 * MIN;
const UPDATE_AFTER: i64 = 40 * MIN;
const CAP: i64 = 30 * MIN; // 拖堂最多录到下课后 30 分钟
const QUIET: i64 = 3 * MIN; // 下课后连续 3 分钟没人说话 → 胶囊问「是否结束」
const ASK: i64 = MIN; // 问了 1 分钟没人理就停；到上限前也提前 1 分钟倒计时
const SILENT_WARN: i64 = 2 * MIN;
const SYS_WARN: i64 = 5 * MIN; // 网课上课 5 分钟（从开课和上次重新判断取晚的算，不含暂停）还没听到电脑里的声音 → 胶囊提醒
const ADHOC_MAX: i64 = 180 * MIN; // 随时录制最长 3 小时，忘了关也会停
pub const NAME_WAIT: i64 = 10 * MIN; // 随时录制结束后 10 分钟没填主题，按默认处理，不让整理卡住
const PAUSE_NUDGE: i64 = 10 * MIN; // 暂停满 10 分钟提醒一次（胶囊 + 通知）
const TALK_NUDGE: i64 = MIN; // 暂停中连续 1 分钟听到有人说话，提醒「好像开始讲课了？」
const TALK_BREAK: i64 = 10_000; // 超过 10 秒没人说话，「连续说话」重新算

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lesson {
    pub id: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub start: String,
    #[serde(default)]
    pub end: String,
    pub start_at: i64,
    pub end_at: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub topic: String,
    pub status: String,
    #[serde(default)]
    pub copied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_url: Option<String>,
    /// 随时录制："adhoc"（课程）/ "meeting"（会议）；课表里的课没有
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// 随时录制已结束、还在等老师填主题（只出现在本机快照里）
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_name: bool,
    /// 课表里的课有学生；App 按 studentIds（旧版按 student）找同一个学生的课来合并反馈
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub student: String,
    /// 规范化后的飞书学生关联 record_id，用于改名或多人组展示顺序变化时识别同一学生组
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub student_ids: Vec<String>,
    /// 合并反馈（kind = "merged"）由哪几节课合并
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<String>,
    /// 本机已录完、录音还没交给云端（只出现在本机快照里）
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending_upload: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub upload_failed: bool,
    #[serde(skip_deserializing, skip_serializing_if = "String::is_empty")]
    pub upload_issue: String,
    /// 云端已收到 / 本机一共录了多少秒（只出现在本机快照里，录制中和没传完的课才有）
    #[serde(default, skip_serializing_if = "is_zero")]
    pub cloud_sec: i64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub audio_sec: i64,
    /// 云端整理到哪一步（0.1.16 起）：transcribing / report（总结已出、学情在做）/ report-failed / little（识别到的内容太少）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub phase: String,
    /// 云端有当前老师这节课的录课记录（0.1.16 起）：升级前录的、没有 owner 的本机录音只凭它放行
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recorded: bool,
    /// 本机可回听的秒数，0 = 这台电脑上没有（只出现在本机快照里）
    #[serde(default, skip_serializing_if = "is_zero")]
    pub local_sec: i64,
    /// 本机录音不完整的类型：tail / gap（见 recorder::local_note），空 = 没发现问题
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub local_note: String,
    /// 课表上课地点是「网课」：麦克风之外再录电脑声音（学生从会议软件里传来的声音）；写进 lesson.json，崩溃续录照样录
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub online_class: bool,
    /// 合上的课另一位老师先录了：这台的录音先留在本机，等云端接管窗口过了再问一次（只出现在本机快照里）
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shared_wait: bool,
    /// 通过复查的老师端课堂回看提醒数（仅本人录制的课表课和随时录制下发）
    #[serde(default, skip_serializing_if = "is_zero")]
    pub risk_count: i64,
    /// 历史旧课表课缺少持久化 studentIds，服务端暂不允许合并（需回填后再合并）
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unmergeable: bool,
}

fn is_zero(v: &i64) -> bool {
    *v == 0
}

/// 随时录制：编号由 App 生成，不在课表里，不参与自动开录
pub fn is_adhoc(id: &str) -> bool {
    id.starts_with("adhoc-")
}

/// 合并反馈：编号由 App 生成，没有录音，只在云端引用几节已出报告的课
pub fn is_merged(id: &str) -> bool {
    id.starts_with("merged-")
}

/// 最晚停止时间：课表课 = 下课后 30 分钟；随时录制 = 开录后 3 小时
fn stop_at_of(l: &Lesson) -> i64 {
    if is_adhoc(&l.id) {
        l.start_at + ADHOC_MAX
    } else {
        l.end_at + CAP
    }
}

pub struct SysAt {
    /// 上次重新判断后第一次听到电脑声音，0 = 还没有
    pub heard: i64,
    /// 最近一次听到电脑声音
    pub last: i64,
    /// 上次重新判断（开录、换设备、电脑声音断了）
    pub reset: i64,
    /// 老师点「知道了」，0 = 没点
    pub ack: i64,
}

/// 网课胶囊上电脑声音的状态：on = 最近 5 分钟听到过（悬停写「也在录」）；wait = 还没听到先等，或很久没声音（学生一直没说话），不说在录也不提醒；
/// warn = 提醒；miss = 提醒过、老师点了「知道了」，悬停写「没录到」。
/// 打不开（err，系统太旧等）马上提醒；打开了但一直没声音，从开课和重新判断取晚的算 5 分钟才提醒（只扣这段时间里的暂停），
/// 自动开录比上课早 3 分钟、学生晚进会议不误报。pauses = 结束了的暂停，paused_at = 正在暂停的开始
pub fn sys_state(err: bool, at: SysAt, start_at: i64, pauses: &[(i64, i64)], paused_at: Option<i64>, now: i64) -> &'static str {
    let acked = if at.ack > at.reset { "miss" } else { "warn" };
    if err {
        return acked;
    }
    if at.heard > 0 {
        return if now - at.last < SYS_WARN { "on" } else { "wait" };
    }
    let from = at.reset.max(start_at);
    let paused: i64 = pauses.iter().copied().chain(paused_at.map(|p| (p, now))).map(|(a, b)| (b.min(now) - a.max(from)).max(0)).sum();
    if now - from - paused < SYS_WARN { "wait" } else { acked }
}

/// 按声音停的时间：下课后（或最后一次说话后，取晚的）安静 3 分钟、再问 1 分钟。随时录制不按声音停。
fn quiet_stop(l: &Lesson, voice_at: i64) -> i64 {
    if is_adhoc(&l.id) {
        i64::MAX
    } else {
        voice_at.max(l.end_at) + QUIET + ASK
    }
}

// ---------- 纯决策（可测） ----------

#[derive(Debug, PartialEq)]
pub enum Action {
    Idle,
    Start(String),
    Switch(String),
    Stop,
}

pub struct ActiveRef<'a> {
    pub id: &'a str,
    pub start_at: i64,
    pub stop_at: i64,
}

fn eligible(l: &Lesson, ended: &HashSet<String>) -> bool {
    !matches!(l.status.as_str(), "cancelled" | "done" | "processing" | "failed" | "empty") && !ended.contains(&l.id) && !is_adhoc(&l.id)
}

/// 每秒调用一次：该开录、换课、停录还是什么都不做。
/// 开录窗口 = [开课-3 分钟, 下课+10 分钟)，覆盖正常自动开录和崩溃/晚开 App 后的续录。
/// active.stop_at 是实际要停的时间（上限和按声音停取早的）。
pub fn decide(now: i64, lessons: &[Lesson], active: Option<&ActiveRef>, ended: &HashSet<String>) -> Action {
    if active.is_some_and(|a| now >= a.stop_at) {
        return Action::Stop;
    }
    let next = lessons
        .iter()
        .filter(|l| eligible(l, ended) && now >= l.start_at - AUTO_START && now < l.end_at + LATE_START)
        // 连堂：只会切到比正在录的更晚开始的课
        .filter(|l| active.is_none_or(|a| a.id != l.id && l.start_at > a.start_at))
        .max_by_key(|l| l.start_at);
    match (next, active) {
        (Some(l), None) => Action::Start(l.id.clone()),
        (Some(l), Some(_)) => Action::Switch(l.id.clone()),
        _ => Action::Idle,
    }
}

/// 处于「课前 10 分钟～自动开录」之间的下一节课。
pub fn pre_lesson<'a>(now: i64, lessons: &'a [Lesson], ended: &HashSet<String>) -> Option<&'a Lesson> {
    lessons
        .iter()
        .filter(|l| eligible(l, ended) && now >= l.start_at - PRE && now < l.start_at - AUTO_START)
        .min_by_key(|l| l.start_at)
}

const HOUR: i64 = 60 * MIN;

/// 这节课挡不挡新版本弹窗：课表里的课不管录没录、录完没有都算（拖堂时录音可能已经停了），临时取消的不算
fn blocks_update(l: &Lesson) -> bool {
    l.status != "cancelled" && !is_adhoc(&l.id) && !is_merged(&l.id)
}

/// 能不能弹新版本：没在录、填主题、上传（mode 是 idle / gone），分人没在跑，
/// 也不在任何一节课的 [开课前 30 分钟, 下课后 40 分钟) 里（连堂课间也算在内）
pub fn update_idle(now: i64, lessons: &[Lesson], mode: &str, diar_busy: bool) -> bool {
    matches!(mode, "idle" | "gone") && !diar_busy && !lessons.iter().any(|l| blocks_update(l) && now >= l.start_at - UPDATE_BEFORE && now < l.end_at + UPDATE_AFTER)
}

/// 新版本弹窗（已下载好时）：安装中一直在；没装成功的空闲时一直在（等老师重试或稍后）；
/// 否则空闲、过了「稍后」、没有别的通知在显示（课堂总结优先）才弹
pub fn show_update(phase: &str, idle: bool, snooze_over: bool, toast: bool) -> bool {
    phase == "installing" || (idle && (phase == "failed" || (snooze_over && !toast)))
}

/// 点了「稍后」：下一节课下课 40 分钟后再弹；今天没有课了就明早 7 点（老师打开电脑时）
pub fn snooze_until(now: i64, lessons: &[Lesson]) -> i64 {
    lessons.iter().filter(|l| blocks_update(l) && l.end_at > now).map(|l| l.end_at + UPDATE_AFTER).fold(next_morning(now), i64::min)
}

/// t 之后的第一个北京时间早上 7 点（每天自动拉一次课表的时间点）
pub fn next_morning(t: i64) -> i64 {
    const DAY: i64 = 24 * HOUR;
    let local = t + 8 * HOUR;
    let seven = local - local.rem_euclid(DAY) + 7 * HOUR - 8 * HOUR;
    if seven > t { seven } else { seven + DAY }
}

/// 下次自动拉课表要等多久（ms）。课表一般提前几周就排好，拉一次要花云函数约 2 秒，所以不轮询：
/// 启动、登录、打开主窗口、手动「刷新」时拉，另外每天早上 7 点（北京时间）拉一次兜底（老师不开窗口也能按最新课表自动录）。
/// 报告好了云端会飞书私信老师，App 不盯着等；last_ok = 上次拉成功的时间。
pub fn fetch_wait(now: i64, last_ok: i64) -> i64 {
    let due = next_morning(last_ok);
    if now >= due { 5 * MIN } else { due - now } // 上次没拉成功：5 分钟后再试
}

// ---------- 状态 ----------

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub token: Option<String>,
    pub teacher: Option<Value>,
    pub mic: String,
    pub autostart_init: bool,
    /// 本机标识：同一节课只认第一台上传的电脑，防止两台电脑的录音混在一起
    pub device: String,
    /// 设置里关掉了屏幕边上的「随时录制」悬浮按钮
    pub hide_fab: bool,
    /// 老师在 App 里删掉的课：编号 → 删除时间（只在本机隐藏，不改课表；30 天后清掉）
    pub hidden: HashMap<String, i64>,
    /// 删掉时云端已有录音、还没通知云端放弃的课（断网时下次拉课表再补发）
    pub discard: Vec<String>,
    /// discard 里每节是哪位老师删的（0.1.16 起）：换了账号不替别人发「放弃」
    pub discard_owner: HashMap<String, String>,
    /// 本次登录的随机数（0.1.16 起）：还不知道账号标识时开录的课 owner 先记 `session:<它>`，退出登录即清掉（见 Core::claim_session）
    pub session_nonce: String,
    /// 课表里第一次出现网课时已经让 macOS 弹过「录制电脑音频」授权
    pub sys_asked: bool,
    /// 点「立即更新」时记下的（新版本, 更新内容）：重启后正是这个版本就提示「已更新到 x」，然后清掉
    pub just_updated: Option<(String, Vec<String>)>,
}

pub struct Active {
    pub lesson: Lesson,
    pub started_at: i64,
    pub stop_at: i64,
    pub confirm: bool,
    pub mic_since: i64,
    /// 这次暂停的开始时间；None = 在录
    pub paused_at: Option<i64>,
    /// 已经结束的暂停加起来多久（ms）：「已录」不算暂停
    pub paused_ms: i64,
    pub nudge: Nudge,
    /// 网课：老师点「知道了」的时间；换设备等重新判断之后又没声音还会再提醒
    pub sys_ack_at: i64,
    /// 这节课结束了的暂停（网课提醒只扣观察时间里的暂停）
    pub pauses: Vec<(i64, i64)>,
}

/// 一次暂停里的提醒：最多两次（满 10 分钟、听到讲课各一次），点了「还在聊」就不再提醒
#[derive(Default)]
pub struct Nudge {
    long: bool,
    voice: bool,
    quiet: bool,
    talk_since: Option<i64>,
    /// 胶囊上正在显示的提醒："" / "long" / "voice"
    showing: &'static str,
}

impl Nudge {
    /// 暂停中每秒一次（from = 暂停开始，voice = 最近一次听到说话）：连续 1 分钟听到有人说话、或暂停满 10 分钟，各提醒一次。
    /// 不会自动继续录。返回 true = 刚到 10 分钟，要弹通知
    fn step(&mut self, now: i64, from: i64, voice: i64) -> bool {
        if now - voice > TALK_BREAK {
            self.talk_since = None;
        } else if self.talk_since.is_none() {
            self.talk_since = Some(voice.max(from));
        }
        if self.quiet || self.showing == "voice" {
            return false;
        }
        if !self.voice && self.talk_since.is_some_and(|t| now - t >= TALK_NUDGE) {
            (self.voice, self.showing) = (true, "voice");
        } else if !self.long && now - from >= PAUSE_NUDGE {
            (self.long, self.showing) = (true, "long");
            return true;
        }
        false
    }
}

/// 本机一节录音的概况
#[derive(Clone, Debug)]
pub struct LocalRec {
    pub owner: String,
    pub sec: i64,
    pub note: &'static str,
    /// 开录时的课程信息：断网重启、课表还没拉到时用它把这节放回列表
    pub lesson: Lesson,
    /// 云端已经收下（之后 7 天清理）
    pub finished: bool,
}

impl LocalRec {
    pub fn of(lf: &recorder::LessonFile) -> Option<Self> {
        lf.ended_at?;
        let sec = (lf.segments.iter().map(|s| s.bytes).sum::<u64>() / 4000) as i64;
        (sec > 0).then(|| LocalRec { owner: lf.owner.clone(), sec, note: recorder::local_note(lf, &[]), lesson: lf.lesson.clone(), finished: lf.finished })
    }
}

#[derive(Default)]
pub struct Inner {
    pub cfg: Config,
    pub logging_in: bool,
    pub login_gen: u32,
    pub lessons: Vec<Lesson>,
    pub active: Option<Active>,
    pub ended: HashSet<String>,
    /// 本机已录完、云端还没确认收到（finish 没成功）的课
    pub unsent: HashSet<String>,
    pub upload_failures: HashSet<String>,
    /// 合上的课第一块被云端拒了、还在等另一位老师的（见 cloud::shared_done）
    pub shared: HashSet<String>,
    /// 上传进度：课程 → (云端已有字节, 本机一共字节)，上传循环每轮更新
    pub progress: HashMap<String, (u64, u64)>,
    /// 下次尝试时间、退避秒数、给老师看的原因
    pub upload_backoff: HashMap<String, (i64, i64, &'static str)>,
    /// 本机的随时录制（课表里没有）；云端列表还没有它或还没整理完时，用这份显示
    pub adhoc: HashMap<String, Lesson>,
    /// 刚结束、等老师填主题的随时录制：(编号, 结束时间)
    pub naming: Option<(String, i64)>,
    /// 本机录音（已结束的）：启动、停录、删除、清理、登录时更新，快照不扫盘
    pub local: HashMap<String, LocalRec>,
    /// 回放时真读过一遍的课：(当时的分段数, 校验不过的段)；local_info 拿它报坏段，不用再读一遍录音
    pub verified: HashMap<String, (usize, Vec<u32>)>,
    orphans: Vec<(String, i64)>, // 崩溃遗留、还没结束的本机录音：(课程, 最晚停止时间)
    last_id: Option<String>,
    last_sec: i64,
    processing_until: Option<i64>,
    pub mics: Vec<String>,
    pub default_mic: String,
    pub autostart: bool,
    pub toast: Option<Value>,
    pub selected: Option<String>,
    pub online: bool,
    pub preview_ui: bool,
    preview_on: bool,
    /// 已下载好、等老师点「重启更新」的新版本号
    pub update_ready: Option<String>,
    /// 新版本的更新内容（latest.json 的 notes，一行一条）
    pub update_notes: Vec<String>,
    /// 点了「稍后」：到这个时间之前不弹。shortcut: 只在内存里，App 重启后会提前再弹；老师反馈烦再存进 config.json
    pub update_snooze: i64,
    /// "" / "installing" / "failed"：安装中弹窗一直在，没装成功的空闲时一直在
    pub update_phase: &'static str,
    retry_at: i64,
    last_tick: i64,
    last_json: String,
}

impl Inner {
    /// 登录时云端给的稳定账号标识（0.1.16 起；旧登录没有时为空，启动后 /me 补上）
    pub fn teacher_id(&self) -> String {
        self.cfg.teacher.as_ref().and_then(|t| t["id"].as_str()).unwrap_or_default().to_string()
    }

    /// 开录时写进 lesson.json 的归属：账号标识；还不知道时先记本次登录的随机数
    pub fn owner_now(&self) -> String {
        let me = self.teacher_id();
        if me.is_empty() && !self.cfg.session_nonce.is_empty() { format!("session:{}", self.cfg.session_nonce) } else { me }
    }

    /// 开录前：目录里的录音要不要先挪到 held/——别的老师的；或升级前的、已经传完的（不挪的话新录的会被当成已完成、不再上传）
    pub fn needs_hold(&self, id: &str, lf: &recorder::LessonFile) -> bool {
        if lf.started_at == 0 {
            return false;
        }
        if lf.owner.is_empty() { lf.finished } else { !self.owns_local(id, &lf.owner) }
    }

    /// 手动开录时「这节课已经录完了」只看自己的录音（课改派过来时，上一位老师录完的不算）
    pub fn finished_by_me(&self, id: &str, lf: &recorder::LessonFile) -> bool {
        lf.finished && !self.needs_hold(id, lf)
    }

    /// 崩溃 / 重启后能不能续录这段：要登录着，且录音是当前老师的（升级前没有 owner 的照旧续录，0.1.15 的规则）
    pub fn may_resume(&self, id: &str, lf: &recorder::LessonFile) -> bool {
        self.cfg.token.is_some() && (lf.owner.is_empty() || self.owns_local(id, &lf.owner))
    }

    /// 当前老师会上传的待传录音（退出时的「还没传完」提醒只算这些；别的老师留在这台电脑上的不算，当前账号也不会替他传）
    pub fn unsent_mine(&self) -> Vec<&String> {
        self.unsent.iter().filter(|id| self.local.get(*id).is_none_or(|r| self.may_upload(id, &r.owner))).collect()
    }

    /// 停录 / 收尾：本机已记完成的（合上的课云端说对方在录）不再算待上传，否则下课后一直显示「正在上传」
    pub fn end_local(&mut self, id: &str, finished: bool) {
        self.ended.insert(id.to_string());
        if !finished {
            self.unsent.insert(id.to_string());
        }
    }

    /// 胶囊上的「正在上传」：刚结束的是这位老师的、还没传完，而且不是在等另一位老师（合上的课）
    pub fn uploading(&self) -> bool {
        self.last_id.as_ref().is_some_and(|id| self.local_mine(id) && self.unsent.contains(id) && !self.shared.contains(id))
    }

    /// 本机这节的录音状态（结束、待上传、上传进度）能不能给当前老师看：没有本机录音记录的（还在录、0 秒）照旧
    pub fn local_mine(&self, id: &str) -> bool {
        self.local.get(id).is_none_or(|r| self.owns_local(id, &r.owner))
    }

    /// 等填主题的随时录制，只给录的那位老师看（上一位老师没填就退出了，下一位老师登录看不到、也提交不了）
    pub fn naming_mine(&self) -> Option<&String> {
        let (id, _) = self.naming.as_ref()?;
        self.local.get(id).is_none_or(|r| self.owns_local(id, &r.owner)).then_some(id)
    }

    /// 本机录音是不是当前老师的（回放、读信息、列表恢复只认这个）。升级前录的没有 owner：文件里没有任何能证明是谁的声音的东西，一律不算
    pub fn owns_local(&self, _id: &str, owner: &str) -> bool {
        let now = self.owner_now();
        !owner.is_empty() && !now.is_empty() && (owner == now || owner == self.teacher_id())
    }

    /// 上传：有 owner 看 owner；升级前的维持 0.1.15 的规则、只收窄——课表课照旧（云端按课表认人、一节课只认第一台电脑），
    /// 随时录制只有云端已经有当前老师的这条录课记录才传（云端会把第一次上传的随时录制建到当前账号名下）
    pub fn may_upload(&self, id: &str, owner: &str) -> bool {
        if !owner.is_empty() {
            return self.owns_local(id, owner);
        }
        !is_adhoc(id) || self.lessons.iter().any(|l| l.id == id && l.recorded)
    }

    /// 课表 + 本机状态：正在录的 → recording；本机已录完、云端还没开始处理 → processing。
    pub fn merged(&self) -> Vec<Lesson> {
        let mut v = self.lessons.clone();
        // 断网重启、课表还没拉到：这位老师本机的课（7 天内的，过了就被清理了）从本机记录放回列表，能回听、能看到上传进度。
        // 联网且拉到课表后只补还没传完的（课表上删掉了的课不复活）
        let cloud_known = self.online && !self.lessons.is_empty();
        for (id, r) in &self.local {
            let pending = self.unsent.contains(id) || self.upload_failures.contains(id);
            if self.owns_local(id, &r.owner) && (pending || !cloud_known) && !is_adhoc(id) && !v.iter().any(|l| l.id == *id) {
                let mut l = r.lesson.clone();
                l.status = if r.finished && !pending { "done" } else { "processing" }.into();
                v.push(l);
            }
        }
        if let Some(a) = &self.active {
            if !v.iter().any(|l| l.id == a.lesson.id) {
                v.push(a.lesson.clone());
            }
        }
        for (id, local) in &self.adhoc {
            // 本机的随时录制只给录的那位老师看；升级前录的（没有 owner）说不清是谁的，不从本机列出（云端已经建档的照常在云端列表里）
            if self.local.get(id).is_some_and(|r| !self.owns_local(id, &r.owner)) {
                continue;
            }
            match v.iter_mut().find(|l| l.id == *id) {
                // 云端整理完之前，标题和类型以本机老师刚填的为准（finish 之前云端还是「随时录制」）
                Some(l) if l.status != "done" => (l.title, l.kind) = (local.title.clone(), local.kind.clone()),
                Some(_) => {}
                // 云端列表里没有（断网、还没拉到）：已经传完的按完成显示，只给录音条，不说「整理中」
                None => {
                    let mut l = local.clone();
                    if self.local.get(id).is_some_and(|r| r.finished) && !self.unsent.contains(id) && !self.upload_failures.contains(id) {
                        l.status = "done".into();
                    }
                    v.push(l);
                }
            }
        }
        for l in &mut v {
            l.needs_name = self.naming_mine().is_some_and(|id| *id == l.id);
            // 课改派给别的老师后，上一位老师留在本机的录音状态不算到这位老师头上
            let mine = self.local_mine(&l.id);
            l.pending_upload = mine && self.unsent.contains(&l.id);
            l.upload_failed = mine && self.upload_failures.contains(&l.id);
            if l.pending_upload {
                if let Some((_, _, reason)) = self.upload_backoff.get(&l.id) {
                    l.upload_issue = reason.to_string();
                }
            }
            l.shared_wait = mine && self.shared.contains(&l.id);
            let live = l.pending_upload || self.active.as_ref().is_some_and(|a| a.lesson.id == l.id);
            if let Some(&(up, total)) = self.progress.get(&l.id).filter(|_| live) {
                (l.cloud_sec, l.audio_sec) = ((up / 4000) as i64, (total / 4000) as i64); // 32 kbps：4000 字节 = 1 秒
            }
            if let Some(r) = self.local.get(&l.id).filter(|r| self.owns_local(&l.id, &r.owner)) {
                (l.local_sec, l.local_note) = (r.sec, r.note.into());
            }
            if self.active.as_ref().is_some_and(|a| a.lesson.id == l.id) {
                l.status = "recording".into();
            } else if mine && self.ended.contains(&l.id) && matches!(l.status.as_str(), "upcoming" | "recording") {
                l.status = "processing".into();
            }
        }
        v
    }
}

struct RecView {
    mode: &'static str,
    uploading: bool,
    lesson_id: Option<String>,
    sec: i64,
    paused: bool,
    paused_sec: i64,
    nudge: &'static str,
    end_left: i64,
    auto_stop_at: String,
    auto_start_at: String,
    /// 网课：见 sys_state；空 = 不是网课
    sys: &'static str,
}

struct View {
    state: Option<Value>,
    status: String,
    title: String,
    recording: bool,
    paused: bool,
    pill: bool,
    naming: bool,
    fab: bool,
    toast: bool,
    update: bool,
    /// 菜单里的「更新到 x」：(文字, 能不能点)；没有新版本时为 None
    update_item: Option<(String, bool)>,
}

#[derive(Default)]
struct TrayUi {
    status_item: Option<MenuItem<Wry>>,
    recording: bool,
    paused: bool,
    status: String,
    title: String,
    pill: bool,
    naming: bool,
    fab: bool,
    toast: bool,
    update: bool,
    update_item: Option<(String, bool)>,
}

pub struct Core {
    pub app: AppHandle,
    pub dir: PathBuf,
    pub api: String,
    pub http: reqwest::Client,
    /// 不走系统代理的客户端，只给整段录音直传用：老师开着全局 VPN 时，30 MB 绕到国外再回上海的存储，
    /// 实测一节课连传 5～9 次都断（出口 IP 在国外），关了 VPN 半分钟传完；30 秒一段的小请求过 VPN 没事
    pub http_direct: reqwest::Client,
    pub inner: Mutex<Inner>,
    pub rec: Sender<Msg>,
    pub shared: Arc<Shared>,
    pub kick_fetch: tokio::sync::Notify,
    pub fetch_lock: tokio::sync::Mutex<()>,
    pub foreground_fetch: AtomicBool,
    /// 后台拉课表和前台拉报告状态分别节流。
    pub last_fetch: std::sync::atomic::AtomicI64,
    pub last_status_fetch: std::sync::atomic::AtomicI64,
    /// 「满 30 秒再拉一次」已经排上了
    status_deferred: AtomicBool,
    ui: Mutex<TrayUi>,
}

/// 把别的老师的录音挪到 `held/<编号>-<时间>`（不删）
pub fn hold(root: &std::path::Path, dir: &std::path::Path, id: &str, now: i64) -> std::io::Result<PathBuf> {
    let to = root.join("held").join(format!("{id}-{now}"));
    std::fs::create_dir_all(root.join("held"))?;
    std::fs::rename(dir, &to)?;
    Ok(to)
}

/// held/ 里属于当前老师、原位置空着的录音放回 recordings/<编号>；返回放回的课
pub fn take_back(root: &std::path::Path, g: &Inner) -> Vec<(String, recorder::LessonFile)> {
    let mut back = Vec::new();
    let held: Vec<_> = std::fs::read_dir(root.join("held")).map(|it| it.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    for from in held {
        let Ok(lf) = recorder::read(&from) else { continue };
        let id = lf.lesson.id.clone();
        let to = root.join("recordings").join(&id);
        if safe_id(&id) && g.owns_local(&id, &lf.owner) && !to.exists() && std::fs::rename(&from, &to).is_ok() {
            back.push((id, lf));
        }
    }
    back
}

/// 16 位随机十六进制（本次登录的随机数）
pub fn nonce() -> String {
    recorder::sha256_hex(format!("{:?}{}{:?}", std::time::SystemTime::now(), std::process::id(), std::thread::current().id()).as_bytes())[..16].into()
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn hms(s: i64) -> String {
    format!("{:02}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
}

/// 课表按上海时间排，海外老师的电脑时区不同也按上海时间显示
fn shanghai() -> chrono::FixedOffset {
    chrono::FixedOffset::east_opt(8 * 3600).unwrap()
}

fn hhmm(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| t.with_timezone(&shanghai()).format("%H:%M").to_string())
        .unwrap_or_default()
}

/// 课程 id 来自服务端，会拼进本机路径和 URL，只放行飞书 record_id 这类字符。
/// 仅允许课堂回看支持的课程编号（课表课 rec… / 随时录制 adhoc-…，拒绝 merged-…）
pub fn is_risk_lesson_id(id: &str) -> bool {
    if let Some(rest) = id.strip_prefix("rec") {
        !rest.is_empty() && rest.len() <= 60 && rest.bytes().all(|b| b.is_ascii_alphanumeric())
    } else if let Some(rest) = id.strip_prefix("adhoc-") {
        rest.len() == 16 && rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    } else {
        false
    }
}

/// 从 core.api 提取受信任 origin（scheme://host[:port]），用于拼接课堂回看网页地址
pub fn origin_of_api(api: &str) -> Option<String> {
    let scheme_end = api.find("://")?;
    let scheme = &api[..scheme_end];
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let after = &api[scheme_end + 3..];
    let host_end = after.find('/').unwrap_or(after.len());
    let host = &after[..host_end];
    if host.is_empty() || host.contains(char::is_whitespace) || host.contains('@') {
        return None;
    }
    Some(format!("{scheme}://{host}"))
}

pub fn build_summary_toast(l: &Lesson) -> Option<Value> {
    let summary = l.summary.as_deref()?.trim();
    if summary.is_empty() {
        return None;
    }
    let kind = l.kind.as_deref();
    if kind == Some("merged") {
        return None;
    }
    let meeting = kind == Some("meeting");
    let (who, suffix, risk_count) = match kind {
        Some("meeting") => {
            let t = l.title.trim();
            let who = if t.is_empty() || t == "随时录制" { "会议" } else { t };
            (who.to_string(), "的会议纪要已生成", 0i64)
        }
        Some("adhoc") => {
            let t = l.title.trim();
            let who = if t.is_empty() { "随时录制" } else { t };
            (who.to_string(), "的课堂总结已生成", l.risk_count.max(0))
        }
        Some(_) => {
            let t = l.title.trim();
            let who = if t.is_empty() { "课程" } else { t };
            (who.to_string(), "的课堂总结已生成", l.risk_count.max(0))
        }
        None => {
            let student = l.student.trim();
            let who = if !student.is_empty() {
                student
            } else {
                l.title.rsplit(" · ").next().unwrap_or(&l.title).trim()
            };
            (if who.is_empty() { "课程" } else { who }.to_string(), "的课堂总结已生成", l.risk_count.max(0))
        }
    };
    Some(json!({
        "lessonId": l.id,
        "kind": "summary",
        "who": who,
        "suffix": suffix,
        "title": format!("{who}{suffix}"),
        "body": "",
        "riskCount": risk_count,
        "meeting": meeting
    }))
}

pub fn pick_summary_toast(lessons: &[Lesson], before: &HashMap<String, (String, bool)>) -> Option<Value> {
    lessons
        .iter()
        .filter(|l| {
            before.get(&l.id).is_some_and(|(s, had)| s == "processing" && !had)
                && l.kind.as_deref() != Some("merged")
                && l.summary.as_deref().is_some_and(|s| !s.trim().is_empty())
        })
        .max_by_key(|l| {
            let risk = if l.kind.as_deref() == Some("meeting") { 0 } else { l.risk_count.max(0) };
            (risk > 0, risk, l.end_at)
        })
        .and_then(build_summary_toast)
}

pub fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl Core {
    pub fn new(app: AppHandle) -> Result<Arc<Self>, Box<dyn std::error::Error>> {
        let dir = app.path().app_data_dir()?;
        std::fs::create_dir_all(dir.join("recordings"))?;
        let cfg: Config = std::fs::read(dir.join("config.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mut g = Inner { online: true, ..Default::default() };
        // 本机录音：有 endedAt 的算已结束；没有的是崩溃遗留，交给 tick 续录或收尾
        for e in std::fs::read_dir(dir.join("recordings"))?.flatten() {
            let id = e.file_name().to_string_lossy().to_string();
            let Ok(lf) = recorder::read(&e.path()) else { continue };
            if let Some(r) = LocalRec::of(&lf) {
                g.local.insert(id.clone(), r);
            }
            if is_adhoc(&id) && lf.started_at > 0 {
                let mut l = lf.lesson.clone();
                if let Some(m) = &lf.meta {
                    (l.title, l.kind) = (m.topic.clone(), Some(m.kind.clone()));
                }
                g.adhoc.insert(id.clone(), l);
                // 升级前录的（没有 owner）不再弹「填主题」：说不清是谁录的
                if let (Some(end), None, false, false) = (lf.ended_at, &lf.meta, lf.finished, lf.owner.is_empty()) {
                    if g.naming.as_ref().is_none_or(|(_, t)| *t < end) {
                        g.naming = Some((id.clone(), end));
                    }
                }
            }
            if lf.shared_at.is_some() && !lf.finished {
                g.shared.insert(id.clone());
            }
            if lf.ended_at.is_some() {
                if lf.failed.is_some() {
                    g.upload_failures.insert(id.clone());
                } else if !lf.finished {
                    g.unsent.insert(id.clone());
                }
                g.ended.insert(id);
            } else if lf.started_at > 0 {
                g.orphans.push((id, lf.stop_at.max(stop_at_of(&lf.lesson))));
            }
        }
        (g.mics, g.default_mic) = recorder::list_mics();
        let shared = Arc::new(Shared::default());
        let rec = recorder::spawn(app.clone(), shared.clone(), cfg.mic.clone());
        g.cfg = cfg;
        // 升级到 0.1.16 时已经登录着：给这次登录补一个随机数（账号标识要等 /me 补上）
        if g.cfg.token.is_some() && g.cfg.session_nonce.is_empty() {
            g.cfg.session_nonce = nonce();
        }
        if g.cfg.device.is_empty() {
            g.cfg.device = recorder::sha256_hex(format!("{:?}{}{}", std::time::SystemTime::now(), std::process::id(), dir.display()).as_bytes())[..16].into();
        }
        let api = std::env::var("CLASSROOM_API").unwrap_or_else(|_| "https://app.jsjy.asia/classroom-api".into());
        let http = reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(90)).build()?;
        let http_direct = reqwest::Client::builder().no_proxy().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(90)).build()?;
        let core = Arc::new(Core { app, dir, api, http, http_direct, inner: Mutex::new(g), rec, shared, kick_fetch: Default::default(), fetch_lock: Default::default(), foreground_fetch: Default::default(), last_fetch: Default::default(), last_status_fetch: Default::default(), status_deferred: Default::default(), ui: Default::default() });
        core.save_cfg(&core.lock().cfg);
        Ok(core)
    }

    pub fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn lesson_dir(&self, id: &str) -> Option<PathBuf> {
        safe_id(id).then(|| self.dir.join("recordings").join(id))
    }

    pub fn save_cfg(&self, cfg: &Config) {
        if let Err(e) = serde_json::to_vec_pretty(cfg).map_err(std::io::Error::other).and_then(|b| recorder::write_atomic(&self.dir.join("config.json"), &b)) {
            eprintln!("[config] save: {e}");
        }
    }

    // ---------- 录制会话 ----------

    pub fn start_session(&self, g: &mut Inner, lesson: Lesson, now: i64) -> Result<(), String> {
        let dir = self.lesson_dir(&lesson.id).ok_or("课程编号无效")?;
        // 课改派到这台电脑的另一位老师名下：上一位老师的录音先挪到 held/ 收好（他登录后自动放回接着传），这节从空目录开始录，两份不混
        if recorder::read(&dir).is_ok_and(|lf| g.needs_hold(&lesson.id, &lf)) {
            hold(&self.dir, &dir, &lesson.id, now).map_err(|e| format!("无法保存录音：{e}"))?;
            for set in [&mut g.ended, &mut g.unsent, &mut g.upload_failures, &mut g.shared] {
                set.remove(&lesson.id);
            }
            g.local.remove(&lesson.id);
            g.verified.remove(&lesson.id);
        }
        let (seq, started_at) = recorder::begin(&dir, &lesson, &g.owner_now(), now, stop_at_of(&lesson)).map_err(|e| format!("无法保存录音：{e}"))?;
        let stop_at = recorder::read(&dir).map(|lf| lf.stop_at).unwrap_or(stop_at_of(&lesson));
        // 崩溃后续录：之前的暂停照样不算进「已录」；崩溃时正暂停着的，开流之前就接着暂停，一个样本的真声音都不录
        let (pauses, paused_at) = recorder::read(&dir).map(|lf| (lf.pauses, lf.paused_at)).unwrap_or_default();
        let paused_ms = pauses.iter().map(|(a, b)| b - a).sum();
        *self.shared.pauses.lock().unwrap() = pauses.iter().copied().chain(paused_at.map(|p| (p, i64::MAX))).collect();
        self.shared.paused.store(paused_at.is_some(), Ordering::Relaxed);
        // 本机分人：定下这节的状态（功能关着时什么都不做）；续录 = 已有分段
        let diar = crate::diar::start(&self.dir, &dir, &lesson, seq == 1, self.shared.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        let _ = self.rec.send(Msg::Start { dir: dir.clone(), seq, sys: lesson.online_class, diar, reply: tx });
        let res = rx.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| Err("麦克风没有响应".into()));
        if let Err(e) = res {
            // 一段都没录到就把目录清掉；已有分段则按已结束处理，交给上传收尾
            let empty = recorder::read(&dir).is_ok_and(|lf| lf.segments.is_empty());
            if empty {
                let _ = std::fs::remove_dir_all(&dir);
            } else {
                let _ = recorder::update(&dir, |lf| lf.ended_at = Some(now));
                g.ended.insert(lesson.id.clone());
                g.unsent.insert(lesson.id.clone());
            }
            return Err(e);
        }
        self.shared.heard.store(false, Ordering::Relaxed);
        self.shared.voice_at.store(now, Ordering::Relaxed);
        g.orphans.retain(|(id, _)| *id != lesson.id);
        g.ended.remove(&lesson.id);
        g.local.remove(&lesson.id);
        g.processing_until = None;
        g.active = Some(Active { lesson, started_at, stop_at, confirm: false, mic_since: now, paused_at, paused_ms, nudge: Nudge::default(), sys_ack_at: 0, pauses });
        Ok(())
    }

    /// 停录并落盘：等录音线程写完最后一段，再记 endedAt，然后交给上传。
    pub fn stop_session(&self, g: &mut Inner, now: i64) {
        let Some(mut a) = g.active.take() else { return };
        // 暂停着结束：暂停一直算到结束。录音线程的暂停标记停录回执后才放开（这之前采集的都写静音）；
        // 暂停区间和 endedAt 同一次写进 lesson.json，中间崩了重启也不会当成「没暂停、没结束」接着录真声音
        let open_pause = a.paused_at.take();
        if let Some(from) = open_pause {
            a.paused_ms += now - from;
        }
        if g.toast.as_ref().is_some_and(|t| t["kind"] == "pause") {
            g.toast = None;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        // 没回执（超时、录音线程没了）也当作最后一段没写成：宁可提醒老师，也不说完整
        let saved = self.rec.send(Msg::Stop { reply: tx }).is_ok() && rx.recv_timeout(Duration::from_secs(10)).unwrap_or(false);
        self.end_pause_span(now);
        self.shared.paused.store(false, Ordering::Relaxed);
        let mut finished = false;
        if let Some(dir) = self.lesson_dir(&a.lesson.id) {
            match recorder::update(&dir, |lf| {
                if let Some(from) = open_pause {
                    lf.pauses.push((from, now));
                    lf.paused_at = None;
                }
                lf.ended_at = Some(now);
                lf.tail_lost = !saved;
                if let Some(d) = lf.diar.as_mut().filter(|d| d.state == "pending") {
                    d.deadline = now + crate::diar::WAIT; // 分人收尾截止：到点还没结果就不等了
                }
                (LocalRec::of(lf), lf.finished)
            }) {
                Ok((rec, done)) => {
                    finished = done;
                    if let Some(r) = rec {
                        g.local.insert(a.lesson.id.clone(), r);
                    }
                }
                Err(e) => eprintln!("[engine] end {}: {e}", a.lesson.id),
            }
        }
        g.end_local(&a.lesson.id, finished);
        g.last_sec = (now - a.started_at - a.paused_ms) / 1000;
        g.processing_until = Some(now + 8000); // 胶囊上的「回听」留够时间点
        if is_adhoc(&a.lesson.id) {
            // 随时录制：胶囊不显示「正在整理」，先请老师填主题；上一段还没填的按默认处理
            self.default_name(g, now, true);
            if let Some(l) = g.adhoc.get_mut(&a.lesson.id) {
                (l.end, l.end_at) = (hhmm(now), now);
            }
            g.naming = Some((a.lesson.id.clone(), now));
            g.processing_until = None;
        }
        g.last_id = Some(a.lesson.id);
        self.shared.kick_upload.notify_one();
    }

    /// 云端已经收到这节课的录音（或云端说不用再传）：胶囊从「正在上传」换成「已上传，可以合上电脑了」几秒再收起
    pub fn sent(self: &Arc<Self>, id: &str, success: bool) {
        {
            let mut g = self.lock();
            if !success {
                g.upload_failures.insert(id.to_string());
            }
            g.shared.remove(id);
            if g.unsent.remove(id) && g.active.is_none() && g.last_id.as_deref() == Some(id) {
                g.processing_until = success.then(|| now_ms() + 8000);
            }
        }
        self.publish();
    }

    // ---------- 随时录制 ----------

    pub fn start_adhoc(self: &Arc<Self>) -> Result<(), String> {
        let now = now_ms();
        {
            let mut g = self.lock();
            if g.cfg.token.is_none() {
                return Err("请先用飞书登录".into());
            }
            if g.active.is_some() {
                return Err("正在录制，请先结束".into());
            }
            self.default_name(&mut g, now, true);
            let id = format!("adhoc-{}", &recorder::sha256_hex(format!("{now}{}{}", g.cfg.device, std::process::id()).as_bytes())[..16]);
            let t = chrono::DateTime::from_timestamp_millis(now).unwrap_or_default().with_timezone(&shanghai());
            let lesson = Lesson {
                id: id.clone(),
                date: t.format("%Y-%m-%d").to_string(),
                start: t.format("%H:%M").to_string(),
                start_at: now,
                end_at: now + ADHOC_MAX,
                title: "随时录制".into(),
                status: "upcoming".into(),
                kind: Some("adhoc".into()),
                ..Default::default()
            };
            g.adhoc.insert(id, lesson.clone());
            if let Err(e) = self.start_session(&mut g, lesson.clone(), now) {
                g.adhoc.remove(&lesson.id);
                return Err(e);
            }
        }
        self.publish();
        Ok(())
    }

    /// 写入老师填的主题和类型，交给上传提交 finish
    /// 老师填主题：只有录的那位老师能填（共享电脑：上一位老师没填就退出了）
    pub fn set_name(&self, g: &mut Inner, id: &str, topic: &str, kind: &str, now: i64) -> Result<(), String> {
        let dir = self.lesson_dir(id).filter(|d| is_adhoc(id) && d.join("lesson.json").exists()).ok_or("找不到这段录音")?;
        if !recorder::read(&dir).is_ok_and(|lf| g.owns_local(id, &lf.owner)) {
            return Err("找不到这段录音".into());
        }
        self.write_name(g, id, topic, kind, now)
    }

    /// 写主题（不看是谁）：老师自己填，或程序按默认名「课程 · 随时录制 HH:MM」收尾（默认名不涉及谁的内容，上传仍按归属把关）
    fn write_name(&self, g: &mut Inner, id: &str, topic: &str, kind: &str, now: i64) -> Result<(), String> {
        let dir = self.lesson_dir(id).filter(|d| is_adhoc(id) && d.join("lesson.json").exists()).ok_or("找不到这段录音")?;
        let start = g.adhoc.get(id).map(|l| l.start.clone()).unwrap_or_default();
        let topic: String = topic.trim().chars().take(30).collect();
        let meta = recorder::AdhocMeta {
            topic: if topic.is_empty() { format!("随时录制 {start}") } else { topic },
            kind: if kind == "meeting" { "meeting" } else { "adhoc" }.into(),
        };
        recorder::update(&dir, |lf| lf.meta = Some(meta.clone())).map_err(|e| format!("无法保存：{e}"))?;
        if let Some(l) = g.adhoc.get_mut(id) {
            (l.title, l.kind) = (meta.topic, Some(meta.kind));
        }
        if g.naming.as_ref().is_some_and(|(n, _)| n == id) {
            g.naming = None;
            if g.active.is_none() {
                g.processing_until = Some(now + 2600);
                g.last_id = Some(id.into());
            }
        }
        self.shared.kick_upload.notify_one();
        Ok(())
    }

    /// 等主题的那段：超过 10 分钟（或 force：又要开始新的录制）就按「课程 + 随时录制 HH:MM」处理
    fn default_name(&self, g: &mut Inner, now: i64, force: bool) {
        let Some((id, ended)) = g.naming.clone() else { return };
        if force || now >= ended + NAME_WAIT {
            if let Err(e) = self.write_name(g, &id, "", "adhoc", now) {
                eprintln!("[engine] default name {id}: {e}");
                g.naming = None;
            }
        }
    }

    /// 上传兜底：崩溃遗留、没人等主题的随时录制，结束 10 分钟后按默认提交
    pub fn name_if_unnamed(&self, id: &str) {
        let mut g = self.lock();
        if g.naming.as_ref().is_none_or(|(n, _)| n != id) {
            let _ = self.write_name(&mut g, id, "", "adhoc", now_ms());
        }
    }

    pub fn tick(self: &Arc<Self>) {
        let now = now_ms();
        {
            let mut g = self.lock();
            // 电脑刚睡醒、睡着时错过了每天早上那次拉课表（睡眠期间计时器不走）
            let slept = g.last_tick != 0 && now - g.last_tick > 15_000;
            if slept && now >= next_morning(self.last_fetch.load(Ordering::Relaxed)) {
                self.kick_fetch.notify_one();
            }
            // 合盖睡眠期间麦克风没在录：睡醒发现该停了，结束时间记成睡着那一刻，而不是打开电脑的时间
            let end = if slept { g.last_tick } else { now };
            if g.active.as_ref().is_some_and(|a| !is_adhoc(&a.lesson.id) && g.last_tick < a.lesson.end_at && now >= a.lesson.end_at) {
                self.shared.kick_upload.notify_one();
            }
            g.last_tick = now;
            self.default_name(&mut g, now, false);
            let active_id = g.active.as_ref().map(|a| a.lesson.id.clone());
            let (done, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut g.orphans).into_iter().partition(|(id, t)| now >= *t && Some(id) != active_id.as_ref());
            g.orphans = keep;
            for (id, _) in done {
                let Some(dir) = self.lesson_dir(&id) else { continue };
                let end = std::fs::metadata(dir.join("lesson.json")).and_then(|m| m.modified()).map(|t| chrono::DateTime::<chrono::Utc>::from(t).timestamp_millis()).unwrap_or(now);
                if recorder::end(&dir, end).is_ok() {
                    // 记下归属：课改派后，另一位老师的列表不会把这段算成自己的待上传
                    let lf = recorder::read(&dir).ok();
                    if let Some(r) = lf.as_ref().and_then(LocalRec::of) {
                        g.local.insert(id.clone(), r);
                    }
                    g.end_local(&id, lf.is_some_and(|lf| lf.finished));
                    self.shared.kick_upload.notify_one();
                }
            }
            // 崩溃 / 重启后续录：按 lesson.json 里的课程和截止时间（含「再录 15 分钟」），不依赖课表是否已拉到
            if g.active.is_none() && now >= g.retry_at {
                // 只续录当前登录老师的（退出登录、换了老师都不碰上一位老师的录音）
                let resume = g.orphans.iter().filter(|(_, t)| now < *t).filter_map(|(id, _)| self.lesson_dir(id).and_then(|d| recorder::read(&d).ok())).find(|lf| g.may_resume(&lf.lesson.id, lf));
                if let Some(lf) = resume {
                    let id = lf.lesson.id.clone();
                    if let Err(e) = self.start_session(&mut g, lf.lesson, now) {
                        eprintln!("[engine] resume {id}: {e}");
                        g.retry_at = now + 30_000;
                    }
                }
            }
            self.check_pause(&mut g, now);
            let action = {
                let a = g.active.as_ref().map(|a| ActiveRef { id: &a.lesson.id, start_at: a.lesson.start_at, stop_at: self.stop_of(a) });
                decide(now, &g.lessons, a.as_ref(), &g.ended)
            };
            match action {
                Action::Stop => self.stop_session(&mut g, end),
                Action::Start(id) | Action::Switch(id) if now >= g.retry_at => {
                    self.stop_session(&mut g, end);
                    if let Some(l) = g.lessons.iter().find(|l| l.id == id).cloned() {
                        if let Err(e) = self.start_session(&mut g, l, now) {
                            eprintln!("[engine] auto start {id}: {e}");
                            g.retry_at = now + 30_000;
                        }
                    }
                }
                _ => {}
            }
        }
        self.publish();
    }

    pub fn set_fab(self: &Arc<Self>, enabled: bool) {
        {
            let mut g = self.lock();
            g.cfg.hide_fab = !enabled;
            self.save_cfg(&g.cfg);
        }
        self.publish();
    }

    pub fn shutdown(&self) {
        let mut g = self.lock();
        self.stop_session(&mut g, now_ms());
    }

    /// 实际要停的时间：上限和按声音停取早的
    fn stop_of(&self, a: &Active) -> i64 {
        a.stop_at.min(quiet_stop(&a.lesson, self.shared.voice_at.load(Ordering::Relaxed)))
    }

    // ---------- 快照与界面 ----------

    fn rec_view(&self, g: &Inner, now: i64) -> RecView {
        // 胶囊上的「刚结束 / 正在上传」只给录的那位老师看
        let last_mine = g.last_id.as_ref().is_some_and(|id| g.local_mine(id));
        let uploading = g.uploading();
        let mut r = RecView { mode: "idle", uploading, lesson_id: None, sec: 0, paused: false, paused_sec: 0, nudge: "", end_left: 0, auto_stop_at: String::new(), auto_start_at: String::new(), sys: "" };
        if let Some(a) = &g.active {
            let silent = !self.shared.heard.load(Ordering::Relaxed) && now - a.mic_since >= SILENT_WARN;
            let stop = self.stop_of(a);
            r.mode = if a.confirm {
                "confirm"
            } else if now >= stop - ASK {
                if stop < a.stop_at { "quiet" } else { "ending" }
            } else if a.paused_at.is_some() {
                "paused"
            } else if silent {
                "warn"
            } else {
                "recording"
            };
            r.lesson_id = Some(a.lesson.id.clone());
            let paused = a.paused_at.map_or(0, |p| now - p);
            r.sec = ((now - a.started_at - a.paused_ms - paused) / 1000).max(0);
            r.paused = a.paused_at.is_some();
            r.paused_sec = paused / 1000;
            r.nudge = a.nudge.showing;
            r.end_left = ((stop - now).max(0) + 999) / 1000;
            r.auto_stop_at = hhmm(a.stop_at);
            r.sys = if a.lesson.online_class {
                let sh = &self.shared;
                let at = SysAt { heard: sh.sys_heard_at.load(Ordering::Relaxed), last: sh.sys_last_at.load(Ordering::Relaxed), reset: sh.sys_reset_at.load(Ordering::Relaxed), ack: a.sys_ack_at };
                sys_state(!sh.sys_err.lock().unwrap().is_empty(), at, a.lesson.start_at, &a.pauses, a.paused_at, now)
            } else {
                ""
            };
        } else if let Some(id) = g.naming_mine() {
            r.mode = "naming";
            r.lesson_id = Some(id.clone());
            r.sec = if g.last_id.as_ref() == Some(id) { g.last_sec } else { 0 };
        } else if last_mine && (g.processing_until.is_some_and(|t| now < t) || (uploading && g.online)) {
            // 刚结束：传完前胶囊一直在（断网时收起，主窗口里写着恢复后自动上传）
            r.mode = "processing";
            r.lesson_id = g.last_id.clone();
            r.sec = g.last_sec;
        } else if let Some(l) = g.cfg.token.as_ref().and_then(|_| pre_lesson(now, &g.lessons, &g.ended)) {
            r.mode = "pre";
            r.lesson_id = Some(l.id.clone());
            r.auto_start_at = hhmm(l.start_at - AUTO_START);
        } else if g.processing_until.is_some() {
            r.mode = "gone";
        }
        r
    }

    fn state_json(&self, g: &Inner, r: &RecView, now: i64) -> Value {
        let saved = r
            .lesson_id
            .as_deref()
            .filter(|_| r.mode != "pre")
            .and_then(|id| self.lesson_dir(id))
            .and_then(|d| recorder::read(&d).ok())
            .map_or(0, |lf| lf.segments.len());
        let mic = Some(self.shared.mic.lock().unwrap().clone())
            .filter(|m| !m.is_empty())
            .or_else(|| Some(g.cfg.mic.clone()).filter(|m| !m.is_empty()))
            .unwrap_or_else(|| g.default_mic.clone());
        json!({
            "teacher": if g.cfg.token.is_some() { g.cfg.teacher.clone().unwrap_or(json!({ "name": "" })) } else { Value::Null },
            "loggingIn": g.logging_in,
            "lessons": g.merged(),
            "rec": {
                "mode": r.mode,
                "lessonId": r.lesson_id,
                "sec": r.sec,
                "paused": r.paused,
                "pausedSec": r.paused_sec,
                "nudge": r.nudge,
                "endLeft": r.end_left,
                "autoStopAt": r.auto_stop_at,
                "autoStartAt": r.auto_start_at,
                "savedSegments": saved,
                "uploading": r.uploading,
                "online": g.online,
                "sys": r.sys,
                "sysErr": if r.sys.is_empty() { String::new() } else { self.shared.sys_err.lock().unwrap().clone() },
            },
            "mics": g.mics,
            "mic": mic,
            "autostart": g.autostart,
            // 这台电脑能不能录电脑声音（macOS 14.2 以下不能）：网课开录前提示戴耳机还是外放
            "sysOk": crate::sysaudio::supported(),
            "fab": !g.cfg.hide_fab,
            "toast": g.toast,
            "selectedLessonId": g.selected,
            "version": self.app.package_info().version.to_string(),
            "updateReady": g.update_ready,
            "updateNotes": g.update_notes,
            "updatePhase": g.update_phase,
            "updateIdle": self.update_idle(g, r, now),
        })
    }

    pub fn state_now(&self) -> Value {
        let g = self.lock();
        let now = now_ms();
        let r = self.rec_view(&g, now);
        self.state_json(&g, &r, now)
    }

    fn update_idle(&self, g: &Inner, r: &RecView, now: i64) -> bool {
        update_idle(now, &g.lessons, r.mode, crate::diar::busy(now))
    }

    /// 「立即更新」前的检查，和弹窗、按钮变灰用同一条规则
    pub fn can_update_now(&self) -> bool {
        let g = self.lock();
        let now = now_ms();
        let r = self.rec_view(&g, now);
        self.update_idle(&g, &r, now)
    }

    fn tray_status(&self, g: &Inner, r: &RecView, now: i64) -> String {
        if g.cfg.token.is_none() {
            return "未登录 · 打开菁仕课堂登录".into();
        }
        if let Some(a) = &g.active {
            if r.paused {
                return format!("❚❚ 已暂停 · 已录 {} · {}", hms(r.sec), a.lesson.title);
            }
            return format!("● 录制中 {} · {}", hms(r.sec), a.lesson.title);
        }
        let today = chrono::Utc::now().with_timezone(&shanghai()).format("%Y-%m-%d").to_string();
        let todays = g.lessons.iter().filter(|l| l.date == today);
        if let Some(l) = todays.clone().filter(|l| eligible(l, &g.ended) && l.start_at > now).min_by_key(|l| l.start_at) {
            return format!("下一节 {} · {} · 自动录制", l.start, l.title);
        }
        match todays.filter(|l| l.status == "done" && !l.copied).count() {
            0 => "今天的课都结束了".into(),
            n => format!("今天的课都结束了 · {n} 节总结未发送"),
        }
    }

    fn view(&self, g: &mut Inner, now: i64) -> View {
        let r = self.rec_view(g, now);
        let preview = r.mode == "pre" || g.preview_ui;
        if preview != g.preview_on {
            g.preview_on = preview;
            let _ = self.rec.send(Msg::Preview(preview));
        }
        let state = self.state_json(g, &r, now);
        let idle = self.update_idle(g, &r, now);
        // 计时由 Web 端从上次快照本地累加，秒数变化本身不推送，否则录音时每秒整份快照重发、三个窗口整页重绘
        let mut key = state.clone();
        if let Some(rec) = key.get_mut("rec").and_then(Value::as_object_mut) {
            rec.remove("sec");
            rec.remove("pausedSec");
            rec.remove("endLeft");
        }
        let s = key.to_string();
        let changed = s != g.last_json;
        g.last_json = s;
        g.selected = None; // 「选中某节课」只随一次快照发出
        let pill = matches!(r.mode, "pre" | "recording" | "paused" | "confirm" | "warn" | "quiet" | "ending" | "processing" | "naming");
        View {
            state: changed.then_some(state),
            status: self.tray_status(g, &r, now),
            title: if r.paused { "已暂停".into() } else if g.active.is_some() { hms(r.sec).trim_start_matches("00:").to_string() } else { String::new() },
            recording: g.active.is_some(),
            paused: r.paused,
            pill,
            naming: r.mode == "naming",
            // 有胶囊时胶囊就是入口，悬浮按钮让位
            fab: g.cfg.token.is_some() && !g.cfg.hide_fab && !pill,
            toast: g.toast.is_some(),
            update: g.update_ready.is_some() && show_update(g.update_phase, idle, now >= g.update_snooze, g.toast.is_some()),
            update_item: g.update_ready.as_ref().map(|v| if idle { (format!("更新到 {v}"), true) } else { (format!("下课后可更新到 {v}"), false) }),
        }
    }

    /// 重新计算快照并同步到 Web / 托盘 / 窗口。不要在主线程调用。
    pub fn publish(self: &Arc<Self>) {
        let v = {
            let mut g = self.lock();
            self.view(&mut g, now_ms())
        };
        self.apply(v);
    }

    fn apply(self: &Arc<Self>, v: View) {
        if let Some(s) = v.state {
            let _ = self.app.emit("app-state", s);
        }
        let mut ui = self.ui.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tray) = self.app.tray_by_id("main") {
            if ui.status_item.is_none() || ui.recording != v.recording || ui.paused != v.paused || ui.update_item != v.update_item {
                match build_menu(&self.app, &v.status, v.recording, v.paused, v.update_item.as_ref()) {
                    Ok((menu, item)) => {
                        let _ = tray.set_menu(Some(menu));
                        ui.status_item = Some(item);
                        ui.recording = v.recording;
                        ui.paused = v.paused;
                        ui.update_item = v.update_item.clone();
                        ui.status = v.status.clone();
                    }
                    Err(e) => eprintln!("[tray] menu: {e}"),
                }
            }
            if ui.status != v.status {
                if let Some(item) = &ui.status_item {
                    let _ = item.set_text(&v.status);
                }
                ui.status = v.status;
            }
            if ui.title != v.title {
                #[cfg(target_os = "macos")]
                let _ = tray.set_title(Some(&v.title));
                ui.title = v.title;
            }
        }
        if v.pill != ui.pill {
            ui.pill = v.pill;
            if let Some(w) = self.app.get_webview_window("pill") {
                if v.pill {
                    let _ = w.show();
                } else {
                    // 让胶囊先播完淡出动画再藏窗口
                    let me = self.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(450)).await;
                        if !me.ui.lock().unwrap_or_else(|e| e.into_inner()).pill {
                            let _ = w.hide();
                        }
                    });
                }
            }
        }
        if v.naming != ui.naming {
            ui.naming = v.naming;
            // 填主题要打字：胶囊窗口平时不抢焦点，这时主动拿焦点
            if let (true, Some(w)) = (v.naming, self.app.get_webview_window("pill")) {
                let _ = w.set_focus();
            }
        }
        if v.fab != ui.fab {
            ui.fab = v.fab;
            if let Some(w) = self.app.get_webview_window("fab") {
                let _ = if v.fab { w.show() } else { w.hide() };
            }
        }
        if v.toast != ui.toast {
            ui.toast = v.toast;
            // 仅在关闭时立即隐藏；显示由前端排版量高后调用 fit_toast 定位并 show，彻底消除先亮后缩闪跳
            if !v.toast {
                if let Some(w) = self.app.get_webview_window("toast") {
                    let _ = w.hide();
                }
            }
        }
        if v.update != ui.update {
            ui.update = v.update;
            if let Some(w) = self.app.get_webview_window("update") {
                let _ = if v.update { w.center().and_then(|_| w.show()) } else { w.hide() };
            }
        }
    }

    // ---------- 供 commands 使用 ----------

    pub fn start_recording(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let now = now_ms();
        {
            let mut g = self.lock();
            if let Some(a) = &g.active {
                return if a.lesson.id == id { Ok(()) } else { Err("正在录制另一节课，请先结束".into()) };
            }
            let l = g.lessons.iter().find(|l| l.id == id).cloned().ok_or("课表里没有这节课")?;
            if matches!(l.status.as_str(), "done" | "processing" | "failed" | "empty") || self.lesson_dir(id).and_then(|d| recorder::read(&d).ok()).is_some_and(|lf| g.finished_by_me(id, &lf)) {
                return Err("这节课已经录完了".into());
            }
            if now < l.start_at - MANUAL_EARLY {
                return Err("最早可以提前 30 分钟开始录制".into());
            }
            self.start_session(&mut g, l, now)?;
        }
        self.publish();
        Ok(())
    }

    /// 老师在 App 里删掉一节课：只在本机隐藏，不改课表。正在录就停掉，本机录音整个删掉（不再上传、不出总结）；
    /// 云端已收到部分录音的，记进 discard，由 cloud::discard_pending 通知云端放弃（否则云端过两小时会用已有分段出报告）。
    pub fn delete_lesson(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let dir = self.lesson_dir(id).ok_or("课程编号无效")?;
        let now = now_ms();
        {
            let mut g = self.lock();
            // 只能删当前老师列表里看得到的（别的老师、升级前说不清归属的本机录音不在列表里，也删不了）
            if !g.merged().iter().any(|l| l.id == id) {
                return Err("没有找到这节课".into());
            }
            if g.active.as_ref().is_some_and(|a| a.lesson.id == id) {
                self.stop_session(&mut g, now);
                g.processing_until = None;
            }
            if g.naming.as_ref().is_some_and(|(n, _)| n == id) {
                g.naming = None;
            }
            // 本机录音只有录的那位老师能删：课改派给 B 后，B 删掉自己列表里这节课只是隐藏，A 的录音还在
            let mine = dir.exists() && recorder::read(&dir).is_ok_and(|lf| g.owns_local(id, &lf.owner));
            // 要不要通知云端放弃：合并反馈、我的本机录音、或云端（按当前老师查的）显示还在处理。别人的录音只隐藏，不替他放弃
            let cloud = is_merged(id) || mine || g.merged().iter().any(|l| l.id == id && matches!(l.status.as_str(), "recording" | "processing"));
            if mine {
                crate::diar::kill(id, None); // 还在收尾的分人进程别再往删掉的目录里写
                std::fs::remove_dir_all(&dir).map_err(|e| format!("删除本机录音失败：{e}"))?;
            }
            if mine || !dir.exists() {
                g.orphans.retain(|(o, _)| o != id);
                g.ended.remove(id);
                g.local.remove(id);
                g.verified.remove(id);
                g.unsent.remove(id);
                g.upload_failures.remove(id);
                g.shared.remove(id);
            }
            g.lessons.retain(|l| l.id != id);
            g.adhoc.remove(id);
            if g.toast.as_ref().is_some_and(|t| t["lessonId"] == id) {
                g.toast = None;
            }
            g.cfg.hidden.retain(|_, t| now - *t < 30 * 24 * HOUR);
            g.cfg.hidden.insert(id.into(), now);
            if cloud && !g.cfg.discard.iter().any(|d| d == id) {
                g.cfg.discard.push(id.into());
                let owner = g.owner_now();
                g.cfg.discard_owner.insert(id.into(), owner);
            }
            self.save_cfg(&g.cfg);
        }
        self.publish();
        Ok(())
    }

    pub fn with_active(self: &Arc<Self>, f: impl FnOnce(&Core, &mut Inner, i64)) {
        {
            let mut g = self.lock();
            f(self, &mut g, now_ms());
        }
        self.publish();
    }

    /// 胶囊问「是否结束」时点了「继续录」：当作刚听到说话，重新按声音判断（不超过下课后 30 分钟）；暂停着的也接着录
    pub fn keep_going(&self, g: &mut Inner, now: i64) {
        if g.active.is_some() {
            self.shared.voice_at.store(now, Ordering::Relaxed);
            self.unpause(g, now);
        }
    }

    /// 暂停：录音线程照常切段、写静音，时间轴不断；「已录」停表
    pub fn pause(&self, g: &mut Inner, now: i64) {
        if let Some(a) = g.active.as_mut() {
            a.confirm = false;
            if a.paused_at.is_none() {
                a.paused_at = Some(now);
                a.nudge = Nudge::default();
                self.shared.pauses.lock().unwrap().push((now, i64::MAX));
                self.shared.paused.store(true, Ordering::Relaxed);
                if let Some(dir) = self.lesson_dir(&a.lesson.id) {
                    if let Err(e) = recorder::update(&dir, |lf| lf.paused_at = Some(now)) {
                        eprintln!("[engine] pause {}: {e}", a.lesson.id);
                    }
                }
            }
        }
    }

    /// 继续录（也用于收起「结束？」确认）：这段暂停记进 lesson.json，finish 时报给云端
    pub fn unpause(&self, g: &mut Inner, now: i64) {
        let Some(a) = g.active.as_mut() else { return };
        a.confirm = false;
        let Some(from) = a.paused_at.take() else { return };
        a.paused_ms += now - from;
        a.pauses.push((from, now));
        a.nudge = Nudge::default();
        if let Some(dir) = self.lesson_dir(&a.lesson.id) {
            if let Err(e) = recorder::update(&dir, |lf| {
                lf.pauses.push((from, now));
                lf.paused_at = None;
            }) {
                eprintln!("[engine] pause {}: {e}", a.lesson.id);
            }
        }
        if g.toast.as_ref().is_some_and(|t| t["kind"] == "pause") {
            g.toast = None;
        }
        // 记完账再放开：暂停时段按真正的开始、结束时间交给录音线程，采集时间落在里面的声音都写静音
        self.end_pause_span(now);
        self.shared.paused.store(false, Ordering::Relaxed);
    }

    /// 正在暂停的那段（结束是 i64::MAX）收尾
    fn end_pause_span(&self, now: i64) {
        if let Some(last) = self.shared.pauses.lock().unwrap().last_mut().filter(|p| p.1 == i64::MAX) {
            last.1 = now;
        }
    }

    /// 网课提醒里点了「去设置」：老师改完授权回来，录音线程十几秒后重开一次电脑声音
    pub fn retry_sys(&self) {
        let _ = self.rec.send(Msg::SysRetry);
    }

    /// 网课「没录到电脑里的声音」提醒点了「知道了」：这节课不再提醒
    pub fn dismiss_sys(&self, g: &mut Inner) {
        if let Some(a) = g.active.as_mut() {
            a.sys_ack_at = now_ms();
        }
    }

    /// 暂停提醒里点了「还在聊」：这次暂停不再提醒
    pub fn still_chatting(&self, g: &mut Inner) {
        if let Some(a) = g.active.as_mut() {
            a.nudge.quiet = true;
            a.nudge.showing = "";
        }
        if g.toast.as_ref().is_some_and(|t| t["kind"] == "pause") {
            g.toast = None;
        }
    }

    /// 每秒看一次暂停，满 10 分钟的那次同时弹通知
    fn check_pause(&self, g: &mut Inner, now: i64) {
        let Some(a) = g.active.as_mut() else { return };
        let Some(from) = a.paused_at else { return };
        if a.nudge.step(now, from, self.shared.voice_at.load(Ordering::Relaxed)) {
            let id = a.lesson.id.clone();
            g.toast = Some(json!({ "lessonId": id, "kind": "pause", "title": "已经暂停 10 分钟了", "body": "回来上课记得点「继续录」，暂停的这段不会录音" }));
        }
    }

    pub fn switch_mic(self: &Arc<Self>, name: String) {
        {
            let mut g = self.lock();
            g.cfg.mic = name.clone();
            self.save_cfg(&g.cfg);
            if let Some(a) = g.active.as_mut() {
                a.mic_since = now_ms(); // 换麦后重新计算「2 分钟无声」
            }
        }
        self.shared.heard.store(false, Ordering::Relaxed);
        *self.shared.mic.lock().unwrap() = name.clone();
        let _ = self.rec.send(Msg::Mic(name));
        self.publish();
    }

    pub fn refresh_mics(self: &Arc<Self>) {
        let (mics, default) = recorder::list_mics();
        {
            let mut g = self.lock();
            g.mics = mics;
            g.default_mic = default;
        }
        self.publish();
    }

    pub fn logout(self: &Arc<Self>) {
        {
            let mut g = self.lock();
            self.stop_session(&mut g, now_ms());
            clear_auth(&mut g);
            self.save_cfg(&g.cfg);
        }
        self.publish();
    }

    /// 401：只清掉这次请求用的那个 token（期间可能已经重新登录），不打断正在进行的录音。
    pub fn expire_token(self: &Arc<Self>, token: &str) {
        {
            let mut g = self.lock();
            if g.cfg.token.as_deref() != Some(token) {
                return;
            }
            clear_auth(&mut g);
            self.save_cfg(&g.cfg);
        }
        self.publish();
    }

    /// 合上的课：开始 / 结束等另一位老师（见 cloud::shared_done）
    pub fn set_shared(self: &Arc<Self>, id: &str, on: bool) {
        let changed = {
            let mut g = self.lock();
            if on { g.shared.insert(id.to_string()) } else { g.shared.remove(id) }
        };
        if changed {
            self.publish();
        }
    }

    pub fn set_progress(self: &Arc<Self>, id: &str, bytes: (u64, u64)) {
        let changed = self.lock().progress.insert(id.to_string(), bytes) != Some(bytes);
        if changed {
            self.publish();
        }
    }

    /// 还有录音没传到云端（正在录的也算）：退出前要问一下。返回 (正在录, 没传完的分钟数)
    pub fn unsent_minutes(&self) -> Option<(bool, i64)> {
        let g = self.lock();
        let recording = g.active.is_some();
        let ids: Vec<&String> = g.unsent_mine().into_iter().chain(g.active.as_ref().map(|a| &a.lesson.id)).collect();
        if ids.is_empty() {
            return None;
        }
        let left: u64 = ids.iter().filter_map(|id| g.progress.get(*id)).map(|(up, total)| total.saturating_sub(*up)).sum();
        Some((recording, ((left / 4000) as i64 + 59) / 60))
    }

    pub fn set_online(self: &Arc<Self>, online: bool) {
        let changed = {
            let mut g = self.lock();
            std::mem::replace(&mut g.online, online) != online
        };
        if changed {
            self.publish();
        }
    }

    /// 知道账号标识以后：把这次登录里还不知道标识时开录的课（owner = session:<随机数>）归到本人。退出登录后随机数作废，别人认领不了
    pub fn claim_session(&self) {
        let mut g = self.lock();
        let me = g.teacher_id();
        if me.is_empty() || g.cfg.session_nonce.is_empty() {
            return;
        }
        let pending = format!("session:{}", g.cfg.session_nonce);
        // 那时删掉、还没通知云端放弃的课，也改记到本人名下（否则 discard_pending 认不出来，永远发不出去）
        for owner in g.cfg.discard_owner.values_mut().filter(|o| **o == pending) {
            owner.clone_from(&me);
        }
        let ids: Vec<String> = g.local.iter().filter(|(_, r)| r.owner == pending).map(|(id, _)| id.clone()).collect();
        let active = g.active.as_ref().map(|a| a.lesson.id.clone());
        for id in ids.into_iter().chain(active) {
            let Some(dir) = self.lesson_dir(&id) else { continue };
            if recorder::update(&dir, |lf| if lf.owner == pending { lf.owner.clone_from(&me) }).is_ok() {
                if let Some(r) = g.local.get_mut(&id) {
                    r.owner.clone_from(&me);
                }
            }
        }
    }

    /// 登录后：held/ 里属于当前老师、原位置空着的录音放回 recordings/，接着上传、能回听
    pub fn take_back_held(&self) {
        let mut g = self.lock();
        for (id, lf) in take_back(&self.dir, &g) {
            if !lf.finished && lf.failed.is_none() {
                g.unsent.insert(id.clone());
            }
            if lf.shared_at.is_some() && !lf.finished {
                g.shared.insert(id.clone());
            }
            g.ended.insert(id.clone());
            if let Some(r) = LocalRec::of(&lf) {
                g.local.insert(id, r);
            }
        }
        drop(g);
        self.shared.kick_upload.notify_one();
    }

    /// 切回窗口、点开整理中的课时调用：有课在整理就拉一次；30 秒内刚拉过，就在满 30 秒时补拉一次（只排一次）。不定时查
    pub fn status_if_stale(self: &Arc<Self>) {
        if !self.lock().merged().iter().any(|l| l.status == "processing") {
            return;
        }
        let wait = 30_000 - (now_ms() - self.last_status_fetch.load(Ordering::Relaxed));
        if wait <= 0 {
            self.request_status();
        } else if !self.status_deferred.swap(true, Ordering::Relaxed) {
            let me = self.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait as u64)).await;
                me.status_deferred.store(false, Ordering::Relaxed);
                me.status_if_stale();
            });
        }
    }

    pub fn request_status(&self) {
        self.foreground_fetch.store(true, Ordering::Relaxed);
        self.kick_fetch.notify_one();
    }

    /// 只有前台拉取的状态可以覆盖已经取得的报告。期间换了账号则丢弃响应。
    pub fn set_lessons(self: &Arc<Self>, generation: u32, mut lessons: Vec<Lesson>, with_status: bool) {
        {
            let mut g = self.lock();
            if g.login_gen != generation {
                return;
            }
            self.last_fetch.store(now_ms(), Ordering::Relaxed);
            if with_status {
                self.last_status_fetch.store(now_ms(), Ordering::Relaxed);
            } else {
                keep_lesson_status(&mut lessons, &g.lessons);
            }
            let before: HashMap<String, (String, bool)> = g.merged().into_iter().map(|l| (l.id, (l.status, l.summary.is_some()))).collect();
            g.lessons = lessons.into_iter().filter(|l| !g.cfg.hidden.contains_key(&l.id)).collect();
            // 课表里第一次出现网课：趁没在录，先让 macOS 弹「录制电脑音频」授权，免得上课时才弹、老师顾不上点
            if cfg!(target_os = "macos") && !g.cfg.sys_asked && g.active.is_none() && g.lessons.iter().any(|l| l.online_class && l.status == "upcoming") {
                g.cfg.sys_asked = true;
                self.save_cfg(&g.cfg);
                let _ = self.rec.send(Msg::SysProbe);
            }
            // 总结第一次出现时提醒（0.1.16 起总结先于学情，状态可能还是 processing）；
            // 不覆盖正在显示的 pause 提醒；多课同时出总结时确定性优先有 AI 提醒的课
            let has_pause = g.toast.as_ref().is_some_and(|t| t["kind"] == "pause");
            if !has_pause {
                let merged = g.merged();
                if let Some(toast) = pick_summary_toast(&merged, &before) {
                    g.toast = Some(toast);
                }
            }
        }
        self.publish();
    }
}

fn same_student_identity(a: &Lesson, b: &Lesson) -> bool {
    if !a.student_ids.is_empty() || !b.student_ids.is_empty() {
        return !a.student_ids.is_empty() && a.student_ids == b.student_ids;
    }
    a.student.trim() == b.student.trim()
}

fn keep_lesson_status(schedule: &mut Vec<Lesson>, previous: &[Lesson]) {
    let by_id: HashMap<_, _> = previous.iter().filter(|lesson| lesson.kind.is_none()).map(|lesson| (&lesson.id, lesson)).collect();
    for lesson in schedule.iter_mut() {
        if let Some(old) = by_id.get(&lesson.id) {
            if same_student_identity(old, lesson) && !matches!(old.status.as_str(), "upcoming" | "cancelled") {
                lesson.status.clone_from(&old.status);
                lesson.topic.clone_from(&old.topic);
                lesson.summary.clone_from(&old.summary);
                lesson.phase.clone_from(&old.phase);
                lesson.recorded = old.recorded;
                lesson.report_url.clone_from(&old.report_url);
                lesson.copied = old.copied;
                lesson.risk_count = old.risk_count;
                lesson.unmergeable = old.unmergeable;
            }
        }
    }
    schedule.extend(previous.iter().filter(|lesson| lesson.kind.is_some()).cloned());
}

fn clear_auth(g: &mut Inner) {
    g.cfg.token = None;
    g.cfg.teacher = None;
    g.cfg.session_nonce.clear();
    g.lessons.clear();
    g.toast = None;
    g.logging_in = false;
    g.login_gen += 1;
}

fn build_menu(app: &AppHandle, status: &str, recording: bool, paused: bool, update: Option<&(String, bool)>) -> tauri::Result<(Menu<Wry>, MenuItem<Wry>)> {
    let status = MenuItem::with_id(app, "status", status, false, None::<&str>)?;
    let up = update.map(|(text, on)| MenuItem::with_id(app, "install", text, *on, None::<&str>)).transpose()?;
    let s0 = PredefinedMenuItem::separator(app)?;
    let open = MenuItem::with_id(app, "open", "打开菁仕课堂", true, None::<&str>)?;
    let risks = MenuItem::with_id(app, "risks", "打开课堂回看 ↗", true, None::<&str>)?;
    let pause = if paused { MenuItem::with_id(app, "resume", "继续录制", true, None::<&str>)? } else { MenuItem::with_id(app, "pause", "暂停录制", true, None::<&str>)? };
    let stop = MenuItem::with_id(app, "stop", "结束录制…", true, None::<&str>)?;
    let adhoc = MenuItem::with_id(app, "adhoc", "随时录制", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "设置…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let (s1, s2) = (PredefinedMenuItem::separator(app)?, PredefinedMenuItem::separator(app)?);
    let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![&status, &s1];
    if let Some(up) = &up {
        items.extend([up as &dyn IsMenuItem<Wry>, &s0]);
    }
    items.extend([&open as &dyn IsMenuItem<Wry>, &risks]);
    if recording {
        items.extend([&pause as &dyn IsMenuItem<Wry>, &stop]);
    } else {
        items.push(&adhoc);
    }
    items.extend([&settings as &dyn IsMenuItem<Wry>, &s2, &quit]);
    Ok((Menu::with_items(app, &items)?, status))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recorder::{LessonFile, Resampler, Segment};

    const T0: i64 = 1_760_515_200_000; // 某天 16:00

    fn lesson(id: &str, start: i64, mins: i64, status: &str) -> Lesson {
        Lesson { id: id.into(), start_at: start, end_at: start + mins * MIN, status: status.into(), ..Default::default() }
    }

    #[test]
    fn sys_state_waits_warns_and_rewarns_after_reset() {
        let at = |heard, last, reset, ack| SysAt { heard, last, reset, ack };
        let start = T0 + 3 * MIN; // 自动开录比上课早 3 分钟
        // 学生还没进会议：开课后 5 分钟内不提醒（开录到开课这 3 分钟不算）
        assert_eq!(sys_state(false, at(0, 0, T0, 0), start, &[], None, start + 4 * MIN), "wait");
        assert_eq!(sys_state(false, at(0, 0, T0, 0), start, &[], None, start + 5 * MIN), "warn");
        // 观察时间里的暂停不算（结束了的、正在暂停的都扣）
        assert_eq!(sys_state(false, at(0, 0, T0, 0), start, &[(start + MIN, start + 3 * MIN)], None, start + 6 * MIN), "wait");
        assert_eq!(sys_state(false, at(0, 0, T0, 0), start, &[], Some(start + 4 * MIN), start + 6 * MIN), "wait");
        // 重新判断之前的暂停不扣：先暂停 10 分钟、恢复后换了设备，提醒照样在换设备 5 分钟后出现
        let reset = start + 20 * MIN;
        assert_eq!(sys_state(false, at(0, 0, reset, 0), start, &[(start, start + 10 * MIN)], None, reset + 5 * MIN), "warn");
        // 最近 5 分钟听到过就是在录；很久没声音不说在录，也不提醒（学生可能只是没说话）
        assert_eq!(sys_state(false, at(T0 + MIN, start + 20 * MIN, T0, 0), start, &[], None, start + 22 * MIN), "on");
        assert_eq!(sys_state(false, at(T0 + MIN, start + 20 * MIN, T0, 0), start, &[], None, start + 26 * MIN), "wait");
        // 打不开马上提醒，不等 5 分钟
        assert_eq!(sys_state(true, at(0, 0, T0, 0), start, &[], None, T0 + 1000), "warn");
        // 点了「知道了」：悬停改写「没录到」；之后换设备重新判断，又没声音还会再提醒
        assert_eq!(sys_state(false, at(0, 0, T0, start + 6 * MIN), start, &[], None, start + 7 * MIN), "miss");
        assert_eq!(sys_state(false, at(0, 0, reset, start + 6 * MIN), start, &[], None, reset + 4 * MIN), "wait");
        assert_eq!(sys_state(false, at(0, 0, reset, start + 6 * MIN), start, &[], None, reset + 5 * MIN), "warn");
    }

    #[test]
    fn online_class_flag_reaches_lesson_and_lesson_json() {
        // 云端 /lessons 给的是 onlineClass；改名对不上整个功能就悄悄不生效
        let l: Lesson = serde_json::from_value(serde_json::json!({ "id": "recNet", "startAt": T0, "endAt": T0 + MIN, "status": "upcoming", "onlineClass": true })).unwrap();
        assert!(l.online_class);
        let back = serde_json::to_value(&l).unwrap();
        assert_eq!(back["onlineClass"], true);
        // 面授课不写这个字段，旧的 lesson.json 没有它也能读
        let face: Lesson = serde_json::from_value(serde_json::json!({ "id": "recFace", "startAt": T0, "endAt": T0 + MIN, "status": "upcoming" })).unwrap();
        assert!(!face.online_class && serde_json::to_value(&face).unwrap().get("onlineClass").is_none());
    }

    fn rec(owner: &str, l: Lesson) -> LocalRec {
        LocalRec { owner: owner.into(), sec: 3000, note: "", lesson: l, finished: false }
    }

    #[test]
    fn reassigned_lesson_does_not_show_previous_teachers_upload_state() {
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "王老师", "id": "id-b" }));
        g.online = true;
        // A 在这台电脑上录过、还没传完；课改派给了 B
        g.lessons = vec![lesson("recShared", T0, 60, "upcoming")];
        g.local.insert("recShared".into(), rec("id-a", lesson("recShared", T0, 60, "upcoming")));
        g.ended.insert("recShared".into());
        g.unsent.insert("recShared".into());
        g.upload_backoff.insert("recShared".into(), (T0, 2, "上传超时"));
        g.last_id = Some("recShared".into());
        let l = g.merged().into_iter().find(|l| l.id == "recShared").unwrap();
        assert_eq!((l.status.as_str(), l.pending_upload, l.local_sec), ("upcoming", false, 0));
        assert!(l.upload_issue.is_empty());
        assert!(!g.local_mine("recShared"));
        assert!(g.unsent_mine().is_empty(), "B 退出时不会因为 A 没传完的录音被拦");
        g.local.insert("recMine".into(), rec("id-b", lesson("recMine", T0, 60, "upcoming")));
        g.unsent.insert("recMine".into());
        assert_eq!(g.unsent_mine(), vec!["recMine"]);
        g.upload_backoff.insert("recMine".into(), (T0, 2, "上传超时"));
        assert_eq!(g.merged().iter().find(|l| l.id == "recMine").unwrap().upload_issue, "上传超时");
    }

    #[test]
    fn shared_lesson_waits_without_showing_uploading_and_done_stays_done() {
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "李老师", "id": "id-b" }));
        g.online = true;
        g.lessons = vec![lesson("recCo", T0, 60, "processing")];
        g.local.insert("recCo".into(), rec("id-b", lesson("recCo", T0, 60, "processing")));
        g.end_local("recCo", false);
        g.last_id = Some("recCo".into());
        assert!(g.uploading());
        // 合上的课另一位老师先建了档：等云端接管窗口期间不说「正在上传」，界面写「另一位老师在录」
        g.shared.insert("recCo".into());
        assert!(!g.uploading());
        let l = g.merged().into_iter().find(|l| l.id == "recCo").unwrap();
        assert!(l.shared_wait && l.pending_upload, "录音还留在本机、没交给云端");
        assert_eq!(serde_json::to_value(&l).unwrap()["sharedWait"], true);
        // 录制中云端第二次说不要（本机已记完成）：停录时不再放回待上传，下课后不会一直「正在上传」
        g.end_local("recDone", true);
        assert!(g.ended.contains("recDone") && !g.unsent.contains("recDone"));
    }

    #[test]
    fn start_and_resume_only_touch_my_own_recordings() {
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "王老师", "id": "id-b" }));
        g.cfg.token = Some("t".into());
        let lf = |owner: &str, finished: bool| LessonFile { owner: owner.into(), started_at: T0, finished, ..Default::default() };
        // 手动开录：A 已经录完、课改派给 B → B 能开录（A 的先挪走）；B 自己录完的 → 不能再录
        assert!(!g.finished_by_me("recX", &lf("id-a", true)));
        assert!(g.needs_hold("recX", &lf("id-a", true)));
        assert!(g.finished_by_me("recX", &lf("id-b", true)));
        assert!(!g.needs_hold("recX", &lf("id-b", false)), "自己没录完的接着录");
        assert!(g.needs_hold("recX", &lf("", true)), "升级前的、已经传完的：挪走，新录的才会上传");
        assert!(!g.needs_hold("recX", &lf("", false)), "升级前没传完的：照旧续录");
        // 续录：只续当前老师的；退出登录后谁的都不续
        assert!(g.may_resume("recX", &lf("id-b", false)));
        assert!(!g.may_resume("recX", &lf("id-a", false)));
        g.cfg.token = None;
        assert!(!g.may_resume("recX", &lf("id-b", false)));
    }

    #[test]
    fn reassigned_lesson_recording_goes_to_its_own_folder() {
        let root = std::env::temp_dir().join(format!("jingshi-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("recordings").join("recShared");
        let l = lesson("recShared", T0, 60, "upcoming");
        // A 录了一段、还没传完
        recorder::begin(&dir, &l, "id-a", T0, T0 + 70 * MIN).unwrap();
        std::fs::write(recorder::seg_path(&dir, 1), b"aaa").unwrap();
        recorder::end(&dir, T0 + MIN).unwrap();
        // 课改派给 B，B 开录：A 的目录先挪走，B 从空目录开始
        let held = hold(&root, &dir, "recShared", T0 + 2 * MIN).unwrap();
        assert!(!dir.exists());
        recorder::begin(&dir, &l, "id-b", T0 + 2 * MIN, T0 + 70 * MIN).unwrap();
        assert_eq!(recorder::read(&dir).unwrap().owner, "id-b");
        assert_eq!(recorder::read(&held).unwrap().owner, "id-a", "A 的录音原样在 held/");
        assert!(recorder::seg_path(&held, 1).exists());
        // A 登录时 B 的还在原位置：不放回（原位置被占着）
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "A 老师", "id": "id-a" }));
        assert!(take_back(&root, &g).is_empty());
        // B 的传完清理掉以后，A 再登录就放回来
        std::fs::remove_dir_all(&dir).unwrap();
        let back = take_back(&root, &g);
        assert_eq!(back.len(), 1);
        assert_eq!(recorder::read(&dir).unwrap().owner, "id-a");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn offline_restart_restores_my_local_lessons_only() {
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "王老师", "id": "id-b" }));
        // 断网重启：课表还没拉到。已经传完的、还没传完的都放回来；别人的、升级前没有 owner 的不放
        g.local.insert("recDone".into(), LocalRec { finished: true, ..rec("id-b", lesson("recDone", T0, 60, "upcoming")) });
        g.local.insert("recPending".into(), rec("id-b", lesson("recPending", T0, 60, "upcoming")));
        g.unsent.insert("recPending".into());
        g.local.insert("recOther".into(), rec("id-a", lesson("recOther", T0, 60, "upcoming")));
        g.local.insert("recLegacy".into(), rec("", lesson("recLegacy", T0, 60, "upcoming")));
        let legacy = Lesson { kind: Some("adhoc".into()), ..lesson("adhoc-00000000000000bb", T0, 30, "processing") };
        g.adhoc.insert(legacy.id.clone(), legacy.clone());
        g.local.insert(legacy.id.clone(), rec("", legacy));
        let v = g.merged();
        let status = |id: &str| v.iter().find(|l| l.id == id).map(|l| l.status.clone());
        assert_eq!(status("recDone").as_deref(), Some("done"));
        assert_eq!(status("recPending").as_deref(), Some("processing"));
        assert_eq!(status("recOther"), None);
        assert_eq!(status("recLegacy"), None);
        assert_eq!(status("adhoc-00000000000000bb"), None, "升级前的随时录制不从本机列出");
        // 本人已命名、已传完的随时录制：断网时显示完成，不说「整理中」
        let mine = Lesson { kind: Some("adhoc".into()), ..lesson("adhoc-00000000000000cc", T0, 30, "upcoming") };
        g.adhoc.insert(mine.id.clone(), mine.clone());
        g.local.insert(mine.id.clone(), LocalRec { finished: true, ..rec("id-b", mine) });
        g.ended.insert("adhoc-00000000000000cc".into());
        assert_eq!(g.merged().iter().find(|l| l.id == "adhoc-00000000000000cc").map(|l| l.status.as_str()), Some("done"));
        // 上一位老师没填主题就退出：下一位老师看不到填主题
        g.naming = Some(("adhoc-00000000000000bb".into(), T0));
        assert!(g.naming_mine().is_none());
        g.naming = Some(("adhoc-00000000000000cc".into(), T0));
        assert_eq!(g.naming_mine().map(String::as_str), Some("adhoc-00000000000000cc"));
        // 联网拉到课表后：只补还没传完的，课表上删掉了的已完成课不复活
        g.online = true;
        g.lessons = vec![lesson("recSomething", T0, 60, "upcoming")];
        let v = g.merged();
        assert!(v.iter().any(|l| l.id == "recPending"));
        assert!(!v.iter().any(|l| l.id == "recDone"));
    }

    #[test]
    fn local_audio_belongs_to_its_teacher_only() {
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "王老师", "id": "id-b" }));
        g.cfg.session_nonce = "n2".into();
        g.lessons = vec![Lesson { recorded: true, ..lesson("recLegacyMine", T0, 60, "processing") }, lesson("recReassigned", T0, 60, "processing")];
        assert!(g.owns_local("x", "id-b"));
        assert!(!g.owns_local("x", "id-a"), "同名的另一位老师");
        assert!(!g.owns_local("x", "session:n1"), "上一次登录（已退出）时暂记的");
        assert!(!g.owns_local("recLegacyMine", ""), "升级前的录音不回放");
        assert!(g.may_upload("recReassigned", ""), "升级前的课表课照旧上传（云端按课表和第一台电脑把关）");
        g.lessons.push(Lesson { recorded: true, ..lesson("adhoc-0000000000000002", T0, 30, "processing") });
        assert!(g.may_upload("adhoc-0000000000000002", ""), "升级前的随时录制：云端已有我的录课记录");
        assert!(!g.may_upload("adhoc-0000000000000001", ""), "升级前的随时录制：云端没见过就不传");
        assert!(!g.may_upload("x", "id-a"));
        g.cfg.teacher = Some(serde_json::json!({ "name": "王老师" })); // 老版本登录、还没拿到标识
        assert_eq!(g.owner_now(), "session:n2");
        assert!(g.owns_local("x", "session:n2"));
        g.cfg.session_nonce.clear(); // 退出登录
        assert!(!g.owns_local("x", "session:n2"));
    }

    #[test]
    fn merged_shows_local_audio_and_hides_other_teachers() {
        let mut g = Inner::default();
        g.cfg.teacher = Some(serde_json::json!({ "name": "王老师", "id": "id-b" }));
        let mine = lesson("recMine", T0, 60, "upcoming");
        g.lessons = vec![Lesson { status: "processing".into(), ..mine.clone() }];
        g.local.insert("recMine".into(), LocalRec { note: "tail", ..rec("id-b", mine) });
        // 断网重启：课表没拉到，本机还没传完的这节从本机记录放回列表
        let offline = lesson("recOffline", T0, 60, "upcoming");
        g.local.insert("recOffline".into(), rec("id-b", offline));
        g.unsent.insert("recOffline".into());
        // 别人的随时录制：不显示
        let other = Lesson { kind: Some("adhoc".into()), ..lesson("adhoc-00000000000000aa", T0, 30, "processing") };
        g.adhoc.insert(other.id.clone(), other.clone());
        g.local.insert(other.id.clone(), rec("id-a", other));
        let v = g.merged();
        let m = v.iter().find(|l| l.id == "recMine").unwrap();
        assert_eq!((m.local_sec, m.local_note.as_str()), (3000, "tail"));
        assert_eq!(v.iter().find(|l| l.id == "recOffline").map(|l| l.status.as_str()), Some("processing"));
        assert!(!v.iter().any(|l| l.id == "adhoc-00000000000000aa"));
    }

    #[test]
    fn background_schedule_keeps_loaded_report_status() {
        let upcoming = |id: &str, status: &str| Lesson { id: id.into(), status: status.into(), ..Default::default() };
        let mut scheduled = vec![upcoming("recA", "upcoming"), upcoming("recB", "cancelled")];
        let previous = vec![
            Lesson { summary: Some("已整理".into()), copied: true, ..upcoming("recA", "done") },
            upcoming("recB", "upcoming"),
            Lesson { kind: Some("meeting".into()), ..upcoming("adhoc-0123456789abcdef", "done") },
        ];
        keep_lesson_status(&mut scheduled, &previous);
        assert_eq!(scheduled[0].status, "done");
        assert_eq!(scheduled[0].summary.as_deref(), Some("已整理"));
        assert!(scheduled[0].copied);
        assert_eq!(scheduled[1].status, "cancelled");
        assert_eq!(scheduled[2], previous[2]);
    }

    #[test]
    fn background_schedule_drops_report_status_on_student_reassignment() {
        let mk = |id: &str, status: &str, student: &str, ids: &[&str]| Lesson {
            id: id.into(),
            status: status.into(),
            student: student.into(),
            student_ids: ids.iter().map(|s| (*s).into()).collect(),
            ..Default::default()
        };
        let mut scheduled = vec![
            mk("recReassigned", "upcoming", "学生乙", &["recStuB"]),
            mk("recMissingId", "upcoming", "学生甲", &[]),
            mk("recRenamed", "upcoming", "学生甲新名", &["recStuA"]),
        ];
        let previous = vec![
            Lesson {
                summary: Some("学生甲总结".into()),
                report_url: Some("https://r/a".into()),
                recorded: true,
                risk_count: 2,
                ..mk("recReassigned", "done", "学生甲", &["recStuA"])
            },
            Lesson {
                summary: Some("学生甲旧总结".into()),
                report_url: Some("https://r/old".into()),
                recorded: true,
                ..mk("recMissingId", "done", "学生甲", &["recStuA"])
            },
            Lesson {
                summary: Some("改名前总结".into()),
                report_url: Some("https://r/same".into()),
                recorded: true,
                unmergeable: true,
                ..mk("recRenamed", "done", "学生甲旧名", &["recStuA"])
            },
        ];
        keep_lesson_status(&mut scheduled, &previous);
        // 改派给另一名学生：绝不继承旧学生的报告与状态
        assert_eq!(scheduled[0].status, "upcoming");
        assert_eq!(scheduled[0].summary, None);
        assert_eq!(scheduled[0].report_url, None);
        assert!(!scheduled[0].recorded);
        assert_eq!(scheduled[0].risk_count, 0);
        // 单边缺失 student_ids：同样不继承
        assert_eq!(scheduled[1].status, "upcoming");
        assert_eq!(scheduled[1].summary, None);
        assert!(!scheduled[1].recorded);
        // 同一学生改名（student_ids 一致）：正常继承报告与状态
        assert_eq!(scheduled[2].status, "done");
        assert_eq!(scheduled[2].summary.as_deref(), Some("改名前总结"));
        assert_eq!(scheduled[2].report_url.as_deref(), Some("https://r/same"));
        assert!(scheduled[2].recorded);
        assert!(scheduled[2].unmergeable);
    }

    #[test]
    fn schedule_decisions() {
        let none = HashSet::new();
        let ls = vec![lesson("a", T0, 60, "upcoming")];
        assert_eq!(decide(T0 - 4 * MIN, &ls, None, &none), Action::Idle);
        assert_eq!(pre_lesson(T0 - 4 * MIN, &ls, &none).map(|l| l.id.as_str()), Some("a"));
        assert!(pre_lesson(T0 - 11 * MIN, &ls, &none).is_none());
        assert_eq!(decide(T0 - 3 * MIN, &ls, None, &none), Action::Start("a".into()));
        // 崩溃后晚开 App：上课中、下课后 10 分钟内都续录；之后不再录（下课后录多久由声音决定）
        assert_eq!(decide(T0 + 65 * MIN, &ls, None, &none), Action::Start("a".into()));
        assert_eq!(decide(T0 + 70 * MIN, &ls, None, &none), Action::Idle);
        // 临时取消、已结束、云端已处理的课不自动录
        assert_eq!(decide(T0, &[lesson("a", T0, 60, "cancelled")], None, &none), Action::Idle);
        assert_eq!(decide(T0, &[lesson("a", T0, 60, "done")], None, &none), Action::Idle);
        assert_eq!(decide(T0, &ls, None, &HashSet::from(["a".to_string()])), Action::Idle);
        // 录制中：到点停；没到点不动
        let a = ActiveRef { id: "a", start_at: T0, stop_at: T0 + 70 * MIN };
        assert_eq!(decide(T0 + 69 * MIN, &ls, Some(&a), &none), Action::Idle);
        assert_eq!(decide(T0 + 70 * MIN, &ls, Some(&a), &none), Action::Stop);
        // 连堂：下一节开录点切换；更早的课不会把正在录的抢走
        let two = vec![lesson("a", T0, 60, "upcoming"), lesson("b", T0 + 65 * MIN, 60, "upcoming"), lesson("z", T0 - 60 * MIN, 62, "upcoming")];
        assert_eq!(decide(T0 + 61 * MIN, &two, Some(&a), &none), Action::Idle);
        assert_eq!(decide(T0 + 62 * MIN, &two, Some(&a), &none), Action::Switch("b".into()));
        // 随时录制（别的电脑上录的、云端还是 recording）不会被这台电脑自动开录；最长 3 小时
        let adhoc = lesson("adhoc-0123456789abcdef", T0, 180, "recording");
        assert_eq!(decide(T0 + MIN, std::slice::from_ref(&adhoc), None, &none), Action::Idle);
        assert!(pre_lesson(T0 - 5 * MIN, std::slice::from_ref(&adhoc), &none).is_none());
        assert_eq!(stop_at_of(&adhoc), T0 + 180 * MIN);
        assert_eq!(stop_at_of(&ls[0]), T0 + 90 * MIN);
    }

    #[test]
    fn stop_by_voice() {
        let l = lesson("a", T0, 60, "upcoming");
        let end = T0 + 60 * MIN;
        // 下课前就安静了：从下课时间起算 3 分钟，再问 1 分钟
        assert_eq!(quiet_stop(&l, T0 + 50 * MIN), end + 4 * MIN);
        // 拖堂：最后一次说话后 3 分钟问、4 分钟停
        assert_eq!(quiet_stop(&l, end + 12 * MIN), end + 16 * MIN);
        // 一直有人说话 → 到下课后 30 分钟上限停
        assert_eq!(stop_at_of(&l).min(quiet_stop(&l, end + 29 * MIN)), end + 30 * MIN);
        // 随时录制不按声音停
        assert_eq!(quiet_stop(&lesson("adhoc-0123456789abcdef", T0, 180, "recording"), T0), i64::MAX);
    }

    #[test]
    fn pause_nudges() {
        let p = T0; // 暂停开始
        // 一直有人说话：1 分钟后提醒「好像开始讲课了」，之后不再变；10 分钟那次不再弹
        let mut n = Nudge::default();
        for s in 1..=60 {
            assert!(!n.step(p + s * 1000, p, p + s * 1000 - 500));
        }
        assert_eq!(n.showing, "");
        assert!(!n.step(p + 61_000, p, p + 60_500));
        assert_eq!(n.showing, "voice");
        assert!(!n.step(p + 10 * MIN, p, p + 10 * MIN));
        // 说话断了 10 秒以上重新算；没人说话满 10 分钟提醒一次并弹通知
        let mut n = Nudge::default();
        assert!(!n.step(p + 50_000, p, p + 30_000));
        assert!(!n.step(p + 70_000, p, p + 69_000));
        assert_eq!(n.showing, "");
        assert!(n.step(p + 10 * MIN, p, p));
        assert!(!n.step(p + 11 * MIN, p, p));
        assert_eq!(n.showing, "long");
        // 点了「还在聊」：这次暂停不再提醒
        let mut n = Nudge { quiet: true, ..Default::default() };
        assert!(!n.step(p + 20 * MIN, p, p + 20 * MIN));
        assert_eq!(n.showing, "");
    }

    #[test]
    fn fetch_schedule() {
        // T0 = 北京时间 16:00：刚拉过 → 等到明早 7:00（15 小时）
        assert_eq!(fetch_wait(T0, T0), 15 * 60 * MIN);
        // 昨天 16:00 拉过、今早 7:00 没拉成（关机）→ 已过期，5 分钟后重试
        assert_eq!(fetch_wait(T0, T0 - 24 * 60 * MIN), 5 * MIN);
        // 北京时间 6:00 拉过 → 当天 7:00 还要再拉一次
        assert_eq!(next_morning(T0 - 10 * 60 * MIN), T0 - 9 * 60 * MIN);
        assert_eq!(next_morning(T0 - 9 * 60 * MIN), T0 + 15 * 60 * MIN);
    }

    #[test]
    fn resampler_keeps_length() {
        for (from, chunk) in [(48_000u32, 480usize), (44_100, 441), (16_000, 160), (8_000, 333)] {
            let mut r = Resampler::new(from, 16_000);
            let mut out = Vec::new();
            for _ in 0..(from as usize / chunk) {
                r.process(&vec![0.5; chunk], &mut out);
            }
            let want = (from as usize / chunk * chunk) as f64 * 16_000.0 / from as f64;
            assert!((out.len() as f64 - want).abs() <= 1.0, "{from}: {} vs {want}", out.len());
            assert!(out[10..].iter().all(|&x| (x - 0.5).abs() < 1e-6));
        }
        // 声音处理：任意块大小、常见采样率（含凑不成 10 ms 的 22050）进，都按时长出 16 kHz
        for (from, chunk) in [(48_000u32, 333usize), (44_100, 1024), (22_050, 512), (16_000, 160)] {
            let mut c = recorder::Cleaner::with(true, false);
            let mut out = Vec::new();
            let pcm: Vec<f32> = (0..from as usize).map(|i| (i as f32 * 0.07).sin() * 0.01).collect();
            pcm.chunks(chunk).for_each(|b| c.process(b, from, &mut out));
            assert!((15_800..=16_000).contains(&out.len()), "{from}: {}", out.len());
            assert!(out.iter().all(|x| x.is_finite() && x.abs() <= 1.0));
        }
        // 30 秒 16 kHz 正弦 → 32 kbps MP3：约 120 KB，以 MPEG 帧同步字开头
        let mut enc = recorder::new_encoder().unwrap();
        let pcm: Vec<f32> = (0..480_000).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        let mut mp3 = Vec::with_capacity(700_000);
        enc.encode_to_vec(mp3lame_encoder::MonoPcm(&pcm[..]), &mut mp3).unwrap();
        mp3.reserve(7200);
        enc.flush_to_vec::<mp3lame_encoder::FlushNoGap>(&mut mp3).unwrap();
        assert!(mp3[0] == 0xFF && mp3[1] & 0xE0 == 0xE0, "frame sync");
        assert!((110_000..135_000).contains(&mp3.len()), "{} bytes", mp3.len());
    }

    #[test]
    fn lesson_file_round_trip() {
        let dir = std::env::temp_dir().join(format!("classroom-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let l = lesson("recA", T0, 60, "upcoming");
        assert_eq!(recorder::begin(&dir, &l, "", T0, T0 + 70 * MIN).unwrap(), (1, T0));
        // 崩溃时落盘但未登记的段会被补登记，序号接着往后
        std::fs::write(recorder::seg_path(&dir, 1), b"abc").unwrap();
        assert_eq!(recorder::begin(&dir, &l, "", T0 + MIN, T0 + 70 * MIN).unwrap(), (2, T0));
        // 崩溃后下课才重启：收尾时也要补登记磁盘上的段
        std::fs::write(recorder::seg_path(&dir, 2), b"def").unwrap();
        recorder::end(&dir, T0 + 60 * MIN).unwrap();
        assert_eq!(recorder::read(&dir).unwrap().segments.iter().map(|s| s.seq).collect::<Vec<_>>(), [1, 2]);
        recorder::update(&dir, |lf| lf.segments.retain(|s| s.seq == 1)).unwrap();
        let want = LessonFile {
            lesson: l,
            started_at: T0,
            ended_at: Some(T0 + 60 * MIN),
            stop_at: T0 + 70 * MIN,
            segments: vec![Segment { seq: 1, sha256: recorder::sha256_hex(b"abc"), bytes: 3, uploaded: false, lv: vec![] }],
            finished: false,
            finished_at: None,
            failed: None,
            meta: None,
            pauses: vec![],
            paused_at: None,
            audio: None,
            early_at: None,
            upload_fails: 0,
            upload_error: String::new(),
            parts: vec![],
            parts_registered: false,
            part_trouble: false,
            shared_at: None,
            mic: None,
            owner: String::new(),
            tail_lost: false,
            diar: None,
        };
        assert_eq!(recorder::read(&dir).unwrap(), want);
        // 损坏的 lesson.json 不能被当成空记录覆盖
        std::fs::write(dir.join("lesson.json"), b"{oops").unwrap();
        assert!(recorder::update(&dir, |_| ()).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn update_prompt_waits_for_idle_and_snoozes_to_next_class_end() {
        let ls = vec![lesson("a", T0 + 60 * MIN, 90, "upcoming")]; // 17:00–18:30
        assert!(update_idle(T0, &ls, "idle", false));
        assert!(update_idle(T0, &ls, "gone", false));
        assert!(!update_idle(T0 + 31 * MIN, &ls, "idle", false), "课前 30 分钟内不弹");
        for mode in ["pre", "recording", "paused", "processing", "naming"] {
            assert!(!update_idle(T0, &ls, mode, false), "{mode}");
        }
        assert!(!update_idle(T0, &ls, "idle", true), "分人在跑");
        assert!(!update_idle(T0 + 185 * MIN, &ls, "idle", false), "下课后 40 分钟内");
        assert!(update_idle(T0 + 190 * MIN, &ls, "idle", false));
        let done = [lesson("a", T0 + 60 * MIN, 90, "done")];
        assert!(!update_idle(T0 + 170 * MIN, &done, "idle", false), "录音已经停了、拖堂也不弹");
        assert!(update_idle(T0 + 100 * MIN, &[lesson("a", T0 + 60 * MIN, 90, "cancelled")], "idle", false), "临时取消的课不挡");
        // 稍后：下一节课下课后 40 分钟；今天没课了就明早 7 点
        assert_eq!(snooze_until(T0, &ls), T0 + 190 * MIN);
        assert_eq!(snooze_until(T0 + 200 * MIN, &ls), T0 + 15 * HOUR);
    }

    #[test]
    fn update_popup_rules() {
        assert!(show_update("", true, true, false));
        assert!(!show_update("", false, true, false), "上课时不弹");
        assert!(!show_update("", true, false, false), "稍后还没到");
        assert!(!show_update("", true, true, true), "课堂总结通知在前");
        assert!(show_update("installing", false, false, true), "安装中一直在");
        assert!(show_update("failed", true, false, true), "没装成功：空闲时一直在");
        assert!(!show_update("failed", false, true, false), "没装成功也不在上课时弹");
    }

    #[test]
    fn risk_lesson_id_and_api_origin_validation() {
        assert!(is_risk_lesson_id("recAbc123"));
        assert!(is_risk_lesson_id("adhoc-0123456789abcdef"));
        assert!(!is_risk_lesson_id("merged-0123456789abcdef"), "合并反馈不支持回看");
        assert!(!is_risk_lesson_id("rec../evil"));
        assert!(!is_risk_lesson_id("adhoc-short"));

        assert_eq!(origin_of_api("https://app.jsjy.asia/classroom-api").as_deref(), Some("https://app.jsjy.asia"));
        assert_eq!(origin_of_api("http://127.0.0.1:8787/api").as_deref(), Some("http://127.0.0.1:8787"));
        assert_eq!(origin_of_api("javascript:alert(1)"), None);
        assert_eq!(origin_of_api("https://evil@app.jsjy.asia/api"), None);
    }

    #[test]
    fn summary_toast_mapping_priority_and_keep_risk_count() {
        let mut l_normal = lesson("recA", T0, 60, "done");
        l_normal.student = "小明".into();
        l_normal.title = "雅思 · 小明".into();
        l_normal.summary = Some("总结正文".into());
        l_normal.risk_count = 0;

        let mut l_risk = lesson("recB", T0 - 90 * MIN, 60, "done");
        l_risk.student = "小红".into();
        l_risk.title = "托福 · 小红".into();
        l_risk.summary = Some("另一份总结".into());
        l_risk.risk_count = 2;

        let mut l_adhoc = lesson("adhoc-0123456789abcdef", T0, 30, "done");
        l_adhoc.kind = Some("adhoc".into());
        l_adhoc.title = "雅思口语加课".into();
        l_adhoc.summary = Some("随时录制总结".into());
        l_adhoc.risk_count = 1;

        let mut l_meeting = lesson("adhoc-fedcba9876543210", T0, 30, "done");
        l_meeting.kind = Some("meeting".into());
        l_meeting.title = "教研例会".into();
        l_meeting.summary = Some("会议纪要".into());
        l_meeting.risk_count = 5; // 会议永不显示风险

        let mut l_empty = lesson("recC", T0, 30, "done");
        l_empty.summary = Some("   ".into());

        // 单条映射检查
        assert!(build_summary_toast(&l_empty).is_none());
        let t_adhoc = build_summary_toast(&l_adhoc).unwrap();
        assert_eq!(t_adhoc["who"], "雅思口语加课");
        assert_eq!(t_adhoc["suffix"], "的课堂总结已生成");
        assert_eq!(t_adhoc["riskCount"], 1);
        let t_meeting = build_summary_toast(&l_meeting).unwrap();
        assert_eq!(t_meeting["who"], "教研例会");
        assert_eq!(t_meeting["suffix"], "的会议纪要已生成");
        assert_eq!(t_meeting["riskCount"], 0);
        assert_eq!(t_meeting["meeting"], true);

        // 多课并发：有 AI 提醒的 recB 优先于更晚结束但无提醒的 recA
        let mut before = HashMap::new();
        before.insert("recA".into(), ("processing".into(), false));
        before.insert("recB".into(), ("processing".into(), false));
        let picked = pick_summary_toast(&[l_normal.clone(), l_risk.clone()], &before).unwrap();
        assert_eq!(picked["lessonId"], "recB");
        assert_eq!(picked["riskCount"], 2);

        // keep_lesson_status 保留 risk_count
        let mut sched = vec![lesson("recB", T0 - 90 * MIN, 60, "upcoming")];
        keep_lesson_status(&mut sched, &[l_risk]);
        assert_eq!(sched[0].risk_count, 2);
        assert_eq!(sched[0].status, "done");
    }
}
