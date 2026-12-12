#!/usr/bin/env bash
# 铁律检查：在仓库任意位置执行 `bash .github/lint/check_rules.sh`，CI（.github/workflows/checks.yml）也跑。
# 只看 git 跟踪的文件。接入时（2026-11-05）每条都是 0 命中，所以不设白名单：命中就失败，先改写法。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

failed=0
fail() { echo "✗ $1"; echo "  出处：$2"; echo "$3" | sed 's/^/  /'; echo; failed=1; }

out="$(git ls-files data outputs | grep -v '^data/README\.md$' || true)"
[ -z "$out" ] || fail "真实数据进了仓库" "AGENTS.md「铁律」数据安全：data/local/ 和 outputs/ 不入 Git" "$out"

out="$(git ls-files | grep -E '(^|/)(\.env|server\.env|cancel\.env|cloudbaserc\.local\.json|tcb_custom_login[^/]*\.json)$' || true)"
[ -z "$out" ] || fail "密钥配置文件进了仓库" "AGENTS.md「铁律」密钥：只提交 *.example" "$out"

out="$(git grep -n -I -E '/Users/[A-Za-z]' -- apps packages ':!**/package-lock.json' || true)"
[ -z "$out" ] || fail "代码里有本机绝对路径" "AGENTS.md「部署边界」：Function 不读仓库外的绝对路径" "$out"

out="$(git grep -n -I 'MNPwb3' -- . ':!.github/lint/check_rules.sh' ':!docs/口径/feishu.md' ':!AGENTS.md' || true)"
[ -z "$out" ] || fail "用了停更的测试课表" "AGENTS.md「线上环境」：线上课表是 Xb34bX…，MNPwb3… 不得出现在代码和配置里" "$out"

# 本机很多模块还没提交（主目录），所以这条连未跟踪文件一起查
out="$(git grep --untracked -n -I -E '[^[:alnum:]_]fn[^[:alnum:]_], *[^[:alnum:]_]deploy[^[:alnum:]_]|[^[:alnum:]_]code[^[:alnum:]_], *[^[:alnum:]_]update[^[:alnum:]_]|(tcb|cloudbase) +(fn|functions?) +(deploy|code +update)' -- '*.mjs' '*.cjs' '*.js' '*.ts' '*.tsx' '*.json' '*.sh' ':!scripts/cloudbase-deploy-function.mjs' ':!scripts/cloudbase-deploy-function.test.mjs' ':!scripts/install-tcb-guard.sh' ':!.github/lint/check_rules.sh')" || [ $? = 1 ] || { echo "✗ git grep 执行失败，部署入口检查没跑成"; exit 2; }
[ -z "$out" ] || fail "绕过了部署前的线上功能比对" "AGENTS.md「部署边界」：云函数一律经 scripts/cloudbase-deploy-function.mjs 的 deployFunction() 部署（2026-12-04 规划评价被覆盖）" "$out"

lines="$(wc -l < AGENTS.md | tr -d ' ')"
[ "$lines" -le 60 ] || fail "AGENTS.md 超过 60 行（$lines）" "AGENTS.md「维护本文件」：每次会话全量加载，只放路由和铁律" "细节挪进模块 README 或 docs/口径/"

out="$(git ls-files .team | head -5)"
[ -z "$out" ] || fail ".team/ 进了仓库" "docs/口径/开发流程.md：inbox、任务记录有老师名字和收入，只留本机" "$out"

[ "$failed" = 0 ] && echo "铁律检查通过"
exit "$failed"
