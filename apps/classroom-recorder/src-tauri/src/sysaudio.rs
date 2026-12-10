//! 网课录「电脑声音」：学生从会议软件里传过来的声音。只给课表上课地点是「网课」的课开，面授课不碰。
//! - macOS 14.2+：Core Audio 全局 tap（所有程序、所有输出设备的声音）；默认输出设备或采样率变了、5 秒没回调由录音线程重开；
//!   第一次会弹「录制电脑音频」授权（Info.plist 的 NSAudioCaptureUsageDescription），拒绝了只会录到静音。
//!   不用 cpal 0.17 的 macOS loopback：它的 tap 不自动启动（只录到静音），输出设备带麦克风（耳机）时还会打开耳机麦克风。
//! - Windows：cpal 的 WASAPI loopback 录系统默认输出设备；电脑没出声时不给数据（混音那边补静音），换默认设备要重开。
#![allow(deprecated)]

/// 单声道样本、采样率、这块声音采集到现在过了多少秒（按采集时间对齐暂停、和麦克风交接）
pub type Sink = Box<dyn FnMut(&[f32], u32, f64) + Send>;
pub type OnError = Box<dyn FnMut(String) + Send>;

pub use imp::{default_output, open, supported, SysAudio};

pub enum Cmd {
    /// 关掉旧的再打开（换设备、重开都走它）；编号随回执、数据、错误带回，录音线程只认最新一次
    Open(u64),
    Close,
    /// 开一下再关，让 macOS 弹「录制电脑音频」授权
    Probe,
}

/// 电脑声音的开关放在自己的线程里：打开可能慢（第一次会等授权弹窗），不能卡住录麦克风的线程。
/// Windows 的 cpal::Stream 不能跨线程，所以打开和关掉都在这条线程上。
/// make(编号) 每次打开时给出新的回调；report 报打开结果：(编号, Ok(实际打开的输出设备) / Err(原因))。
pub fn worker(make: Box<dyn Fn(u64) -> (Sink, OnError) + Send>, report: Box<dyn Fn(u64, Result<String, String>) + Send>) -> std::sync::mpsc::Sender<Cmd> {
    let (tx, rx) = std::sync::mpsc::channel::<Cmd>();
    std::thread::Builder::new()
        .name("sysaudio".into())
        .spawn(move || {
            let mut cur: Option<SysAudio> = None;
            for cmd in rx {
                cur = None;
                match cmd {
                    Cmd::Close => {}
                    Cmd::Open(seq) => {
                        let (sink, on_error) = make(seq);
                        match open(sink, on_error) {
                            Ok((a, dev)) => {
                                cur = Some(a);
                                report(seq, Ok(dev));
                            }
                            Err(e) => report(seq, Err(e)),
                        }
                    }
                    Cmd::Probe => {
                        if let Ok((a, _)) = open(Box::new(|_, _, _| {}), Box::new(|_| {})) {
                            std::thread::sleep(std::time::Duration::from_millis(1500));
                            drop(a);
                        }
                    }
                }
            }
            drop(cur);
        })
        .expect("spawn sysaudio thread");
    tx
}

/// 打不开的原因里只有这一条要原样告诉老师（胶囊按它改文案）
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const OLD_OS: &str = "系统版本低于 macOS 14.2，录不了电脑声音";

/// cpal 回调里这块声音采集到现在过了多少秒（WASAPI 一次唤醒交付几个包时，每个包的采集时间各不相同）
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn lag_of(info: &cpal::InputCallbackInfo) -> f64 {
    let t = info.timestamp();
    t.callback.duration_since(&t.capture).map_or(0.0, |d| d.as_secs_f64())
}

/// 多声道（交错）→ 单声道（Windows 用；macOS 在回调里直接按缓冲混）
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn downmix(data: &[f32], ch: usize, out: &mut Vec<f32>) {
    out.clear();
    out.extend(data.chunks_exact(ch.max(1)).map(|f| f.iter().sum::<f32>() / f.len() as f32));
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{OnError, Sink};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::AnyThread;
    use objc2_core_audio::{
        kAudioAggregateDeviceIsPrivateKey, kAudioAggregateDeviceNameKey, kAudioAggregateDeviceTapAutoStartKey, kAudioAggregateDeviceTapListKey,
        kAudioAggregateDeviceUIDKey, kAudioObjectPropertyElementMain, kAudioObjectPropertyScopeGlobal, kAudioSubTapDriftCompensationKey, kAudioSubTapUIDKey,
        kAudioTapPropertyFormat, AudioDeviceCreateIOProcID, AudioDeviceDestroyIOProcID, AudioDeviceIOProcID, AudioDeviceStart, AudioDeviceStop,
        AudioHardwareCreateAggregateDevice, AudioHardwareCreateProcessTap, AudioHardwareDestroyAggregateDevice, AudioHardwareDestroyProcessTap,
        AudioConvertHostTimeToNanos, AudioObjectGetPropertyData, AudioObjectID, AudioObjectPropertyAddress, CATapDescription, kAudioDevicePropertyNominalSampleRate,
        kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectSystemObject,
    };
    use objc2_core_audio_types::{kAudioFormatFlagIsFloat, AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp, AudioTimeStampFlags};
    use objc2_core_foundation::CFDictionary;
    use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSOperatingSystemVersion, NSProcessInfo, NSString};
    use std::ffi::{c_void, CStr};
    use std::mem::MaybeUninit;
    use std::ptr::NonNull;

    struct Ctx {
        sink: Sink,
        rate: u32,
        buf: Vec<f32>,
    }

    pub struct SysAudio {
        tap: AudioObjectID,
        agg: AudioObjectID,
        proc_id: AudioDeviceIOProcID,
        ctx: *mut Ctx,
    }

    // 在 worker 线程里创建和释放；Core Audio 的对象编号可跨线程用
    unsafe impl Send for SysAudio {}

    /// macOS 14.2 起才有进程 tap（AudioHardwareCreateProcessTap）。CATapDescription 类 macOS 12 就有，不能拿它判断；
    /// CoreAudio 是弱链接，老系统上不拦住就会调到空函数指针崩掉
    pub fn supported() -> bool {
        NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(NSOperatingSystemVersion { majorVersion: 14, minorVersion: 2, patchVersion: 0 })
    }

    /// 默认输出设备和它的采样率：全局 tap 跟着所有输出设备走，但 tap 的采样率开的时候就定了，
    /// 换设备或采样率变了（蓝牙耳机被会议软件切到通话模式）录音线程按它重开，免得按旧采样率处理、声音变调
    pub fn default_output() -> String {
        fn get<T: Copy>(obj: AudioObjectID, sel: u32) -> Option<T> {
            let addr = AudioObjectPropertyAddress { mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain };
            let mut v = MaybeUninit::<T>::zeroed();
            let mut size = std::mem::size_of::<T>() as u32;
            let st = unsafe { AudioObjectGetPropertyData(obj, NonNull::from(&addr), 0, std::ptr::null(), NonNull::from(&mut size), NonNull::new_unchecked(v.as_mut_ptr().cast())) };
            (st == 0).then(|| unsafe { v.assume_init() })
        }
        let Some(dev) = get::<AudioObjectID>(kAudioObjectSystemObject as AudioObjectID, kAudioHardwarePropertyDefaultOutputDevice) else { return String::new() };
        format!("{dev}@{}", get::<f64>(dev, kAudioDevicePropertyNominalSampleRate).unwrap_or_default())
    }

    fn check(status: i32, what: &str) -> Result<(), String> {
        if status == 0 {
            Ok(())
        } else {
            Err(format!("{what}失败（{status}）"))
        }
    }

    fn key(k: &CStr) -> Retained<NSString> {
        NSString::from_str(k.to_str().unwrap_or_default())
    }

    fn dict(pairs: &[(&CStr, &AnyObject)]) -> Retained<NSDictionary<NSString, AnyObject>> {
        let keys: Vec<Retained<NSString>> = pairs.iter().map(|(k, _)| key(k)).collect();
        let keys: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
        let vals: Vec<&AnyObject> = pairs.iter().map(|(_, v)| *v).collect();
        NSDictionary::from_slices(&keys, &vals)
    }

    /// 返回打开的 tap 和当时的默认输出设备（全局 tap 不绑设备，记下来用于判断换没换）
    pub fn open(sink: Sink, _on_error: OnError) -> Result<(SysAudio, String), String> {
        if !supported() || AnyClass::get(c"CATapDescription").is_none() {
            return Err(super::OLD_OS.into());
        }
        let mut me = SysAudio { tap: 0, agg: 0, proc_id: None, ctx: std::ptr::null_mut() };
        unsafe {
            let desc = CATapDescription::initStereoGlobalTapButExcludeProcesses(CATapDescription::alloc(), &NSArray::new());
            desc.setPrivate(true);
            let mut tap: AudioObjectID = 0;
            check(AudioHardwareCreateProcessTap(Some(&desc), &mut tap), "创建电脑声音 tap ")?;
            me.tap = tap;

            let mut fmt = MaybeUninit::<AudioStreamBasicDescription>::zeroed();
            let mut size = std::mem::size_of::<AudioStreamBasicDescription>() as u32;
            let addr = AudioObjectPropertyAddress { mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain };
            check(AudioObjectGetPropertyData(tap, NonNull::from(&addr), 0, std::ptr::null(), NonNull::from(&mut size), NonNull::new_unchecked(fmt.as_mut_ptr().cast())), "读取 tap 格式")?;
            let fmt = fmt.assume_init();
            if fmt.mFormatFlags & kAudioFormatFlagIsFloat == 0 || fmt.mBitsPerChannel != 32 || fmt.mSampleRate < 8000.0 {
                return Err(format!("不支持的电脑声音格式 {:?}/{} 位/{} Hz", fmt.mFormatFlags, fmt.mBitsPerChannel, fmt.mSampleRate));
            }

            let yes = NSNumber::new_bool(true);
            let tap_uid = desc.UUID().UUIDString();
            let sub = dict(&[(kAudioSubTapUIDKey, &tap_uid), (kAudioSubTapDriftCompensationKey, &yes)]);
            let taps = NSArray::from_slice(&[&*sub]);
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
            // 每次一个新 UID：上次崩溃留下的同名聚合设备不会撞上
            let uid = NSString::from_str(&format!("asia.jsjy.classroom.sys.{}.{nanos}", std::process::id()));
            let name = NSString::from_str("菁仕课堂电脑声音");
            let agg_desc = dict(&[
                (kAudioAggregateDeviceNameKey, &name),
                (kAudioAggregateDeviceUIDKey, &uid),
                (kAudioAggregateDeviceIsPrivateKey, &yes),
                (kAudioAggregateDeviceTapAutoStartKey, &yes),
                (kAudioAggregateDeviceTapListKey, &taps),
            ]);
            let cf = &*(Retained::as_ptr(&agg_desc) as *const CFDictionary);
            let mut agg: AudioObjectID = 0;
            check(AudioHardwareCreateAggregateDevice(cf, NonNull::from(&mut agg)), "创建电脑声音设备")?;
            me.agg = agg;

            me.ctx = Box::into_raw(Box::new(Ctx { sink, rate: fmt.mSampleRate as u32, buf: Vec::new() }));
            let mut proc_id: AudioDeviceIOProcID = None;
            check(AudioDeviceCreateIOProcID(agg, Some(io), me.ctx.cast(), NonNull::from(&mut proc_id)), "注册电脑声音回调")?;
            me.proc_id = proc_id;
            check(AudioDeviceStart(agg, proc_id), "开始录电脑声音")?;
        }
        Ok((me, default_output()))
    }

    unsafe extern "C-unwind" fn io(
        _: AudioObjectID,
        now: NonNull<AudioTimeStamp>,
        input: NonNull<AudioBufferList>,
        input_time: NonNull<AudioTimeStamp>,
        _: NonNull<AudioBufferList>,
        _: NonNull<AudioTimeStamp>,
        ctx: *mut c_void,
    ) -> i32 {
        let ctx = &mut *(ctx as *mut Ctx);
        // 缓冲个数是可变的，结构体里只声明了一个：从裸指针取，别从 &AudioBufferList 越界借
        let list = input.as_ptr();
        let bufs = std::slice::from_raw_parts(std::ptr::addr_of!((*list).mBuffers) as *const AudioBuffer, (*list).mNumberBuffers as usize);
        // 交错（一个缓冲多声道）和非交错（每声道一个缓冲）都按「所有声道取平均」混成单声道
        let chans: usize = bufs.iter().map(|b| b.mNumberChannels.max(1) as usize).sum();
        let Some(first) = bufs.first() else { return 0 };
        if first.mData.is_null() || chans == 0 {
            return 0;
        }
        let frames = first.mDataByteSize as usize / 4 / first.mNumberChannels.max(1) as usize;
        ctx.buf.clear();
        ctx.buf.resize(frames, 0.0);
        for b in bufs {
            let ch = b.mNumberChannels.max(1) as usize;
            if b.mData.is_null() {
                continue;
            }
            let data = std::slice::from_raw_parts(b.mData as *const f32, (b.mDataByteSize as usize / 4).min(frames * ch));
            for (o, f) in ctx.buf.iter_mut().zip(data.chunks_exact(ch)) {
                *o += f.iter().sum::<f32>();
            }
        }
        let k = 1.0 / chans as f32;
        ctx.buf.iter_mut().for_each(|x| *x *= k);
        // 这块声音是多久之前采到的：两个主机时间都有效才算，否则当作刚采到
        let (n, t) = (now.as_ref(), input_time.as_ref());
        let lag = if n.mFlags.contains(AudioTimeStampFlags::HostTimeValid) && t.mFlags.contains(AudioTimeStampFlags::HostTimeValid) && n.mHostTime > t.mHostTime {
            AudioConvertHostTimeToNanos(n.mHostTime - t.mHostTime) as f64 / 1e9
        } else {
            0.0
        };
        (ctx.sink)(&ctx.buf, ctx.rate, lag);
        0
    }

    impl Drop for SysAudio {
        fn drop(&mut self) {
            unsafe {
                if self.proc_id.is_some() {
                    AudioDeviceStop(self.agg, self.proc_id);
                    AudioDeviceDestroyIOProcID(self.agg, self.proc_id);
                }
                if self.agg != 0 {
                    AudioHardwareDestroyAggregateDevice(self.agg);
                }
                if self.tap != 0 {
                    AudioHardwareDestroyProcessTap(self.tap);
                }
                if !self.ctx.is_null() {
                    drop(Box::from_raw(self.ctx));
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::{downmix, OnError, Sink};
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SampleFormat, SizedSample};

    pub struct SysAudio {
        _stream: cpal::Stream,
    }

    pub fn supported() -> bool {
        true
    }

    /// 系统默认输出设备（端点 ID，同名设备也分得开）和采样率：录音线程每 2 秒比一次，变了就重开（cpal 0.17 不会自己跟过去）
    pub fn default_output() -> String {
        let Some(d) = cpal::default_host().default_output_device() else { return String::new() };
        format!("{}@{}", d.id().map(|i| i.to_string()).unwrap_or_default(), d.default_output_config().map(|c| c.sample_rate()).unwrap_or_default())
    }

    /// 返回打开的流和实际打开的端点（ID@采样率，和 default_output 同格式）
    pub fn open(sink: Sink, on_error: OnError) -> Result<(SysAudio, String), String> {
        let dev = cpal::default_host().default_output_device().ok_or("没有找到扬声器")?;
        let cfg = dev.default_output_config().map_err(|e| format!("扬声器不可用：{e}"))?;
        let (rate, ch, fmt) = (cfg.sample_rate(), cfg.channels() as usize, cfg.sample_format());
        let id = format!("{}@{rate}", dev.id().map(|i| i.to_string()).unwrap_or_default());
        let cfg: cpal::StreamConfig = cfg.into();
        // 在输出设备上开输入流 = WASAPI loopback
        let stream = match fmt {
            SampleFormat::F32 => build::<f32>(&dev, &cfg, ch, rate, sink, on_error),
            SampleFormat::I16 => build::<i16>(&dev, &cfg, ch, rate, sink, on_error),
            SampleFormat::I32 => build::<i32>(&dev, &cfg, ch, rate, sink, on_error),
            SampleFormat::U16 => build::<u16>(&dev, &cfg, ch, rate, sink, on_error),
            f => return Err(format!("不支持的电脑声音格式 {f:?}")),
        }?;
        stream.play().map_err(|e| format!("开始录电脑声音失败：{e}"))?;
        Ok((SysAudio { _stream: stream }, id))
    }

    fn build<T: SizedSample + Send + 'static>(dev: &cpal::Device, cfg: &cpal::StreamConfig, ch: usize, rate: u32, mut sink: Sink, mut on_error: OnError) -> Result<cpal::Stream, String>
    where
        f32: FromSample<T>,
    {
        let (mut f, mut mono) = (Vec::new(), Vec::new());
        dev.build_input_stream(
            cfg,
            move |data: &[T], info: &cpal::InputCallbackInfo| {
                f.clear();
                f.extend(data.iter().map(|&s| s.to_sample::<f32>()));
                downmix(&f, ch, &mut mono);
                sink(&mono, rate, super::lag_of(info));
            },
            move |e| on_error(e.to_string()),
            None,
        )
        .map_err(|e| format!("无法录电脑声音：{e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downmix_averages_channels() {
        let mut out = Vec::new();
        downmix(&[0.2, 0.4, -1.0, 1.0], 2, &mut out);
        assert!((out[0] - 0.3).abs() < 1e-6 && out[1] == 0.0 && out.len() == 2, "{out:?}");
    }

    /// 手动跑：`cargo test sys_capture -- --ignored --nocapture`，同时用 afplay 放一段声音；
    /// 第一次会弹「录制电脑音频」授权（终端程序名下）。
    #[test]
    #[ignore]
    fn sys_capture() {
        use std::sync::{Arc, Mutex};
        let acc = Arc::new(Mutex::new((0f64, 0usize, 0u32, 0f64)));
        let a = acc.clone();
        let (tap, _) = open(
            Box::new(move |x, rate, lag| {
                let mut g = a.lock().unwrap();
                g.3 = g.3.max(lag);
                g.0 += x.iter().map(|v| (v * v) as f64).sum::<f64>();
                g.1 += x.len();
                g.2 = rate;
            }),
            Box::new(|e| eprintln!("error {e}")),
        )
        .expect("open");
        let secs: u64 = std::env::var("SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(6);
        for _ in 0..secs {
            std::thread::sleep(std::time::Duration::from_secs(1));
            let mut g = acc.lock().unwrap();
            let rms = if g.1 > 0 { (g.0 / g.1 as f64).sqrt() } else { 0.0 };
            println!("rate {} frames {} rms {:.4} max lag {:.1} ms", g.2, g.1, rms, g.3 * 1000.0);
            *g = (0.0, 0, g.2, 0.0);
        }
        drop(tap);
    }
}
