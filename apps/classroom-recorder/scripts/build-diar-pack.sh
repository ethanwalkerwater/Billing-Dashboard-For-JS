#!/usr/bin/env bash
# 打本机分人模型包：diar-worker（Rust，静态链接 ORT）+ .ort 模型 + LICENSES → diar-<平台>.tar.gz，并打印 SHA-256（写进 src-tauri/src/diar.rs 的常量）。
# 用法：scripts/build-diar-pack.sh <模型目录：embed.ort step.int8.ort campplus.ort silence_embeds.bin> <输出目录> <aarch64-apple-darwin|x86_64-apple-darwin>
# 模型不入 Git（data/local/asr-diar/models/worker/，由 data/local/asr-diar/work/make_ort.py 生成）。
set -euo pipefail
models="$1"; out="$2"; target="$3"
here="$(cd "$(dirname "$0")/.." && pwd)"
case "$target" in aarch64-apple-darwin) plat=mac-arm64 ;; x86_64-apple-darwin) plat=mac-x86_64 ;; *) echo "不支持的目标 $target" >&2; exit 1 ;; esac
(cd "$here/diar-worker" && cargo build --release --target "$target")
stage="$(mktemp -d)"; trap 'rm -rf "$stage"' EXIT
cp "$here/diar-worker/target/$target/release/diar-worker" "$stage/diar-worker"
strip -x "$stage/diar-worker"
codesign -s - --force "$stage/diar-worker"   # Apple Silicon 必须有签名；没有开发者证书就用 ad-hoc
for f in embed.ort step.int8.ort campplus.ort silence_embeds.bin; do cp "$models/$f" "$stage/$f"; done
cp -R "$here/diar-pack/LICENSES" "$stage/LICENSES"
(cd "$stage" && python3 - <<'PY'
import hashlib, json, os
files = {}
for root, _, names in os.walk("."):
    for n in names:
        p = os.path.relpath(os.path.join(root, n), ".")
        if p != "manifest.json":
            files[p] = hashlib.sha256(open(p, "rb").read()).hexdigest()
json.dump({"files": dict(sorted(files.items()))}, open("manifest.json", "w"), indent=1)
PY
)
mkdir -p "$out"
tar -czf "$out/diar-$plat.tar.gz" -C "$stage" .
echo "diar-$plat.tar.gz $(shasum -a 256 "$out/diar-$plat.tar.gz" | cut -d' ' -f1) $(du -h "$out/diar-$plat.tar.gz" | cut -f1)"
