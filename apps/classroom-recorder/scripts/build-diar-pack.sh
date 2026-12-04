#!/usr/bin/env bash
# 打本机分人模型包：diar-worker（Rust，静态链接 ORT）+ 模型 + LICENSES → diar-<平台>.tar.gz，并打印 SHA-256（写进 src-tauri/src/diar.rs 的常量）。
# 用法：scripts/build-diar-pack.sh <模型目录> <输出目录> <aarch64-apple-darwin|x86_64-pc-windows-msvc>
#   macOS：模型目录放 embed.ort step.int8.ort campplus.ort silence_embeds.bin（data/local/asr-diar/work/make_ort.py 生成），本机编译 worker。
#   Windows：模型目录放 embed.onnx step.int8.onnx campplus.onnx silence_embeds.bin（int8 图优化随 CPU 架构不同，arm64 转的 .ort 不给 x64 用，
#            由 worker 在老师电脑上按同一级别优化）；worker 用 CI（classroom-recorder release 的 diar-worker-win 任务）编好的 exe，路径给 WORKER_EXE。
# 模型不入 Git（data/local/asr-diar/models/）。
set -euo pipefail
models="$1"; out="$2"; target="$3"
here="$(cd "$(dirname "$0")/.." && pwd)"
stage="$(mktemp -d)"; trap 'rm -rf "$stage"' EXIT
case "$target" in
  aarch64-apple-darwin)
    plat=mac-arm64; ext=ort
    (cd "$here/diar-worker" && cargo build --release --target "$target")
    cp "$here/diar-worker/target/$target/release/diar-worker" "$stage/diar-worker"
    strip -x "$stage/diar-worker"
    codesign -s - --force "$stage/diar-worker"   # Apple Silicon 必须有签名；没有开发者证书就用 ad-hoc
    ;;
  x86_64-pc-windows-msvc)
    plat=win-x64; ext=onnx
    cp "${WORKER_EXE:?给 CI 编好的 diar-worker.exe 路径}" "$stage/diar-worker.exe"
    cp "$(dirname "$WORKER_EXE")"/*.dll "$stage/"   # CI 一起给的 VC++ 运行库（msvcp140 等 4 个）
    ;;
  *) echo "不支持的目标 $target" >&2; exit 1 ;;
esac
for f in embed step.int8 campplus; do cp "$models/$f.$ext" "$stage/$f.$ext"; done
cp "$models/silence_embeds.bin" "$stage/silence_embeds.bin"
cp -R "$here/diar-pack/LICENSES" "$stage/LICENSES"
(cd "$stage" && python3 - <<'PYI'
import hashlib, json, os
files = {}
for root, _, names in os.walk("."):
    for n in names:
        p = os.path.relpath(os.path.join(root, n), ".").replace(os.sep, "/")
        if p != "manifest.json":
            files[p] = hashlib.sha256(open(p, "rb").read()).hexdigest()
json.dump({"files": dict(sorted(files.items()))}, open("manifest.json", "w"), indent=1)
PYI
)
mkdir -p "$out"
COPYFILE_DISABLE=1 tar -czf "$out/diar-$plat.tar.gz" -C "$stage" .
echo "diar-$plat.tar.gz $(shasum -a 256 "$out/diar-$plat.tar.gz" | cut -d' ' -f1) $(du -h "$out/diar-$plat.tar.gz" | cut -f1)"
