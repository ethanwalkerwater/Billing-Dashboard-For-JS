#!/usr/bin/env python3
"""Claude Code PreToolUse(Edit|Write|MultiEdit|NotebookEdit)：主目录只放 main，不在里面改代码。

改的文件在主目录（不在 .worktrees/ 工作区里）就拦下，提示先 `npm run task -- new <名字>`。
放行：.team/、data/local/、outputs/（本机记录和数据，不进 Git）和仓库外的文件。见 docs/口径/开发流程.md。
"""
import json
import os
import subprocess
import sys

ALLOWED = (".team/", "data/local/", "outputs/")


def git(cwd, *args):
    return subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True).stdout.strip()


def blocked(path):
    """返回拦截原因；放行返回 None。"""
    folder = os.path.dirname(os.path.abspath(path))
    while folder and not os.path.isdir(folder):
        folder = os.path.dirname(folder)
    top = git(folder, "rev-parse", "--show-toplevel")
    if not top:
        return None
    git_dir = os.path.realpath(os.path.join(folder, git(folder, "rev-parse", "--git-dir")))
    common = os.path.realpath(os.path.join(folder, git(folder, "rev-parse", "--git-common-dir")))
    if git_dir != common:  # 在工作区里
        return None
    rel = os.path.relpath(os.path.realpath(os.path.abspath(path)), os.path.realpath(top))
    if rel.startswith("..") or rel.startswith(ALLOWED):
        return None
    return (
        f"主目录只放 main，不在里面改代码（{rel}）。先在主目录执行 "
        "`npm run task -- new <模块>-<事>` 建工作区，到 .worktrees/<名字> 里改；"
        "规则见 docs/口径/开发流程.md。"
    )


def main():
    data = json.load(sys.stdin)
    tool_input = data.get("tool_input") or {}
    path = tool_input.get("file_path") or tool_input.get("notebook_path")
    if not path:
        return 0
    reason = blocked(path)
    if reason:
        print(reason, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
