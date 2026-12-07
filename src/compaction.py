from dataclasses import dataclass
from typing import Any

from pydantic_ai.messages import (
    BinaryContent,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ThinkingPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)

from src.agents import llmagent
from src.config import config
from src.model_registry import model_registry

COMPACTION_PROMPT_TEMPLATE = (
    "You are compressing an earlier segment of a conversation into a concise, accurate context summary "
    "so the assistant can continue seamlessly with recent messages.\n"
    "Rules:\n"
    "- Write in the same primary language as the conversation.\n"
    "- Preserve key facts, user preferences, explicit constraints, decisions, workspace/file paths, "
    "commands/results, and unresolved tasks.\n"
    "- If an earlier <context_summary> block appears in the transcript, merge its still-relevant points.\n"
    "- Be concise and structured (short bullet points). Do NOT invent facts.\n"
    "- Output ONLY the summary content without wrapping XML tags.\n"
    "{focus_block}\n"
    "Earlier conversation transcript:\n"
    "{transcript}"
)


@dataclass(slots=True)
class CompactionResult:
    """单次上下文压缩的执行结果。"""

    compacted: bool
    messages: list[ModelMessage]
    before_count: int
    after_count: int
    summarized_count: int
    reason: str = ""


def get_last_input_tokens(messages: list[ModelMessage]) -> int | None:
    """从消息历史倒序查找最近一次模型响应记录的 input_tokens。"""
    for msg in reversed(messages):
        if not isinstance(msg, ModelResponse):
            continue
        usage = getattr(msg, "usage", None)
        if usage is None:
            continue
        in_tokens = getattr(usage, "input_tokens", None)
        if isinstance(in_tokens, int) and in_tokens > 0:
            return in_tokens
    return None


def should_auto_compact(
    messages: list[ModelMessage],
    provider_name: str,
    model_name: str,
) -> tuple[bool, int | None, int | None]:
    """判断是否达到自动压缩阈值，返回 (should_compact, last_input_tokens, max_context)。"""
    if not config.compaction.enabled or not messages:
        return False, None, None

    limits = model_registry.resolve_limits(provider_name, model_name)
    if limits.max_context is None or limits.max_context <= 0:
        return False, None, None

    last_in = get_last_input_tokens(messages)
    if last_in is None:
        return False, None, limits.max_context

    threshold_tokens = int(
        limits.max_context * (config.compaction.threshold_percent / 100.0)
    )
    return last_in >= threshold_tokens, last_in, limits.max_context


def split_messages_for_compaction(
    messages: list[ModelMessage],
    keep_recent_turns: int,
) -> tuple[list[ModelMessage], list[ModelMessage]]:
    """按包含 UserPromptPart 的 ModelRequest 边界切分历史，不拆散工具调用链。"""
    if keep_recent_turns <= 0:
        return list(messages), []

    turn_starts: list[int] = [
        idx
        for idx, msg in enumerate(messages)
        if isinstance(msg, ModelRequest)
        and any(isinstance(part, UserPromptPart) for part in msg.parts)
    ]
    if len(turn_starts) <= keep_recent_turns:
        return [], list(messages)

    split_idx = turn_starts[-keep_recent_turns]
    return list(messages[:split_idx]), list(messages[split_idx:])


def _format_user_prompt_content(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, (list, tuple)):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                cleaned = item.strip()
                if cleaned:
                    parts.append(cleaned)
            elif isinstance(item, BinaryContent):
                parts.append(f"[附件: {item.media_type}]")
            else:
                media_type = getattr(item, "media_type", None)
                if isinstance(media_type, str) and media_type:
                    parts.append(f"[附件: {media_type}]")
        return "\n".join(parts)
    return str(content).strip()


def _truncate_text_middle(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    head = int(max_chars * 0.6)
    tail = max(0, max_chars - head)
    omitted = len(text) - head - tail
    marker = f"\n... [省略 {omitted} 字符] ...\n"
    if tail == 0:
        return text[:head] + marker
    return text[:head] + marker + text[-tail:]


def render_messages_for_summary(
    messages: list[ModelMessage],
    max_chars: int = 48000,
) -> str:
    """将早期消息转为纯文本摘要语料（移除 BinaryContent 字节与思考过程）。"""
    blocks: list[str] = []

    for msg in messages:
        if isinstance(msg, ModelRequest):
            for part in msg.parts:
                if isinstance(part, UserPromptPart):
                    text = _format_user_prompt_content(part.content)
                    if text:
                        blocks.append(f"[User]\n{text}")
                elif isinstance(part, ToolReturnPart):
                    tool_name = getattr(part, "tool_name", "") or "tool"
                    raw_content = str(getattr(part, "content", "") or "").strip()
                    brief = _truncate_text_middle(raw_content, 1200) if raw_content else "(empty)"
                    blocks.append(f"[工具返回: {tool_name}]\n{brief}")
        elif isinstance(msg, ModelResponse):
            for part in msg.parts:
                if isinstance(part, ThinkingPart):
                    continue
                if isinstance(part, TextPart):
                    text = (part.content or "").strip()
                    if text:
                        blocks.append(f"[Assistant]\n{text}")
                elif isinstance(part, ToolCallPart):
                    tool_name = getattr(part, "tool_name", "") or "tool"
                    raw_args = getattr(part, "args", None)
                    args_str = str(raw_args) if raw_args is not None else ""
                    if len(args_str) > 300:
                        args_str = args_str[:300] + "..."
                    blocks.append(f"[工具调用: {tool_name}] {args_str}".strip())

    transcript = "\n\n---\n\n".join(blocks)
    return _truncate_text_middle(transcript, max_chars)


async def compact_messages(
    messages: list[ModelMessage],
    *,
    provider_name: str,
    model_name: str,
    keep_recent_turns: int | None = None,
    focus: str | None = None,
    manual: bool = False,
) -> CompactionResult:
    """折叠较早消息为 `<context_summary>`，保留最近 N 轮完整消息。"""
    before_count = len(messages)
    if not messages:
        return CompactionResult(
            compacted=False,
            messages=[],
            before_count=0,
            after_count=0,
            summarized_count=0,
            reason="当前会话暂无消息，无需压缩。",
        )

    keep = (
        config.compaction.keep_recent_turns
        if keep_recent_turns is None
        else max(1, keep_recent_turns)
    )
    older, recent = split_messages_for_compaction(messages, keep)
    if not older and manual and keep > 2:
        older, recent = split_messages_for_compaction(messages, 2)

    if not older:
        return CompactionResult(
            compacted=False,
            messages=list(messages),
            before_count=before_count,
            after_count=before_count,
            summarized_count=0,
            reason="当前对话轮数较少，暂无可压缩的早期历史。",
        )

    transcript = render_messages_for_summary(older)
    if not transcript.strip():
        return CompactionResult(
            compacted=False,
            messages=list(messages),
            before_count=before_count,
            after_count=before_count,
            summarized_count=0,
            reason="早期历史中无可摘要文本内容。",
        )

    cleaned_focus = (focus or "").strip()
    focus_block = (
        f"- Pay special attention to preserving: {cleaned_focus}\n"
        if cleaned_focus
        else ""
    )
    prompt = COMPACTION_PROMPT_TEMPLATE.format(
        focus_block=focus_block,
        transcript=transcript,
    )

    run_result = await llmagent.run(
        prompt=prompt,
        message_context=None,
        provider_name=provider_name,
        model_name=model_name,
        persona_mode=None,
    )
    summary_text = str(run_result.output).strip()
    if not summary_text:
        return CompactionResult(
            compacted=False,
            messages=list(messages),
            before_count=before_count,
            after_count=before_count,
            summarized_count=0,
            reason="模型未返回有效摘要，已保留原始上下文。",
        )

    summary_block = f"<context_summary>\n{summary_text}\n</context_summary>"
    compacted_messages: list[ModelMessage] = [
        ModelRequest(parts=[UserPromptPart(content=summary_block)]),
        *recent,
    ]
    return CompactionResult(
        compacted=True,
        messages=compacted_messages,
        before_count=before_count,
        after_count=len(compacted_messages),
        summarized_count=len(older),
        reason="ok",
    )
