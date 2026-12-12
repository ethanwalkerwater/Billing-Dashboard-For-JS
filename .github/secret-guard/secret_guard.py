#!/usr/bin/env python3
"""secret-guard：拦截写死在代码里的密钥。

用法：
  secret_guard.py scan                 扫暂存区新增的行（pre-commit 用，默认）
  secret_guard.py scan --range A...B   扫一段提交新增的行（CI 用）
  secret_guard.py scan --all           扫当前全部已跟踪文件（存量体检）
  secret_guard.py install [--ci]       给当前仓库装 pre-commit 钩子；--ci 同时写入 GitHub Actions 检查
  secret_guard.py uninstall            卸载本工具装的 pre-commit 钩子

放行：确属假数据的行加注释 `secret-guard: allow`；临时跳过一次用 `git commit --no-verify`。
只依赖 python3 + git，无第三方包。发现问题退出码 1，报告里的密钥只显示前 4 位。
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

ALLOW_PRAGMA = "secret-guard: allow"
HOOK_MARK = "# managed-by: secret-guard"

# 高确定性规则：格式本身就是密钥，测试文件里出现也拦。
STRICT_RULES: list[tuple[str, re.Pattern[str]]] = [
    ("阿里云 AccessKey", re.compile(r"\bLTAI[0-9A-Za-z]{12,30}\b")),
    ("AWS AccessKey", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("私钥", re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY")),
    ("GitHub 令牌", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b")),
    ("模型平台 Key", re.compile(r"\bsk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{24,}")),
    ("Google API Key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("Slack 令牌", re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}")),
    ("飞书/钉钉/企微机器人地址",
     re.compile(r"(?:open\.feishu\.cn/open-apis/bot/v2/hook/[0-9a-f-]{20,}"
                r"|oapi\.dingtalk\.com/robot/send\?access_token=[0-9a-f]{20,}"
                r"|qyapi\.weixin\.qq\.com/cgi-bin/webhook/send\?key=[0-9a-f-]{20,})")),
    ("批阅服务 API Key", re.compile(r"\bgsk_[A-Za-z0-9_-]{24,}")),
    ("预处理设备 Key", re.compile(r"\b(?:main|adm|hw)-[a-z0-9]{10}\.[0-9a-f]{32}\b")),
    ("批阅系统开放接口 / 设备凭证", re.compile(r"\b(?:ak|dk)_[0-9a-f]{8}\.[A-Za-z0-9_-]{30,}")),
    ("JWT 令牌", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
]
CONN_RULE = ("连接串里的口令", re.compile(r"\b[a-z][a-z0-9+]{2,20}://[^\s:/@'\"]{1,64}:([^\s@/'\"$<>{}]{6,})@[^\s'\"]+"))

# 宽泛规则：变量名像密钥、值是字面量。测试目录不查，占位值放行。
GENERIC_RULE = (
    "疑似写死的口令/密钥",
    re.compile(
        r"""(?ix)
        (?:^|[^a-z0-9])
        (?:password|passwd|pwd|secret|secret_?key|client_?secret|app_?secret|api_?key|apikey
           |access_?key(?:_?id|_?secret)?|private_?key|auth_?token|access_?token|token)
        ["']?\s*(?::\s*[A-Za-z_\[\]|. ]{0,40})?\s*(?:=|:|=>)\s*
        (?P<q>["'])(?P<val>[^"'\s]{8,})(?P=q)
        """
    ),
)
PLACEHOLDER = re.compile(
    r"(?i)(xxx|\*\*\*|changeme|change_me|example|placeholder|your[_-]|<[^>]*>|\$\{|\{\{|dummy|fake|sample"
    r"|replace|todo|redacted|test|demo|mock|preview|default|^\$|^%\(|^--|^!|^(?:dev|local)[-_]|(?:current|new)-password|^[A-Za-z]+$|^[a-z_]+$|^[A-Z_]+$|^\W+$)"
)
CODE_REF = re.compile(r"(?i)(os\.environ|getenv|process\.env|import\.meta\.env|settings\.|config\.|cfg\()")

SENSITIVE_FILES = re.compile(
    r"(?ix)(?:^|/)(?:\.env(?:\.[\w.-]+)?"
    r"|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx|jks|keystore)|kubeconfig|credentials\.json"
    r"|service[-_]account[^/]*\.json)$"
)
SAFE_ENV_SUFFIX = re.compile(r"(?i)\.(?:example|sample|template|dist|defaults?)$")
SKIP_FILES = re.compile(
    r"(?i)(?:^|/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock|go\.sum|Cargo\.lock)$"
    r"|\.(?:min\.js|map|svg|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|zip|gz)$"
)
RELAXED_PATH = re.compile(
    r"(?i)(?:^|/)(?:tests?|tests_\w+|__tests__|spec|fixtures?|mocks?|dev|docs?|examples?)(?:/|$)"
    r"|(?:_test|\.test|\.spec|test[_-])[^/]*$|\.(?:md|rst|txt)$"
)
SKIP_SELF = re.compile(r"(?:^|/)secret_guard\.py$")


def git(*args: str, check: bool = True) -> str:
    r = subprocess.run(["git", *args], capture_output=True, text=True)
    if check and r.returncode != 0:
        sys.exit(f"git {' '.join(args)} 失败：{r.stderr.strip()}")
    return r.stdout


def mask(s: str) -> str:
    return s[:4] + "***" if len(s) > 4 else "***"


def scan_line(path: str, line: str) -> list[tuple[str, str]]:
    if ALLOW_PRAGMA in line:
        return []
    hits = []
    for name, rx in STRICT_RULES:
        for m in rx.finditer(line):
            hits.append((name, mask(m.group(0))))
    if not hits and not RELAXED_PATH.search(path):
        c = CONN_RULE[1].search(line)
        if c and not PLACEHOLDER.search(c.group(1)):
            hits.append((CONN_RULE[0], mask(c.group(1))))
        m = GENERIC_RULE[1].search(line)
        if m and not hits:
            val = m.group("val")
            if not (PLACEHOLDER.search(val) or CODE_REF.search(line)):
                hits.append((GENERIC_RULE[0], mask(val)))
    return hits


def added_lines_from_diff(diff: str):
    """解析 unified diff，产出 (文件, 新文件行号, 行内容)。"""
    path, lineno = None, 0
    for raw in diff.splitlines():
        if raw.startswith("+++ "):
            p = raw[4:]
            path = None if p == "/dev/null" else p[2:] if p.startswith("b/") else p
        elif raw.startswith("@@"):
            m = re.search(r"\+(\d+)", raw)
            lineno = int(m.group(1)) if m else 0
        elif path and raw.startswith("+") and not raw.startswith("+++"):
            yield path, lineno, raw[1:]
            lineno += 1
        elif path and not raw.startswith("-"):
            lineno += 1


def collect(args) -> tuple[list[tuple[str, int, str, str]], list[str]]:
    findings, files = [], []
    if args.all:
        files = [f for f in git("ls-files", "-z").split("\0") if f]
        for f in files:
            if SKIP_FILES.search(f) or SKIP_SELF.search(f):
                continue
            try:
                text = Path(f).read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue
            for i, line in enumerate(text.splitlines(), 1):
                for name, val in scan_line(f, line):
                    findings.append((f, i, name, val))
        return findings, files
    if args.range:
        diff = git("diff", "--unified=0", "--no-color", "--diff-filter=AM", args.range)
        files = [f for f in git("diff", "--name-only", "--diff-filter=A", args.range).splitlines() if f]
    else:
        diff = git("diff", "--cached", "--unified=0", "--no-color", "--diff-filter=AM")
        files = [f for f in git("diff", "--cached", "--name-only", "--diff-filter=A").splitlines() if f]
    for path, lineno, line in added_lines_from_diff(diff):
        if SKIP_FILES.search(path) or SKIP_SELF.search(path):
            continue
        for name, val in scan_line(path, line):
            findings.append((path, lineno, name, val))
    return findings, files


def cmd_scan(args) -> int:
    if os.environ.get("SECRET_GUARD_SKIP") == "1":
        print("secret-guard：SECRET_GUARD_SKIP=1，本次跳过", file=sys.stderr)
        return 0
    findings, files = collect(args)
    bad_files = [f for f in files if SENSITIVE_FILES.search(f) and not SAFE_ENV_SUFFIX.search(f)]
    if not findings and not bad_files:
        if args.verbose:
            print("secret-guard：未发现写死的密钥")
        return 0
    print("\n🔴 secret-guard 拦截：发现疑似写死的密钥，提交已中止\n", file=sys.stderr)
    for f in bad_files:
        print(f"  {f}  ← 敏感文件（.env / 私钥 / 证书）不应入库", file=sys.stderr)
    for path, lineno, name, val in findings:
        print(f"  {path}:{lineno}  {name}  {val}", file=sys.stderr)
    print(
        "\n处理方法：\n"
        "  1. 改为从环境变量或配置中心读取，删掉明文后重新 git add；\n"
        "  2. 已经推到远端过的密钥要当作泄露，去对应控制台轮换；\n"
        f"  3. 确属假数据：在该行加注释 `{ALLOW_PRAGMA}`；敏感文件确需入库的改名为 .example；\n"
        "  4. 万不得已跳过一次：git commit --no-verify（CI 仍会再查）。\n",
        file=sys.stderr,
    )
    return 1


HOOK_TEMPLATE = """#!/bin/sh
{mark}
# 由 secret-guard 安装；更新请重新执行 secret_guard.py install。原有钩子保存在 pre-commit.local 并会继续执行。
command -v python3 >/dev/null 2>&1 || {{ echo "secret-guard：未找到 python3，跳过密钥检查" >&2; exit 0; }}
python3 "$(dirname "$0")/secret_guard.py" scan || exit 1
if [ -x "$(dirname "$0")/pre-commit.local" ]; then
  exec "$(dirname "$0")/pre-commit.local" "$@"
fi
exit 0
"""

CI_TEMPLATE = """name: secret-guard
on:
  pull_request:
  push:
    branches: [main, dev]
permissions:
  contents: read
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: 检查新增代码里是否有写死的密钥
        run: |
          if [ "${{ github.event_name }}" = "pull_request" ]; then
            RANGE="origin/${{ github.base_ref }}...HEAD"
          elif [ "${{ github.event.before }}" != "0000000000000000000000000000000000000000" ]; then
            RANGE="${{ github.event.before }}...${{ github.sha }}"
          else
            exit 0
          fi
          python3 .github/secret-guard/secret_guard.py scan --range "$RANGE" --verbose
"""


def repo_root() -> Path:
    return Path(git("rev-parse", "--show-toplevel").strip())


def hooks_dir() -> Path:
    custom = git("config", "--get", "core.hooksPath", check=False).strip()
    if custom:
        sys.exit(f"本仓库设置了 core.hooksPath={custom}（如 husky），请在那套钩子里加一行：\n"
                 f"  python3 <本脚本路径> scan || exit 1")
    return Path(git("rev-parse", "--path-format=absolute", "--git-common-dir").strip()) / "hooks"


def cmd_install(args) -> int:
    hd = hooks_dir()
    hd.mkdir(parents=True, exist_ok=True)
    hook = hd / "pre-commit"
    if hook.exists() and HOOK_MARK not in hook.read_text(errors="ignore"):
        local = hd / "pre-commit.local"
        if local.exists():
            sys.exit(f"{hook} 已存在且 {local} 也已存在，请手工合并后再装")
        hook.rename(local)
        print(f"原有 pre-commit 钩子已保留为 {local}，会在检查通过后继续执行")
    shutil.copy2(__file__, hd / "secret_guard.py")
    hook.write_text(HOOK_TEMPLATE.format(mark=HOOK_MARK))
    hook.chmod(hook.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    print(f"✅ 已安装 pre-commit 钩子：{hook}（本仓库所有 worktree 共用）")
    if args.ci:
        root = repo_root()
        dst = root / ".github" / "secret-guard"
        dst.mkdir(parents=True, exist_ok=True)
        shutil.copy2(__file__, dst / "secret_guard.py")
        wf = root / ".github" / "workflows" / "secret-guard.yml"
        wf.parent.mkdir(parents=True, exist_ok=True)
        wf.write_text(CI_TEMPLATE)
        print(f"✅ 已写入 CI 检查：{wf} 与 {dst / 'secret_guard.py'}（需提交并开 PR 生效）")
    return 0


def cmd_uninstall(_args) -> int:
    hd = hooks_dir()
    hook, local = hd / "pre-commit", hd / "pre-commit.local"
    if not hook.exists() or HOOK_MARK not in hook.read_text(errors="ignore"):
        print("未发现 secret-guard 安装的钩子")
        return 0
    hook.unlink()
    (hd / "secret_guard.py").unlink(missing_ok=True)
    if local.exists():
        local.rename(hook)
        print("已恢复原有 pre-commit 钩子")
    print("✅ 已卸载 secret-guard 钩子")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="拦截写死在代码里的密钥")
    sub = ap.add_subparsers(dest="cmd")
    sp = sub.add_parser("scan", help="扫描（默认扫暂存区）")
    g = sp.add_mutually_exclusive_group()
    g.add_argument("--range", help="扫一段提交新增的行，如 origin/dev...HEAD")
    g.add_argument("--all", action="store_true", help="扫全部已跟踪文件")
    sp.add_argument("--verbose", action="store_true")
    ip = sub.add_parser("install", help="安装 pre-commit 钩子")
    ip.add_argument("--ci", action="store_true", help="同时写入 GitHub Actions 检查")
    sub.add_parser("uninstall", help="卸载 pre-commit 钩子")
    args = ap.parse_args()
    if args.cmd in (None, "scan"):
        if args.cmd is None:
            args = ap.parse_args(["scan", *sys.argv[1:]])
        return cmd_scan(args)
    return {"install": cmd_install, "uninstall": cmd_uninstall}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
