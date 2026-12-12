#!/usr/bin/env bash
# 给本机的 tcb / cloudbase 套一层守卫：在本仓库的任何工作区（含没合并新部署脚本的旧分支）里，
# 不经 scripts/cloudbase-deploy-function.mjs（它会带 JINGSHI_DEPLOY_GUARD=1）就不让 `fn deploy` / `fn code update`。
# 别的仓库、别的 tcb 命令照常。2026-12-04 规划评价就是被旧工作区直接 `tcb fn deploy` 覆盖的。
#
#   bash scripts/install-tcb-guard.sh               安装（npm i -g @cloudbase/cli 升级后会还原成原样，要再装一次）
#   bash scripts/install-tcb-guard.sh --uninstall   还原
# 测试时用 TCB_GUARD_BIN_DIR 指定 bin 目录。
set -euo pipefail
bin="${TCB_GUARD_BIN_DIR:-$(dirname "$(command -v tcb)")}"
repo_git="$(cd "$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)"
marker="# jingshi-tcb-guard"

# 先把两个入口都查一遍再动手：只碰指向别处的符号链接或已装的守卫，普通文件一律不动（删了就还原不回来）
for name in tcb cloudbase; do
  path="$bin/$name"
  [ -e "$path" ] || continue
  if ! grep -q "$marker" "$path" 2>/dev/null && { [ ! -L "$path" ] || [ "$(realpath "$path")" = "$path" ]; }; then
    echo "✗ ${path} 不是符号链接，也不是已装的守卫，不动它；没有改任何文件。" >&2
    exit 1
  fi
done

for name in tcb cloudbase; do
  path="$bin/$name"
  [ -e "$path" ] || continue
  if grep -q "$marker" "$path" 2>/dev/null; then
    real="$(sed -n 's/^real="\(.*\)"$/\1/p' "$path")"
  else
    real="$(realpath "$path")"
  fi
  if [ "${1:-}" = "--uninstall" ]; then
    ln -sf "$real" "$path"
    echo "已还原 ${path} -> ${real}"
    continue
  fi
  rm -f "$path"
  cat > "$path" <<EOF
#!/usr/bin/env bash
${marker}（菁仕教育服务 scripts/install-tcb-guard.sh 装的，--uninstall 还原）
real="$real"
pattern=' (fn|functions?) +(deploy|code +update) '
if [ "\${JINGSHI_DEPLOY_GUARD:-}" != 1 ] && [[ " \$* " =~ \$pattern ]]; then
  here="\$(cd "\$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P || true)"
  if [ "\$here" = "$repo_git" ]; then
    echo "✗ 菁仕教育服务的云函数要经 scripts/cloudbase-deploy-function.mjs 部署（先比对线上功能，防止覆盖别的分支上线的功能）。" >&2
    echo "  这个工作区的部署脚本是旧的：先合并 main 再部署。" >&2
    exit 1
  fi
fi
exec "\$real" "\$@"
EOF
  chmod 755 "$path"
  echo "已装守卫 ${path}（原程序 ${real}）"
done
