from __future__ import annotations

import re

# ANSI CSI / OSC / single-char escape sequences
_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_ANSI_ESC_RE = re.compile(r"\x1b[@-Z\\-_]")

# Commands that should skip specialized filters when complex shell chaining/redirection is present
_COMPLEX_SHELL_RE = re.compile(r"[|&;<>`]|&&|\|\|")


def strip_ansi(text: str) -> str:
    """移除 ANSI 颜色码、光标控制符与 OSC 终端控制序列。"""
    cleaned = _ANSI_OSC_RE.sub("", text)
    cleaned = _ANSI_CSI_RE.sub("", cleaned)
    cleaned = _ANSI_ESC_RE.sub("", cleaned)
    return cleaned


def collapse_carriage_returns(text: str) -> str:
    """处理 \\r 进度条覆写：保留每行最后一个非空覆写帧，消灭刷屏进度条。"""
    normalized = text.replace("\r\n", "\n")
    out_lines: list[str] = []
    for raw_line in normalized.split("\n"):
        if "\r" not in raw_line:
            out_lines.append(raw_line)
            continue
        frames = raw_line.split("\r")
        chosen = ""
        for frame in reversed(frames):
            if frame.strip():
                chosen = frame
                break
        out_lines.append(chosen)
    return "\n".join(out_lines)


def fold_repeated_lines(lines: list[str], *, min_repeat: int = 3) -> list[str]:
    """将连续完全相同的行（>= min_repeat 次）折叠为 `line  (×N)`。"""
    if not lines:
        return []
    result: list[str] = []
    prev = lines[0]
    count = 1
    for line in lines[1:]:
        if line == prev:
            count += 1
        else:
            if count >= min_repeat and prev.strip():
                result.append(f"{prev}  (×{count})")
            else:
                result.extend([prev] * count)
            prev = line
            count = 1
    if count >= min_repeat and prev.strip():
        result.append(f"{prev}  (×{count})")
    else:
        result.extend([prev] * count)
    return result


def normalize_whitespace(lines: list[str]) -> list[str]:
    """裁剪行尾空白，并将连续 2 行以上空行压为单个空行。"""
    out: list[str] = []
    blank_run = 0
    for line in lines:
        trimmed = line.rstrip()
        if not trimmed:
            blank_run += 1
            if blank_run <= 1:
                out.append("")
        else:
            blank_run = 0
            out.append(trimmed)
    while out and not out[0]:
        out.pop(0)
    while out and not out[-1]:
        out.pop()
    return out


def _filter_git_status(lines: list[str]) -> list[str]:
    """保留分支与变更清单，去掉 git status 冗长的帮助提示语。"""
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('(use "git ') and stripped.endswith(')'):
            continue
        if stripped.startswith('no changes added to commit (use "git '):
            out.append("no changes added to commit")
            continue
        if stripped.startswith('nothing added to commit but untracked files present'):
            out.append("untracked files present")
            continue
        out.append(line)
    return out


def _filter_git_diff(lines: list[str]) -> list[str]:
    """去掉 git diff 中冗余的 index hash 元信息行，完整保留文件路径与变更 hunk。"""
    return [line for line in lines if not line.startswith("index ")]


def _filter_pytest(lines: list[str]) -> list[str]:
    """压缩 pytest 输出：全通过时留摘要，有失败时保留 FAILURES/ERRORS 与汇总。"""
    joined = "\n".join(lines)
    if "pytest" not in joined.lower() and "passed" not in joined and "failed" not in joined:
        return lines

    has_failure = any(
        line.startswith(("=== FAILURES ===", "=== ERRORS ===", "FAILED ", "ERROR "))
        or " failed" in line.lower()
        for line in lines
    )

    if not has_failure:
        kept: list[str] = []
        for line in lines:
            stripped = line.strip()
            if not stripped:
                continue
            if stripped.startswith(("platform ", "rootdir:", "configfile:", "plugins:", "cachedir:")):
                continue
            if stripped.startswith("collecting ...") or stripped.startswith("collected "):
                kept.append(line)
                continue
            if stripped.startswith("=") and ("passed" in stripped or "skipped" in stripped or "warning" in stripped):
                kept.append(line)
                continue
            if " PASSED" in line or line.endswith("."):
                continue
            kept.append(line)
        return kept or lines[-10:]

    # 有失败：跳过顶部环境头与纯 PASSED 过程行，完整保留失败详情与汇总
    kept_fail: list[str] = []
    in_failures_or_summary = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(("=== FAILURES ===", "=== ERRORS ===", "=== short test summary info ===")):
            in_failures_or_summary = True
        if in_failures_or_summary:
            kept_fail.append(line)
            continue
        if stripped.startswith(("platform ", "rootdir:", "configfile:", "plugins:", "cachedir:")):
            continue
        if stripped.endswith(" PASSED") or re.fullmatch(r"[.s]+(?:\s+\[\s*\d+%\])?", stripped):
            continue
        kept_fail.append(line)
    return kept_fail or lines


def _apply_command_filter(command: str, lines: list[str]) -> list[str]:
    cleaned_cmd = command.strip()
    if not cleaned_cmd or _COMPLEX_SHELL_RE.search(cleaned_cmd):
        return lines

    parts = cleaned_cmd.split()
    if not parts:
        return lines

    # 剥离常见前缀如 `uv run` / `python -m`
    if len(parts) >= 3 and parts[0] == "uv" and parts[1] == "run":
        parts = parts[2:]
    if len(parts) >= 3 and parts[0] in {"python", "python3"} and parts[1] == "-m":
        parts = parts[2:]

    head = parts[0]
    sub = parts[1] if len(parts) > 1 else ""

    if head == "git":
        if sub == "status" and "--porcelain" not in parts and "-s" not in parts:
            return _filter_git_status(lines)
        if sub == "diff" and "--stat" not in parts and "--name-only" not in parts:
            return _filter_git_diff(lines)
    if head == "pytest":
        return _filter_pytest(lines)

    return lines


def truncate_middle(text: str, max_chars: int) -> tuple[str, bool]:
    """超长文本中间截断，保留前 60% 与后 40%。"""
    if len(text) <= max_chars:
        return text, False
    head_len = int(max_chars * 0.6)
    tail_len = max(0, max_chars - head_len)
    omitted = len(text) - head_len - tail_len
    marker = f"\n\n... [输出已截断，省略中间 {omitted} 字符] ...\n\n"
    if tail_len == 0:
        return text[:head_len] + marker, True
    return text[:head_len] + marker + text[-tail_len:], True


def compress_command_output(
    command: str,
    raw_text: str,
    *,
    apply_cmd_filter: bool = True,
) -> tuple[str, bool]:
    """对命令输出执行去噪、进度条与重复行折叠（不做字符数截断）。

    Returns:
        (processed_text, was_compressed)
    """
    if not raw_text:
        return "", False

    text = strip_ansi(raw_text)
    text = collapse_carriage_returns(text)
    lines = text.split("\n")
    if apply_cmd_filter:
        lines = _apply_command_filter(command, lines)
    lines = fold_repeated_lines(lines)
    lines = normalize_whitespace(lines)
    cleaned = "\n".join(lines)

    was_compressed = len(cleaned) < len(raw_text)
    return cleaned, was_compressed
