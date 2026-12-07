from datetime import datetime
from pathlib import Path
from typing import Any

from pydantic_ai import ModelMessagesTypeAdapter
from pydantic_ai.messages import ModelMessage
from tortoise import Tortoise
from tortoise.context import TortoiseContext
from tortoise.transactions import in_transaction

from src.config import config
from src.constants import DATA_DIR
from src.sql.model import (
    GroupFlowMessage,
    GroupSession,
    GroupSessionState,
    PrivateSession,
    SessionState,
    TGGroup,
    TGUser,
)

DEFAULT_SESSION_TITLE = "新对话"
AUTO_TITLE_MAX_LEN = 30
VALID_SESSION_MODES = {"chat", "agent"}
_UNSET = object()

_SUMMARY_FIELDS = (
    "id",
    "user_id",
    "topic_id",
    "title",
    "title_status",
    "mode",
    "is_active",
    "provider",
    "model",
    "message_count",
    "created_at",
    "updated_at",
)


_GROUP_SUMMARY_FIELDS = (
    "id",
    "group_id",
    "topic_id",
    "title",
    "mode",
    "provider",
    "model",
    "message_count",
    "flow_cursor",
    "created_at",
    "updated_at",
)


def _format_dt(value: datetime | None) -> str:
    if value is None:
        return ""
    return value.isoformat()


def _build_auto_title(source: str | None) -> str | None:
    if not source:
        return None
    normalized = " ".join(source.split()).strip()
    if not normalized:
        return None
    if len(normalized) > AUTO_TITLE_MAX_LEN:
        return normalized[:AUTO_TITLE_MAX_LEN].rstrip() + "..."
    return normalized


build_fallback_title = _build_auto_title


class SQLdb:
    def __init__(self, db_path: Path) -> None:
        self.path = db_path
        self.db_context = TortoiseContext()

    async def init_db(self):
        await Tortoise.init(
            db_url=f"sqlite://{self.path.as_posix()}",
            modules={"models": ["src.sql.model"]},
            _enable_global_fallback=True,
        )
        await Tortoise.generate_schemas()

    async def close_db(self):
        await Tortoise.close_connections()

    @staticmethod
    def _serialize_messages(messages: list[ModelMessage]) -> list[dict[str, Any]]:
        if not messages:
            return []
        dumped = ModelMessagesTypeAdapter.dump_python(messages, mode="json")
        return dumped if isinstance(dumped, list) else []

    @staticmethod
    def _deserialize_messages(raw: Any) -> list[ModelMessage]:
        if not raw:
            return []
        return list(ModelMessagesTypeAdapter.validate_python(raw))

    @staticmethod
    def _serialize_session_summary(session: PrivateSession) -> dict[str, Any]:
        return {
            "id": session.id,
            "user_id": session.user_id,
            "topic_id": session.topic_id,
            "title": session.title,
            "title_status": session.title_status,
            "mode": session.mode if session.mode in VALID_SESSION_MODES else "chat",
            "is_active": bool(session.is_active),
            "provider": session.provider,
            "model": session.model,
            "effective_provider": session.provider or config.default_provider,
            "effective_model": session.model or config.default_model,
            "message_count": session.message_count,
            "created_at": _format_dt(session.created_at),
            "updated_at": _format_dt(session.updated_at),
        }

    @classmethod
    def _to_session_state(cls, session: PrivateSession) -> SessionState:
        return SessionState(
            session_id=session.id,
            user_id=session.user_id,
            topic_id=session.topic_id,
            title=session.title,
            title_status=session.title_status,
            mode=session.mode if session.mode in VALID_SESSION_MODES else "chat",
            provider_name=session.provider or config.default_provider,
            model_name=session.model or config.default_model,
            provider_override=session.provider,
            model_override=session.model,
            messages=cls._deserialize_messages(session.context),
        )

    async def update_user(
        self,
        user_id: int,
        full_name: str,
        username: str | None = None,
    ) -> tuple[TGUser, bool]:
        return await TGUser.update_or_create(
            defaults={
                "full_name": full_name,
                "username": username,
            },
            id=user_id,
        )

    async def get_or_create_active_session(
        self,
        user_id: int,
        topic_id: int = 0,
    ) -> SessionState:
        if topic_id > 0:
            session = await PrivateSession.get_or_none(
                user_id=user_id,
                topic_id=topic_id,
            )
            if session is None:
                session = await PrivateSession.create(
                    user_id=user_id,
                    topic_id=topic_id,
                    title=f"话题 #{topic_id}",
                    title_status="pending",
                    mode=config.private_chat.default_mode,
                    is_active=True,
                    context=[],
                    message_count=0,
                )
            elif not session.is_active:
                session.is_active = True
                await session.save(update_fields=["is_active", "updated_at"])
            return self._to_session_state(session)

        session = (
            await PrivateSession.filter(
                user_id=user_id,
                topic_id=0,
                is_active=True,
            )
            .order_by("-updated_at", "-id")
            .first()
        )
        if session is not None:
            return self._to_session_state(session)

        latest = (
            await PrivateSession.filter(user_id=user_id, topic_id=0)
            .order_by("-updated_at", "-id")
            .first()
        )
        if latest is not None:
            latest.is_active = True
            await latest.save(update_fields=["is_active", "updated_at"])
            return self._to_session_state(latest)

        created = await PrivateSession.create(
            user_id=user_id,
            topic_id=0,
            title=DEFAULT_SESSION_TITLE,
            title_status="pending",
            mode=config.private_chat.default_mode,
            is_active=True,
            context=[],
            message_count=0,
        )
        return self._to_session_state(created)

    async def save_session_messages(
        self,
        session_id: int,
        messages: list[ModelMessage],
        auto_title_source: str | None = None,
    ) -> dict[str, Any]:
        session = await PrivateSession.get_or_none(id=session_id)
        if session is None:
            raise LookupError("会话不存在")

        serialized = self._serialize_messages(messages)
        session.context = serialized
        session.message_count = len(serialized)

        update_fields = ["context", "message_count", "updated_at"]
        if session.title == DEFAULT_SESSION_TITLE:
            candidate = _build_auto_title(auto_title_source)
            if candidate:
                session.title = candidate
                update_fields.append("title")

        await session.save(update_fields=update_fields)
        return self._serialize_session_summary(session)

    async def create_session(
        self,
        user_id: int,
        *,
        title: str | None = None,
        provider: str | None = None,
        model: str | None = None,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        if topic_id != 0:
            raise ValueError("私聊 Topic 模式不支持新建多会话")

        if await TGUser.get_or_none(id=user_id) is None:
            raise LookupError("用户不存在")

        raw_title = (title or "").strip()
        cleaned_title = raw_title or DEFAULT_SESSION_TITLE
        title_status = "manual" if raw_title else "pending"
        if len(cleaned_title) > 120:
            raise ValueError("会话标题长度不能超过 120 个字符")

        async with in_transaction():
            await PrivateSession.filter(
                user_id=user_id,
                topic_id=0,
                is_active=True,
            ).update(is_active=False)

            created = await PrivateSession.create(
                user_id=user_id,
                topic_id=0,
                title=cleaned_title,
                title_status=title_status,
                mode=config.private_chat.default_mode,
                is_active=True,
                provider=provider,
                model=model,
                context=[],
                message_count=0,
            )
        return self._serialize_session_summary(created)

    async def switch_session(self, user_id: int, session_id: int) -> dict[str, Any]:
        target = await PrivateSession.get_or_none(id=session_id, user_id=user_id)
        if target is None:
            raise LookupError("会话不存在")
        if target.topic_id != 0:
            raise ValueError("私聊 Topic 模式不支持切换会话")

        async with in_transaction():
            await PrivateSession.filter(
                user_id=user_id,
                topic_id=0,
                is_active=True,
            ).update(is_active=False)
            target.is_active = True
            await target.save(update_fields=["is_active", "updated_at"])

        return self._serialize_session_summary(target)

    async def clear_session(
        self,
        user_id: int,
        session_id: int | None = None,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        if session_id is not None:
            target = await PrivateSession.get_or_none(id=session_id, user_id=user_id)
        elif topic_id > 0:
            target = await PrivateSession.get_or_none(user_id=user_id, topic_id=topic_id)
        else:
            target = (
                await PrivateSession.filter(
                    user_id=user_id,
                    topic_id=0,
                    is_active=True,
                )
                .order_by("-updated_at", "-id")
                .first()
            )

        if target is None:
            raise LookupError("当前没有可清空的会话")

        target.context = []
        target.message_count = 0
        target.title_status = "pending"
        await target.save(
            update_fields=["context", "message_count", "title_status", "updated_at"]
        )
        return self._serialize_session_summary(target)

    async def delete_session(self, user_id: int, session_id: int) -> dict[str, Any]:
        target = await PrivateSession.get_or_none(id=session_id, user_id=user_id)
        if target is None:
            raise LookupError("会话不存在")

        was_active_general = target.topic_id == 0 and bool(target.is_active)
        next_active_id: int | None = None

        async with in_transaction():
            await target.delete()
            if was_active_general:
                fallback = (
                    await PrivateSession.filter(user_id=user_id, topic_id=0)
                    .order_by("-updated_at", "-id")
                    .first()
                )
                if fallback is not None:
                    fallback.is_active = True
                    await fallback.save(update_fields=["is_active", "updated_at"])
                    next_active_id = fallback.id

        return {
            "deleted_id": session_id,
            "next_active_id": next_active_id,
        }

    async def set_active_session_mode(
        self,
        user_id: int,
        mode: str,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        if mode not in VALID_SESSION_MODES:
            raise ValueError("会话模式仅支持 chat 或 agent")

        async with in_transaction():
            if topic_id > 0:
                session = await PrivateSession.get_or_none(
                    user_id=user_id,
                    topic_id=topic_id,
                )
            else:
                session = (
                    await PrivateSession.filter(
                        user_id=user_id,
                        topic_id=0,
                        is_active=True,
                    )
                    .order_by("-updated_at", "-id")
                    .first()
                )
                if session is None:
                    session = (
                        await PrivateSession.filter(user_id=user_id, topic_id=0)
                        .order_by("-updated_at", "-id")
                        .first()
                    )
                    if session is not None:
                        session.is_active = True
                        await session.save(update_fields=["is_active", "updated_at"])

            if session is None:
                session = await PrivateSession.create(
                    user_id=user_id,
                    topic_id=topic_id,
                    title=DEFAULT_SESSION_TITLE,
                    title_status="pending",
                    mode=mode,
                    is_active=True,
                    provider=None,
                    model=None,
                    context=[],
                    message_count=0,
                )
            elif session.mode != mode:
                session.mode = mode
                await session.save(update_fields=["mode", "updated_at"])

        return self._serialize_session_summary(session)

    @staticmethod
    def _validate_provider_model(
        provider: str | None,
        model: str | None,
    ) -> tuple[str | None, str | None]:
        cleaned_provider = (provider or "").strip() or None
        cleaned_model = (model or "").strip() or None
        if cleaned_provider is None and cleaned_model is None:
            return None, None
        if cleaned_provider is None or cleaned_model is None:
            raise ValueError("provider 与 model 必须同时指定或同时为空")

        matched_provider = next(
            (item for item in config.providers if item.name == cleaned_provider),
            None,
        )
        if matched_provider is None:
            raise ValueError(f"不存在的 Provider：{cleaned_provider}")
        if cleaned_model not in matched_provider.models:
            raise ValueError(f"Provider {cleaned_provider} 未配置模型：{cleaned_model}")
        return cleaned_provider, cleaned_model

    async def set_active_session_model(
        self,
        user_id: int,
        provider: str | None,
        model: str | None,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        target_provider, target_model = self._validate_provider_model(provider, model)

        async with in_transaction():
            if topic_id > 0:
                session = await PrivateSession.get_or_none(
                    user_id=user_id,
                    topic_id=topic_id,
                )
            else:
                session = (
                    await PrivateSession.filter(
                        user_id=user_id,
                        topic_id=0,
                        is_active=True,
                    )
                    .order_by("-updated_at", "-id")
                    .first()
                )
                if session is None:
                    session = (
                        await PrivateSession.filter(user_id=user_id, topic_id=0)
                        .order_by("-updated_at", "-id")
                        .first()
                    )
                    if session is not None:
                        session.is_active = True
                        await session.save(update_fields=["is_active", "updated_at"])

            if session is None:
                default_title = (
                    f"话题 #{topic_id}" if topic_id > 0 else DEFAULT_SESSION_TITLE
                )
                session = await PrivateSession.create(
                    user_id=user_id,
                    topic_id=topic_id,
                    title=default_title,
                    title_status="pending",
                    mode=config.private_chat.default_mode,
                    is_active=True,
                    provider=target_provider,
                    model=target_model,
                    context=[],
                    message_count=0,
                )
            elif session.provider != target_provider or session.model != target_model:
                session.provider = target_provider
                session.model = target_model
                await session.save(update_fields=["provider", "model", "updated_at"])

        return self._serialize_session_summary(session)

    async def update_session(
        self,
        user_id: int,
        session_id: int,
        *,
        title: Any = _UNSET,
        mode: Any = _UNSET,
        provider: Any = _UNSET,
        model: Any = _UNSET,
    ) -> dict[str, Any]:
        target = await PrivateSession.get_or_none(id=session_id, user_id=user_id)
        if target is None:
            raise LookupError("会话不存在")

        update_fields: list[str] = []
        if title is not _UNSET:
            if not isinstance(title, str) or not title.strip():
                raise ValueError("会话标题不能为空")
            cleaned = title.strip()
            if len(cleaned) > 120:
                raise ValueError("会话标题长度不能超过 120 个字符")
            target.title = cleaned
            target.title_status = "manual"
            update_fields.extend(["title", "title_status"])

        if mode is not _UNSET:
            if mode not in VALID_SESSION_MODES:
                raise ValueError("会话模式仅支持 chat 或 agent")
            target.mode = mode
            update_fields.append("mode")

        if provider is not _UNSET:
            target.provider = provider
            update_fields.append("provider")

        if model is not _UNSET:
            target.model = model
            update_fields.append("model")

        if update_fields:
            update_fields.append("updated_at")
            await target.save(update_fields=update_fields)

        return self._serialize_session_summary(target)

    async def apply_auto_title_if_pending(
        self,
        user_id: int,
        session_id: int,
        new_title: str,
    ) -> bool:
        cleaned = " ".join(new_title.split()).strip()[:120]
        if not cleaned:
            return False

        async with in_transaction():
            target = await PrivateSession.get_or_none(
                id=session_id,
                user_id=user_id,
                title_status="pending",
            )
            if target is None:
                return False
            target.title = cleaned
            target.title_status = "auto"
            await target.save(update_fields=["title", "title_status", "updated_at"])
            return True

    async def list_user_sessions(
        self,
        user_id: int,
        topic_id: int | None = None,
    ) -> list[dict[str, Any]]:
        query = PrivateSession.filter(user_id=user_id)
        if topic_id is not None:
            query = query.filter(topic_id=topic_id)
        sessions = await query.only(*_SUMMARY_FIELDS).order_by(
            "-is_active", "-updated_at", "-id"
        )
        return [self._serialize_session_summary(item) for item in sessions]

    async def get_session_detail(
        self,
        user_id: int,
        session_id: int,
    ) -> dict[str, Any] | None:
        session = await PrivateSession.get_or_none(id=session_id, user_id=user_id)
        if session is None:
            return None
        summary = self._serialize_session_summary(session)
        summary["messages"] = (
            session.context if isinstance(session.context, list) else []
        )
        return summary

    @staticmethod
    def _summarize_context_usage(context: Any) -> dict[str, Any]:
        turns = 0
        total_input_tokens = 0
        total_output_tokens = 0
        total_cache_read_tokens = 0
        last_input_tokens: int | None = None
        last_duration: float | None = None

        raw_context = context if isinstance(context, list) else []
        for item in raw_context:
            if not isinstance(item, dict) or item.get("kind") != "response":
                continue
            turns += 1
            usage = item.get("usage")
            if isinstance(usage, dict):
                in_tok = usage.get("input_tokens")
                out_tok = usage.get("output_tokens")
                cache_tok = usage.get("cache_read_tokens")
                if isinstance(in_tok, (int, float)) and in_tok >= 0:
                    in_int = int(in_tok)
                    total_input_tokens += in_int
                    last_input_tokens = in_int
                if isinstance(out_tok, (int, float)) and out_tok >= 0:
                    total_output_tokens += int(out_tok)
                if isinstance(cache_tok, (int, float)) and cache_tok >= 0:
                    total_cache_read_tokens += int(cache_tok)
            duration = item.get("duration")
            if isinstance(duration, (int, float)) and duration >= 0:
                last_duration = float(duration)

        return {
            "turns": turns,
            "total_input_tokens": total_input_tokens,
            "total_output_tokens": total_output_tokens,
            "total_cache_read_tokens": total_cache_read_tokens,
            "last_input_tokens": last_input_tokens,
            "last_duration": last_duration,
        }

    async def get_active_session_status(
        self,
        user_id: int,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        """只读获取用户当前活跃会话及其 token 用量汇总，不自动创建空会话。"""
        if topic_id > 0:
            session = await PrivateSession.get_or_none(
                user_id=user_id,
                topic_id=topic_id,
            )
            general_session_count = 0
        else:
            session = (
                await PrivateSession.filter(
                    user_id=user_id,
                    topic_id=0,
                    is_active=True,
                )
                .order_by("-updated_at", "-id")
                .first()
            )
            general_session_count = await PrivateSession.filter(
                user_id=user_id,
                topic_id=0,
            ).count()

        if session is None:
            return {
                "session": None,
                "general_session_count": general_session_count,
                "usage": None,
            }

        return {
            "session": self._serialize_session_summary(session),
            "general_session_count": general_session_count,
            "usage": self._summarize_context_usage(session.context),
        }

    async def get_stats(self) -> dict[str, int]:
        users_count = await TGUser.all().count()
        sessions_count = await PrivateSession.all().count()
        return {
            "users_count": users_count,
            "sessions_count": sessions_count,
        }

    async def has_private_user(self, user_id: int) -> bool:
        return await TGUser.filter(id=user_id).exists()

    async def list_private_users(self) -> list[dict[str, Any]]:
        users = await TGUser.all().order_by("id")
        sessions = (
            await PrivateSession.all()
            .only(*_SUMMARY_FIELDS)
            .order_by("-is_active", "-updated_at", "-id")
        )

        sessions_by_user: dict[int, list[PrivateSession]] = {}
        for item in sessions:
            sessions_by_user.setdefault(item.user_id, []).append(item)

        items: list[dict[str, Any]] = []
        for user in users:
            user_sessions = sessions_by_user.get(user.id, [])
            primary: PrivateSession | None = None
            for candidate in user_sessions:
                if candidate.topic_id == 0 and candidate.is_active:
                    primary = candidate
                    break
            if primary is None and user_sessions:
                primary = user_sessions[0]

            items.append(
                {
                    "id": user.id,
                    "full_name": user.full_name,
                    "username": user.username,
                    "has_session": bool(user_sessions),
                    "session_count": len(user_sessions),
                    "active_session_id": primary.id if primary is not None else None,
                    "active_session_title": primary.title if primary is not None else None,
                    "message_count": primary.message_count if primary is not None else 0,
                    "provider": primary.provider if primary is not None else None,
                    "model": primary.model if primary is not None else None,
                }
            )
        return items

    @staticmethod
    def _serialize_group_session_summary(session: GroupSession) -> dict[str, Any]:
        return {
            "id": session.id,
            "group_id": session.group_id,
            "topic_id": session.topic_id,
            "title": session.title,
            "mode": session.mode if session.mode in VALID_SESSION_MODES else "chat",
            "provider": session.provider,
            "model": session.model,
            "effective_provider": session.provider or config.default_provider,
            "effective_model": session.model or config.default_model,
            "message_count": session.message_count,
            "flow_cursor": session.flow_cursor,
            "created_at": _format_dt(session.created_at),
            "updated_at": _format_dt(session.updated_at),
        }

    @classmethod
    def _to_group_session_state(cls, session: GroupSession) -> GroupSessionState:
        return GroupSessionState(
            session_id=session.id,
            group_id=session.group_id,
            topic_id=session.topic_id,
            title=session.title,
            mode=session.mode if session.mode in VALID_SESSION_MODES else "chat",
            provider_name=session.provider or config.default_provider,
            model_name=session.model or config.default_model,
            provider_override=session.provider,
            model_override=session.model,
            flow_cursor=session.flow_cursor,
            messages=cls._deserialize_messages(session.context),
        )

    async def upsert_group(
        self,
        group_id: int,
        title: str,
        username: str | None = None,
        is_forum: bool = False,
    ) -> TGGroup:
        cleaned_title = (title or "").strip() or f"群聊 {group_id}"
        group, _ = await TGGroup.update_or_create(
            defaults={
                "title": cleaned_title[:255],
                "username": username,
                "is_forum": bool(is_forum),
            },
            id=group_id,
        )
        return group

    async def append_group_flow_message(
        self,
        group_id: int,
        topic_id: int,
        message_id: int,
        sender_id: int,
        content: str,
    ) -> GroupFlowMessage:
        return await GroupFlowMessage.create(
            group_id=group_id,
            topic_id=topic_id,
            message_id=message_id,
            sender_id=sender_id,
            content=content,
        )

    async def get_latest_group_flow_id(
        self,
        group_id: int,
        topic_id: int = 0,
    ) -> int:
        latest = (
            await GroupFlowMessage.filter(group_id=group_id, topic_id=topic_id)
            .order_by("-id")
            .only("id")
            .first()
        )
        return latest.id if latest is not None else 0

    async def list_group_flow_delta(
        self,
        group_id: int,
        topic_id: int,
        *,
        after_id: int,
        before_id: int,
        limit: int = 0,
    ) -> list[GroupFlowMessage]:
        qs = GroupFlowMessage.filter(
            group_id=group_id,
            topic_id=topic_id,
            id__gt=after_id,
            id__lt=before_id,
        )
        if limit > 0:
            rows = list(await qs.order_by("-id").limit(limit))
            rows.reverse()
            return rows
        return list(await qs.order_by("id"))

    @staticmethod
    def _default_group_session_title(topic_id: int) -> str:
        return "主群聊" if topic_id == 0 else f"话题 #{topic_id}"

    async def get_or_create_group_session(
        self,
        group_id: int,
        topic_id: int = 0,
        title: str | None = None,
    ) -> GroupSessionState:
        session = (
            await GroupSession.filter(group_id=group_id, topic_id=topic_id)
            .order_by("-updated_at", "-id")
            .first()
        )
        if session is None:
            cleaned_title = (title or "").strip() or self._default_group_session_title(
                topic_id
            )
            session = await GroupSession.create(
                group_id=group_id,
                topic_id=topic_id,
                title=cleaned_title[:120],
                mode=config.group_chat.default_mode,
                context=[],
                message_count=0,
                flow_cursor=0,
            )
        return self._to_group_session_state(session)

    async def save_group_session_messages(
        self,
        session_id: int,
        messages: list[ModelMessage],
        flow_cursor: int,
    ) -> dict[str, Any]:
        session = await GroupSession.get_or_none(id=session_id)
        if session is None:
            raise LookupError("群聊会话不存在")

        serialized = self._serialize_messages(messages)
        session.context = serialized
        session.message_count = len(serialized)
        session.flow_cursor = max(session.flow_cursor, flow_cursor)
        await session.save(
            update_fields=["context", "message_count", "flow_cursor", "updated_at"]
        )
        return self._serialize_group_session_summary(session)

    async def clear_group_session(
        self,
        group_id: int,
        session_id: int,
    ) -> dict[str, Any]:
        session = await GroupSession.get_or_none(id=session_id, group_id=group_id)
        if session is None:
            raise LookupError("群聊会话不存在")

        latest_flow_id = await self.get_latest_group_flow_id(
            group_id=group_id,
            topic_id=session.topic_id,
        )
        session.context = []
        session.message_count = 0
        session.flow_cursor = max(session.flow_cursor, latest_flow_id)
        await session.save(
            update_fields=["context", "message_count", "flow_cursor", "updated_at"]
        )
        return self._serialize_group_session_summary(session)

    async def clear_group_session_by_topic(
        self,
        group_id: int,
        topic_id: int = 0,
    ) -> dict[str, Any] | None:
        session = (
            await GroupSession.filter(group_id=group_id, topic_id=topic_id)
            .order_by("-updated_at", "-id")
            .first()
        )
        if session is None:
            return None
        return await self.clear_group_session(group_id=group_id, session_id=session.id)

    async def set_group_session_mode(
        self,
        group_id: int,
        mode: str,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        if mode not in VALID_SESSION_MODES:
            raise ValueError(f"不支持的模式：{mode!r}")

        session = (
            await GroupSession.filter(group_id=group_id, topic_id=topic_id)
            .order_by("-updated_at", "-id")
            .first()
        )
        if session is None:
            session = await GroupSession.create(
                group_id=group_id,
                topic_id=topic_id,
                title=self._default_group_session_title(topic_id),
                mode=mode,
                context=[],
                message_count=0,
                flow_cursor=0,
            )
        elif session.mode != mode:
            session.mode = mode
            await session.save(update_fields=["mode", "updated_at"])
        return self._serialize_group_session_summary(session)

    async def set_group_session_model(
        self,
        group_id: int,
        provider: str | None,
        model: str | None,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        target_provider, target_model = self._validate_provider_model(provider, model)

        session = (
            await GroupSession.filter(group_id=group_id, topic_id=topic_id)
            .order_by("-updated_at", "-id")
            .first()
        )
        if session is None:
            session = await GroupSession.create(
                group_id=group_id,
                topic_id=topic_id,
                title=self._default_group_session_title(topic_id),
                mode=config.group_chat.default_mode,
                provider=target_provider,
                model=target_model,
                context=[],
                message_count=0,
                flow_cursor=0,
            )
        elif session.provider != target_provider or session.model != target_model:
            session.provider = target_provider
            session.model = target_model
            await session.save(update_fields=["provider", "model", "updated_at"])
        return self._serialize_group_session_summary(session)

    async def get_group_session_status(
        self,
        group_id: int,
        topic_id: int = 0,
    ) -> dict[str, Any]:
        session = (
            await GroupSession.filter(group_id=group_id, topic_id=topic_id)
            .order_by("-updated_at", "-id")
            .first()
        )
        latest_flow_id = await self.get_latest_group_flow_id(
            group_id=group_id,
            topic_id=topic_id,
        )
        if session is None:
            pending_delta = await GroupFlowMessage.filter(
                group_id=group_id,
                topic_id=topic_id,
            ).count()
            return {
                "session": None,
                "usage": None,
                "latest_flow_id": latest_flow_id,
                "pending_delta": pending_delta,
            }

        pending_delta = await GroupFlowMessage.filter(
            group_id=group_id,
            topic_id=topic_id,
            id__gt=session.flow_cursor,
        ).count()
        return {
            "session": self._serialize_group_session_summary(session),
            "usage": self._summarize_context_usage(session.context),
            "latest_flow_id": latest_flow_id,
            "pending_delta": pending_delta,
        }

    async def list_groups(self) -> list[dict[str, Any]]:
        groups = await TGGroup.all().order_by("-updated_at", "id")
        sessions = (
            await GroupSession.all()
            .only(*_GROUP_SUMMARY_FIELDS)
            .order_by("topic_id", "-updated_at", "-id")
        )
        sessions_by_group: dict[int, list[GroupSession]] = {}
        for item in sessions:
            sessions_by_group.setdefault(item.group_id, []).append(item)

        items: list[dict[str, Any]] = []
        for group in groups:
            group_sessions = sessions_by_group.get(group.id, [])
            primary = next(
                (s for s in group_sessions if s.topic_id == 0),
                group_sessions[0] if group_sessions else None,
            )
            total_messages = sum(s.message_count for s in group_sessions)
            items.append(
                {
                    "id": group.id,
                    "title": group.title,
                    "username": group.username,
                    "is_forum": bool(group.is_forum),
                    "session_count": len(group_sessions),
                    "message_count": total_messages,
                    "primary_session_id": primary.id if primary is not None else None,
                    "updated_at": _format_dt(group.updated_at),
                }
            )
        return items

    async def list_group_sessions(self, group_id: int) -> list[dict[str, Any]]:
        sessions = (
            await GroupSession.filter(group_id=group_id)
            .only(*_GROUP_SUMMARY_FIELDS)
            .order_by("topic_id", "-updated_at", "-id")
        )
        return [self._serialize_group_session_summary(item) for item in sessions]

    async def get_group_session_detail(
        self,
        group_id: int,
        session_id: int,
    ) -> dict[str, Any] | None:
        session = await GroupSession.get_or_none(id=session_id, group_id=group_id)
        if session is None:
            return None
        summary = self._serialize_group_session_summary(session)
        summary["messages"] = (
            session.context if isinstance(session.context, list) else []
        )
        return summary

    async def update_group_session(
        self,
        group_id: int,
        session_id: int,
        *,
        title: str | None = None,
        mode: str | None = None,
        provider: Any = _UNSET,
        model: Any = _UNSET,
    ) -> dict[str, Any]:
        session = await GroupSession.get_or_none(id=session_id, group_id=group_id)
        if session is None:
            raise LookupError("群聊会话不存在")

        update_fields: list[str] = []
        if title is not None:
            cleaned = title.strip()
            if not cleaned:
                raise ValueError("会话标题不能为空")
            if len(cleaned) > 120:
                raise ValueError("会话标题长度不能超过 120 个字符")
            session.title = cleaned
            update_fields.append("title")

        if mode is not None:
            if mode not in VALID_SESSION_MODES:
                raise ValueError(f"不支持的模式：{mode!r}")
            session.mode = mode
            update_fields.append("mode")

        if provider is not _UNSET or model is not _UNSET:
            new_provider = session.provider if provider is _UNSET else provider
            new_model = session.model if model is _UNSET else model
            if (new_provider is None) != (new_model is None):
                raise ValueError("provider 与 model 必须同时设置或同时清空")
            session.provider = new_provider
            session.model = new_model
            update_fields.extend(["provider", "model"])

        if update_fields:
            update_fields.append("updated_at")
            await session.save(update_fields=list(dict.fromkeys(update_fields)))

        return self._serialize_group_session_summary(session)

    async def delete_group_session(
        self,
        group_id: int,
        session_id: int,
    ) -> dict[str, Any]:
        session = await GroupSession.get_or_none(id=session_id, group_id=group_id)
        if session is None:
            raise LookupError("群聊会话不存在")

        await session.delete()
        next_session = (
            await GroupSession.filter(group_id=group_id)
            .only("id")
            .order_by("topic_id", "-updated_at", "-id")
            .first()
        )
        return {
            "deleted_id": session_id,
            "next_session_id": next_session.id if next_session is not None else None,
        }


database = SQLdb(db_path=(DATA_DIR / "velatg.db"))
