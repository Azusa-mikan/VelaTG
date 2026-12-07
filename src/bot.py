import asyncio
from contextlib import asynccontextmanager
from datetime import datetime
import io
import logging
import mimetypes
import os
from pathlib import Path
import re
import time
from types import SimpleNamespace
from typing import Any
from xml.sax.saxutils import escape as xml_escape

from pydantic_ai.messages import (
    BinaryContent,
    ModelMessage,
    ModelRequest,
    UserContent,
    UserPromptPart,
)
import telegramify_markdown
from telegram import (
    BotCommand,
    BotCommandScopeAllGroupChats,
    BotCommandScopeAllPrivateChats,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    Message,
    Update,
    User,
)
from telegram.constants import ChatAction, ChatType, MessageEntityType, MessageLimit, ParseMode
from telegram.error import BadRequest, TelegramError
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
    ExtBot,
    JobQueue
)

from src.config import PersonaMode, config
from src.constants import AVATARS_DIR
from src.agents import llmagent
from src.compaction import compact_messages, should_auto_compact
from src.model_registry import model_registry
from src.sql import build_fallback_title, database
from src.tools import PhotoSendCallback, ToolRunDeps, ToolStatus, ToolStatusCallback

logger = logging.getLogger(__name__)

PROFILE_CACHE_TTL_SECONDS = 300.0
USER_AVATAR_TTL_SECONDS = 24 * 3600
USER_AVATAR_MISS_TTL_SECONDS = 6 * 3600
USER_AVATAR_MAX_BYTES = 256 * 1024
USER_AVATAR_MAX_FILES = 200
USER_AVATAR_MAX_TOTAL_BYTES = 10 * 1024 * 1024
USER_AVATAR_MAX_MISS_ENTRIES = 2048
DRAFT_DEBOUNCE_SECONDS = 0.35
TYPING_ACTION_INTERVAL_SECONDS = 4.0
MEDIA_GROUP_DEBOUNCE_SECONDS = 0.8
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_QUOTED_TEXT_CHARS = 1800
MAX_MESSAGE_UTF16_LEN = MessageLimit.MAX_TEXT_LENGTH

TOOL_STATUS_EMOJI: dict[ToolStatus, str] = {
    "running": "\u23f3",
    "success": "\u2705",
    "error": "\u274c",
}

_ATTACHMENT_TAG_RE = re.compile(r'<attachment\s+[^>]*id="([^"]+)"')

SUPPORTED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
SUPPORTED_TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".toml", ".ini",
    ".cfg", ".conf", ".csv", ".tsv", ".xml", ".html", ".htm", ".css", ".js",
    ".ts", ".tsx", ".jsx", ".py", ".sh", ".bash", ".zsh", ".sql", ".log",
    ".env", ".go", ".rs", ".java", ".c", ".cpp", ".h", ".hpp",
}
SUPPORTED_TEXT_MIMES = {
    "application/json",
    "application/xml",
    "application/x-yaml",
    "application/yaml",
    "application/javascript",
    "application/x-python-code",
    "application/toml",
    "application/sql",
}

PRIVATE_BOT_COMMANDS_STANDARD: list[BotCommand] = [
    BotCommand("new", "新建私聊会话"),
    BotCommand("sessions", "管理私聊历史会话"),
    BotCommand("settings", "当前会话设置（模式/模型/清空/压缩）"),
    BotCommand("status", "查看当前会话与用量状态"),
    BotCommand("compact", "压缩当前会话上下文"),
    BotCommand("stop", "停止当前正在进行的生成"),
]

PRIVATE_BOT_COMMANDS_TOPIC: list[BotCommand] = [
    BotCommand("settings", "当前话题设置（模式/模型/清空/压缩）"),
    BotCommand("status", "查看当前话题与用量状态"),
    BotCommand("compact", "压缩当前话题上下文"),
    BotCommand("stop", "停止当前正在进行的生成"),
]

GROUP_BOT_COMMANDS: list[BotCommand] = [
    BotCommand("settings", "当前群聊设置（模式/模型/清空/压缩）"),
    BotCommand("status", "查看当前群聊与用量状态"),
    BotCommand("compact", "压缩当前群聊上下文"),
    BotCommand("stop", "停止当前正在进行的生成"),
]

MODEL_PICKER_PAGE_SIZE = 8
SESSIONS_PAGE_SIZE = 6

type App = Application[
    ExtBot[None],
    ContextTypes.DEFAULT_TYPE,
    dict[Any, Any],
    dict[Any, Any],
    dict[Any, Any],
    JobQueue[ContextTypes.DEFAULT_TYPE],
]

class TGBot:
    def __init__(self) -> None:
        self.app = self.init_app(
            config.telegram.token,
            config.telegram.base_url,
            config.telegram.base_file_url,
        )
        self.register_handler()
        self.admin = set(config.permissions.admin)
        self._initialized: bool = False
        self._has_topics_enabled: bool = False
        self._allows_users_to_create_topics: bool = False
        self._started_at: float | None = None
        self._avatar_cache: bytes | None = None
        self._avatar_loaded: bool = False
        self._avatar_cache_dir: Path = AVATARS_DIR
        self._user_avatar_miss_at: dict[int, float] = {}
        self._user_avatar_locks: dict[int, asyncio.Lock] = {}
        self._profile_cache: dict[str, Any] | None = None
        self._profile_cached_at: float | None = None
        self._lifecycle_lock = asyncio.Lock()
        self._session_locks: dict[tuple[int, int], asyncio.Lock] = {}
        self._active_run_tasks: dict[tuple[int, int], asyncio.Task[Any]] = {}
        self._stopped_run_tasks: set[asyncio.Task[Any]] = set()
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._media_groups: dict[tuple[int, str], list[tuple[Update, User, Message, int]]] = {}
        self._media_group_tasks: dict[tuple[int, str], asyncio.Task[Any]] = {}

    def init_app(
        self,
        token: str,
        base_url: str | None = None,
        base_file_url: str | None = None,
    ) -> App:
        builder = Application.builder().token(token).concurrent_updates(True)
        if base_url:
            builder = builder.base_url(base_url)
        if base_file_url:
            builder = builder.base_file_url(base_file_url)
        return builder.build()

    async def restart(self) -> dict[str, Any]:
        async with self._lifecycle_lock:
            await self.stop()
            self.app = self.init_app(
                config.telegram.token,
                config.telegram.base_url,
                config.telegram.base_file_url,
            )
            self.register_handler()
            self.admin = set(config.permissions.admin)
            await self.start()
            return self.get_status()

    def sync_permissions(self) -> None:
        self.admin = set(config.permissions.admin)

    @property
    def is_private_topic_mode(self) -> bool:
        return self._has_topics_enabled

    def _is_topic_mode_active(self, topic_id: int) -> bool:
        return self._has_topics_enabled or topic_id > 0

    async def sync_bot_capabilities(self, *, fetch_remote: bool = False) -> bool:
        try:
            me = (
                await self.app.bot.get_me()
                if fetch_remote
                else self.app.bot.bot
            )
        except (RuntimeError, TelegramError) as exc:
            if fetch_remote:
                logger.debug("拉取 Bot 能力信息失败: %s", exc)
            return False

        new_topics = bool(getattr(me, "has_topics_enabled", False))
        new_allow_create = bool(getattr(me, "allows_users_to_create_topics", False))
        changed = new_topics != self._has_topics_enabled
        self._has_topics_enabled = new_topics
        self._allows_users_to_create_topics = new_allow_create
        return changed

    async def register_commands(self) -> None:
        commands = (
            PRIVATE_BOT_COMMANDS_TOPIC
            if self.is_private_topic_mode
            else PRIVATE_BOT_COMMANDS_STANDARD
        )
        try:
            await self.app.bot.set_my_commands(
                commands,
                scope=BotCommandScopeAllPrivateChats(),
            )
        except Exception as exc:
            logger.warning("注册 Telegram 私聊命令列表失败: %s", exc)
        try:
            await self.app.bot.set_my_commands(
                GROUP_BOT_COMMANDS,
                scope=BotCommandScopeAllGroupChats(),
            )
        except Exception as exc:
            logger.warning("注册 Telegram 群聊命令列表失败: %s", exc)

    async def start(self) -> None:
        await self.app.initialize()
        self._initialized = True
        await self.sync_bot_capabilities(fetch_remote=False)
        logger.info(
            "私聊 Topic 模式自动识别：%s",
            "已开启" if self.is_private_topic_mode else "未开启",
        )
        await self.register_commands()
        await self.app.start()
        if self.app.updater is not None:
            await self.app.updater.start_polling()
        self._started_at = time.time()

    async def stop(self) -> None:
        try:
            if self.app.updater is not None and self.app.updater.running:
                await self.app.updater.stop()
            if self.app.running:
                await self.app.stop()
            if self._initialized:
                await self.app.shutdown()
                self._initialized = False
        finally:
            for mg_task in list(self._media_group_tasks.values()):
                mg_task.cancel()
            self._media_group_tasks.clear()
            self._media_groups.clear()
            for bg_task in list(self._background_tasks):
                bg_task.cancel()
            self._background_tasks.clear()
            for run_task in list(self._active_run_tasks.values()):
                run_task.cancel()
            self._active_run_tasks.clear()
            self._stopped_run_tasks.clear()
            self._started_at = None
            self._has_topics_enabled = False
            self._allows_users_to_create_topics = False
            self._avatar_cache = None
            self._avatar_loaded = False
            self._profile_cache = None
            self._profile_cached_at = None

    def get_status(self) -> dict[str, Any]:
        bot_id: int | None = None
        username: str | None = None
        first_name: str | None = None
        try:
            bot_id = self.app.bot.id
            username = self.app.bot.username
            first_name = self.app.bot.first_name
        except RuntimeError:
            pass

        return {
            "running": self.app.running,
            "polling": bool(
                self.app.updater is not None and self.app.updater.running
            ),
            "id": bot_id,
            "username": username,
            "first_name": first_name,
            "started_at": self._started_at,
            "uptime_seconds": (
                int(time.time() - self._started_at)
                if self._started_at is not None
                else 0
            ),
        }

    async def get_avatar_bytes(self, *, force_refresh: bool = False) -> bytes | None:
        if not force_refresh and self._avatar_loaded:
            return self._avatar_cache

        try:
            bot_id = self.app.bot.id
        except RuntimeError:
            return None

        data: bytes | None = None
        try:
            photos = await self.app.bot.get_user_profile_photos(
                user_id=bot_id,
                limit=1,
            )
            if photos.photos and photos.photos[0]:
                file_id = photos.photos[0][-1].file_id
                tg_file = await self.app.bot.get_file(file_id)
                data = bytes(await tg_file.download_as_bytearray())
        except Exception:
            return None

        self._avatar_cache = data
        self._avatar_loaded = True
        return data

    def _get_user_avatar_lock(self, user_id: int) -> asyncio.Lock:
        lock = self._user_avatar_locks.get(user_id)
        if lock is None:
            if len(self._user_avatar_locks) > USER_AVATAR_MAX_MISS_ENTRIES:
                self._user_avatar_locks = {
                    uid: lk
                    for uid, lk in self._user_avatar_locks.items()
                    if lk.locked()
                }
            lock = asyncio.Lock()
            self._user_avatar_locks[user_id] = lock
        return lock

    def _record_user_avatar_miss(self, user_id: int, now: float) -> None:
        self._user_avatar_miss_at[user_id] = now
        if len(self._user_avatar_miss_at) <= USER_AVATAR_MAX_MISS_ENTRIES:
            return
        oldest = sorted(self._user_avatar_miss_at.items(), key=lambda item: item[1])
        overflow = len(self._user_avatar_miss_at) - USER_AVATAR_MAX_MISS_ENTRIES
        for stale_uid, _ in oldest[:overflow]:
            self._user_avatar_miss_at.pop(stale_uid, None)

    def _prune_avatar_cache(self, now: float) -> None:
        if not self._avatar_cache_dir.is_dir():
            return

        stale_cutoff = now - (USER_AVATAR_TTL_SECONDS * 3)
        entries: list[tuple[Path, float, int]] = []
        total_bytes = 0

        for entry in self._avatar_cache_dir.glob("*.jpg"):
            try:
                st = entry.stat()
            except OSError:
                continue
            if st.st_mtime < stale_cutoff or st.st_size <= 0 or st.st_size > USER_AVATAR_MAX_BYTES:
                try:
                    entry.unlink(missing_ok=True)
                except OSError:
                    pass
                continue
            entries.append((entry, st.st_mtime, st.st_size))
            total_bytes += st.st_size

        if len(entries) <= USER_AVATAR_MAX_FILES and total_bytes <= USER_AVATAR_MAX_TOTAL_BYTES:
            return

        entries.sort(key=lambda item: item[1])
        remaining_count = len(entries)
        for path, _, size in entries:
            if remaining_count <= USER_AVATAR_MAX_FILES and total_bytes <= USER_AVATAR_MAX_TOTAL_BYTES:
                break
            try:
                path.unlink(missing_ok=True)
                remaining_count -= 1
                total_bytes -= size
            except OSError:
                continue

    def _read_fresh_avatar_file(self, path: Path, now: float) -> bytes | None:
        try:
            st = path.stat()
        except OSError:
            return None
        if st.st_size <= 0 or st.st_size > USER_AVATAR_MAX_BYTES:
            return None
        if (now - st.st_mtime) >= USER_AVATAR_TTL_SECONDS:
            return None
        try:
            return path.read_bytes()
        except OSError:
            return None

    def _read_any_avatar_file(self, path: Path) -> bytes | None:
        try:
            st = path.stat()
        except OSError:
            return None
        if st.st_size <= 0 or st.st_size > USER_AVATAR_MAX_BYTES:
            return None
        try:
            return path.read_bytes()
        except OSError:
            return None

    def _write_avatar_file(self, path: Path, data: bytes) -> None:
        self._avatar_cache_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_suffix(".jpg.tmp")
        tmp_path.write_bytes(data)
        os.replace(tmp_path, path)
        self._prune_avatar_cache(time.time())

    async def get_user_avatar_bytes(
        self,
        user_id: int,
        *,
        force_refresh: bool = False,
    ) -> bytes | None:
        if user_id <= 0:
            return None

        path = self._avatar_cache_dir / f"{user_id}.jpg"
        now = time.time()

        if not force_refresh:
            miss_at = self._user_avatar_miss_at.get(user_id)
            if miss_at is not None and (now - miss_at) < USER_AVATAR_MISS_TTL_SECONDS:
                return None
            cached = await asyncio.to_thread(self._read_fresh_avatar_file, path, now)
            if cached is not None:
                return cached

        async with self._get_user_avatar_lock(user_id):
            now = time.time()
            if not force_refresh:
                miss_at = self._user_avatar_miss_at.get(user_id)
                if miss_at is not None and (now - miss_at) < USER_AVATAR_MISS_TTL_SECONDS:
                    return None
                cached = await asyncio.to_thread(self._read_fresh_avatar_file, path, now)
                if cached is not None:
                    return cached

            try:
                bot = self.app.bot
            except RuntimeError:
                return await asyncio.to_thread(self._read_any_avatar_file, path)

            try:
                photos = await bot.get_user_profile_photos(
                    user_id=user_id,
                    limit=1,
                )
                if not photos.photos or not photos.photos[0]:
                    self._record_user_avatar_miss(user_id, now)
                    await asyncio.to_thread(path.unlink, True)
                    return None

                file_id = photos.photos[0][0].file_id
                tg_file = await bot.get_file(file_id)
                data = bytes(await tg_file.download_as_bytearray())
                if not data:
                    self._record_user_avatar_miss(user_id, now)
                    return None

                self._user_avatar_miss_at.pop(user_id, None)
                if len(data) <= USER_AVATAR_MAX_BYTES:
                    await asyncio.to_thread(self._write_avatar_file, path, data)
                return data
            except Exception:
                return await asyncio.to_thread(self._read_any_avatar_file, path)

    async def get_profile(
        self,
        *,
        refresh: bool = False,
        refresh_avatar: bool | None = None,
    ) -> dict[str, Any]:
        try:
            bot = self.app.bot
            bot_id = bot.id
            username = bot.username
            first_name = bot.first_name
            can_join_groups = bot.can_join_groups
            can_read_all_group_messages = bot.can_read_all_group_messages
            supports_inline_queries = bot.supports_inline_queries
        except RuntimeError:
            return {
                "initialized": False,
                "running": self.app.running,
                "id": None,
                "name": None,
                "first_name": None,
                "username": None,
                "short_description": None,
                "description": None,
                "has_avatar": False,
                "avatar_url": None,
                "capabilities": {
                    "can_join_groups": False,
                    "can_read_all_group_messages": False,
                    "supports_inline_queries": False,
                    "has_topics_enabled": False,
                    "allows_users_to_create_topics": False,
                },
            }

        if (
            not refresh
            and self._profile_cache is not None
            and self._profile_cached_at is not None
            and (time.monotonic() - self._profile_cached_at)
            < PROFILE_CACHE_TTL_SECONDS
        ):
            return {
                **self._profile_cache,
                "running": self.app.running,
            }

        if refresh:
            changed = await self.sync_bot_capabilities(fetch_remote=True)
            if changed:
                await self.register_commands()
        else:
            await self.sync_bot_capabilities(fetch_remote=False)

        should_refresh_avatar = refresh if refresh_avatar is None else refresh_avatar
        name_res, desc_res, short_desc_res, avatar_res = await asyncio.gather(
            bot.get_my_name(),
            bot.get_my_description(),
            bot.get_my_short_description(),
            self.get_avatar_bytes(force_refresh=should_refresh_avatar),
            return_exceptions=True,
        )

        my_name = (
            None
            if isinstance(name_res, BaseException)
            else getattr(name_res, "name", None)
        )
        description = (
            None
            if isinstance(desc_res, BaseException)
            else getattr(desc_res, "description", None)
        )
        short_description = (
            None
            if isinstance(short_desc_res, BaseException)
            else getattr(short_desc_res, "short_description", None)
        )
        avatar_bytes = (
            None if isinstance(avatar_res, BaseException) else avatar_res
        )

        profile = {
            "initialized": True,
            "running": self.app.running,
            "id": bot_id,
            "name": my_name or first_name,
            "first_name": first_name,
            "username": username,
            "short_description": short_description,
            "description": description,
            "has_avatar": avatar_bytes is not None,
            "avatar_url": "/api/bot/avatar" if avatar_bytes is not None else None,
            "capabilities": {
                "can_join_groups": bool(can_join_groups),
                "can_read_all_group_messages": bool(can_read_all_group_messages),
                "supports_inline_queries": bool(supports_inline_queries),
                "has_topics_enabled": bool(self._has_topics_enabled),
                "allows_users_to_create_topics": bool(
                    self._allows_users_to_create_topics
                ),
            },
        }
        self._profile_cache = profile
        self._profile_cached_at = time.monotonic()
        return profile

    async def update_profile(
        self,
        *,
        name: str | None = None,
        short_description: str | None = None,
        description: str | None = None,
    ) -> dict[str, Any]:
        try:
            bot = self.app.bot
            _ = bot.id
        except RuntimeError as exc:
            raise RuntimeError("Telegram Bot 尚未初始化") from exc

        if name is not None:
            await bot.set_my_name(name=name)
        if short_description is not None:
            await bot.set_my_short_description(
                short_description=short_description
            )
        if description is not None:
            await bot.set_my_description(description=description)

        return await self.get_profile(refresh=True, refresh_avatar=False)

    def _get_session_lock(self, user_id: int, topic_id: int) -> asyncio.Lock:
        key = (user_id, topic_id)
        lock = self._session_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[key] = lock
        return lock

    @staticmethod
    def _extract_topic_id(msg: Message) -> int:
        thread_id = getattr(msg, "message_thread_id", None)
        if isinstance(thread_id, int) and thread_id > 0:
            return thread_id
        return 0

    def _extract_private_allowed_message(
        self,
        update: Update,
    ) -> tuple[User, Message, int] | None:
        if (user := update.effective_user) is None:
            return None
        if (chat := update.effective_chat) is None:
            return None
        if (msg := update.message) is None:
            return None
        if chat.type != "private":
            return None
        if not self._is_user_allowed(user.id):
            return None
        return user, msg, self._extract_topic_id(msg)

    async def _resolve_private_allowed_message(
        self,
        update: Update,
    ) -> tuple[User, Message, int] | None:
        if (user := update.effective_user) is None:
            return None
        if (chat := update.effective_chat) is None:
            return None
        if (msg := update.message) is None:
            return None
        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username,
        )
        if chat.type != "private":
            return None
        if not self._is_user_allowed(user.id):
            return None
        return user, msg, self._extract_topic_id(msg)

    def _is_user_allowed(self, user_id: int) -> bool:
        if user_id in self.admin:
            return True
        if config.permissions.mode == "whitelist":
            return user_id in set(config.permissions.whitelist)
        return user_id not in set(config.permissions.blacklist)

    @staticmethod
    def _is_group_chat(chat: Any) -> bool:
        return getattr(chat, "type", None) in {ChatType.GROUP, ChatType.SUPERGROUP}

    @staticmethod
    def _is_group_allowed(chat_id: int) -> bool:
        if config.permissions.mode == "whitelist":
            return chat_id in set(config.permissions.whitelist)
        return chat_id not in set(config.permissions.blacklist)

    @staticmethod
    def _extract_group_topic_id(msg: Message) -> int:
        chat = getattr(msg, "chat", None)
        if chat is None or not getattr(chat, "is_forum", False):
            return 0
        thread_id = getattr(msg, "message_thread_id", None)
        if isinstance(thread_id, int) and thread_id > 0:
            return thread_id
        return 0

    @staticmethod
    def _format_message_time(msg: Message | None = None, *, dt: datetime | None = None) -> str:
        target = dt
        if target is None and msg is not None:
            target = getattr(msg, "date", None)
        if target is None:
            target = datetime.now()
        elif target.tzinfo is not None:
            target = target.astimezone()
        return target.strftime("%Y-%m-%d %H:%M:%S")

    @staticmethod
    def _wrap_message_xml(
        body: str,
        *,
        sender_id: int | None = None,
        time_str: str | None = None,
    ) -> str:
        attrs: list[str] = []
        if sender_id is not None:
            attrs.append(f'sender_id="{sender_id}"')
        if time_str:
            attrs.append(f'time="{xml_escape(time_str, {"\"": "&quot;"})}"')
        attr_text = f" {' '.join(attrs)}" if attrs else ""
        return f"<message{attr_text}>\n{body}\n</message>"

    @classmethod
    def _format_group_delta_xml(
        cls,
        flow_rows: list[Any],
        *,
        include_time: bool,
    ) -> str:
        blocks: list[str] = []
        for row in flow_rows:
            time_str = (
                cls._format_message_time(dt=getattr(row, "created_at", None))
                if include_time
                else None
            )
            blocks.append(
                cls._wrap_message_xml(
                    row.content,
                    sender_id=row.sender_id,
                    time_str=time_str,
                )
            )
        inner = "\n".join(blocks)
        return f"<group_messages_delta>\n{inner}\n</group_messages_delta>"

    def _should_trigger_group_reply(self, msg: Message) -> bool:
        if config.group_chat.respond_all:
            return True

        try:
            bot_user = self.app.bot
            bot_id = bot_user.id
            bot_username = (bot_user.username or "").strip().lower()
        except RuntimeError:
            bot_id = None
            bot_username = ""

        replied = getattr(msg, "reply_to_message", None)
        if replied is not None and bot_id is not None:
            replied_from = getattr(replied, "from_user", None)
            if replied_from is not None and replied_from.id == bot_id:
                return True

        text = (msg.text or msg.caption or "").strip()
        lowered_text = text.lower()

        if bot_username:
            mention_token = f"@{bot_username}"
            if mention_token in lowered_text:
                return True

            entities = list(getattr(msg, "entities", None) or []) + list(
                getattr(msg, "caption_entities", None) or []
            )
            for entity in entities:
                ent_type = getattr(entity, "type", None)
                if ent_type == MessageEntityType.TEXT_MENTION:
                    ent_user = getattr(entity, "user", None)
                    if ent_user is not None and bot_id is not None and ent_user.id == bot_id:
                        return True
                elif ent_type == MessageEntityType.MENTION and text:
                    offset = getattr(entity, "offset", 0)
                    length = getattr(entity, "length", 0)
                    fragment = text[offset : offset + length].lower()
                    if fragment == mention_token:
                        return True

        for word in config.group_chat.trigger_words:
            cleaned = word.strip().lower()
            if cleaned and cleaned in lowered_text:
                return True

        return False

    async def _send_text(
        self,
        *,
        chat_id: int,
        text: str,
        thread_id: int | None = None,
        reply_to_message_id: int | None = None,
        reply_markup: Any = None,
    ) -> Message:
        return await self.app.bot.send_message(
            chat_id=chat_id,
            text=text,
            message_thread_id=thread_id,
            reply_to_message_id=reply_to_message_id,
            reply_markup=reply_markup,
        )

    @staticmethod
    def _format_uptime(started_at: float | None) -> str:
        if started_at is None:
            return "未启动"
        elapsed = max(0, int(time.time() - started_at))
        days, rem = divmod(elapsed, 86400)
        hours, rem = divmod(rem, 3600)
        minutes, seconds = divmod(rem, 60)
        if days > 0:
            return f"{days}d {hours:02d}:{minutes:02d}:{seconds:02d}"
        return f"{hours:02d}:{minutes:02d}:{seconds:02d}"

    @staticmethod
    def _format_compact_datetime(iso_str: str) -> str:
        if not iso_str:
            return "-"
        try:
            dt = datetime.fromisoformat(iso_str)
            if dt.tzinfo is not None:
                dt = dt.astimezone()
                now = datetime.now(dt.tzinfo)
            else:
                now = datetime.now()
            if dt.date() == now.date():
                return dt.strftime("%H:%M:%S")
            if dt.year == now.year:
                return dt.strftime("%m-%d %H:%M")
            return dt.strftime("%Y-%m-%d %H:%M")
        except ValueError:
            return iso_str

    @staticmethod
    def _build_progress_bar(used: int, total: int, width: int = 10) -> str:
        if total <= 0:
            return "░" * width
        ratio = max(0.0, min(1.0, used / total))
        filled = round(ratio * width)
        if used > 0 and filled == 0:
            filled = 1
        return "▓" * filled + "░" * (width - filled)

    @staticmethod
    def _format_tokens(value: int) -> str:
        if value >= 1_000_000:
            formatted = f"{value / 1_000_000:.2f}".rstrip("0").rstrip(".")
            return f"{formatted}M"
        if value >= 1_000:
            formatted = f"{value / 1_000:.1f}".rstrip("0").rstrip(".")
            return f"{formatted}k"
        return str(value)

    def register_handler(self):
        self.app.add_handler(CommandHandler("start", self.handler_start))
        self.app.add_handler(CommandHandler("new", self.handler_new))
        self.app.add_handler(CommandHandler("sessions", self.handler_sessions))
        self.app.add_handler(CommandHandler("switch", self.handler_switch))
        self.app.add_handler(CommandHandler("clear", self.handler_clear))
        self.app.add_handler(CommandHandler("compact", self.handler_compact))
        self.app.add_handler(CommandHandler("delete", self.handler_delete))
        self.app.add_handler(CommandHandler("mode", self.handler_mode))
        self.app.add_handler(CommandHandler("model", self.handler_model))
        self.app.add_handler(CommandHandler("settings", self.handler_settings))
        self.app.add_handler(CommandHandler("stop", self.handler_stop))
        self.app.add_handler(CommandHandler("status", self.handler_status))
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_sessions_callback,
                pattern=r"^sess:",
            )
        )
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_settings_callback,
                pattern=r"^cfg:",
            )
        )
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_group_settings_callback,
                pattern=r"^gcfg:",
            )
        )
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_mode_callback,
                pattern=r"^mode:(chat|agent):\d+$",
            )
        )
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_group_mode_callback,
                pattern=r"^gmode:(chat|agent):-?\d+:\d+$",
            )
        )
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_model_callback,
                pattern=r"^model:",
            )
        )
        self.app.add_handler(
            CallbackQueryHandler(
                self.handler_group_model_callback,
                pattern=r"^gmodel:",
            )
        )
        self.app.add_handler(
            MessageHandler(
                (filters.TEXT | filters.PHOTO | filters.Document.ALL) & ~filters.COMMAND,
                self.handler_echo,
            )
        )
        self.app.add_error_handler(self.handler_error)

    async def handler_start(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        if (user := update.effective_user) is None:
            return
        if (msg := update.message) is None:
            return
        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username
        )
        chat = update.effective_chat
        thread_id = (
            (self._extract_topic_id(msg) or None)
            if (chat is not None and chat.type == "private")
            else None
        )
        await self._send_text(
            chat_id=msg.chat_id,
            text="你好呀",
            thread_id=thread_id,
            reply_to_message_id=(
                msg.message_id
                if (chat is not None and self._is_group_chat(chat))
                else None
            ),
        )

    async def handler_new(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None
        if self._is_topic_mode_active(topic_id):
            await self._send_text(
                chat_id=msg.chat_id,
                text="私聊 Topic 模式每个话题对应唯一会话，不支持新建多会话；如需重置上下文请使用 /clear。",
                thread_id=thread_id,
            )
            return

        custom_title = " ".join(context.args or []).strip() or None
        async with self._get_session_lock(user.id, topic_id):
            try:
                created = await database.create_session(
                    user_id=user.id,
                    title=custom_title,
                    topic_id=0,
                )
            except (ValueError, LookupError) as exc:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text=f"新建会话失败：{exc}",
                    thread_id=thread_id,
                )
                return

        await self._send_text(
            chat_id=msg.chat_id,
            text=f"已创建并切换到新会话 #{created['id']}（{created['title']}）。",
            thread_id=thread_id,
        )

    @staticmethod
    def _format_sessions_panel(
        sessions: list[dict[str, Any]],
        *,
        page: int = 0,
        confirm_delete_id: int | None = None,
        notice: str | None = None,
    ) -> tuple[str, InlineKeyboardMarkup]:
        if confirm_delete_id is not None:
            target = next((item for item in sessions if item["id"] == confirm_delete_id), None)
            if target is not None:
                total = len(sessions)
                total_pages = max(1, (total + SESSIONS_PAGE_SIZE - 1) // SESSIONS_PAGE_SIZE)
                safe_page = max(0, min(page, total_pages - 1))
                lines = [
                    f"确认删除会话 #{target['id']}？",
                    f"标题：{target['title']}",
                    f"消息数：{target['message_count']} 条",
                    "",
                    "删除后该会话上下文将无法恢复。",
                ]
                keyboard = InlineKeyboardMarkup(
                    [
                        [
                            InlineKeyboardButton(
                                text="确认删除",
                                callback_data=f"sess:delok:{target['id']}:{safe_page}",
                            ),
                            InlineKeyboardButton(
                                text="取消",
                                callback_data=f"sess:p:{safe_page}",
                            ),
                        ]
                    ]
                )
                return "\n".join(lines), keyboard

        total = len(sessions)
        total_pages = max(1, (total + SESSIONS_PAGE_SIZE - 1) // SESSIONS_PAGE_SIZE)
        safe_page = max(0, min(page, total_pages - 1))
        start = safe_page * SESSIONS_PAGE_SIZE
        page_items = sessions[start : start + SESSIONS_PAGE_SIZE]

        lines: list[str] = []
        if notice:
            lines.extend([notice, ""])

        if not sessions:
            lines.append("当前还没有历史会话，点击下方「新建会话」或直接发消息即可开始。")
            keyboard = InlineKeyboardMarkup(
                [
                    [
                        InlineKeyboardButton(
                            text="新建会话",
                            callback_data="sess:new:0",
                        )
                    ]
                ]
            )
            return "\n".join(lines), keyboard

        active_item = next((item for item in sessions if item["is_active"]), None)
        if active_item is not None:
            lines.append(f"当前活跃：#{active_item['id']} · {active_item['title']}")
        header = f"私聊历史会话（共 {total} 个"
        header += f"，第 {safe_page + 1}/{total_pages} 页）：" if total_pages > 1 else "）："
        lines.append(header)
        lines.append("点击左侧按钮切换会话，点击右侧删除。")

        rows: list[list[InlineKeyboardButton]] = []
        for item in page_items:
            raw_title = " ".join(str(item["title"]).split())
            short_title = raw_title if len(raw_title) <= 14 else raw_title[:14] + "..."
            prefix = "✓ " if item["is_active"] else ""
            label = f"{prefix}#{item['id']} {short_title} ({item['message_count']})"
            rows.append(
                [
                    InlineKeyboardButton(
                        text=label,
                        callback_data=f"sess:sw:{item['id']}:{safe_page}",
                    ),
                    InlineKeyboardButton(
                        text="删除",
                        callback_data=f"sess:del:{item['id']}:{safe_page}",
                    ),
                ]
            )

        action_row = [
            InlineKeyboardButton(
                text="新建会话",
                callback_data=f"sess:new:{safe_page}",
            )
        ]
        rows.append(action_row)

        if total_pages > 1:
            nav_row: list[InlineKeyboardButton] = []
            if safe_page > 0:
                nav_row.append(
                    InlineKeyboardButton(
                        text="上一页",
                        callback_data=f"sess:p:{safe_page - 1}",
                    )
                )
            if safe_page + 1 < total_pages:
                nav_row.append(
                    InlineKeyboardButton(
                        text="下一页",
                        callback_data=f"sess:p:{safe_page + 1}",
                    )
                )
            if nav_row:
                rows.append(nav_row)

        return "\n".join(lines), InlineKeyboardMarkup(rows)

    async def handler_sessions(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None
        if self._is_topic_mode_active(topic_id):
            await self._send_text(
                chat_id=msg.chat_id,
                text="私聊 Topic 模式不支持多会话列表；每个话题各自独立保存上下文。",
                thread_id=thread_id,
            )
            return

        sessions = await database.list_user_sessions(user.id, topic_id=0)
        text, markup = self._format_sessions_panel(sessions, page=0)
        await self._send_text(
            chat_id=msg.chat_id,
            text=text,
            thread_id=thread_id,
            reply_markup=markup,
        )

    async def handler_sessions_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        user = update.effective_user
        chat = update.effective_chat
        if user is None or chat is None or chat.type != "private":
            await query.answer("仅私聊支持管理会话", show_alert=True)
            return
        if not self._is_user_allowed(user.id):
            await query.answer("无权限操作", show_alert=True)
            return

        parts = (query.data or "").split(":")
        action = parts[1] if len(parts) >= 2 and parts[0] == "sess" else ""
        try:
            if action in {"sw", "del", "delok"} and len(parts) == 4:
                target_sid = int(parts[2])
                page = int(parts[3])
            elif action in {"p", "new"} and len(parts) == 3:
                target_sid = 0
                page = int(parts[2])
            else:
                await query.answer("无效的会话参数", show_alert=True)
                return
        except ValueError:
            await query.answer("无效的会话参数", show_alert=True)
            return

        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username,
        )

        notice: str | None = None
        confirm_delete_id: int | None = None

        if action == "p":
            await query.answer()
        elif action == "sw":
            async with self._get_session_lock(user.id, 0):
                try:
                    switched = await database.switch_session(user.id, target_sid)
                except (ValueError, LookupError) as exc:
                    await query.answer(str(exc), show_alert=True)
                    switched = None
            if switched is not None:
                await query.answer(f"已切换到 #{switched['id']}")
                notice = f"已切换到会话 #{switched['id']}（{switched['title']}）。"
        elif action == "new":
            async with self._get_session_lock(user.id, 0):
                created = await database.create_session(user_id=user.id, topic_id=0)
            await query.answer(f"已新建并切换到 #{created['id']}")
            notice = f"已创建并切换到新会话 #{created['id']}。"
            page = 0
        elif action == "del":
            sessions = await database.list_user_sessions(user.id, topic_id=0)
            if any(item["id"] == target_sid for item in sessions):
                confirm_delete_id = target_sid
                await query.answer()
            else:
                await query.answer("该会话已不存在", show_alert=True)
                notice = f"会话 #{target_sid} 已不存在。"
            text, markup = self._format_sessions_panel(
                sessions,
                page=page,
                confirm_delete_id=confirm_delete_id,
                notice=notice,
            )
            try:
                await query.edit_message_text(text=text, reply_markup=markup)
            except BadRequest as exc:
                if "Message is not modified" not in str(exc):
                    logger.debug("更新 /sessions 按钮消息失败: %s", exc)
            return
        elif action == "delok":
            async with self._get_session_lock(user.id, 0):
                try:
                    result = await database.delete_session(user.id, target_sid)
                except LookupError as exc:
                    await query.answer(str(exc), show_alert=True)
                    result = None
            if result is not None:
                next_id = result.get("next_active_id")
                await query.answer(f"已删除会话 #{target_sid}")
                if next_id is not None:
                    notice = f"已删除会话 #{target_sid}，当前活跃会话已自动切换为 #{next_id}。"
                else:
                    notice = f"已删除会话 #{target_sid}。"

        sessions = await database.list_user_sessions(user.id, topic_id=0)
        text, markup = self._format_sessions_panel(
            sessions,
            page=page,
            confirm_delete_id=confirm_delete_id,
            notice=notice,
        )
        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新 /sessions 按钮消息失败: %s", exc)

    async def handler_switch(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None
        if self._is_topic_mode_active(topic_id):
            await self._send_text(
                chat_id=msg.chat_id,
                text="私聊 Topic 模式不支持切换会话。",
                thread_id=thread_id,
            )
            return

        args = context.args or []
        if not args:
            await self._send_text(
                chat_id=msg.chat_id,
                text="请提供会话 ID，例如：/switch 1",
                thread_id=thread_id,
            )
            return
        try:
            session_id = int(args[0])
        except ValueError:
            await self._send_text(
                chat_id=msg.chat_id,
                text="会话 ID 必须是整数，例如：/switch 1",
                thread_id=thread_id,
            )
            return

        async with self._get_session_lock(user.id, topic_id):
            try:
                switched = await database.switch_session(user.id, session_id)
            except (ValueError, LookupError) as exc:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text=f"切换会话失败：{exc}",
                    thread_id=thread_id,
                )
                return

        await self._send_text(
            chat_id=msg.chat_id,
            text=f"已切换到会话 #{switched['id']}（{switched['title']}，{switched['message_count']} 条消息）。",
            thread_id=thread_id,
        )

    async def handler_clear(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            topic_id = self._extract_group_topic_id(msg)
            thread_id = topic_id if topic_id > 0 else None
            async with self._get_session_lock(chat.id, topic_id):
                cleared = await database.clear_group_session_by_topic(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
            if cleared is None:
                await self._send_text(
                    chat_id=chat.id,
                    text="当前群聊暂无对话上下文。",
                    thread_id=thread_id,
                    reply_to_message_id=msg.message_id,
                )
                return
            await self._send_text(
                chat_id=chat.id,
                text=f"已清空群聊会话 #{cleared['id']}（{cleared['title']}）的上下文。",
                thread_id=thread_id,
                reply_to_message_id=msg.message_id,
            )
            return

        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None

        async with self._get_session_lock(user.id, topic_id):
            try:
                cleared = await database.clear_session(
                    user_id=user.id,
                    topic_id=topic_id,
                )
            except LookupError as exc:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text=f"清空失败：{exc}",
                    thread_id=thread_id,
                )
                return

        await self._send_text(
            chat_id=msg.chat_id,
            text=f"已清空会话 #{cleared['id']}（{cleared['title']}）的上下文，状态已重置为待命名。",
            thread_id=thread_id,
        )

    async def handler_compact(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        focus = " ".join(context.args or []).strip() or None

        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            topic_id = self._extract_group_topic_id(msg)
            thread_id = topic_id if topic_id > 0 else None
            async with self._get_session_lock(chat.id, topic_id):
                status_data = await database.get_group_session_status(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
                if status_data["session"] is None:
                    await self._send_text(
                        chat_id=chat.id,
                        text="当前群聊暂无对话上下文。",
                        thread_id=thread_id,
                        reply_to_message_id=msg.message_id,
                    )
                    return
                session = await database.get_or_create_group_session(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
                async with self._typing_indicator(chat_id=chat.id, thread_id=thread_id):
                    result = await compact_messages(
                        session.messages,
                        provider_name=session.provider_name,
                        model_name=session.model_name,
                        focus=focus,
                        manual=True,
                    )
                if result.compacted:
                    await database.save_group_session_messages(
                        session_id=session.session_id,
                        messages=result.messages,
                        flow_cursor=session.flow_cursor,
                    )
                    reply_text = (
                        f"已完成群聊上下文压缩：消息 {result.before_count} 条 → "
                        f"{result.after_count} 条（折叠早期 {result.summarized_count} 条）。"
                    )
                else:
                    reply_text = result.reason or "当前无需压缩。"
            await self._send_text(
                chat_id=chat.id,
                text=reply_text,
                thread_id=thread_id,
                reply_to_message_id=msg.message_id,
            )
            return

        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None

        async with self._get_session_lock(user.id, topic_id):
            status_data = await database.get_active_session_status(
                user_id=user.id,
                topic_id=topic_id,
            )
            if status_data["session"] is None:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text="当前还没有活跃会话消息，无需压缩。",
                    thread_id=thread_id,
                )
                return
            session = await database.get_or_create_active_session(
                user_id=user.id,
                topic_id=topic_id,
            )
            async with self._typing_indicator(chat_id=msg.chat_id, thread_id=thread_id):
                result = await compact_messages(
                    session.messages,
                    provider_name=session.provider_name,
                    model_name=session.model_name,
                    focus=focus,
                    manual=True,
                )
            if result.compacted:
                await database.save_session_messages(
                    session_id=session.session_id,
                    messages=result.messages,
                    auto_title_source=None,
                )
                reply_text = (
                    f"已完成上下文压缩：消息 {result.before_count} 条 → "
                    f"{result.after_count} 条（折叠早期 {result.summarized_count} 条）。"
                )
            else:
                reply_text = result.reason or "当前无需压缩。"

        await self._send_text(
            chat_id=msg.chat_id,
            text=reply_text,
            thread_id=thread_id,
        )

    async def handler_delete(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None
        if self._is_topic_mode_active(topic_id):
            await self._send_text(
                chat_id=msg.chat_id,
                text="私聊 Topic 模式不支持通过命令删除会话。",
                thread_id=thread_id,
            )
            return

        args = context.args or []
        if not args:
            await self._send_text(
                chat_id=msg.chat_id,
                text="请提供要删除的会话 ID，例如：/delete 1",
                thread_id=thread_id,
            )
            return
        try:
            session_id = int(args[0])
        except ValueError:
            await self._send_text(
                chat_id=msg.chat_id,
                text="会话 ID 必须是整数，例如：/delete 1",
                thread_id=thread_id,
            )
            return

        async with self._get_session_lock(user.id, topic_id):
            try:
                result = await database.delete_session(user.id, session_id)
            except LookupError as exc:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text=f"删除失败：{exc}",
                    thread_id=thread_id,
                )
                return

        next_id = result.get("next_active_id")
        if next_id is not None:
            await self._send_text(
                chat_id=msg.chat_id,
                text=f"已删除会话 #{session_id}，当前活跃会话已自动切换为 #{next_id}。",
                thread_id=thread_id,
            )
        else:
            await self._send_text(
                chat_id=msg.chat_id,
                text=f"已删除会话 #{session_id}。",
                thread_id=thread_id,
            )

    @staticmethod
    def _format_mode_panel(
        *,
        mode: PersonaMode,
        session_id: int | None,
        session_title: str | None,
        topic_id: int,
        callback_prefix: str = "mode",
        extra_id: int | None = None,
        action_prefix: str = "",
        back_callback: str | None = None,
    ) -> tuple[str, InlineKeyboardMarkup]:
        mode_label = "Agent" if mode == "agent" else "Chat"
        session_line = (
            f"#{session_id} · {session_title}"
            if session_id is not None
            else "尚未创建会话（切换时自动创建）"
        )
        active_persona = config.personas.get_active_persona(mode)
        persona_label = active_persona.name if active_persona is not None else "未启用"

        lines = [
            f"当前会话：{session_line}",
            f"当前模式：{mode_label}",
            f"生效人设：{persona_label}",
            "",
            "点击下方按钮切换会话模式（或使用 /mode chat / /mode agent）：",
        ]
        suffix = f"{extra_id}:{topic_id}" if extra_id is not None else str(topic_id)
        rows = [
            [
                InlineKeyboardButton(
                    text="✓ Chat" if mode == "chat" else "Chat",
                    callback_data=f"{callback_prefix}:{action_prefix}chat:{suffix}",
                ),
                InlineKeyboardButton(
                    text="✓ Agent" if mode == "agent" else "Agent",
                    callback_data=f"{callback_prefix}:{action_prefix}agent:{suffix}",
                ),
            ]
        ]
        if back_callback is not None:
            rows.append(
                [
                    InlineKeyboardButton(
                        text="返回设置",
                        callback_data=back_callback,
                    )
                ]
            )
        return "\n".join(lines), InlineKeyboardMarkup(rows)

    async def handler_mode(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            topic_id = self._extract_group_topic_id(msg)
            thread_id = topic_id if topic_id > 0 else None
            args = context.args or []
            if args:
                raw_mode = args[0].strip().lower()
                if raw_mode not in {"chat", "agent"}:
                    await self._send_text(
                        chat_id=chat.id,
                        text="模式仅支持 chat 或 agent，例如：/mode agent",
                        thread_id=thread_id,
                        reply_to_message_id=msg.message_id,
                    )
                    return
                target_mode: PersonaMode = "agent" if raw_mode == "agent" else "chat"
                async with self._get_session_lock(chat.id, topic_id):
                    updated = await database.set_group_session_mode(
                        chat.id,
                        target_mode,
                        topic_id=topic_id,
                    )
                text, markup = self._format_mode_panel(
                    mode=target_mode,
                    session_id=updated["id"],
                    session_title=updated["title"],
                    topic_id=topic_id,
                    callback_prefix="gmode",
                    extra_id=chat.id,
                )
                await self._send_text(
                    chat_id=chat.id,
                    text=text,
                    thread_id=thread_id,
                    reply_to_message_id=msg.message_id,
                    reply_markup=markup,
                )
                return

            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            raw_current = (
                session.get("mode")
                if session is not None
                else config.group_chat.default_mode
            )
            current_mode: PersonaMode = "agent" if raw_current == "agent" else "chat"
            text, markup = self._format_mode_panel(
                mode=current_mode,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                callback_prefix="gmode",
                extra_id=chat.id,
            )
            await self._send_text(
                chat_id=chat.id,
                text=text,
                thread_id=thread_id,
                reply_to_message_id=msg.message_id,
                reply_markup=markup,
            )
            return

        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None

        args = context.args or []
        if args:
            raw_mode = args[0].strip().lower()
            if raw_mode not in {"chat", "agent"}:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text="模式仅支持 chat 或 agent，例如：/mode agent",
                    thread_id=thread_id,
                )
                return
            target_mode = "agent" if raw_mode == "agent" else "chat"
            async with self._get_session_lock(user.id, topic_id):
                updated = await database.set_active_session_mode(
                    user.id,
                    target_mode,
                    topic_id=topic_id,
                )
            text, markup = self._format_mode_panel(
                mode=target_mode,
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
            )
            await self._send_text(
                chat_id=msg.chat_id,
                text=text,
                thread_id=thread_id,
                reply_markup=markup,
            )
            return

        status_data = await database.get_active_session_status(
            user_id=user.id,
            topic_id=topic_id,
        )
        session = status_data["session"]
        raw_current = (
            session.get("mode")
            if session is not None
            else config.private_chat.default_mode
        )
        current_mode = "agent" if raw_current == "agent" else "chat"
        text, markup = self._format_mode_panel(
            mode=current_mode,
            session_id=session["id"] if session is not None else None,
            session_title=session["title"] if session is not None else None,
            topic_id=topic_id,
        )
        await self._send_text(
            chat_id=msg.chat_id,
            text=text,
            thread_id=thread_id,
            reply_markup=markup,
        )

    async def handler_mode_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        user = update.effective_user
        chat = update.effective_chat
        if user is None or chat is None or chat.type != "private":
            await query.answer("仅私聊会话支持切换模式", show_alert=True)
            return
        if not self._is_user_allowed(user.id):
            await query.answer("无权限操作", show_alert=True)
            return

        data = query.data or ""
        parts = data.split(":")
        if len(parts) != 3 or parts[0] != "mode" or parts[1] not in {"chat", "agent"}:
            await query.answer("无效的模式参数", show_alert=True)
            return

        target_mode: PersonaMode = "agent" if parts[1] == "agent" else "chat"
        try:
            topic_id = int(parts[2])
        except ValueError:
            await query.answer("无效的话题参数", show_alert=True)
            return

        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username,
        )

        async with self._get_session_lock(user.id, topic_id):
            updated = await database.set_active_session_mode(
                user.id,
                target_mode,
                topic_id=topic_id,
            )

        mode_label = "Agent" if target_mode == "agent" else "Chat"
        await query.answer(f"已切换为 {mode_label} 模式")

        text, markup = self._format_mode_panel(
            mode=target_mode,
            session_id=updated["id"],
            session_title=updated["title"],
            topic_id=topic_id,
        )
        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新 /mode 按钮消息失败: %s", exc)

    async def handler_group_mode_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        chat = update.effective_chat
        if chat is None or not self._is_group_chat(chat):
            await query.answer("仅群聊会话支持该操作", show_alert=True)
            return
        if not self._is_group_allowed(chat.id):
            await query.answer("当前群聊未授权", show_alert=True)
            return

        data = query.data or ""
        parts = data.split(":")
        if len(parts) != 4 or parts[0] != "gmode" or parts[1] not in {"chat", "agent"}:
            await query.answer("无效的模式参数", show_alert=True)
            return

        target_mode: PersonaMode = "agent" if parts[1] == "agent" else "chat"
        try:
            target_group_id = int(parts[2])
            topic_id = int(parts[3])
        except ValueError:
            await query.answer("无效的群聊或话题参数", show_alert=True)
            return

        if target_group_id != chat.id:
            await query.answer("群聊标识不匹配", show_alert=True)
            return

        async with self._get_session_lock(chat.id, topic_id):
            updated = await database.set_group_session_mode(
                chat.id,
                target_mode,
                topic_id=topic_id,
            )

        mode_label = "Agent" if target_mode == "agent" else "Chat"
        await query.answer(f"已切换为 {mode_label} 模式")

        text, markup = self._format_mode_panel(
            mode=target_mode,
            session_id=updated["id"],
            session_title=updated["title"],
            topic_id=topic_id,
            callback_prefix="gmode",
            extra_id=chat.id,
        )
        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新群聊 /mode 按钮消息失败: %s", exc)

    @staticmethod
    def _list_available_model_choices() -> list[tuple[int, int, str, str]]:
        choices: list[tuple[int, int, str, str]] = []
        for p_idx, provider in enumerate(config.providers):
            for m_idx, model_name in enumerate(provider.models):
                choices.append((p_idx, m_idx, provider.name, model_name))
        return choices

    @classmethod
    def _resolve_model_arg(
        cls,
        raw_arg: str,
    ) -> tuple[bool, str | None, str | None, str | None]:
        cleaned = raw_arg.strip()
        if not cleaned:
            return False, None, None, "请提供模型名称，或发送 /model 通过面板选择。"
        if cleaned.lower() in {"default", "reset"} or cleaned == "默认":
            return True, None, None, None

        if "/" in cleaned:
            prov_part, model_part = cleaned.split("/", 1)
            prov_part = prov_part.strip()
            model_part = model_part.strip()
            for _, _, p_name, m_name in cls._list_available_model_choices():
                if p_name == prov_part and m_name == model_part:
                    return True, p_name, m_name, None
            ci_matches = [
                (p_name, m_name)
                for _, _, p_name, m_name in cls._list_available_model_choices()
                if p_name.lower() == prov_part.lower()
                and m_name.lower() == model_part.lower()
            ]
            if len(ci_matches) == 1:
                return True, ci_matches[0][0], ci_matches[0][1], None
            return False, None, None, f"未找到模型：{cleaned}，发送 /model 查看可用模型列表。"

        choices = cls._list_available_model_choices()
        exact_matches = [
            (p_name, m_name)
            for _, _, p_name, m_name in choices
            if m_name == cleaned
        ]
        matches = exact_matches or [
            (p_name, m_name)
            for _, _, p_name, m_name in choices
            if m_name.lower() == cleaned.lower()
        ]
        if len(matches) == 1:
            return True, matches[0][0], matches[0][1], None
        if len(matches) > 1:
            candidates = "、".join(f"{p}/{m}" for p, m in matches[:6])
            return (
                False,
                None,
                None,
                f"多个 Provider 均包含该模型，请改用 /model provider/model 指定：{candidates}",
            )
        return False, None, None, f"未找到模型：{cleaned}，发送 /model 查看可用模型列表。"

    @classmethod
    def _format_model_panel(
        cls,
        *,
        current_provider: str | None,
        current_model: str | None,
        session_id: int | None,
        session_title: str | None,
        topic_id: int,
        page: int = 0,
        callback_prefix: str = "model",
        extra_id: int | None = None,
        select_action: str = "s",
        default_action: str = "d",
        page_action: str = "p",
        back_callback: str | None = None,
    ) -> tuple[str, InlineKeyboardMarkup]:
        is_custom = bool(current_provider and current_model)
        eff_provider = current_provider or config.default_provider
        eff_model = current_model or config.default_model
        session_line = (
            f"#{session_id} · {session_title}"
            if session_id is not None
            else "尚未创建会话（切换时自动创建）"
        )
        model_source = "会话指定" if is_custom else "跟随全局默认"

        choices = cls._list_available_model_choices()
        total = len(choices)
        total_pages = max(1, (total + MODEL_PICKER_PAGE_SIZE - 1) // MODEL_PICKER_PAGE_SIZE)
        safe_page = max(0, min(page, total_pages - 1))
        start = safe_page * MODEL_PICKER_PAGE_SIZE
        page_items = choices[start : start + MODEL_PICKER_PAGE_SIZE]

        lines = [
            f"当前会话：{session_line}",
            f"当前模型：{eff_provider} / {eff_model}（{model_source}）",
            f"全局默认：{config.default_provider} / {config.default_model}",
            "",
        ]
        if total > 0:
            if total_pages > 1:
                lines.append(
                    f"点击下方按钮切换模型（第 {safe_page + 1}/{total_pages} 页，或使用 /model <模型名> / /model default）："
                )
            else:
                lines.append("点击下方按钮切换模型（或使用 /model <模型名> / /model default）：")
        else:
            lines.append("当前未配置任何可选模型。")

        extra_prefix = f"{extra_id}:" if extra_id is not None else ""
        rows: list[list[InlineKeyboardButton]] = []
        for p_idx, m_idx, p_name, m_name in page_items:
            selected = is_custom and p_name == current_provider and m_name == current_model
            label = f"{'✓ ' if selected else ''}{p_name} / {m_name}"
            rows.append(
                [
                    InlineKeyboardButton(
                        text=label,
                        callback_data=f"{callback_prefix}:{select_action}:{p_idx}:{m_idx}:{extra_prefix}{topic_id}:{safe_page}",
                    )
                ]
            )

        rows.append(
            [
                InlineKeyboardButton(
                    text="✓ 跟随全局默认" if not is_custom else "跟随全局默认",
                    callback_data=f"{callback_prefix}:{default_action}:{extra_prefix}{topic_id}:{safe_page}",
                )
            ]
        )

        if total_pages > 1:
            nav_row: list[InlineKeyboardButton] = []
            if safe_page > 0:
                nav_row.append(
                    InlineKeyboardButton(
                        text="上一页",
                        callback_data=f"{callback_prefix}:{page_action}:{extra_prefix}{topic_id}:{safe_page - 1}",
                    )
                )
            if safe_page + 1 < total_pages:
                nav_row.append(
                    InlineKeyboardButton(
                        text="下一页",
                        callback_data=f"{callback_prefix}:{page_action}:{extra_prefix}{topic_id}:{safe_page + 1}",
                    )
                )
            if nav_row:
                rows.append(nav_row)

        if back_callback is not None:
            rows.append(
                [
                    InlineKeyboardButton(
                        text="返回设置",
                        callback_data=back_callback,
                    )
                ]
            )

        return "\n".join(lines), InlineKeyboardMarkup(rows)

    async def handler_model(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        args_text = " ".join(context.args or []).strip()

        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            topic_id = self._extract_group_topic_id(msg)
            thread_id = topic_id if topic_id > 0 else None

            if args_text:
                ok, target_provider, target_model, err = self._resolve_model_arg(args_text)
                if not ok:
                    await self._send_text(
                        chat_id=chat.id,
                        text=err or "模型参数无效",
                        thread_id=thread_id,
                        reply_to_message_id=msg.message_id,
                    )
                    return
                async with self._get_session_lock(chat.id, topic_id):
                    try:
                        updated = await database.set_group_session_model(
                            chat.id,
                            target_provider,
                            target_model,
                            topic_id=topic_id,
                        )
                    except ValueError as exc:
                        await self._send_text(
                            chat_id=chat.id,
                            text=str(exc),
                            thread_id=thread_id,
                            reply_to_message_id=msg.message_id,
                        )
                        return
                text, markup = self._format_model_panel(
                    current_provider=updated.get("provider"),
                    current_model=updated.get("model"),
                    session_id=updated["id"],
                    session_title=updated["title"],
                    topic_id=topic_id,
                    callback_prefix="gmodel",
                    extra_id=chat.id,
                )
                await self._send_text(
                    chat_id=chat.id,
                    text=text,
                    thread_id=thread_id,
                    reply_to_message_id=msg.message_id,
                    reply_markup=markup,
                )
                return

            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            text, markup = self._format_model_panel(
                current_provider=session.get("provider") if session is not None else None,
                current_model=session.get("model") if session is not None else None,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                callback_prefix="gmodel",
                extra_id=chat.id,
            )
            await self._send_text(
                chat_id=chat.id,
                text=text,
                thread_id=thread_id,
                reply_to_message_id=msg.message_id,
                reply_markup=markup,
            )
            return

        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None

        if args_text:
            ok, target_provider, target_model, err = self._resolve_model_arg(args_text)
            if not ok:
                await self._send_text(
                    chat_id=msg.chat_id,
                    text=err or "模型参数无效",
                    thread_id=thread_id,
                )
                return
            async with self._get_session_lock(user.id, topic_id):
                try:
                    updated = await database.set_active_session_model(
                        user.id,
                        target_provider,
                        target_model,
                        topic_id=topic_id,
                    )
                except ValueError as exc:
                    await self._send_text(
                        chat_id=msg.chat_id,
                        text=str(exc),
                        thread_id=thread_id,
                    )
                    return
            text, markup = self._format_model_panel(
                current_provider=updated.get("provider"),
                current_model=updated.get("model"),
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
            )
            await self._send_text(
                chat_id=msg.chat_id,
                text=text,
                thread_id=thread_id,
                reply_markup=markup,
            )
            return

        status_data = await database.get_active_session_status(
            user_id=user.id,
            topic_id=topic_id,
        )
        session = status_data["session"]
        text, markup = self._format_model_panel(
            current_provider=session.get("provider") if session is not None else None,
            current_model=session.get("model") if session is not None else None,
            session_id=session["id"] if session is not None else None,
            session_title=session["title"] if session is not None else None,
            topic_id=topic_id,
        )
        await self._send_text(
            chat_id=msg.chat_id,
            text=text,
            thread_id=thread_id,
            reply_markup=markup,
        )

    async def handler_model_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        user = update.effective_user
        chat = update.effective_chat
        if user is None or chat is None or chat.type != "private":
            await query.answer("仅私聊会话支持该操作", show_alert=True)
            return
        if not self._is_user_allowed(user.id):
            await query.answer("无权限操作", show_alert=True)
            return

        parts = (query.data or "").split(":")
        action = parts[1] if len(parts) >= 2 and parts[0] == "model" else ""
        try:
            if action == "s" and len(parts) == 6:
                p_idx = int(parts[2])
                m_idx = int(parts[3])
                topic_id = int(parts[4])
                page = int(parts[5])
            elif action in {"d", "p"} and len(parts) == 4:
                p_idx = -1
                m_idx = -1
                topic_id = int(parts[2])
                page = int(parts[3])
            else:
                await query.answer("无效的模型参数", show_alert=True)
                return
        except ValueError:
            await query.answer("无效的模型参数", show_alert=True)
            return

        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username,
        )

        if action == "p":
            status_data = await database.get_active_session_status(
                user_id=user.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            await query.answer()
            text, markup = self._format_model_panel(
                current_provider=session.get("provider") if session is not None else None,
                current_model=session.get("model") if session is not None else None,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                page=page,
            )
        else:
            if action == "s":
                if not (0 <= p_idx < len(config.providers)):
                    await query.answer("模型列表已更新，请重新执行 /model", show_alert=True)
                    return
                provider_cfg = config.providers[p_idx]
                if not (0 <= m_idx < len(provider_cfg.models)):
                    await query.answer("模型列表已更新，请重新执行 /model", show_alert=True)
                    return
                target_provider: str | None = provider_cfg.name
                target_model: str | None = provider_cfg.models[m_idx]
            else:
                target_provider = None
                target_model = None

            async with self._get_session_lock(user.id, topic_id):
                try:
                    updated = await database.set_active_session_model(
                        user.id,
                        target_provider,
                        target_model,
                        topic_id=topic_id,
                    )
                except ValueError as exc:
                    await query.answer(str(exc), show_alert=True)
                    return

            if target_provider and target_model:
                await query.answer(f"已切换为 {target_provider} / {target_model}")
            else:
                await query.answer("已恢复跟随全局默认模型")

            text, markup = self._format_model_panel(
                current_provider=updated.get("provider"),
                current_model=updated.get("model"),
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
                page=page,
            )

        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新 /model 按钮消息失败: %s", exc)

    async def handler_group_model_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        chat = update.effective_chat
        if chat is None or not self._is_group_chat(chat):
            await query.answer("仅群聊会话支持该操作", show_alert=True)
            return
        if not self._is_group_allowed(chat.id):
            await query.answer("当前群聊未授权", show_alert=True)
            return

        parts = (query.data or "").split(":")
        action = parts[1] if len(parts) >= 2 and parts[0] == "gmodel" else ""
        try:
            if action == "s" and len(parts) == 7:
                p_idx = int(parts[2])
                m_idx = int(parts[3])
                target_group_id = int(parts[4])
                topic_id = int(parts[5])
                page = int(parts[6])
            elif action in {"d", "p"} and len(parts) == 5:
                p_idx = -1
                m_idx = -1
                target_group_id = int(parts[2])
                topic_id = int(parts[3])
                page = int(parts[4])
            else:
                await query.answer("无效的模型参数", show_alert=True)
                return
        except ValueError:
            await query.answer("无效的模型参数", show_alert=True)
            return

        if target_group_id != chat.id:
            await query.answer("群聊标识不匹配", show_alert=True)
            return

        if action == "p":
            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            await query.answer()
            text, markup = self._format_model_panel(
                current_provider=session.get("provider") if session is not None else None,
                current_model=session.get("model") if session is not None else None,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                page=page,
                callback_prefix="gmodel",
                extra_id=chat.id,
            )
        else:
            if action == "s":
                if not (0 <= p_idx < len(config.providers)):
                    await query.answer("模型列表已更新，请重新执行 /model", show_alert=True)
                    return
                provider_cfg = config.providers[p_idx]
                if not (0 <= m_idx < len(provider_cfg.models)):
                    await query.answer("模型列表已更新，请重新执行 /model", show_alert=True)
                    return
                target_provider = provider_cfg.name
                target_model = provider_cfg.models[m_idx]
            else:
                target_provider = None
                target_model = None

            async with self._get_session_lock(chat.id, topic_id):
                try:
                    updated = await database.set_group_session_model(
                        chat.id,
                        target_provider,
                        target_model,
                        topic_id=topic_id,
                    )
                except ValueError as exc:
                    await query.answer(str(exc), show_alert=True)
                    return

            if target_provider and target_model:
                await query.answer(f"已切换为 {target_provider} / {target_model}")
            else:
                await query.answer("已恢复跟随全局默认模型")

            text, markup = self._format_model_panel(
                current_provider=updated.get("provider"),
                current_model=updated.get("model"),
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
                page=page,
                callback_prefix="gmodel",
                extra_id=chat.id,
            )

        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新群聊 /model 按钮消息失败: %s", exc)

    async def _run_cancellable_session_task(
        self,
        session_key: tuple[int, int],
        coro: Any,
    ) -> bool:
        task = asyncio.create_task(coro)
        self._active_run_tasks[session_key] = task
        try:
            await task
            return True
        except asyncio.CancelledError:
            if task in self._stopped_run_tasks:
                logger.info("会话 %s 当前生成任务已被 /stop 中断", session_key)
                return False
            raise
        finally:
            if self._active_run_tasks.get(session_key) is task:
                self._active_run_tasks.pop(session_key, None)
            self._stopped_run_tasks.discard(task)

    async def handler_stop(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            topic_id = self._extract_group_topic_id(msg)
            thread_id = topic_id if topic_id > 0 else None
            session_key = (chat.id, topic_id)
            reply_id: int | None = msg.message_id
            target_chat_id = chat.id
        else:
            resolved = await self._resolve_private_allowed_message(update)
            if resolved is None:
                return
            user, msg, topic_id = resolved
            thread_id = topic_id if topic_id > 0 else None
            session_key = (user.id, topic_id)
            reply_id = None
            target_chat_id = msg.chat_id

        running_task = self._active_run_tasks.get(session_key)
        if running_task is not None and not running_task.done():
            self._stopped_run_tasks.add(running_task)
            running_task.cancel()
            text = "已停止当前生成。"
        else:
            text = "当前没有正在进行的生成任务。"

        await self._send_text(
            chat_id=target_chat_id,
            text=text,
            thread_id=thread_id,
            reply_to_message_id=reply_id,
        )

    @staticmethod
    def _format_settings_home(
        *,
        session: dict[str, Any] | None,
        usage: dict[str, Any] | None,
        default_mode: PersonaMode,
        topic_id: int,
        callback_prefix: str = "cfg",
        extra_id: int | None = None,
        pending_delta: int | None = None,
        notice: str | None = None,
    ) -> tuple[str, InlineKeyboardMarkup]:
        raw_mode = session.get("mode") if session is not None else default_mode
        mode: PersonaMode = "agent" if raw_mode == "agent" else "chat"
        mode_label = "Agent" if mode == "agent" else "Chat"
        active_persona = config.personas.get_active_persona(mode)
        persona_label = active_persona.name if active_persona is not None else "未启用"

        if session is not None:
            session_line = f"#{session['id']} · {session['title']}"
            is_custom = bool(session.get("provider") and session.get("model"))
            eff_provider = session["effective_provider"]
            eff_model = session["effective_model"]
            turns = usage["turns"] if usage else 0
            ctx_line = f"{turns} 轮（{session['message_count']} 条消息）"
        else:
            session_line = "尚未创建会话（修改模式或模型时自动创建）"
            is_custom = False
            eff_provider = config.default_provider
            eff_model = config.default_model
            ctx_line = "0 条消息"

        if pending_delta is not None and pending_delta > 0:
            ctx_line += f" · 待注入 {pending_delta} 条"

        model_tag = "会话指定" if is_custom else "跟随默认"
        lines: list[str] = []
        if notice:
            lines.extend([notice, ""])
        lines.extend(
            [
                f"当前会话：{session_line}",
                f"当前模式：{mode_label}（人设：{persona_label}）",
                f"当前模型：{eff_provider} / {eff_model}（{model_tag}）",
                f"上下文：{ctx_line}",
            ]
        )

        scope = f"{extra_id}:{topic_id}" if extra_id is not None else str(topic_id)
        keyboard = InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        text="切换模式",
                        callback_data=f"{callback_prefix}:mode:{scope}",
                    ),
                    InlineKeyboardButton(
                        text="切换模型",
                        callback_data=f"{callback_prefix}:model:{scope}:0",
                    ),
                ],
                [
                    InlineKeyboardButton(
                        text="清空上下文",
                        callback_data=f"{callback_prefix}:clear:{scope}",
                    ),
                    InlineKeyboardButton(
                        text="压缩上下文",
                        callback_data=f"{callback_prefix}:compact:{scope}",
                    ),
                ],
            ]
        )
        return "\n".join(lines), keyboard

    @staticmethod
    def _format_settings_clear_confirm(
        *,
        session: dict[str, Any] | None,
        topic_id: int,
        callback_prefix: str = "cfg",
        extra_id: int | None = None,
        is_group: bool = False,
    ) -> tuple[str, InlineKeyboardMarkup]:
        scope = f"{extra_id}:{topic_id}" if extra_id is not None else str(topic_id)
        title = f"#{session['id']} · {session['title']}" if session is not None else "当前会话"
        msg_count = session["message_count"] if session is not None else 0
        extra_hint = (
            "清空后仅重置对话历史并推进群聊流游标，不会删除会话本身。"
            if is_group
            else "清空后将保留当前会话并重置历史消息与待命名状态。"
        )
        lines = [
            f"确认清空 {title} 的上下文？",
            f"当前消息数：{msg_count} 条",
            "",
            extra_hint,
        ]
        keyboard = InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        text="确认清空",
                        callback_data=f"{callback_prefix}:clearok:{scope}",
                    ),
                    InlineKeyboardButton(
                        text="返回设置",
                        callback_data=f"{callback_prefix}:home:{scope}",
                    ),
                ]
            ]
        )
        return "\n".join(lines), keyboard

    async def handler_settings(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            topic_id = self._extract_group_topic_id(msg)
            thread_id = topic_id if topic_id > 0 else None
            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            text, markup = self._format_settings_home(
                session=status_data["session"],
                usage=status_data["usage"],
                default_mode=config.group_chat.default_mode,
                topic_id=topic_id,
                callback_prefix="gcfg",
                extra_id=chat.id,
                pending_delta=status_data["pending_delta"],
            )
            await self._send_text(
                chat_id=chat.id,
                text=text,
                thread_id=thread_id,
                reply_to_message_id=msg.message_id,
                reply_markup=markup,
            )
            return

        resolved = await self._resolve_private_allowed_message(update)
        if resolved is None:
            return
        user, msg, topic_id = resolved
        thread_id = topic_id if topic_id > 0 else None
        status_data = await database.get_active_session_status(
            user_id=user.id,
            topic_id=topic_id,
        )
        text, markup = self._format_settings_home(
            session=status_data["session"],
            usage=status_data["usage"],
            default_mode=config.private_chat.default_mode,
            topic_id=topic_id,
        )
        await self._send_text(
            chat_id=msg.chat_id,
            text=text,
            thread_id=thread_id,
            reply_markup=markup,
        )

    async def handler_settings_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        user = update.effective_user
        chat = update.effective_chat
        if user is None or chat is None or chat.type != "private":
            await query.answer("仅私聊会话支持该设置", show_alert=True)
            return
        if not self._is_user_allowed(user.id):
            await query.answer("无权限操作", show_alert=True)
            return

        parts = (query.data or "").split(":")
        action = parts[1] if len(parts) >= 3 and parts[0] == "cfg" else ""
        try:
            if action in {"home", "mode", "clear", "clearok", "compact"} and len(parts) == 3:
                topic_id = int(parts[2])
                page = 0
                mode_arg = ""
                p_idx = -1
                m_idx = -1
            elif action == "setmode" and len(parts) == 4 and parts[2] in {"chat", "agent"}:
                mode_arg = parts[2]
                topic_id = int(parts[3])
                page = 0
                p_idx = -1
                m_idx = -1
            elif action in {"model", "defmodel"} and len(parts) == 4:
                topic_id = int(parts[2])
                page = int(parts[3])
                mode_arg = ""
                p_idx = -1
                m_idx = -1
            elif action == "setmodel" and len(parts) == 6:
                p_idx = int(parts[2])
                m_idx = int(parts[3])
                topic_id = int(parts[4])
                page = int(parts[5])
                mode_arg = ""
            else:
                await query.answer("无效的设置参数", show_alert=True)
                return
        except ValueError:
            await query.answer("无效的设置参数", show_alert=True)
            return

        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username,
        )

        notice: str | None = None
        if action in {"home", "clear", "compact"}:
            if action == "compact":
                async with self._get_session_lock(user.id, topic_id):
                    status_data = await database.get_active_session_status(
                        user_id=user.id,
                        topic_id=topic_id,
                    )
                    if status_data["session"] is None:
                        await query.answer("当前还没有活跃会话消息，无需压缩。", show_alert=True)
                        return
                    await query.answer("正在压缩上下文...")
                    session = await database.get_or_create_active_session(
                        user_id=user.id,
                        topic_id=topic_id,
                    )
                    try:
                        result = await compact_messages(
                            session.messages,
                            provider_name=session.provider_name,
                            model_name=session.model_name,
                            manual=True,
                        )
                    except Exception as exc:
                        notice = f"压缩失败：{exc}"
                    else:
                        if result.compacted:
                            await database.save_session_messages(
                                session_id=session.session_id,
                                messages=result.messages,
                                auto_title_source=None,
                            )
                            notice = (
                                f"已完成上下文压缩：消息 {result.before_count} 条 → "
                                f"{result.after_count} 条（折叠早期 {result.summarized_count} 条）。"
                            )
                        else:
                            notice = result.reason or "当前无需压缩。"
                status_data = await database.get_active_session_status(
                    user_id=user.id,
                    topic_id=topic_id,
                )
                text, markup = self._format_settings_home(
                    session=status_data["session"],
                    usage=status_data["usage"],
                    default_mode=config.private_chat.default_mode,
                    topic_id=topic_id,
                    notice=notice,
                )
            elif action == "clear":
                status_data = await database.get_active_session_status(
                    user_id=user.id,
                    topic_id=topic_id,
                )
                if status_data["session"] is None:
                    await query.answer("当前还没有活跃会话", show_alert=True)
                    return
                await query.answer()
                text, markup = self._format_settings_clear_confirm(
                    session=status_data["session"],
                    topic_id=topic_id,
                )
            else:
                await query.answer()
                status_data = await database.get_active_session_status(
                    user_id=user.id,
                    topic_id=topic_id,
                )
                text, markup = self._format_settings_home(
                    session=status_data["session"],
                    usage=status_data["usage"],
                    default_mode=config.private_chat.default_mode,
                    topic_id=topic_id,
                )
        elif action == "clearok":
            async with self._get_session_lock(user.id, topic_id):
                try:
                    cleared = await database.clear_session(user_id=user.id, topic_id=topic_id)
                except LookupError as exc:
                    await query.answer(str(exc), show_alert=True)
                    cleared = None
            if cleared is not None:
                await query.answer("已清空当前会话上下文")
                notice = f"已清空会话 #{cleared['id']} 的上下文。"
            status_data = await database.get_active_session_status(
                user_id=user.id,
                topic_id=topic_id,
            )
            text, markup = self._format_settings_home(
                session=status_data["session"],
                usage=status_data["usage"],
                default_mode=config.private_chat.default_mode,
                topic_id=topic_id,
                notice=notice,
            )
        elif action == "mode":
            await query.answer()
            status_data = await database.get_active_session_status(
                user_id=user.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            raw_current = (
                session.get("mode")
                if session is not None
                else config.private_chat.default_mode
            )
            current_mode: PersonaMode = "agent" if raw_current == "agent" else "chat"
            text, markup = self._format_mode_panel(
                mode=current_mode,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                callback_prefix="cfg",
                action_prefix="setmode:",
                back_callback=f"cfg:home:{topic_id}",
            )
        elif action == "setmode":
            target_mode: PersonaMode = "agent" if mode_arg == "agent" else "chat"
            async with self._get_session_lock(user.id, topic_id):
                updated = await database.set_active_session_mode(
                    user.id,
                    target_mode,
                    topic_id=topic_id,
                )
            mode_label = "Agent" if target_mode == "agent" else "Chat"
            await query.answer(f"已切换为 {mode_label} 模式")
            text, markup = self._format_mode_panel(
                mode=target_mode,
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
                callback_prefix="cfg",
                action_prefix="setmode:",
                back_callback=f"cfg:home:{topic_id}",
            )
        elif action == "model":
            await query.answer()
            status_data = await database.get_active_session_status(
                user_id=user.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            text, markup = self._format_model_panel(
                current_provider=session.get("provider") if session is not None else None,
                current_model=session.get("model") if session is not None else None,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                page=page,
                callback_prefix="cfg",
                select_action="setmodel",
                default_action="defmodel",
                page_action="model",
                back_callback=f"cfg:home:{topic_id}",
            )
        else:
            if action == "setmodel":
                if not (0 <= p_idx < len(config.providers)):
                    await query.answer("模型列表已更新，请重试", show_alert=True)
                    return
                provider_cfg = config.providers[p_idx]
                if not (0 <= m_idx < len(provider_cfg.models)):
                    await query.answer("模型列表已更新，请重试", show_alert=True)
                    return
                target_provider: str | None = provider_cfg.name
                target_model: str | None = provider_cfg.models[m_idx]
            else:
                target_provider = None
                target_model = None

            async with self._get_session_lock(user.id, topic_id):
                try:
                    updated = await database.set_active_session_model(
                        user.id,
                        target_provider,
                        target_model,
                        topic_id=topic_id,
                    )
                except ValueError as exc:
                    await query.answer(str(exc), show_alert=True)
                    return

            if target_provider and target_model:
                await query.answer(f"已切换为 {target_provider} / {target_model}")
            else:
                await query.answer("已恢复跟随全局默认模型")

            text, markup = self._format_model_panel(
                current_provider=updated.get("provider"),
                current_model=updated.get("model"),
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
                page=page,
                callback_prefix="cfg",
                select_action="setmodel",
                default_action="defmodel",
                page_action="model",
                back_callback=f"cfg:home:{topic_id}",
            )

        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新 /settings 按钮消息失败: %s", exc)

    async def handler_group_settings_callback(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        query = update.callback_query
        if query is None:
            return
        chat = update.effective_chat
        if chat is None or not self._is_group_chat(chat):
            await query.answer("仅群聊会话支持该设置", show_alert=True)
            return
        if not self._is_group_allowed(chat.id):
            await query.answer("当前群聊未授权", show_alert=True)
            return

        parts = (query.data or "").split(":")
        action = parts[1] if len(parts) >= 4 and parts[0] == "gcfg" else ""
        try:
            if action in {"home", "mode", "clear", "clearok", "compact"} and len(parts) == 4:
                target_group_id = int(parts[2])
                topic_id = int(parts[3])
                page = 0
                mode_arg = ""
                p_idx = -1
                m_idx = -1
            elif action == "setmode" and len(parts) == 5 and parts[2] in {"chat", "agent"}:
                mode_arg = parts[2]
                target_group_id = int(parts[3])
                topic_id = int(parts[4])
                page = 0
                p_idx = -1
                m_idx = -1
            elif action in {"model", "defmodel"} and len(parts) == 5:
                target_group_id = int(parts[2])
                topic_id = int(parts[3])
                page = int(parts[4])
                mode_arg = ""
                p_idx = -1
                m_idx = -1
            elif action == "setmodel" and len(parts) == 7:
                p_idx = int(parts[2])
                m_idx = int(parts[3])
                target_group_id = int(parts[4])
                topic_id = int(parts[5])
                page = int(parts[6])
                mode_arg = ""
            else:
                await query.answer("无效的设置参数", show_alert=True)
                return
        except ValueError:
            await query.answer("无效的设置参数", show_alert=True)
            return

        if target_group_id != chat.id:
            await query.answer("群聊标识不匹配", show_alert=True)
            return

        notice: str | None = None
        if action in {"home", "clear", "compact"}:
            if action == "compact":
                async with self._get_session_lock(chat.id, topic_id):
                    status_data = await database.get_group_session_status(
                        group_id=chat.id,
                        topic_id=topic_id,
                    )
                    if status_data["session"] is None:
                        await query.answer("当前群聊暂无对话上下文。", show_alert=True)
                        return
                    await query.answer("正在压缩群聊上下文...")
                    session = await database.get_or_create_group_session(
                        group_id=chat.id,
                        topic_id=topic_id,
                    )
                    try:
                        result = await compact_messages(
                            session.messages,
                            provider_name=session.provider_name,
                            model_name=session.model_name,
                            manual=True,
                        )
                    except Exception as exc:
                        notice = f"压缩失败：{exc}"
                    else:
                        if result.compacted:
                            await database.save_group_session_messages(
                                session_id=session.session_id,
                                messages=result.messages,
                                flow_cursor=session.flow_cursor,
                            )
                            notice = (
                                f"已完成群聊上下文压缩：消息 {result.before_count} 条 → "
                                f"{result.after_count} 条（折叠早期 {result.summarized_count} 条）。"
                            )
                        else:
                            notice = result.reason or "当前无需压缩。"
                status_data = await database.get_group_session_status(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
                text, markup = self._format_settings_home(
                    session=status_data["session"],
                    usage=status_data["usage"],
                    default_mode=config.group_chat.default_mode,
                    topic_id=topic_id,
                    callback_prefix="gcfg",
                    extra_id=chat.id,
                    pending_delta=status_data["pending_delta"],
                    notice=notice,
                )
            elif action == "clear":
                status_data = await database.get_group_session_status(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
                if status_data["session"] is None:
                    await query.answer("当前群聊暂无对话上下文", show_alert=True)
                    return
                await query.answer()
                text, markup = self._format_settings_clear_confirm(
                    session=status_data["session"],
                    topic_id=topic_id,
                    callback_prefix="gcfg",
                    extra_id=chat.id,
                    is_group=True,
                )
            else:
                await query.answer()
                status_data = await database.get_group_session_status(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
                text, markup = self._format_settings_home(
                    session=status_data["session"],
                    usage=status_data["usage"],
                    default_mode=config.group_chat.default_mode,
                    topic_id=topic_id,
                    callback_prefix="gcfg",
                    extra_id=chat.id,
                    pending_delta=status_data["pending_delta"],
                )
        elif action == "clearok":
            async with self._get_session_lock(chat.id, topic_id):
                cleared = await database.clear_group_session_by_topic(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
            if cleared is not None:
                await query.answer("已清空群聊上下文")
                notice = f"已清空群聊会话 #{cleared['id']} 的上下文。"
            else:
                await query.answer("当前群聊暂无对话上下文", show_alert=True)
            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            text, markup = self._format_settings_home(
                session=status_data["session"],
                usage=status_data["usage"],
                default_mode=config.group_chat.default_mode,
                topic_id=topic_id,
                callback_prefix="gcfg",
                extra_id=chat.id,
                pending_delta=status_data["pending_delta"],
                notice=notice,
            )
        elif action == "mode":
            await query.answer()
            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            raw_current = (
                session.get("mode")
                if session is not None
                else config.group_chat.default_mode
            )
            current_mode: PersonaMode = "agent" if raw_current == "agent" else "chat"
            text, markup = self._format_mode_panel(
                mode=current_mode,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                callback_prefix="gcfg",
                extra_id=chat.id,
                action_prefix="setmode:",
                back_callback=f"gcfg:home:{chat.id}:{topic_id}",
            )
        elif action == "setmode":
            target_mode: PersonaMode = "agent" if mode_arg == "agent" else "chat"
            async with self._get_session_lock(chat.id, topic_id):
                updated = await database.set_group_session_mode(
                    chat.id,
                    target_mode,
                    topic_id=topic_id,
                )
            mode_label = "Agent" if target_mode == "agent" else "Chat"
            await query.answer(f"已切换为 {mode_label} 模式")
            text, markup = self._format_mode_panel(
                mode=target_mode,
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
                callback_prefix="gcfg",
                extra_id=chat.id,
                action_prefix="setmode:",
                back_callback=f"gcfg:home:{chat.id}:{topic_id}",
            )
        elif action == "model":
            await query.answer()
            status_data = await database.get_group_session_status(
                group_id=chat.id,
                topic_id=topic_id,
            )
            session = status_data["session"]
            text, markup = self._format_model_panel(
                current_provider=session.get("provider") if session is not None else None,
                current_model=session.get("model") if session is not None else None,
                session_id=session["id"] if session is not None else None,
                session_title=session["title"] if session is not None else None,
                topic_id=topic_id,
                page=page,
                callback_prefix="gcfg",
                extra_id=chat.id,
                select_action="setmodel",
                default_action="defmodel",
                page_action="model",
                back_callback=f"gcfg:home:{chat.id}:{topic_id}",
            )
        else:
            if action == "setmodel":
                if not (0 <= p_idx < len(config.providers)):
                    await query.answer("模型列表已更新，请重试", show_alert=True)
                    return
                provider_cfg = config.providers[p_idx]
                if not (0 <= m_idx < len(provider_cfg.models)):
                    await query.answer("模型列表已更新，请重试", show_alert=True)
                    return
                target_provider = provider_cfg.name
                target_model = provider_cfg.models[m_idx]
            else:
                target_provider = None
                target_model = None

            async with self._get_session_lock(chat.id, topic_id):
                try:
                    updated = await database.set_group_session_model(
                        chat.id,
                        target_provider,
                        target_model,
                        topic_id=topic_id,
                    )
                except ValueError as exc:
                    await query.answer(str(exc), show_alert=True)
                    return

            if target_provider and target_model:
                await query.answer(f"已切换为 {target_provider} / {target_model}")
            else:
                await query.answer("已恢复跟随全局默认模型")

            text, markup = self._format_model_panel(
                current_provider=updated.get("provider"),
                current_model=updated.get("model"),
                session_id=updated["id"],
                session_title=updated["title"],
                topic_id=topic_id,
                page=page,
                callback_prefix="gcfg",
                extra_id=chat.id,
                select_action="setmodel",
                default_action="defmodel",
                page_action="model",
                back_callback=f"gcfg:home:{chat.id}:{topic_id}",
            )

        try:
            await query.edit_message_text(text=text, reply_markup=markup)
        except BadRequest as exc:
            if "Message is not modified" not in str(exc):
                logger.debug("更新群聊 /settings 按钮消息失败: %s", exc)

    async def handler_status(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        if (user := update.effective_user) is None:
            return
        if (chat := update.effective_chat) is None:
            return
        if (msg := update.message) is None:
            return

        await database.update_user(
            user_id=user.id,
            full_name=user.full_name,
            username=user.username,
        )
        if self._is_group_chat(chat):
            await database.upsert_group(
                group_id=chat.id,
                title=chat.title or f"群聊 {chat.id}",
                username=chat.username,
                is_forum=bool(getattr(chat, "is_forum", False)),
            )
            if not self._is_group_allowed(chat.id):
                return
            await self._handle_group_status(chat_id=chat.id, user=user, msg=msg)
            return

        if chat.type != "private":
            return
        if not self._is_user_allowed(user.id):
            return

        topic_id = self._extract_topic_id(msg)
        thread_id = topic_id if topic_id > 0 else None
        status_data = await database.get_active_session_status(
            user_id=user.id,
            topic_id=topic_id,
        )
        session = status_data["session"]
        general_count = status_data["general_session_count"]
        usage = status_data["usage"]

        lines: list[str] = []
        topic_mode_active = self._is_topic_mode_active(topic_id)
        if topic_id > 0:
            mode_label = f"话题 #{topic_id}"
        elif self.is_private_topic_mode:
            mode_label = "主话题"
        else:
            mode_label = "普通私聊"
        is_custom_model = False

        if session is None:
            limits = model_registry.resolve_limits(
                config.default_provider,
                config.default_model,
            )
            start_hint = (
                "发送消息开始对话"
                if topic_mode_active
                else "发送消息或使用 `/new` 开始对话"
            )
            sub_parts = [mode_label, start_hint]
            if not topic_mode_active and general_count > 0:
                sub_parts.append(f"共 {general_count} 个历史会话")

            limit_parts: list[str] = []
            if limits.max_context:
                limit_parts.append(f"上下文 {self._format_tokens(limits.max_context)}")
            if limits.max_output:
                limit_parts.append(f"输出 {self._format_tokens(limits.max_output)}")

            lines.extend(
                [
                    "**暂无活跃会话**",
                    " · ".join(sub_parts),
                    "",
                    "> **默认模型**",
                    f"> `{config.default_provider} / {config.default_model}`",
                ]
            )
            if limit_parts:
                src_label = "手动" if limits.source == "manual" else "自动"
                lines.append(f"> 上限：{' · '.join(limit_parts)}（{src_label}）")
        else:
            is_custom_model = bool(session["provider"] or session["model"])
            model_tag = "会话指定" if is_custom_model else "默认"
            title_status = session.get("title_status")

            session_mode_label = "Agent 模式" if session.get("mode") == "agent" else "Chat 模式"
            sub_parts = [
                mode_label,
                session_mode_label,
                f"{usage['turns']} 轮（{session['message_count']} 条消息）",
            ]
            if not topic_mode_active:
                sub_parts.append(f"共 {general_count} 个会话")
            if title_status == "pending":
                sub_parts.append("待命名")

            limits = model_registry.resolve_limits(
                session["effective_provider"],
                session["effective_model"],
            )

            window_line: str | None = None
            out_suffix = (
                f" · 输出上限 {self._format_tokens(limits.max_output)}"
                if limits.max_output
                else ""
            )
            if usage["last_input_tokens"] is not None:
                last_in = usage["last_input_tokens"]
                if limits.max_context:
                    pct = min(999.9, (last_in / limits.max_context) * 100)
                    bar = self._build_progress_bar(last_in, limits.max_context)
                    window_line = (
                        f"> `{bar}` {pct:.1f}% · "
                        f"{self._format_tokens(last_in)} / {self._format_tokens(limits.max_context)}"
                        f"{out_suffix}"
                    )
                else:
                    window_line = f"> 窗口：{self._format_tokens(last_in)} tok{out_suffix}"
            elif limits.max_context or limits.max_output:
                limit_parts = []
                if limits.max_context:
                    limit_parts.append(f"上下文 {self._format_tokens(limits.max_context)}")
                if limits.max_output:
                    limit_parts.append(f"输出 {self._format_tokens(limits.max_output)}")
                src_label = "手动" if limits.source == "manual" else "自动"
                window_line = f"> 上限：{' · '.join(limit_parts)}（{src_label}）"

            total_parts = [
                f"入 {self._format_tokens(usage['total_input_tokens'])}",
                f"出 {self._format_tokens(usage['total_output_tokens'])}",
            ]
            if usage["total_cache_read_tokens"] > 0:
                total_parts.append(
                    f"缓存 {self._format_tokens(usage['total_cache_read_tokens'])}"
                )

            update_line = f"> 更新：{self._format_compact_datetime(session['updated_at'])}"
            if usage["last_duration"] is not None:
                update_line += f" · 末轮 {usage['last_duration']:.2f}s"

            lines.extend(
                [
                    f"**#{session['id']} · {session['title']}**",
                    " · ".join(sub_parts),
                    "",
                    "> **模型与上下文**",
                    f"> `{session['effective_provider']} / {session['effective_model']}`（{model_tag}）",
                ]
            )
            if window_line:
                lines.append(window_line)
            lines.append(f"> 累计：{' · '.join(total_parts)} tok")
            lines.append(update_line)

        if user.id in self.admin:
            stats = await database.get_stats()
            mode_text = "白名单" if config.permissions.mode == "whitelist" else "黑名单"
            tg_topic_text = "Topic 模式" if self.is_private_topic_mode else "普通模式"
            lines.extend(
                [
                    "",
                    "> **运行状态**",
                    f"> 在线 {self._format_uptime(self._started_at)} · {mode_text}（{len(self.admin)} 管理员） · {tg_topic_text}",
                ]
            )
            if is_custom_model:
                lines.append(
                    f"> 默认：`{config.default_provider} / {config.default_model}`"
                )
            lines.append(
                f"> 统计：{stats['users_count']} 用户 · {stats['sessions_count']} 会话 · {len(config.providers)} 提供商"
            )

        await self._send_final_markdown_v2(
            msg=msg,
            chat_id=msg.chat_id,
            thread_id=thread_id,
            text="\n".join(lines),
            reply_to_message_id=None,
        )

    async def _handle_group_status(
        self,
        *,
        chat_id: int,
        user: User,
        msg: Message,
    ) -> None:
        topic_id = self._extract_group_topic_id(msg)
        thread_id = topic_id if topic_id > 0 else None
        status_data = await database.get_group_session_status(
            group_id=chat_id,
            topic_id=topic_id,
        )
        session = status_data["session"]
        usage = status_data["usage"]
        pending_delta = status_data["pending_delta"]

        scope_label = f"群话题 #{topic_id}" if topic_id > 0 else "主群聊"
        lines: list[str] = []

        if session is None:
            limits = model_registry.resolve_limits(
                config.default_provider,
                config.default_model,
            )
            lines.extend(
                [
                    "**群聊暂无对话上下文**",
                    f"{scope_label} · 待注入消息 {pending_delta} 条",
                    "",
                    "> **默认模型**",
                    f"> `{config.default_provider} / {config.default_model}`",
                ]
            )
            if limits.max_context or limits.max_output:
                limit_parts = []
                if limits.max_context:
                    limit_parts.append(f"上下文 {self._format_tokens(limits.max_context)}")
                if limits.max_output:
                    limit_parts.append(f"输出 {self._format_tokens(limits.max_output)}")
                src_label = "手动" if limits.source == "manual" else "自动"
                lines.append(f"> 上限：{' · '.join(limit_parts)}（{src_label}）")
        else:
            mode_label = "Agent 模式" if session.get("mode") == "agent" else "Chat 模式"
            is_custom_model = bool(session["provider"] or session["model"])
            model_tag = "群聊指定" if is_custom_model else "默认"
            lines.extend(
                [
                    f"**群聊 #{session['id']} · {session['title']}**",
                    f"{scope_label} · {mode_label} · {usage['turns']} 轮 · 待注入 {pending_delta} 条",
                    "",
                    f"> **模型**（{model_tag}）",
                    f"> `{session['effective_provider']} / {session['effective_model']}`",
                ]
            )
            if usage["last_input_tokens"] is not None:
                lines.append(f"> 最近输入：{self._format_tokens(usage['last_input_tokens'])} tok")
            lines.append(
                f"> 累计：输入 {self._format_tokens(usage['total_input_tokens'])} / 输出 {self._format_tokens(usage['total_output_tokens'])} tok"
            )

        await self._send_final_markdown_v2(
            msg=msg,
            chat_id=chat_id,
            thread_id=thread_id,
            text="\n".join(lines),
            reply_to_message_id=msg.message_id,
        )

    @staticmethod
    def _make_draft_id(msg: Message) -> int:
        draft_id = (
            (int(time.time() * 1000) & 0x7FFFFFFF) ^ (msg.message_id & 0x7FFFFFFF)
        )
        return draft_id or 1

    @staticmethod
    def _split_plain_chunks(text: str, max_utf16_len: int = MAX_MESSAGE_UTF16_LEN) -> list[str]:
        if not text:
            return []
        chunks: list[str] = []
        current: list[str] = []
        current_len = 0
        for ch in text:
            ch_len = 2 if ord(ch) > 0xFFFF else 1
            if current and current_len + ch_len > max_utf16_len:
                chunks.append("".join(current))
                current = [ch]
                current_len = ch_len
            else:
                current.append(ch)
                current_len += ch_len
        if current:
            chunks.append("".join(current))
        return chunks

    @classmethod
    def _render_markdown_v2_pairs(
        cls,
        text: str,
        max_utf16_len: int = MAX_MESSAGE_UTF16_LEN,
    ) -> list[tuple[str, str]]:
        """返回 [(markdown_v2_chunk, plain_fallback_chunk), ...]，每段不超过 max_utf16_len。"""
        if not text:
            return []

        plain_text, entities = telegramify_markdown.convert(text)
        if not plain_text:
            return [(plain_chunk, plain_chunk) for plain_chunk in cls._split_plain_chunks(text, max_utf16_len)]

        pending = telegramify_markdown.split_entities(
            plain_text, list(entities), max_utf16_len
        )
        pairs: list[tuple[str, str]] = []
        while pending:
            chunk_plain, chunk_entities = pending.pop(0)
            rendered = telegramify_markdown.entities_to_markdownv2(
                chunk_plain, chunk_entities
            )
            if telegramify_markdown.utf16_len(rendered) <= max_utf16_len:
                pairs.append((rendered, chunk_plain))
                continue

            plain_u16 = telegramify_markdown.utf16_len(chunk_plain)
            if plain_u16 <= 1:
                raise ValueError("单字符片段渲染后仍超出 Telegram 长度限制")

            sub_limit = max(1, plain_u16 // 2)
            sub_chunks = telegramify_markdown.split_entities(
                chunk_plain, chunk_entities, sub_limit
            )
            if len(sub_chunks) == 1:
                sub_limit = max(1, plain_u16 - 1)
                sub_chunks = telegramify_markdown.split_entities(
                    chunk_plain, chunk_entities, sub_limit
                )
            if len(sub_chunks) == 1:
                raise ValueError("无法将 MarkdownV2 分片压缩到 Telegram 长度限制内")

            pending = sub_chunks + pending

        return pairs

    async def _send_draft_safe(
        self,
        *,
        chat_id: int,
        draft_id: int,
        thread_id: int | None,
        text: str | None = None,
    ) -> None:
        if text is None:
            try:
                await self.app.bot.send_message_draft(
                    chat_id=chat_id,
                    draft_id=draft_id,
                    message_thread_id=thread_id,
                )
            except TelegramError as exc:
                logger.debug("发送初始空草稿失败: %s", exc)
            return

        if not text.strip():
            return

        rendered_md: str | None = None
        fallback_plain: str | None = None
        try:
            pairs = self._render_markdown_v2_pairs(text)
            if pairs:
                rendered_md, fallback_plain = pairs[-1]
        except Exception as exc:
            logger.debug("草稿 MarkdownV2 转换失败，降级纯文本: %s", exc)

        if rendered_md is not None:
            try:
                await self.app.bot.send_message_draft(
                    chat_id=chat_id,
                    draft_id=draft_id,
                    text=rendered_md,
                    message_thread_id=thread_id,
                    parse_mode=ParseMode.MARKDOWN_V2,
                )
                return
            except BadRequest as exc:
                logger.debug("草稿 MarkdownV2 解析失败，降级纯文本: %s", exc)
            except TelegramError as exc:
                logger.debug("发送 MarkdownV2 草稿失败: %s", exc)
                return

        plain_text = fallback_plain or self._split_plain_chunks(text)[-1]
        try:
            await self.app.bot.send_message_draft(
                chat_id=chat_id,
                draft_id=draft_id,
                text=plain_text,
                message_thread_id=thread_id,
            )
        except TelegramError as exc:
            logger.debug("发送降级纯文本草稿失败: %s", exc)

    def _create_tool_status_callback(
        self,
        *,
        chat_id: int,
        thread_id: int | None,
        reply_to_message_id: int | None = None,
    ) -> ToolStatusCallback:
        lock = asyncio.Lock()
        entries: list[list[str]] = []
        status_msg: Message | None = None
        last_text = ""

        async def _callback(
            call_id: str,
            tool_name: str,
            status: ToolStatus,
        ) -> None:
            nonlocal status_msg, last_text
            async with lock:
                for entry in entries:
                    if entry[0] == call_id:
                        entry[2] = status
                        break
                else:
                    entries.append([call_id, tool_name, status])

                text = "\n".join(
                    f"{TOOL_STATUS_EMOJI.get(st, '\u23f3')} {name}"
                    for _, name, st in entries
                )
                if not text or text == last_text:
                    return

                if status_msg is None:
                    try:
                        status_msg = await self.app.bot.send_message(
                            chat_id=chat_id,
                            text=text,
                            message_thread_id=thread_id,
                            reply_to_message_id=reply_to_message_id,
                        )
                        last_text = text
                    except TelegramError as exc:
                        logger.debug("发送工具状态提示失败: %s", exc)
                    return

                try:
                    await status_msg.edit_text(text=text)
                    last_text = text
                except TelegramError as exc:
                    logger.debug("更新工具状态提示失败: %s", exc)

        return _callback

    def _create_photo_send_callback(
        self,
        *,
        chat_id: int,
        thread_id: int | None,
        reply_to_message_id: int | None = None,
    ) -> PhotoSendCallback:
        async def _send_photo(
            image_bytes: bytes,
            filename: str,
            caption: str | None = None,
        ) -> None:
            buf = io.BytesIO(image_bytes)
            buf.name = filename or "image.png"
            await self.app.bot.send_photo(
                chat_id=chat_id,
                photo=buf,
                caption=caption,
                message_thread_id=thread_id,
                reply_to_message_id=reply_to_message_id,
            )

        return _send_photo

    async def _send_final_markdown_v2(
        self,
        *,
        msg: Message,
        chat_id: int,
        thread_id: int | None,
        text: str,
        reply_to_message_id: int | None = None,
    ) -> None:
        if not text:
            return

        try:
            pairs = self._render_markdown_v2_pairs(text)
        except Exception as exc:
            logger.warning("正文 MarkdownV2 转换失败，降级纯文本发送: %s", exc)
            pairs = []

        if not pairs:
            for idx, plain_chunk in enumerate(self._split_plain_chunks(text)):
                await self.app.bot.send_message(
                    chat_id=chat_id,
                    text=plain_chunk,
                    message_thread_id=thread_id,
                    reply_to_message_id=(reply_to_message_id if idx == 0 else None),
                )
            return

        for idx, (md_chunk, plain_chunk) in enumerate(pairs):
            reply_id = reply_to_message_id if idx == 0 else None
            try:
                await self.app.bot.send_message(
                    chat_id=chat_id,
                    text=md_chunk,
                    parse_mode=ParseMode.MARKDOWN_V2,
                    message_thread_id=thread_id,
                    reply_to_message_id=reply_id,
                )
            except BadRequest as exc:
                logger.warning("正文第 %d 段 MarkdownV2 发送被拒，降级纯文本: %s", idx + 1, exc)
                await self.app.bot.send_message(
                    chat_id=chat_id,
                    text=plain_chunk,
                    message_thread_id=thread_id,
                    reply_to_message_id=reply_id,
                )

    @asynccontextmanager
    async def _typing_indicator(
        self,
        *,
        chat_id: int,
        thread_id: int | None,
    ):
        async def _keep_typing() -> None:
            while True:
                try:
                    await self.app.bot.send_chat_action(
                        chat_id=chat_id,
                        action=ChatAction.TYPING,
                        message_thread_id=thread_id,
                    )
                except TelegramError as exc:
                    logger.debug("发送输入状态失败: %s", exc)
                await asyncio.sleep(TYPING_ACTION_INTERVAL_SECONDS)

        task = asyncio.create_task(_keep_typing())
        await asyncio.sleep(0)
        try:
            yield
        finally:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def _download_file_bytes(
        self,
        file_id: str,
        declared_size: int | None,
        label: str,
    ) -> bytes:
        if declared_size is not None and declared_size > MAX_ATTACHMENT_BYTES:
            raise ValueError(f"{label} 超过 10 MB 大小限制，已跳过")
        tg_file = await self.app.bot.get_file(file_id)
        if tg_file.file_size is not None and tg_file.file_size > MAX_ATTACHMENT_BYTES:
            raise ValueError(f"{label} 超过 10 MB 大小限制，已跳过")
        raw = bytes(await tg_file.download_as_bytearray())
        if len(raw) > MAX_ATTACHMENT_BYTES:
            raise ValueError(f"{label} 超过 10 MB 大小限制，已跳过")
        return raw

    @staticmethod
    def _classify_document(file_name: str, mime_type: str | None) -> tuple[str, str]:
        ext = Path(file_name).suffix.lower()
        mime = (mime_type or "").split(";")[0].strip().lower()
        if mime.startswith("image/") or ext in SUPPORTED_IMAGE_EXTS:
            if mime.startswith("image/"):
                return "image", mime
            guessed, _ = mimetypes.guess_type(file_name)
            if guessed and guessed.startswith("image/"):
                return "image", guessed
            return "image", "image/jpeg"
        if mime == "application/pdf" or ext == ".pdf":
            return "pdf", "application/pdf"
        if mime.startswith("text/") or mime in SUPPORTED_TEXT_MIMES or ext in SUPPORTED_TEXT_EXTS:
            return "text", mime or "text/plain"
        return "unsupported", mime

    @staticmethod
    def _format_xml_attr(value: str) -> str:
        return xml_escape(value, {'"': "&quot;"})

    @staticmethod
    def _collect_existing_attachment_ids(messages: list[ModelMessage]) -> set[str]:
        seen: set[str] = set()
        for msg_item in messages:
            if not isinstance(msg_item, ModelRequest):
                continue
            for part in msg_item.parts:
                if not isinstance(part, UserPromptPart):
                    continue
                content = part.content
                if isinstance(content, str):
                    seen.update(_ATTACHMENT_TAG_RE.findall(content))
                    continue
                for elem in content:
                    if isinstance(elem, str):
                        seen.update(_ATTACHMENT_TAG_RE.findall(elem))
                    elif isinstance(elem, BinaryContent) and elem.identifier:
                        seen.add(elem.identifier)
        return seen

    async def _extract_media_from_source(
        self,
        *,
        photo_sizes: Any,
        document: Any,
        seen_ids: set[str],
        as_quote: bool,
    ) -> tuple[list[str], list[UserContent], list[str], list[str]]:
        """从单条消息或外部引用提取附件声明 XML 与按需下载的二进制内容。"""
        xml_tags: list[str] = []
        extra_parts: list[UserContent] = []
        summary_labels: list[str] = []
        warnings: list[str] = []

        if photo_sizes:
            photo = photo_sizes[-1]
            att_id = photo.file_unique_id
            if att_id in seen_ids:
                xml_tags.append(
                    f'<attachment_ref id="{self._format_xml_attr(att_id)}" type="image" />'
                )
                summary_labels.append("图片")
            else:
                try:
                    raw = await self._download_file_bytes(
                        photo.file_id,
                        photo.file_size,
                        "图片",
                    )
                except ValueError as exc:
                    warnings.append(str(exc))
                else:
                    seen_ids.add(att_id)
                    xml_tags.append(
                        f'<attachment id="{self._format_xml_attr(att_id)}" type="image" />'
                    )
                    extra_parts.append(
                        BinaryContent(
                            data=raw,
                            media_type="image/jpeg",
                            identifier=att_id,
                        )
                    )
                    summary_labels.append("图片")

        if document is not None:
            file_name = (document.file_name or "file").strip() or "file"
            att_id = document.file_unique_id
            kind, resolved_mime = self._classify_document(file_name, document.mime_type)
            if kind == "unsupported":
                if not as_quote:
                    warnings.append(f"暂不支持的文件类型：{file_name}")
            elif att_id in seen_ids:
                xml_tags.append(
                    f'<attachment_ref id="{self._format_xml_attr(att_id)}" '
                    f'type="{kind}" name="{self._format_xml_attr(file_name)}" />'
                )
                summary_labels.append(
                    f"{'图片' if kind == 'image' else ('PDF' if kind == 'pdf' else '文件')}:{file_name}"
                )
            else:
                try:
                    raw = await self._download_file_bytes(
                        document.file_id,
                        document.file_size,
                        f"文件 {file_name}",
                    )
                except ValueError as exc:
                    warnings.append(str(exc))
                else:
                    seen_ids.add(att_id)
                    if kind in {"image", "pdf"}:
                        xml_tags.append(
                            f'<attachment id="{self._format_xml_attr(att_id)}" '
                            f'type="{kind}" name="{self._format_xml_attr(file_name)}" />'
                        )
                        extra_parts.append(
                            BinaryContent(
                                data=raw,
                                media_type=resolved_mime,
                                identifier=att_id,
                            )
                        )
                        summary_labels.append(
                            f"{'图片' if kind == 'image' else 'PDF'}:{file_name}"
                        )
                    else:
                        decoded = raw.decode("utf-8", errors="replace")
                        xml_tags.append(
                            f'<attachment id="{self._format_xml_attr(att_id)}" '
                            f'type="text" name="{self._format_xml_attr(file_name)}">\n'
                            f"{xml_escape(decoded)}\n</attachment>"
                        )
                        summary_labels.append(f"文件:{file_name}")

        return xml_tags, extra_parts, summary_labels, warnings

    async def _extract_reply_context(
        self,
        primary_msg: Message,
        seen_ids: set[str],
    ) -> tuple[str | None, list[UserContent], list[str]]:
        reply_msg = primary_msg.reply_to_message
        if reply_msg is not None:
            if getattr(reply_msg, "forum_topic_created", None) is not None:
                reply_msg = None
            elif (
                primary_msg.message_thread_id is not None
                and reply_msg.message_id == primary_msg.message_thread_id
            ):
                reply_msg = None

        quote_obj = getattr(primary_msg, "quote", None)
        quote_text = (quote_obj.text or "").strip() if quote_obj is not None else ""
        ext_reply = getattr(primary_msg, "external_reply", None)

        if reply_msg is None and ext_reply is None and not quote_text:
            return None, [], []

        if ext_reply is not None and reply_msg is None:
            source = "external_chat"
            sender = "external"
        else:
            source = "current_chat"
            reply_user = reply_msg.from_user if reply_msg is not None else None
            sender = (
                "assistant"
                if reply_user is not None and reply_user.is_bot
                else "user"
            )

        mode = "partial" if quote_text else "full"
        if quote_text:
            body_text = quote_text
        elif reply_msg is not None:
            body_text = (reply_msg.text or reply_msg.caption or "").strip()
        else:
            body_text = ""

        if len(body_text) > MAX_QUOTED_TEXT_CHARS:
            body_text = body_text[:MAX_QUOTED_TEXT_CHARS].rstrip() + "..."

        media_source = ext_reply if (ext_reply is not None and reply_msg is None) else reply_msg
        xml_tags: list[str] = []
        quoted_parts: list[UserContent] = []
        quote_warnings: list[str] = []
        if media_source is not None:
            xml_tags, quoted_parts, _, quote_warnings = (
                await self._extract_media_from_source(
                    photo_sizes=getattr(media_source, "photo", None),
                    document=getattr(media_source, "document", None),
                    seen_ids=seen_ids,
                    as_quote=True,
                )
            )

        inner_lines: list[str] = []
        if body_text:
            inner_lines.append(xml_escape(body_text))
        inner_lines.extend(xml_tags)
        if not inner_lines:
            return None, [], quote_warnings

        inner_body = "\n".join(inner_lines)
        xml_block = (
            f'<quoted_message source="{source}" sender="{sender}" mode="{mode}">\n'
            f"{inner_body}\n"
            "</quoted_message>"
        )
        return xml_block, quoted_parts, quote_warnings

    async def _extract_multimodal_payload(
        self,
        messages: list[Message],
        seen_ids: set[str],
    ) -> tuple[str | None, list[str], list[UserContent], str, list[str]]:
        """提取当前消息的文本、附件 XML 声明与 BinaryContent，返回 (combined_text, attachment_xmls, binary_parts, title_source, warnings)。"""
        texts: list[str] = []
        attachment_xmls: list[str] = []
        binary_parts: list[UserContent] = []
        summary_labels: list[str] = []
        warnings: list[str] = []

        for item in messages:
            piece = (item.text or item.caption or "").strip()
            if piece:
                texts.append(piece)

            xml_tags, extra_parts, labels, item_warnings = (
                await self._extract_media_from_source(
                    photo_sizes=item.photo,
                    document=item.document,
                    seen_ids=seen_ids,
                    as_quote=False,
                )
            )
            attachment_xmls.extend(xml_tags)
            binary_parts.extend(extra_parts)
            summary_labels.extend(labels)
            warnings.extend(item_warnings)

        combined_text = "\n".join(texts).strip()
        if combined_text:
            title_source = combined_text
        elif summary_labels:
            brief = ", ".join(summary_labels[:3])
            suffix = f" 等 {len(summary_labels)} 项" if len(summary_labels) > 3 else ""
            title_source = f"[附件: {brief}{suffix}]"
        else:
            title_source = ""

        return (combined_text or None), attachment_xmls, binary_parts, title_source, warnings

    async def handler_echo(
        self,
        update: Update,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        chat = update.effective_chat
        user = update.effective_user
        msg = update.message
        if chat is None or user is None or msg is None:
            return

        if self._is_group_chat(chat):
            await self._handle_group_echo(update=update, chat=chat, user=user, msg=msg)
            return

        extracted = self._extract_private_allowed_message(update)
        if extracted is None:
            await database.update_user(
                user_id=user.id,
                full_name=user.full_name,
                username=user.username,
            )
            return

        user, msg, topic_id = extracted
        group_id = getattr(msg, "media_group_id", None)
        if group_id:
            group_key = (msg.chat_id, str(group_id))
            self._media_groups.setdefault(group_key, []).append(
                (update, user, msg, topic_id)
            )
            old_task = self._media_group_tasks.get(group_key)
            if old_task is not None and not old_task.done():
                old_task.cancel()
            task = asyncio.create_task(self._flush_media_group(group_key))
            self._media_group_tasks[group_key] = task
            return

        await self._process_private_messages(
            user=user,
            messages=[msg],
            topic_id=topic_id,
        )

    @staticmethod
    def _build_group_flow_summary(msg: Message) -> str:
        text = (msg.text or msg.caption or "").strip()
        tags: list[str] = []
        if getattr(msg, "photo", None):
            tags.append("[图片]")
        if (doc := getattr(msg, "document", None)) is not None:
            doc_name = getattr(doc, "file_name", None) or "文件"
            tags.append(f"[文件: {doc_name}]")
        if text and tags:
            return f"{' '.join(tags)}\n{text}"
        return text or " ".join(tags)

    async def _handle_group_echo(
        self,
        *,
        update: Update,
        chat: Any,
        user: User,
        msg: Message,
    ) -> None:
        try:
            if user.id == self.app.bot.id:
                return
        except RuntimeError:
            pass

        await database.upsert_group(
            group_id=chat.id,
            title=chat.title or f"群聊 {chat.id}",
            username=chat.username,
            is_forum=bool(getattr(chat, "is_forum", False)),
        )
        if not self._is_group_allowed(chat.id):
            return

        topic_id = self._extract_group_topic_id(msg)
        flow_content = self._build_group_flow_summary(msg)
        if not flow_content:
            return

        flow_row = await database.append_group_flow_message(
            group_id=chat.id,
            topic_id=topic_id,
            message_id=msg.message_id,
            sender_id=user.id,
            content=flow_content,
        )

        if not self._should_trigger_group_reply(msg):
            return

        await self._process_group_message(
            chat=chat,
            user=user,
            msg=msg,
            topic_id=topic_id,
            flow_id=flow_row.id,
        )

    async def _process_group_message(
        self,
        *,
        chat: Any,
        user: User,
        msg: Message,
        topic_id: int,
        flow_id: int,
    ) -> None:
        thread_id = topic_id if topic_id > 0 else None

        async def _execute_turn() -> None:
            async with self._typing_indicator(
                chat_id=chat.id,
                thread_id=thread_id,
            ):
                session = await database.get_or_create_group_session(
                    group_id=chat.id,
                    topic_id=topic_id,
                )
                active_messages = list(session.messages)
                need_compact, last_in, max_ctx = should_auto_compact(
                    active_messages,
                    session.provider_name,
                    session.model_name,
                )
                if need_compact:
                    try:
                        compact_res = await compact_messages(
                            active_messages,
                            provider_name=session.provider_name,
                            model_name=session.model_name,
                            manual=False,
                        )
                        if compact_res.compacted:
                            active_messages = compact_res.messages
                            await database.save_group_session_messages(
                                session_id=session.session_id,
                                messages=active_messages,
                                flow_cursor=session.flow_cursor,
                            )
                            logger.info(
                                "群聊 #%s 自动压缩上下文：%s -> %s 条（最近输入 %s / 上限 %s）",
                                session.session_id,
                                compact_res.before_count,
                                compact_res.after_count,
                                last_in,
                                max_ctx,
                            )
                    except Exception as exc:
                        logger.warning("群聊自动上下文压缩失败，继续使用原始上下文: %s", exc)

                session_persona_mode: PersonaMode = (
                    "agent" if session.mode == "agent" else "chat"
                )
                include_time = True

                delta_rows = await database.list_group_flow_delta(
                    group_id=chat.id,
                    topic_id=topic_id,
                    after_id=session.flow_cursor,
                    before_id=flow_id,
                    limit=config.group_chat.max_delta_messages,
                )

                message_context: list[ModelMessage] = list(active_messages)
                if delta_rows:
                    delta_xml = self._format_group_delta_xml(
                        delta_rows,
                        include_time=include_time,
                    )
                    message_context.append(
                        ModelRequest(parts=[UserPromptPart(content=delta_xml)])
                    )

                seen_ids = self._collect_existing_attachment_ids(active_messages)
                quote_xml, quote_parts, quote_warnings = await self._extract_reply_context(
                    msg,
                    seen_ids,
                )
                combined_text, attachment_xmls, binary_parts, _, msg_warnings = (
                    await self._extract_multimodal_payload([msg], seen_ids)
                )
                warnings = [*quote_warnings, *msg_warnings]

                text_blocks: list[str] = []
                if quote_xml:
                    text_blocks.append(quote_xml)
                if combined_text:
                    text_blocks.append(combined_text)
                elif attachment_xmls or binary_parts:
                    text_blocks.append("请查看并分析这些附件内容。")
                if attachment_xmls:
                    text_blocks.append("\n".join(attachment_xmls))

                all_binary_parts = [*quote_parts, *binary_parts]
                if not text_blocks and not all_binary_parts:
                    if warnings:
                        await self._send_text(
                            chat_id=chat.id,
                            text="\n".join(warnings),
                            thread_id=thread_id,
                            reply_to_message_id=msg.message_id,
                        )
                    return

                joined_text = "\n\n".join(text_blocks)
                time_str = self._format_message_time(msg) if include_time else None
                wrapped_text = self._wrap_message_xml(
                    joined_text,
                    sender_id=user.id,
                    time_str=time_str,
                )
                prompt_payload: str | list[UserContent] = (
                    [wrapped_text, *all_binary_parts]
                    if all_binary_parts
                    else wrapped_text
                )

                tool_deps = ToolRunDeps(
                    user_id=chat.id,
                    session_id=session.session_id,
                    on_tool_status=self._create_tool_status_callback(
                        chat_id=chat.id,
                        thread_id=thread_id,
                        reply_to_message_id=msg.message_id,
                    ),
                    on_send_photo=self._create_photo_send_callback(
                        chat_id=chat.id,
                        thread_id=thread_id,
                        reply_to_message_id=msg.message_id,
                    ),
                )
                run_result = await llmagent.run(
                    prompt=prompt_payload,
                    message_context=message_context or None,
                    provider_name=session.provider_name,
                    model_name=session.model_name,
                    persona_mode=session_persona_mode,
                    tool_deps=tool_deps,
                )
                final_text = str(run_result.output)
                all_messages = run_result.all_messages()

            if warnings:
                await self._send_text(
                    chat_id=chat.id,
                    text="\n".join(warnings),
                    thread_id=thread_id,
                    reply_to_message_id=msg.message_id,
                )

            await self._send_final_markdown_v2(
                msg=msg,
                chat_id=chat.id,
                thread_id=thread_id,
                text=final_text,
                reply_to_message_id=msg.message_id,
            )
            await database.save_group_session_messages(
                session_id=session.session_id,
                messages=all_messages,
                flow_cursor=flow_id,
            )

        async with self._get_session_lock(chat.id, topic_id):
            await self._run_cancellable_session_task(
                (chat.id, topic_id),
                _execute_turn(),
            )

    async def _flush_media_group(self, group_key: tuple[int, str]) -> None:
        try:
            await asyncio.sleep(MEDIA_GROUP_DEBOUNCE_SECONDS)
        except asyncio.CancelledError:
            return

        entries = self._media_groups.pop(group_key, [])
        self._media_group_tasks.pop(group_key, None)
        if not entries:
            return

        entries.sort(key=lambda item: item[2].message_id)
        primary_update, user, _, topic_id = entries[0]
        messages = [item[2] for item in entries]
        try:
            await self._process_private_messages(
                user=user,
                messages=messages,
                topic_id=topic_id,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self.handler_error(primary_update, SimpleNamespace(error=exc))

    async def _process_private_messages(
        self,
        *,
        user: User,
        messages: list[Message],
        topic_id: int,
    ) -> None:
        primary_msg = messages[0]
        thread_id = topic_id if topic_id > 0 else None
        draft_id = self._make_draft_id(primary_msg)

        async def _execute_turn() -> None:
            async with self._typing_indicator(
                chat_id=primary_msg.chat_id,
                thread_id=thread_id,
            ):
                await database.update_user(
                    user_id=user.id,
                    full_name=user.full_name,
                    username=user.username,
                )
                session = await database.get_or_create_active_session(
                    user_id=user.id,
                    topic_id=topic_id,
                )
                active_messages = list(session.messages)
                need_compact, last_in, max_ctx = should_auto_compact(
                    active_messages,
                    session.provider_name,
                    session.model_name,
                )
                if need_compact:
                    try:
                        compact_res = await compact_messages(
                            active_messages,
                            provider_name=session.provider_name,
                            model_name=session.model_name,
                            manual=False,
                        )
                        if compact_res.compacted:
                            active_messages = compact_res.messages
                            await database.save_session_messages(
                                session_id=session.session_id,
                                messages=active_messages,
                                auto_title_source=None,
                            )
                            logger.info(
                                "私聊会话 #%s 自动压缩上下文：%s -> %s 条（最近输入 %s / 上限 %s）",
                                session.session_id,
                                compact_res.before_count,
                                compact_res.after_count,
                                last_in,
                                max_ctx,
                            )
                    except Exception as exc:
                        logger.warning("私聊自动上下文压缩失败，继续使用原始上下文: %s", exc)

                seen_ids = self._collect_existing_attachment_ids(active_messages)
                quote_xml, quote_parts, quote_warnings = await self._extract_reply_context(
                    primary_msg,
                    seen_ids,
                )
                combined_text, attachment_xmls, binary_parts, title_source, msg_warnings = (
                    await self._extract_multimodal_payload(messages, seen_ids)
                )
                warnings = [*quote_warnings, *msg_warnings]

                text_blocks: list[str] = []
                if quote_xml:
                    text_blocks.append(quote_xml)
                if combined_text:
                    text_blocks.append(combined_text)
                elif attachment_xmls or binary_parts:
                    text_blocks.append("请查看并分析这些附件内容。")
                if attachment_xmls:
                    text_blocks.append("\n".join(attachment_xmls))

                all_binary_parts = [*quote_parts, *binary_parts]
                if not text_blocks and not all_binary_parts:
                    if warnings:
                        await self.app.bot.send_message(
                            chat_id=primary_msg.chat_id,
                            text="\n".join(warnings),
                            message_thread_id=thread_id,
                        )
                    return

                joined_text = "\n\n".join(text_blocks)
                session_persona_mode: PersonaMode = (
                    "agent" if session.mode == "agent" else "chat"
                )
                formatted_text = self._wrap_message_xml(
                    joined_text,
                    time_str=self._format_message_time(primary_msg),
                )
                prompt_payload: str | list[UserContent] = (
                    [formatted_text, *all_binary_parts]
                    if all_binary_parts
                    else formatted_text
                )

                tool_deps = ToolRunDeps(
                    user_id=user.id,
                    session_id=session.session_id,
                    on_tool_status=self._create_tool_status_callback(
                        chat_id=primary_msg.chat_id,
                        thread_id=thread_id,
                        reply_to_message_id=None,
                    ),
                    on_send_photo=self._create_photo_send_callback(
                        chat_id=primary_msg.chat_id,
                        thread_id=thread_id,
                        reply_to_message_id=None,
                    ),
                )
                if config.private_chat.stream_draft:
                    await self._send_draft_safe(
                        chat_id=primary_msg.chat_id,
                        draft_id=draft_id,
                        thread_id=thread_id,
                        text=None,
                    )

                    last_draft_text = ""
                    async with llmagent.run_stream(
                        prompt=prompt_payload,
                        message_context=active_messages or None,
                        provider_name=session.provider_name,
                        model_name=session.model_name,
                        persona_mode=session_persona_mode,
                        tool_deps=tool_deps,
                    ) as result:
                        async for partial_text in result.stream_text(
                            delta=False,
                            debounce_by=DRAFT_DEBOUNCE_SECONDS,
                        ):
                            if partial_text and partial_text != last_draft_text:
                                last_draft_text = partial_text
                                await self._send_draft_safe(
                                    chat_id=primary_msg.chat_id,
                                    draft_id=draft_id,
                                    thread_id=thread_id,
                                    text=partial_text,
                                )

                        final_text = await result.get_output()
                        all_messages = result.all_messages()
                else:
                    run_result = await llmagent.run(
                        prompt=prompt_payload,
                        message_context=active_messages or None,
                        provider_name=session.provider_name,
                        model_name=session.model_name,
                        persona_mode=session_persona_mode,
                        tool_deps=tool_deps,
                    )
                    final_text = str(run_result.output)
                    all_messages = run_result.all_messages()

            if warnings:
                await self.app.bot.send_message(
                    chat_id=primary_msg.chat_id,
                    text="\n".join(warnings),
                    message_thread_id=thread_id,
                )

            await self._send_final_markdown_v2(
                msg=primary_msg,
                chat_id=primary_msg.chat_id,
                thread_id=thread_id,
                text=final_text,
                reply_to_message_id=None,
            )
            should_auto_title = (
                config.private_chat.auto_title
                and session.title_status == "pending"
                and bool(title_source.strip())
            )
            await database.save_session_messages(
                session_id=session.session_id,
                messages=all_messages,
                auto_title_source=None if should_auto_title or not config.private_chat.auto_title else title_source,
            )
            if should_auto_title:
                self._spawn_background_task(
                    self._auto_name_session(
                        user_id=user.id,
                        session_id=session.session_id,
                        user_message=title_source,
                        assistant_reply=final_text,
                        provider_name=session.provider_name,
                        model_name=session.model_name,
                    )
                )

        async with self._get_session_lock(user.id, topic_id):
            await self._run_cancellable_session_task(
                (user.id, topic_id),
                _execute_turn(),
            )

    def _spawn_background_task(self, coro: Any) -> asyncio.Task[Any]:
        task = asyncio.create_task(coro)
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)
        return task

    async def _auto_name_session(
        self,
        *,
        user_id: int,
        session_id: int,
        user_message: str,
        assistant_reply: str,
        provider_name: str,
        model_name: str,
    ) -> None:
        generated: str | None = None
        try:
            generated = await llmagent.generate_session_title(
                user_message=user_message,
                assistant_reply=assistant_reply,
                provider_name=provider_name,
                model_name=model_name,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("LLM 生成会话标题失败，使用降级截断标题: %s", exc)

        title = generated or build_fallback_title(user_message)
        if not title:
            return

        try:
            await database.apply_auto_title_if_pending(
                user_id=user_id,
                session_id=session_id,
                new_title=title,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("写入自动会话标题失败: %s", exc)

    async def handler_error(
        self,
        update: object,
        context: ContextTypes.DEFAULT_TYPE,
    ) -> None:
        err = context.error
        logger.error("处理 Telegram 更新时发生异常: %s", err, exc_info=err)

        if not isinstance(update, Update) or update.effective_chat is None:
            return

        chat = update.effective_chat
        msg = update.effective_message
        topic_id = self._extract_topic_id(msg) if msg is not None else 0
        thread_id = topic_id if topic_id > 0 else None
        reply_id = (
            msg.message_id
            if (msg is not None and self._is_group_chat(chat))
            else None
        )

        user = update.effective_user
        if user is not None and user.id in self.admin and err is not None:
            err_type = type(err).__name__
            detail = " ".join(str(err).split()).strip()[:160]
            err_text = (
                f"处理请求时发生错误（{err_type}）：{detail}"
                if detail
                else f"处理请求时发生错误（{err_type}）"
            )
        else:
            err_text = "处理请求时发生错误，请稍后重试。"

        try:
            await self.app.bot.send_message(
                chat_id=chat.id,
                text=err_text,
                message_thread_id=thread_id,
                reply_to_message_id=reply_id,
            )
        except TelegramError as send_exc:
            logger.warning("发送全局异常提示失败: %s", send_exc)

tgbot = TGBot()