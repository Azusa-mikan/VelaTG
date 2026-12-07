import asyncio
import base64
from collections.abc import Awaitable, Callable
import contextlib
from dataclasses import dataclass
from datetime import datetime
import difflib
import mimetypes
import os
from pathlib import Path
import signal
import time
from typing import Any, Literal
import uuid
from xml.sax.saxutils import escape as xml_escape

import asyncssh
from pydantic_ai import RunContext, ToolReturn
from pydantic_ai.messages import BinaryContent
from pydantic_ai.toolsets import FunctionToolset

from src.config import PersonaMode, config
from src.interface import http_client
from src.output_filter import compress_command_output, truncate_middle

ToolStatus = Literal["running", "success", "error"]
ToolStatusCallback = Callable[[str, str, ToolStatus], Awaitable[None]]
PhotoSendCallback = Callable[[bytes, str, str | None], Awaitable[None]]


@dataclass(slots=True)
class ToolRunDeps:
    """工具调用时注入的用户与会话上下文。"""

    user_id: int
    session_id: int
    on_tool_status: ToolStatusCallback | None = None
    on_send_photo: PhotoSendCallback | None = None


async def _notify_tool_status(
    deps: ToolRunDeps,
    call_id: str,
    tool_name: str,
    status: ToolStatus,
) -> None:
    if deps.on_tool_status is None:
        return
    try:
        await deps.on_tool_status(call_id, tool_name, status)
    except Exception:
        pass


TOOL_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "id": "terminal",
        "name": "终端",
        "category": "系统",
        "description": "在当前会话独立工作区内执行 Shell 命令",
        "tool_name": "run_terminal",
    },
    {
        "id": "file_tools",
        "name": "文件工具",
        "category": "系统",
        "description": "读取、写入与局部编辑本地文件（支持文本、图片与 PDF）",
        "tool_name": "read_file / write_file / edit_file",
    },
    {
        "id": "ssh",
        "name": "SSH 远程执行",
        "category": "系统",
        "description": "通过预置连接配置在远程主机执行命令",
        "tool_name": "run_ssh",
    },
    {
        "id": "image_gen",
        "name": "图片生成",
        "category": "多模态",
        "description": "调用 OpenAI 兼容生图接口生成图片，保存并直接发送回聊天",
        "tool_name": "generate_image",
    },
)

_MEDIA_EXT_TO_MIME: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
}


def _xml_attr(value: Any) -> str:
    return xml_escape(str(value), {'"': "&quot;"})


def _format_tool_error_xml(tool_name: str, message: Any) -> str:
    return f'<tool_error tool="{_xml_attr(tool_name)}">{message}</tool_error>'


def _format_exec_result_xml(
    tag: str,
    attrs: dict[str, Any],
    *,
    stdout: str,
    stderr: str,
) -> str:
    attr_str = " ".join(f'{k}="{_xml_attr(v)}"' for k, v in attrs.items())
    children: list[str] = []
    if stdout:
        children.append(f"<stdout>\n{stdout}\n</stdout>")
    if stderr:
        children.append(f"<stderr>\n{stderr}\n</stderr>")
    if not children:
        return f"<{tag} {attr_str} />"
    return f"<{tag} {attr_str}>\n" + "\n".join(children) + f"\n</{tag}>"


def resolve_workspace_root() -> Path:
    """解析并返回工作区根目录的绝对路径。"""
    return Path(config.tools.terminal.workspace_root).expanduser().resolve()


def resolve_session_workspace(
    user_id: int,
    session_id: int,
    *,
    create: bool = True,
) -> Path:
    """返回指定用户与会话的工作区目录（<root>/<user_id>/<session_id>）。"""
    workspace = resolve_workspace_root() / str(user_id) / str(session_id)
    if create:
        workspace.mkdir(parents=True, exist_ok=True)
    return workspace


def _truncate_output(text: str, max_chars: int) -> tuple[str, bool]:
    return truncate_middle(text, max_chars)


def _kill_process_tree(proc: asyncio.subprocess.Process) -> None:
    """强杀子进程所属进程组，无法按进程组杀时回退直接 kill。"""
    if proc.returncode is not None:
        return
    killpg_fn = getattr(os, "killpg", None)
    sigkill = getattr(signal, "SIGKILL", None)
    if killpg_fn is not None and sigkill is not None and proc.pid:
        try:
            killpg_fn(proc.pid, sigkill)
            return
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        proc.kill()
    except ProcessLookupError:
        pass


def _save_full_command_output(
    *,
    user_id: int,
    session_id: int,
    command: str,
    raw_stdout: str,
    raw_stderr: str,
) -> str:
    """将未压缩的完整命令输出保存到当前会话工作区的 .cmd_outputs/ 目录。"""
    workspace = resolve_session_workspace(user_id, session_id, create=True)
    out_dir = workspace / ".cmd_outputs"
    out_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}.log"
    file_path = out_dir / filename
    sections = [f"$ {command}"]
    if raw_stdout:
        sections.append("--- stdout ---\n" + raw_stdout)
    if raw_stderr:
        sections.append("--- stderr ---\n" + raw_stderr)
    file_path.write_text("\n\n".join(sections), encoding="utf-8")
    return str(file_path)


async def execute_terminal_command(
    command: str,
    *,
    user_id: int,
    session_id: int,
    pwd: str | None = None,
    timeout_seconds: int | None = None,
) -> dict[str, Any]:
    """在会话工作区或指定工作目录内执行命令并返回结构化结果。"""
    cleaned_cmd = command.strip()
    if not cleaned_cmd:
        raise ValueError("执行命令不能为空")

    session_workspace = resolve_session_workspace(user_id, session_id, create=True)
    cleaned_pwd = (pwd or "").strip()
    if not cleaned_pwd:
        cwd = session_workspace
    else:
        candidate = Path(cleaned_pwd).expanduser()
        cwd = (
            candidate.resolve()
            if candidate.is_absolute()
            else (session_workspace / candidate).resolve()
        )
        if not cwd.is_dir():
            raise ValueError(f"工作目录不存在或不是目录：{cwd}")

    default_timeout = config.tools.terminal.timeout_seconds
    effective_timeout = (
        default_timeout
        if timeout_seconds is None
        else max(1, min(int(timeout_seconds), 300))
    )

    env = dict(os.environ)
    env["VELATG_WORKSPACE"] = str(session_workspace)
    env["VELATG_USER_ID"] = str(user_id)
    env["VELATG_SESSION_ID"] = str(session_id)

    shell_path = config.tools.terminal.shell
    started = time.monotonic()

    if Path(shell_path).exists():
        proc = await asyncio.create_subprocess_exec(
            shell_path,
            "-lc",
            cleaned_cmd,
            cwd=str(cwd),
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
    else:
        proc = await asyncio.create_subprocess_shell(
            cleaned_cmd,
            cwd=str(cwd),
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )

    timed_out = False
    try:
        stdout_bytes, stderr_bytes = await asyncio.wait_for(
            proc.communicate(),
            timeout=effective_timeout,
        )
        exit_code = int(proc.returncode if proc.returncode is not None else 0)
    except asyncio.TimeoutError:
        timed_out = True
        _kill_process_tree(proc)
        stdout_bytes, stderr_bytes = await proc.communicate()
        exit_code = -1
    except asyncio.CancelledError:
        _kill_process_tree(proc)
        with contextlib.suppress(Exception):
            await proc.wait()
        raise

    duration_ms = int((time.monotonic() - started) * 1000)

    raw_stdout = stdout_bytes.decode("utf-8", errors="replace")
    raw_stderr = stderr_bytes.decode("utf-8", errors="replace")
    stdout_text, out_comp = compress_command_output(
        cleaned_cmd,
        raw_stdout,
        apply_cmd_filter=True,
    )
    stderr_text, err_comp = compress_command_output(
        cleaned_cmd,
        raw_stderr,
        apply_cmd_filter=False,
    )

    was_compressed = out_comp or err_comp
    full_output_path: str | None = None
    if was_compressed and (raw_stdout or raw_stderr):
        full_output_path = await asyncio.to_thread(
            _save_full_command_output,
            user_id=user_id,
            session_id=session_id,
            command=cleaned_cmd,
            raw_stdout=raw_stdout,
            raw_stderr=raw_stderr,
        )

    return {
        "exit_code": exit_code,
        "timed_out": timed_out,
        "cwd": str(cwd),
        "duration_ms": duration_ms,
        "stdout": stdout_text,
        "stderr": stderr_text,
        "compressed": was_compressed,
        "full_output_path": full_output_path,
    }


def _detect_image_format(data: bytes) -> tuple[str, str]:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png", "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg", "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp", "image/webp"
    return ".png", "image/png"


async def execute_ssh_command(
    profile: str,
    cmd: str,
    *,
    user_id: int | None = None,
    session_id: int | None = None,
) -> dict[str, Any]:
    """按后端预置 SSH Profile 在远程主机执行单条非交互命令。"""
    cleaned_profile = profile.strip()
    cleaned_cmd = cmd.strip()
    if not cleaned_profile:
        raise ValueError("SSH profile 不能为空")
    if not cleaned_cmd:
        raise ValueError("执行命令 cmd 不能为空")

    profiles = config.tools.ssh.profiles
    matched = next((p for p in profiles if p.name == cleaned_profile), None)
    if matched is None:
        available = ", ".join(p.name for p in profiles) or "(无已配置 profile)"
        raise ValueError(f"未找到 SSH profile：{cleaned_profile}。可用 profile：{available}")

    timeout = config.tools.ssh.timeout_seconds
    connect_kwargs: dict[str, Any] = {
        "host": matched.host,
        "port": matched.port,
        "username": matched.username,
        "known_hosts": None,
        "connect_timeout": min(timeout, 20),
    }
    if matched.auth_type == "password":
        connect_kwargs["password"] = matched.password
        connect_kwargs["client_keys"] = None
    else:
        if matched.key_path:
            key_file = Path(matched.key_path).expanduser()
            if not key_file.is_file():
                raise ValueError(f"SSH 私钥文件不存在：{key_file}")
            connect_kwargs["client_keys"] = [str(key_file)]
        if matched.password:
            connect_kwargs["passphrase"] = matched.password

    started = time.monotonic()
    timed_out = False
    conn: Any = None
    try:
        conn = await asyncio.wait_for(
            asyncssh.connect(**connect_kwargs),
            timeout=timeout,
        )
        try:
            proc_res = await asyncio.wait_for(
                conn.run(cleaned_cmd, check=False),
                timeout=timeout,
            )
            exit_code = int(proc_res.exit_status if proc_res.exit_status is not None else 0)
            raw_stdout = str(proc_res.stdout or "")
            raw_stderr = str(proc_res.stderr or "")
        except asyncio.TimeoutError:
            timed_out = True
            exit_code = -1
            raw_stdout = ""
            raw_stderr = f"SSH 命令执行超时（>{timeout}s）"
    except asyncio.TimeoutError:
        timed_out = True
        exit_code = -1
        raw_stdout = ""
        raw_stderr = f"SSH 连接超时（>{timeout}s）"
    except asyncio.CancelledError:
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()
        raise
    finally:
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()

    duration_ms = int((time.monotonic() - started) * 1000)
    stdout_text, out_comp = compress_command_output(
        cleaned_cmd,
        raw_stdout,
        apply_cmd_filter=True,
    )
    stderr_text, err_comp = compress_command_output(
        cleaned_cmd,
        raw_stderr,
        apply_cmd_filter=False,
    )
    was_compressed = out_comp or err_comp
    full_output_path: str | None = None
    if (
        was_compressed
        and (raw_stdout or raw_stderr)
        and user_id is not None
        and session_id is not None
    ):
        full_output_path = await asyncio.to_thread(
            _save_full_command_output,
            user_id=user_id,
            session_id=session_id,
            command=f"ssh {matched.name}: {cleaned_cmd}",
            raw_stdout=raw_stdout,
            raw_stderr=raw_stderr,
        )
    return {
        "profile": matched.name,
        "host": f"{matched.username}@{matched.host}:{matched.port}",
        "exit_code": exit_code,
        "timed_out": timed_out,
        "duration_ms": duration_ms,
        "stdout": stdout_text,
        "stderr": stderr_text,
        "compressed": was_compressed,
        "full_output_path": full_output_path,
    }


async def execute_image_generation(
    prompt: str,
    *,
    user_id: int,
    session_id: int,
    size: str | None = None,
) -> dict[str, Any]:
    """调用 OpenAI 兼容生图接口，将图片落盘到当前会话工作区并返回字节与元信息。"""
    cleaned_prompt = prompt.strip()
    if not cleaned_prompt:
        raise ValueError("生图提示词 prompt 不能为空")

    img_cfg = config.tools.image_gen
    if not img_cfg.base_url:
        raise ValueError("尚未配置生图接口 Base URL")
    if not img_cfg.api_key:
        raise ValueError("尚未配置生图接口 API Key")
    if not img_cfg.model:
        raise ValueError("尚未配置生图模型名称")

    effective_size = (size or "").strip() or img_cfg.default_size.strip()
    payload: dict[str, Any] = {
        "model": img_cfg.model,
        "prompt": cleaned_prompt,
        "n": 1,
    }
    if effective_size:
        payload["size"] = effective_size

    endpoint = f"{img_cfg.base_url.rstrip('/')}/images/generations"
    resp = await http_client.post(
        endpoint,
        headers={
            "Authorization": f"Bearer {img_cfg.api_key}",
            "Content-Type": "application/json",
        },
        json=payload,
        timeout=img_cfg.timeout_seconds,
    )
    if resp.status_code >= 400:
        detail = " ".join(resp.text.split()).strip()[:400]
        raise RuntimeError(f"生图接口返回 HTTP {resp.status_code}：{detail or '请求失败'}")

    body = resp.json()
    items = body.get("data") if isinstance(body, dict) else None
    if not isinstance(items, list) or not items or not isinstance(items[0], dict):
        raise RuntimeError("生图接口响应缺少 data 图片数据")

    first = items[0]
    revised_prompt = str(first.get("revised_prompt") or "").strip()
    img_bytes: bytes
    if isinstance(first.get("b64_json"), str) and first["b64_json"].strip():
        img_bytes = base64.b64decode(first["b64_json"])
    elif isinstance(first.get("url"), str) and first["url"].strip():
        dl = await http_client.get(
            first["url"].strip(),
            timeout=img_cfg.timeout_seconds,
        )
        if dl.status_code >= 400:
            raise RuntimeError(f"下载生成图片失败（HTTP {dl.status_code}）")
        img_bytes = dl.content
    else:
        raise RuntimeError("生图接口未返回 b64_json 或 url")

    if not img_bytes:
        raise RuntimeError("生图接口返回了空图片数据")

    ext, media_type = _detect_image_format(img_bytes)
    workspace = resolve_session_workspace(user_id, session_id, create=True)
    gen_dir = workspace / "generated_images"
    gen_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}{ext}"
    file_path = gen_dir / filename
    file_path.write_bytes(img_bytes)

    return {
        "path": str(file_path),
        "relative_path": f"generated_images/{filename}",
        "filename": filename,
        "bytes": img_bytes,
        "media_type": media_type,
        "size": effective_size,
        "model": img_cfg.model,
        "revised_prompt": revised_prompt,
    }


async def execute_file_read(
    path: str,
    *,
    user_id: int,
    session_id: int,
    start_line: int | None = None,
    end_line: int | None = None,
) -> dict[str, Any]:
    """读取本地文本（按行分页）或图片/PDF 文件，返回结构化结果。"""
    cleaned_path = path.strip()
    if not cleaned_path:
        raise ValueError("文件路径 path 不能为空")

    workspace = resolve_session_workspace(user_id, session_id, create=True)
    candidate = Path(cleaned_path).expanduser()
    resolved = (
        candidate.resolve()
        if candidate.is_absolute()
        else (workspace / candidate).resolve()
    )

    cfg = config.tools.file_tools
    if cfg.restrict_to_workspace and not resolved.is_relative_to(workspace):
        raise ValueError(f"当前配置仅允许读取会话工作区内的文件：{workspace}")

    if not resolved.exists():
        raise ValueError(f"文件不存在：{resolved}")
    if resolved.is_dir():
        raise ValueError(f"目标是目录而非文件：{resolved}")

    stat_size = resolved.stat().st_size
    ext = resolved.suffix.lower()

    if ext in _MEDIA_EXT_TO_MIME:
        if stat_size > cfg.max_media_bytes:
            limit_mb = cfg.max_media_bytes / (1024 * 1024)
            raise ValueError(
                f"媒体文件过大（{stat_size} 字节），超过单文件上限 {limit_mb:.1f} MB"
            )
        raw_bytes = await asyncio.to_thread(resolved.read_bytes)
        media_type = _MEDIA_EXT_TO_MIME[ext]
        return {
            "kind": "media",
            "path": str(resolved),
            "media_type": media_type,
            "size_bytes": len(raw_bytes),
            "bytes": raw_bytes,
        }

    def _read_sample_and_text() -> tuple[bool, str]:
        with resolved.open("rb") as fh:
            head = fh.read(8192)
            if b"\x00" in head:
                return True, ""
            rest = fh.read()
        data = head + rest
        return False, data.decode("utf-8", errors="replace")

    is_binary, full_text = await asyncio.to_thread(_read_sample_and_text)
    if is_binary:
        guessed_mime = mimetypes.guess_type(str(resolved))[0] or "application/octet-stream"
        return {
            "kind": "binary",
            "path": str(resolved),
            "media_type": guessed_mime,
            "size_bytes": stat_size,
        }

    all_lines = full_text.splitlines()
    total_lines = len(all_lines)
    if total_lines == 0:
        return {
            "kind": "text",
            "path": str(resolved),
            "start_line": 0,
            "end_line": 0,
            "total_lines": 0,
            "truncated": False,
            "truncate_reason": None,
            "next_start_line": None,
            "content": "",
        }

    eff_start = 1 if start_line is None else max(1, int(start_line))
    if eff_start > total_lines:
        raise ValueError(f"start_line ({eff_start}) 超过文件总行数 ({total_lines})")

    eff_end = total_lines if end_line is None else min(total_lines, max(eff_start, int(end_line)))

    truncated = False
    truncate_reason: str | None = None
    max_lines = cfg.max_lines
    max_chars = cfg.max_chars

    if eff_end - eff_start + 1 > max_lines:
        eff_end = eff_start + max_lines - 1
        truncated = True
        truncate_reason = "max_lines"

    selected_lines: list[str] = []
    acc_chars = 0
    actual_end = eff_start - 1
    for line_no in range(eff_start, eff_end + 1):
        formatted = f"{line_no}: {all_lines[line_no - 1]}"
        add_len = len(formatted) + (1 if selected_lines else 0)
        if selected_lines and acc_chars + add_len > max_chars:
            truncated = True
            truncate_reason = "max_chars"
            break
        if not selected_lines and len(formatted) > max_chars:
            selected_lines.append(formatted[:max_chars])
            actual_end = line_no
            truncated = True
            truncate_reason = "max_chars"
            break
        selected_lines.append(formatted)
        acc_chars += add_len
        actual_end = line_no

    next_start_line = actual_end + 1 if actual_end < total_lines else None
    if actual_end < total_lines and not truncated and end_line is None:
        truncated = True

    return {
        "kind": "text",
        "path": str(resolved),
        "start_line": eff_start,
        "end_line": actual_end,
        "total_lines": total_lines,
        "truncated": truncated,
        "truncate_reason": truncate_reason,
        "next_start_line": next_start_line,
        "content": "\n".join(selected_lines),
    }


def _resolve_file_tool_path(
    path: str,
    *,
    user_id: int,
    session_id: int,
) -> Path:
    cleaned_path = path.strip()
    if not cleaned_path:
        raise ValueError("文件路径 path 不能为空")
    workspace = resolve_session_workspace(user_id, session_id, create=True)
    candidate = Path(cleaned_path).expanduser()
    resolved = (
        candidate.resolve()
        if candidate.is_absolute()
        else (workspace / candidate).resolve()
    )
    if config.tools.file_tools.restrict_to_workspace and not resolved.is_relative_to(workspace):
        raise ValueError(f"当前配置仅允许操作会话工作区内的文件：{workspace}")
    return resolved


def _atomic_write_text(target: Path, text: str) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    encoded = text.encode("utf-8")
    tmp_path = target.parent / f".{target.name}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        tmp_path.write_bytes(encoded)
        os.replace(tmp_path, target)
    except Exception:
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise
    return len(encoded)


async def execute_file_write(
    path: str,
    content: str,
    *,
    user_id: int,
    session_id: int,
    mode: Literal["overwrite", "create_only", "append"] = "overwrite",
) -> dict[str, Any]:
    """创建、覆盖或追加写入本地文本文件。"""
    if mode not in {"overwrite", "create_only", "append"}:
        raise ValueError(f"不支持的写入模式：{mode!r}（仅支持 overwrite / create_only / append）")

    resolved = _resolve_file_tool_path(path, user_id=user_id, session_id=session_id)
    if resolved.exists() and resolved.is_dir():
        raise ValueError(f"目标是目录而非文件：{resolved}")

    existed = resolved.exists()
    if mode == "create_only" and existed:
        raise ValueError(f"文件已存在且 mode=create_only，拒绝覆盖：{resolved}")

    def _do_write() -> tuple[str, int, int]:
        if mode == "append" and existed:
            existing_text = resolved.read_text(encoding="utf-8", errors="replace")
            final_text = existing_text + content
            byte_len = _atomic_write_text(resolved, final_text)
            return "appended", byte_len, len(final_text.splitlines())
        byte_len = _atomic_write_text(resolved, content)
        action = "overwritten" if existed else "created"
        return action, byte_len, len(content.splitlines())

    action, byte_len, total_lines = await asyncio.to_thread(_do_write)
    return {
        "path": str(resolved),
        "action": action,
        "bytes": byte_len,
        "total_lines": total_lines,
    }


async def execute_file_edit(
    path: str,
    old_text: str,
    new_text: str,
    *,
    user_id: int,
    session_id: int,
    replace_all: bool = False,
) -> dict[str, Any]:
    """对本地文本文件执行精确替换，返回替换统计与前后 3 行上下文精简 diff。"""
    if not old_text:
        raise ValueError("待替换文本 old_text 不能为空")

    resolved = _resolve_file_tool_path(path, user_id=user_id, session_id=session_id)
    if not resolved.exists():
        raise ValueError(f"文件不存在：{resolved}")
    if resolved.is_dir():
        raise ValueError(f"目标是目录而非文件：{resolved}")

    def _do_edit() -> tuple[int, int, str, bool]:
        raw = resolved.read_bytes()
        if b"\x00" in raw[:8192]:
            raise ValueError(f"二进制文件不支持文本编辑：{resolved}")
        original = raw.decode("utf-8", errors="replace")
        count = original.count(old_text)
        if count == 0:
            raise ValueError("未在文件中找到匹配的 old_text，请核对缩进与空白字符")
        if count > 1 and not replace_all:
            raise ValueError(
                f"old_text 在文件中出现 {count} 次，请补充更多上下文使其唯一，或设置 replace_all=True"
            )
        updated = (
            original.replace(old_text, new_text)
            if replace_all
            else original.replace(old_text, new_text, 1)
        )
        replacements = count if replace_all else 1
        _atomic_write_text(resolved, updated)

        diff_lines = list(
            difflib.unified_diff(
                original.splitlines(),
                updated.splitlines(),
                fromfile=f"a/{resolved.name}",
                tofile=f"b/{resolved.name}",
                n=3,
                lineterm="",
            )
        )
        diff_raw = "\n".join(diff_lines)
        diff_text, diff_trunc = _truncate_output(
            diff_raw,
            config.tools.file_tools.max_diff_chars,
        )
        return replacements, len(updated.splitlines()), diff_text, diff_trunc

    replacements, total_lines, diff_text, diff_trunc = await asyncio.to_thread(_do_edit)
    return {
        "path": str(resolved),
        "replacements": replacements,
        "total_lines": total_lines,
        "diff": diff_text,
        "diff_truncated": diff_trunc,
    }


def resolve_effective_tool_ids(persona_mode: PersonaMode | None) -> list[str]:
    """按人设选择与全局开关解析本次允许挂载的工具 ID 列表。"""
    if persona_mode is None:
        return []

    global_enabled = config.tools.enabled_tool_ids()
    enabled_set = set(global_enabled)
    active_persona = config.personas.get_active_persona(persona_mode)

    if active_persona is not None and active_persona.tools is not None:
        normalized: list[str] = []
        seen: set[str] = set()
        for tid in active_persona.tools:
            mapped = "file_tools" if tid == "file_read" else tid
            if mapped in enabled_set and mapped not in seen:
                seen.add(mapped)
                normalized.append(mapped)
        return normalized

    if persona_mode == "agent":
        return global_enabled

    return []


def build_toolsets(
    persona_mode: PersonaMode | None,
) -> list[FunctionToolset[ToolRunDeps]]:
    """根据当前会话模式和激活人设构建 pydantic-ai 工具集。"""
    effective_ids = resolve_effective_tool_ids(persona_mode)
    if not effective_ids:
        return []

    toolset: FunctionToolset[ToolRunDeps] = FunctionToolset()

    if "terminal" in effective_ids:

        @toolset.tool
        async def run_terminal(
            ctx: RunContext[ToolRunDeps],
            command: str,
            pwd: str | None = None,
            timeout_seconds: int | None = None,
        ) -> str:
            """Execute a non-interactive shell command on the host machine.

            Behavior and constraints:
            - Each call spawns a fresh, non-interactive shell process (`cd` state does NOT persist across calls; chain commands with `&&` or pass `pwd` instead).
            - Never run interactive programs (e.g. `vim`, `less`, `top`, `nano`, or commands waiting on stdin); pass non-interactive flags such as `-y` or `--no-pager`.
            - When `pwd` is omitted, the command runs inside this session's dedicated persistent workspace directory (files saved there persist across turns, and its path is always exposed via `$VELATG_WORKSPACE`).
            - Output is automatically cleaned/compressed (ANSI stripped, progress bars collapsed, repeated lines folded, noisy git/pytest boilerplate trimmed). Whenever output is compressed, the full raw output is saved and reported in `full_output_path` so you can inspect it with `read_file`.

            Args:
                command: Non-interactive shell command to execute.
                pwd: Optional working directory override. Omit to use the session's assigned workspace directory. Relative paths resolve against the session workspace; absolute paths or `~` are also accepted.
                timeout_seconds: Optional timeout in seconds (1-300). Defaults to the configured terminal timeout.
            """
            call_id = uuid.uuid4().hex[:8]
            await _notify_tool_status(ctx.deps, call_id, "run_terminal", "running")
            try:
                result = await execute_terminal_command(
                    command,
                    user_id=ctx.deps.user_id,
                    session_id=ctx.deps.session_id,
                    pwd=pwd,
                    timeout_seconds=timeout_seconds,
                )
            except ValueError as exc:
                await _notify_tool_status(ctx.deps, call_id, "run_terminal", "error")
                return _format_tool_error_xml("run_terminal", exc)

            final_status: ToolStatus = (
                "error"
                if result["timed_out"] or result["exit_code"] != 0
                else "success"
            )
            await _notify_tool_status(ctx.deps, call_id, "run_terminal", final_status)
            attrs: dict[str, Any] = {
                "cwd": result["cwd"],
                "exit_code": result["exit_code"],
                "timed_out": str(bool(result["timed_out"])).lower(),
            }
            if result.get("compressed"):
                attrs["compressed"] = "true"
            if result.get("full_output_path"):
                attrs["full_output_path"] = result["full_output_path"]
            return _format_exec_result_xml(
                "terminal_result",
                attrs,
                stdout=result["stdout"],
                stderr=result["stderr"],
            )

    if "file_tools" in effective_ids:
        ft_cfg = config.tools.file_tools

        if ft_cfg.read_enabled:

            @toolset.tool
            async def read_file(
                ctx: RunContext[ToolRunDeps],
                path: str,
                start_line: int | None = None,
                end_line: int | None = None,
            ) -> ToolReturn | str:
                """Read a local text, code, log, image, or PDF file.

                Relative paths resolve against the current session workspace (`$VELATG_WORKSPACE`); absolute paths and `~` are also supported.
                For text files, output is returned in XML with 1-based line numbers and paginated when large.
                For image (PNG/JPEG/WEBP/GIF) and PDF files, the binary content is returned directly for visual inspection.

                Args:
                    path: Path to the file to read (relative to session workspace, or absolute / `~`).
                    start_line: Optional 1-based starting line number (text files only).
                    end_line: Optional 1-based inclusive ending line number (text files only).
                """
                call_id = uuid.uuid4().hex[:8]
                await _notify_tool_status(ctx.deps, call_id, "read_file", "running")
                try:
                    result = await execute_file_read(
                        path=path,
                        user_id=ctx.deps.user_id,
                        session_id=ctx.deps.session_id,
                        start_line=start_line,
                        end_line=end_line,
                    )
                except Exception as exc:
                    await _notify_tool_status(ctx.deps, call_id, "read_file", "error")
                    return _format_tool_error_xml("read_file", exc)

                await _notify_tool_status(ctx.deps, call_id, "read_file", "success")

                if result["kind"] == "media":
                    meta_xml = (
                        f'<file_media path="{_xml_attr(result["path"])}" '
                        f'media_type="{_xml_attr(result["media_type"])}" '
                        f'size_bytes="{result["size_bytes"]}" />'
                    )
                    return ToolReturn(
                        return_value=meta_xml,
                        content=[
                            BinaryContent(
                                data=result["bytes"],
                                media_type=result["media_type"],
                            )
                        ],
                    )

                if result["kind"] == "binary":
                    return (
                        f'<file_binary path="{_xml_attr(result["path"])}" '
                        f'media_type="{_xml_attr(result["media_type"])}" '
                        f'size_bytes="{result["size_bytes"]}" />'
                    )

                attrs: dict[str, Any] = {
                    "path": result["path"],
                    "start_line": result["start_line"],
                    "end_line": result["end_line"],
                    "total_lines": result["total_lines"],
                }
                if result["truncated"]:
                    attrs["truncated"] = "true"
                    if result["truncate_reason"]:
                        attrs["reason"] = result["truncate_reason"]
                    if result["next_start_line"] is not None:
                        attrs["next_start_line"] = result["next_start_line"]
                attr_str = " ".join(f'{k}="{_xml_attr(v)}"' for k, v in attrs.items())
                if not result["content"]:
                    return f"<file_content {attr_str} />"
                return f"<file_content {attr_str}>\n{result['content']}\n</file_content>"

        if ft_cfg.write_enabled:

            @toolset.tool
            async def write_file(
                ctx: RunContext[ToolRunDeps],
                path: str,
                content: str,
                mode: Literal["overwrite", "create_only", "append"] = "overwrite",
            ) -> str:
                """Write full text content to a local file (create, overwrite, or append). Parent directories are created automatically.

                Args:
                    path: Target file path (relative to session workspace, or absolute / `~`).
                    content: Full UTF-8 text content to write.
                    mode: Write mode: 'overwrite' (default), 'create_only' (fail if exists), or 'append'.
                """
                call_id = uuid.uuid4().hex[:8]
                await _notify_tool_status(ctx.deps, call_id, "write_file", "running")
                try:
                    result = await execute_file_write(
                        path=path,
                        content=content,
                        user_id=ctx.deps.user_id,
                        session_id=ctx.deps.session_id,
                        mode=mode,
                    )
                except Exception as exc:
                    await _notify_tool_status(ctx.deps, call_id, "write_file", "error")
                    return _format_tool_error_xml("write_file", exc)

                await _notify_tool_status(ctx.deps, call_id, "write_file", "success")
                return (
                    f'<file_write_result path="{_xml_attr(result["path"])}" '
                    f'action="{_xml_attr(result["action"])}" '
                    f'bytes="{result["bytes"]}" '
                    f'total_lines="{result["total_lines"]}" />'
                )

        if ft_cfg.edit_enabled:

            @toolset.tool
            async def edit_file(
                ctx: RunContext[ToolRunDeps],
                path: str,
                old_text: str,
                new_text: str,
                replace_all: bool = False,
            ) -> str:
                """Edit an existing text file by replacing an exact substring and return a compact unified diff.

                Args:
                    path: Target file path (relative to session workspace, or absolute / `~`).
                    old_text: Exact existing text to match and replace (must be unique unless replace_all=True).
                    new_text: Replacement text (empty string deletes old_text).
                    replace_all: Set True to replace every occurrence instead of requiring a unique match.
                """
                call_id = uuid.uuid4().hex[:8]
                await _notify_tool_status(ctx.deps, call_id, "edit_file", "running")
                try:
                    result = await execute_file_edit(
                        path=path,
                        old_text=old_text,
                        new_text=new_text,
                        user_id=ctx.deps.user_id,
                        session_id=ctx.deps.session_id,
                        replace_all=replace_all,
                    )
                except Exception as exc:
                    await _notify_tool_status(ctx.deps, call_id, "edit_file", "error")
                    return _format_tool_error_xml("edit_file", exc)

                await _notify_tool_status(ctx.deps, call_id, "edit_file", "success")
                attrs: dict[str, Any] = {
                    "path": result["path"],
                    "replacements": result["replacements"],
                    "total_lines": result["total_lines"],
                }
                if result["diff_truncated"]:
                    attrs["diff_truncated"] = "true"
                attr_str = " ".join(f'{k}="{_xml_attr(v)}"' for k, v in attrs.items())
                if not result["diff"]:
                    return f"<file_edit_result {attr_str} />"
                return (
                    f"<file_edit_result {attr_str}>\n"
                    f"<diff>\n{result['diff']}\n</diff>\n"
                    "</file_edit_result>"
                )

    if "ssh" in effective_ids:
        profiles = config.tools.ssh.profiles
        if profiles:
            profile_lines = "\n".join(
                f"            - `{p.name}` ({p.username}@{p.host}:{p.port})"
                + (f": {p.description}" if p.description else "")
                for p in profiles
            )
        else:
            profile_lines = "            - (No SSH profiles configured yet)"

        async def run_ssh(
            ctx: RunContext[ToolRunDeps],
            profile: str,
            cmd: str,
        ) -> str:
            call_id = uuid.uuid4().hex[:8]
            await _notify_tool_status(ctx.deps, call_id, "run_ssh", "running")
            try:
                result = await execute_ssh_command(
                    profile=profile,
                    cmd=cmd,
                    user_id=ctx.deps.user_id,
                    session_id=ctx.deps.session_id,
                )
            except Exception as exc:
                await _notify_tool_status(ctx.deps, call_id, "run_ssh", "error")
                return _format_tool_error_xml("run_ssh", exc)

            final_status: ToolStatus = (
                "error"
                if result["timed_out"] or result["exit_code"] != 0
                else "success"
            )
            await _notify_tool_status(ctx.deps, call_id, "run_ssh", final_status)
            ssh_attrs: dict[str, Any] = {
                "profile": result["profile"],
                "host": result["host"],
                "exit_code": result["exit_code"],
                "timed_out": str(bool(result["timed_out"])).lower(),
            }
            if result.get("compressed"):
                ssh_attrs["compressed"] = "true"
            if result.get("full_output_path"):
                ssh_attrs["full_output_path"] = result["full_output_path"]
            return _format_exec_result_xml(
                "ssh_result",
                ssh_attrs,
                stdout=result["stdout"],
                stderr=result["stderr"],
            )

        run_ssh.__doc__ = (
            "Execute a non-interactive shell command on a remote host via a pre-configured SSH profile.\n\n"
            "Configured profiles:\n"
            f"{profile_lines}\n\n"
            "Args:\n"
            "    profile: Name of the configured SSH profile to connect to.\n"
            "    cmd: Non-interactive shell command to run on the remote host.\n"
        )
        toolset.tool(run_ssh)

    if "image_gen" in effective_ids:

        @toolset.tool
        async def generate_image(
            ctx: RunContext[ToolRunDeps],
            prompt: str,
            size: str | None = None,
        ) -> ToolReturn | str:
            """Generate an image using the configured OpenAI-compatible Images API, save it to the session workspace, send it directly to the user in Telegram, and return the image for visual inspection.

            Args:
                prompt: Detailed description of the image to generate.
                size: Optional image size (e.g. '1024x1024', '1536x1024', '1024x1536'). Omit to use the configured default size.
            """
            call_id = uuid.uuid4().hex[:8]
            await _notify_tool_status(ctx.deps, call_id, "generate_image", "running")
            try:
                result = await execute_image_generation(
                    prompt=prompt,
                    user_id=ctx.deps.user_id,
                    session_id=ctx.deps.session_id,
                    size=size,
                )
            except Exception as exc:
                await _notify_tool_status(ctx.deps, call_id, "generate_image", "error")
                return _format_tool_error_xml("generate_image", exc)

            sent_status = "not_sent"
            if ctx.deps.on_send_photo is not None:
                try:
                    await ctx.deps.on_send_photo(
                        result["bytes"],
                        result["filename"],
                        None,
                    )
                    sent_status = "sent_to_telegram"
                except Exception as exc:
                    sent_status = f"send_failed ({exc})"

            await _notify_tool_status(ctx.deps, call_id, "generate_image", "success")

            attrs: dict[str, Any] = {
                "path": result["path"],
                "workspace_path": result["relative_path"],
                "model": result["model"],
                "telegram_delivery": sent_status,
            }
            if result["size"]:
                attrs["size"] = result["size"]
            attr_str = " ".join(f'{k}="{_xml_attr(v)}"' for k, v in attrs.items())
            if result["revised_prompt"]:
                xml_ret = (
                    f"<image_result {attr_str}>\n"
                    f"<revised_prompt>{result['revised_prompt']}</revised_prompt>\n"
                    "</image_result>"
                )
            else:
                xml_ret = f"<image_result {attr_str} />"

            return ToolReturn(
                return_value=xml_ret,
                content=[
                    BinaryContent(
                        data=result["bytes"],
                        media_type=result["media_type"],
                    )
                ],
            )

    return [toolset]
