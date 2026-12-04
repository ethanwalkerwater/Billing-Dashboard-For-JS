fn main() {
    // CoreAudio 弱链接：录电脑声音用的 AudioHardwareCreateProcessTap 等是 macOS 14.2 才有的，
    // 强链接时老系统上 App 一启动就因为找不到符号崩掉；弱链接后老系统照常录麦克风（sysaudio 里先查系统版本）
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-weak_framework,CoreAudio");
    }
    tauri_build::build()
}
