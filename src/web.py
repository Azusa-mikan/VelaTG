import asyncio
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError, field_validator

from src.agents import llmagent
from src.bot import tgbot
from src.config import (
    CompactionConfig,
    Config,
    FileToolsConfig,
    GroupChatConfig,
    ImageGenToolConfig,
    ModelLimitConfig,
    PersonaMode,
    PrivateChatConfig,
    SSHToolConfig,
    TerminalToolConfig,
    config,
    save_config,
)
from src.constants import PROJECT_DIR, TG_BASE_FILE_URL, TG_BASE_URL
from src.interface import http_client
from src.log import logger, memory_log_handler
from src.model_registry import model_registry
from src.sql import database
from src.tools import TOOL_CATALOG, execute_terminal_command, resolve_workspace_root

WEB_DIST_DIR = PROJECT_DIR / "web" / "dist"

_events: deque[dict[str, str]] = deque(maxlen=50)
_telegram_config_pending_restart: bool = False


def _mask_token(token: str) -> str:
    if not token:
        return ""
    if len(token) >= 12:
        return f"{token[:6]}...{token[-4:]}"
    return "***"


def _record_event(
    level: Literal["INFO", "READY", "WARN", "ERROR"],
    source: str,
    message: str,
) -> None:
    _events.append(
        {
            "timestamp": datetime.now().strftime("%H:%M:%S"),
            "level": level,
            "source": source,
            "message": message,
        }
    )


class BotStatusSchema(BaseModel):
    running: bool
    polling: bool
    id: int | None
    username: str | None
    first_name: str | None
    started_at: float | None
    uptime_seconds: int


class ModelOverviewSchema(BaseModel):
    default_provider: str
    default_model: str
    provider_count: int


class PermissionsOverviewSchema(BaseModel):
    mode: Literal["whitelist", "blacklist"]
    admin_count: int
    whitelist_count: int
    blacklist_count: int


class StatsOverviewSchema(BaseModel):
    users_count: int
    sessions_count: int


class RuntimeEventSchema(BaseModel):
    timestamp: str
    level: Literal["INFO", "READY", "WARN", "ERROR"]
    source: str
    message: str


class OverviewResponse(BaseModel):
    bot: BotStatusSchema
    model: ModelOverviewSchema
    permissions: PermissionsOverviewSchema
    stats: StatsOverviewSchema
    events: list[RuntimeEventSchema]


class BotCapabilitiesSchema(BaseModel):
    can_join_groups: bool
    can_read_all_group_messages: bool
    supports_inline_queries: bool
    has_topics_enabled: bool = False
    allows_users_to_create_topics: bool = False


class BotProfileResponse(BaseModel):
    initialized: bool
    running: bool
    id: int | None
    name: str | None
    first_name: str | None
    username: str | None
    short_description: str | None
    description: str | None
    has_avatar: bool
    avatar_url: str | None
    capabilities: BotCapabilitiesSchema


class BotProfileUpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=64)
    short_description: str | None = Field(default=None, max_length=120)
    description: str | None = Field(default=None, max_length=512)


class BotTelegramConfigResponse(BaseModel):
    token_masked: str
    token_configured: bool
    base_url: str
    base_file_url: str
    default_base_url: str
    default_base_file_url: str
    pending_restart: bool


class BotTelegramConfigUpdateRequest(BaseModel):
    token: str | None = None
    base_url: str | None = None
    base_file_url: str | None = None
    restart: bool = False

    @field_validator("base_url", "base_file_url")
    @classmethod
    def validate_http_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not (
            cleaned.startswith("http://") or cleaned.startswith("https://")
        ):
            raise ValueError("URL 必须以 http:// 或 https:// 开头")
        return cleaned


class BotRestartResponse(BaseModel):
    status: str
    bot: BotStatusSchema


class PrivateUserItem(BaseModel):
    id: int
    full_name: str
    username: str | None
    is_admin: bool
    has_session: bool
    session_count: int = 0
    active_session_id: int | None = None
    active_session_title: str | None = None
    message_count: int
    provider: str | None
    model: str | None


class PrivateUserListResponse(BaseModel):
    total: int
    items: list[PrivateUserItem]


class PrivateChatSettingsSchema(BaseModel):
    stream_draft: bool = True
    default_mode: PersonaMode = "agent"
    auto_title: bool = True


class CompactionConfigSchema(BaseModel):
    enabled: bool = True
    threshold_percent: int = Field(default=80, ge=50, le=95)
    keep_recent_turns: int = Field(default=6, ge=1, le=30)


class PrivateSessionSummary(BaseModel):
    id: int
    user_id: int
    topic_id: int
    title: str
    title_status: Literal["pending", "auto", "manual"] = "pending"
    mode: PersonaMode = "agent"
    is_active: bool
    provider: str | None
    model: str | None
    effective_provider: str
    effective_model: str
    message_count: int
    created_at: str
    updated_at: str


class PrivateSessionListResponse(BaseModel):
    user_id: int
    total: int
    items: list[PrivateSessionSummary]


class PrivateSessionDetailResponse(PrivateSessionSummary):
    messages: list[dict[str, Any]]


class PrivateSessionCreateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    provider: str | None = None
    model: str | None = None


class PrivateSessionUpdateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    mode: PersonaMode | None = None
    provider: str | None = None
    model: str | None = None
    reset_model: bool = False


class PrivateSessionDeleteResponse(BaseModel):
    deleted_id: int
    next_active_id: int | None = None


class GroupChatSettingsSchema(BaseModel):
    default_mode: PersonaMode = "chat"
    respond_all: bool = False
    trigger_words: list[str] = Field(default_factory=list)
    max_delta_messages: int = Field(default=50, ge=0, le=500)


class GroupItemSchema(BaseModel):
    id: int
    title: str
    username: str | None = None
    is_forum: bool = False
    session_count: int = 0
    message_count: int = 0
    primary_session_id: int | None = None
    updated_at: str = ""


class GroupListResponse(BaseModel):
    total: int
    items: list[GroupItemSchema]


class GroupSessionSummary(BaseModel):
    id: int
    group_id: int
    topic_id: int
    title: str
    mode: PersonaMode = "chat"
    provider: str | None
    model: str | None
    effective_provider: str
    effective_model: str
    message_count: int
    flow_cursor: int = 0
    created_at: str
    updated_at: str


class GroupSessionListResponse(BaseModel):
    group_id: int
    total: int
    items: list[GroupSessionSummary]


class GroupSessionDetailResponse(GroupSessionSummary):
    messages: list[dict[str, Any]]


class GroupSessionUpdateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    mode: PersonaMode | None = None
    provider: str | None = None
    model: str | None = None
    reset_model: bool = False


class GroupSessionDeleteResponse(BaseModel):
    deleted_id: int
    next_session_id: int | None = None


class KnownUserBrief(BaseModel):
    full_name: str
    username: str | None


class PermissionsConfigResponse(BaseModel):
    mode: Literal["whitelist", "blacklist"]
    admin: list[int]
    whitelist: list[int]
    blacklist: list[int]
    known_users: dict[str, KnownUserBrief]


class PermissionsConfigUpdateRequest(BaseModel):
    mode: Literal["whitelist", "blacklist"]
    admin: list[int] = Field(default_factory=list)
    whitelist: list[int] = Field(default_factory=list)
    blacklist: list[int] = Field(default_factory=list)

    @field_validator("admin", "whitelist", "blacklist")
    @classmethod
    def validate_id_list(cls, values: list[int]) -> list[int]:
        deduped: list[int] = []
        seen: set[int] = set()
        for uid in values:
            if uid == 0:
                raise ValueError("用户或群组 ID 不能为 0")
            if uid not in seen:
                seen.add(uid)
                deduped.append(uid)
        return deduped


ProviderTypeLiteral = Literal["openai-chat", "openai-responses", "anthropic"]


class ModelLimitView(BaseModel):
    max_context: int | None = None
    max_output: int | None = None
    auto_max_context: int | None = None
    auto_max_output: int | None = None
    manual_max_context: int | None = None
    manual_max_output: int | None = None
    source: Literal["manual", "models.dev", "none"] = "none"


class ModelLimitInput(BaseModel):
    max_context: int | None = Field(default=None, gt=0)
    max_output: int | None = Field(default=None, gt=0)


class ModelProviderView(BaseModel):
    name: str
    type: ProviderTypeLiteral
    base_url: str
    api_key_masked: str
    api_key_configured: bool
    models: list[str]
    model_limits: dict[str, ModelLimitView] = Field(default_factory=dict)


class ModelsConfigResponse(BaseModel):
    default_provider: str
    default_model: str
    providers: list[ModelProviderView]
    catalog_synced_at: float | None = None
    catalog_model_count: int = 0


class ModelProviderInput(BaseModel):
    name: str
    original_name: str | None = None
    type: ProviderTypeLiteral
    base_url: str
    api_key: str | None = None
    models: list[str]
    model_limits: dict[str, ModelLimitInput] = Field(default_factory=dict)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("提供商名称不能为空")
        return cleaned

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not (
            cleaned.startswith("http://") or cleaned.startswith("https://")
        ):
            raise ValueError("API Base URL 必须以 http:// 或 https:// 开头")
        return cleaned

    @field_validator("models")
    @classmethod
    def validate_models(cls, values: list[str]) -> list[str]:
        deduped: list[str] = []
        seen: set[str] = set()
        for item in values:
            cleaned = item.strip()
            if not cleaned:
                continue
            if cleaned not in seen:
                seen.add(cleaned)
                deduped.append(cleaned)
        if not deduped:
            raise ValueError("每个提供商至少需要配置一个模型")
        return deduped


class ModelsConfigUpdateRequest(BaseModel):
    default_provider: str
    default_model: str
    providers: list[ModelProviderInput] = Field(min_length=1)

    @field_validator("default_provider", "default_model")
    @classmethod
    def validate_non_empty(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("默认提供商和默认模型不能为空")
        return cleaned


class FetchProviderModelsRequest(BaseModel):
    type: ProviderTypeLiteral
    base_url: str
    api_key: str | None = None
    original_name: str | None = None

    @field_validator("base_url")
    @classmethod
    def validate_fetch_base_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not (
            cleaned.startswith("http://") or cleaned.startswith("https://")
        ):
            raise ValueError("API Base URL 必须以 http:// 或 https:// 开头")
        return cleaned.rstrip("/")


class FetchProviderModelsResponse(BaseModel):
    models: list[str]
    total: int


async def _refresh_models_catalog_background() -> None:
    try:
        updated = await model_registry.refresh(force=False)
        if updated:
            _record_event(
                "INFO",
                "llm.catalog",
                f"已自动同步 models.dev 元数据（{model_registry.model_count} 条索引）",
            )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.warning("后台同步 models.dev 元数据失败: %s", exc)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    await database.init_db()
    _record_event("INFO", "db.sqlite", "Tortoise ORM 数据库已初始化")
    model_registry.load_from_disk()
    catalog_task = asyncio.create_task(_refresh_models_catalog_background())
    try:
        await tgbot.start()
        username = tgbot.get_status().get("username")
        if username:
            _record_event(
                "READY",
                "bot.runtime",
                f"Telegram Bot 轮询已启动 (@{username})",
            )
        else:
            _record_event("READY", "bot.runtime", "Telegram Bot 轮询已启动")
        logger.info("FastAPI 与 Telegram Bot 已启动")
        yield
    finally:
        if not catalog_task.done():
            catalog_task.cancel()
            try:
                await catalog_task
            except asyncio.CancelledError:
                pass
        try:
            await tgbot.stop()
            _record_event("INFO", "bot.runtime", "Telegram Bot 已停止")
        finally:
            await database.close_db()
            await http_client.aclose()
            logger.info("FastAPI 与 Telegram Bot 已关闭")


app = FastAPI(title="Agent Telegram Bot", lifespan=lifespan)


@app.get("/api/health")
async def health() -> dict[str, object]:
    return {
        "status": "ok",
        "bot_running": tgbot.app.running,
    }


@app.get("/api/overview", response_model=OverviewResponse)
async def get_overview() -> OverviewResponse:
    bot_status = tgbot.get_status()
    stats = await database.get_stats()
    return OverviewResponse(
        bot=BotStatusSchema(**bot_status),
        model=ModelOverviewSchema(
            default_provider=config.default_provider,
            default_model=config.default_model,
            provider_count=len(config.providers),
        ),
        permissions=PermissionsOverviewSchema(
            mode=config.permissions.mode,
            admin_count=len(config.permissions.admin),
            whitelist_count=len(config.permissions.whitelist),
            blacklist_count=len(config.permissions.blacklist),
        ),
        stats=StatsOverviewSchema(**stats),
        events=[RuntimeEventSchema(**item) for item in reversed(_events)],
    )


@app.get("/api/bot/profile", response_model=BotProfileResponse)
async def get_bot_profile(refresh: bool = False) -> BotProfileResponse:
    profile = await tgbot.get_profile(refresh=refresh)
    return BotProfileResponse(**profile)


@app.patch("/api/bot/profile", response_model=BotProfileResponse)
async def update_bot_profile(
    payload: BotProfileUpdateRequest,
) -> BotProfileResponse:
    try:
        profile = await tgbot.update_profile(
            name=payload.name,
            short_description=payload.short_description,
            description=payload.description,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Telegram API 调用失败: {exc}",
        ) from exc

    _record_event("INFO", "bot.profile", "已更新 Bot 个人资料")
    return BotProfileResponse(**profile)


@app.get("/api/bot/avatar")
async def get_bot_avatar() -> Response:
    data = await tgbot.get_avatar_bytes()
    if data is None:
        raise HTTPException(status_code=404, detail="Avatar not found")
    return Response(
        content=data,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, max-age=300"},
    )


@app.get("/api/bot/users/{user_id}/avatar")
async def get_user_avatar(user_id: int, refresh: bool = False) -> Response:
    if user_id <= 0:
        raise HTTPException(status_code=400, detail="无效的用户 ID")
    if not await database.has_private_user(user_id):
        raise HTTPException(status_code=404, detail="用户不存在")
    data = await tgbot.get_user_avatar_bytes(user_id, force_refresh=refresh)
    if not data:
        raise HTTPException(status_code=404, detail="用户未设置头像")
    return Response(
        content=data,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "no-cache" if refresh else "public, max-age=3600",
        },
    )


def _build_telegram_config_response() -> BotTelegramConfigResponse:
    token = config.telegram.token
    return BotTelegramConfigResponse(
        token_masked=_mask_token(token),
        token_configured=bool(token and token != "changeme"),
        base_url=config.telegram.base_url,
        base_file_url=config.telegram.base_file_url,
        default_base_url=TG_BASE_URL,
        default_base_file_url=TG_BASE_FILE_URL,
        pending_restart=_telegram_config_pending_restart,
    )


@app.get("/api/bot/config", response_model=BotTelegramConfigResponse)
async def get_bot_config() -> BotTelegramConfigResponse:
    return _build_telegram_config_response()


@app.patch("/api/bot/config", response_model=BotTelegramConfigResponse)
async def update_bot_config(
    payload: BotTelegramConfigUpdateRequest,
) -> BotTelegramConfigResponse:
    global _telegram_config_pending_restart

    next_tg = config.telegram.model_dump()
    if payload.token is not None:
        cleaned_token = payload.token.strip()
        if cleaned_token:
            next_tg["token"] = cleaned_token
    if payload.base_url is not None:
        next_tg["base_url"] = payload.base_url
    if payload.base_file_url is not None:
        next_tg["base_file_url"] = payload.base_file_url

    changed = next_tg != config.telegram.model_dump()
    if changed:
        raw_cfg = config.model_dump()
        raw_cfg["telegram"] = next_tg
        validated = Config.model_validate(raw_cfg)
        config.telegram = validated.telegram
        save_config(config)
        _telegram_config_pending_restart = True
        _record_event("INFO", "bot.config", "已保存 Telegram 连接配置")

    if payload.restart:
        try:
            await tgbot.restart()
        except Exception as exc:
            _record_event("ERROR", "bot.runtime", f"重启 Bot 失败: {exc}")
            raise HTTPException(
                status_code=502,
                detail=f"配置已保存，但重启 Bot 失败: {exc}",
            ) from exc
        _telegram_config_pending_restart = False
        _record_event(
            "READY",
            "bot.runtime",
            "Telegram Bot 已重启并应用新配置",
        )

    return _build_telegram_config_response()


@app.post("/api/bot/restart", response_model=BotRestartResponse)
async def restart_bot() -> BotRestartResponse:
    global _telegram_config_pending_restart

    try:
        status = await tgbot.restart()
    except Exception as exc:
        _record_event("ERROR", "bot.runtime", f"重启 Bot 失败: {exc}")
        raise HTTPException(
            status_code=502,
            detail=f"重启 Bot 失败: {exc}",
        ) from exc

    _telegram_config_pending_restart = False
    _record_event("READY", "bot.runtime", "Telegram Bot 已重启")
    return BotRestartResponse(
        status="ok",
        bot=BotStatusSchema(**status),
    )


@app.get("/api/bot/private/settings", response_model=PrivateChatSettingsSchema)
async def get_private_settings() -> PrivateChatSettingsSchema:
    return PrivateChatSettingsSchema.model_validate(config.private_chat.model_dump())


@app.get("/api/bot/compaction", response_model=CompactionConfigSchema)
async def get_compaction_settings() -> CompactionConfigSchema:
    return CompactionConfigSchema.model_validate(config.compaction.model_dump())


@app.put("/api/bot/compaction", response_model=CompactionConfigSchema)
async def update_compaction_settings(
    payload: CompactionConfigSchema,
) -> CompactionConfigSchema:
    try:
        validated = CompactionConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.compaction = validated
    save_config(config)
    _record_event(
        "INFO",
        "bot.compaction",
        (
            "更新上下文自动压缩设置："
            f"{'开' if validated.enabled else '关'}，"
            f"阈值={validated.threshold_percent}%，"
            f"保留轮数={validated.keep_recent_turns}"
        ),
    )
    return CompactionConfigSchema.model_validate(config.compaction.model_dump())


@app.put("/api/bot/private/settings", response_model=PrivateChatSettingsSchema)
async def update_private_settings(
    payload: PrivateChatSettingsSchema,
) -> PrivateChatSettingsSchema:
    config.private_chat = PrivateChatConfig(**payload.model_dump())
    save_config(config)
    _record_event(
        "INFO",
        "bot.private",
        (
            "更新私聊全局设置："
            f"流式草稿={'开' if config.private_chat.stream_draft else '关'}，"
            f"默认模式={config.private_chat.default_mode}，"
            f"自动标题={'开' if config.private_chat.auto_title else '关'}"
        ),
    )
    return PrivateChatSettingsSchema.model_validate(config.private_chat.model_dump())


@app.get("/api/bot/compaction", response_model=CompactionConfigSchema)
async def get_compaction_settings() -> CompactionConfigSchema:
    return CompactionConfigSchema.model_validate(config.compaction.model_dump())


@app.put("/api/bot/compaction", response_model=CompactionConfigSchema)
async def update_compaction_settings(
    payload: CompactionConfigSchema,
) -> CompactionConfigSchema:
    try:
        validated = CompactionConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.compaction = validated
    save_config(config)
    _record_event(
        "INFO",
        "bot.compaction",
        (
            "更新上下文自动压缩设置："
            f"{'开' if validated.enabled else '关'}，"
            f"阈值={validated.threshold_percent}%，"
            f"保留轮数={validated.keep_recent_turns}"
        ),
    )
    return CompactionConfigSchema.model_validate(config.compaction.model_dump())


@app.get("/api/bot/private/users", response_model=PrivateUserListResponse)
async def get_private_users() -> PrivateUserListResponse:
    admin_ids = set(config.permissions.admin)
    raw_items = await database.list_private_users()
    items = [
        PrivateUserItem(**item, is_admin=(item["id"] in admin_ids))
        for item in raw_items
    ]
    return PrivateUserListResponse(total=len(items), items=items)


def _validate_session_model_override(
    provider: str | None,
    model: str | None,
) -> tuple[str | None, str | None]:
    if provider is None and model is None:
        return None, None
    cleaned_provider = (provider or "").strip()
    cleaned_model = (model or "").strip()
    if not cleaned_provider or not cleaned_model:
        raise HTTPException(
            status_code=422,
            detail="指定会话模型时，provider 与 model 必须同时填写",
        )
    matched = next(
        (item for item in config.providers if item.name == cleaned_provider),
        None,
    )
    if matched is None:
        raise HTTPException(
            status_code=422,
            detail=f"提供商 {cleaned_provider!r} 不存在",
        )
    if cleaned_model not in matched.models:
        raise HTTPException(
            status_code=422,
            detail=f"提供商 {cleaned_provider!r} 下未配置模型 {cleaned_model!r}",
        )
    return cleaned_provider, cleaned_model


@app.get(
    "/api/bot/private/users/{user_id}/sessions",
    response_model=PrivateSessionListResponse,
)
async def list_private_user_sessions(
    user_id: int,
    topic_id: int | None = None,
) -> PrivateSessionListResponse:
    raw_items = await database.list_user_sessions(user_id=user_id, topic_id=topic_id)
    items = [PrivateSessionSummary(**item) for item in raw_items]
    return PrivateSessionListResponse(
        user_id=user_id,
        total=len(items),
        items=items,
    )


@app.post(
    "/api/bot/private/users/{user_id}/sessions",
    response_model=PrivateSessionSummary,
)
async def create_private_user_session(
    user_id: int,
    payload: PrivateSessionCreateRequest,
) -> PrivateSessionSummary:
    provider_val, model_val = _validate_session_model_override(
        payload.provider,
        payload.model,
    )
    try:
        created = await database.create_session(
            user_id=user_id,
            title=payload.title,
            provider=provider_val,
            model=model_val,
            topic_id=0,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    _record_event(
        "INFO",
        "bot.session",
        f"为用户 {user_id} 新建私聊会话 #{created['id']}（{created['title']}）",
    )
    return PrivateSessionSummary(**created)


@app.get(
    "/api/bot/private/users/{user_id}/sessions/{session_id}",
    response_model=PrivateSessionDetailResponse,
)
async def get_private_user_session_detail(
    user_id: int,
    session_id: int,
) -> PrivateSessionDetailResponse:
    detail = await database.get_session_detail(user_id=user_id, session_id=session_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return PrivateSessionDetailResponse(**detail)


@app.patch(
    "/api/bot/private/users/{user_id}/sessions/{session_id}",
    response_model=PrivateSessionSummary,
)
async def update_private_user_session(
    user_id: int,
    session_id: int,
    payload: PrivateSessionUpdateRequest,
) -> PrivateSessionSummary:
    kwargs: dict[str, Any] = {}
    if payload.title is not None:
        kwargs["title"] = payload.title
    if payload.mode is not None:
        kwargs["mode"] = payload.mode

    if payload.reset_model:
        kwargs["provider"] = None
        kwargs["model"] = None
    elif payload.provider is not None or payload.model is not None:
        provider_val, model_val = _validate_session_model_override(
            payload.provider,
            payload.model,
        )
        kwargs["provider"] = provider_val
        kwargs["model"] = model_val

    try:
        updated = await database.update_session(
            user_id=user_id,
            session_id=session_id,
            **kwargs,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return PrivateSessionSummary(**updated)


@app.post(
    "/api/bot/private/users/{user_id}/sessions/{session_id}/activate",
    response_model=PrivateSessionSummary,
)
async def activate_private_user_session(
    user_id: int,
    session_id: int,
) -> PrivateSessionSummary:
    try:
        activated = await database.switch_session(
            user_id=user_id,
            session_id=session_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return PrivateSessionSummary(**activated)


@app.post(
    "/api/bot/private/users/{user_id}/sessions/{session_id}/clear",
    response_model=PrivateSessionSummary,
)
async def clear_private_user_session(
    user_id: int,
    session_id: int,
) -> PrivateSessionSummary:
    try:
        cleared = await database.clear_session(
            user_id=user_id,
            session_id=session_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    _record_event(
        "INFO",
        "bot.session",
        f"已清空用户 {user_id} 会话 #{session_id} 的上下文",
    )
    return PrivateSessionSummary(**cleared)


@app.delete(
    "/api/bot/private/users/{user_id}/sessions/{session_id}",
    response_model=PrivateSessionDeleteResponse,
)
async def delete_private_user_session(
    user_id: int,
    session_id: int,
) -> PrivateSessionDeleteResponse:
    try:
        result = await database.delete_session(
            user_id=user_id,
            session_id=session_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    _record_event(
        "INFO",
        "bot.session",
        f"已删除用户 {user_id} 的私聊会话 #{session_id}",
    )
    return PrivateSessionDeleteResponse(**result)


@app.get("/api/bot/group/settings", response_model=GroupChatSettingsSchema)
async def get_group_settings() -> GroupChatSettingsSchema:
    return GroupChatSettingsSchema.model_validate(config.group_chat.model_dump())


@app.put("/api/bot/group/settings", response_model=GroupChatSettingsSchema)
async def update_group_settings(
    payload: GroupChatSettingsSchema,
) -> GroupChatSettingsSchema:
    try:
        validated = GroupChatConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.group_chat = validated
    save_config(config)
    _record_event(
        "INFO",
        "bot.group",
        (
            "更新群聊全局设置："
            f"默认模式={validated.default_mode}，"
            f"全消息响应={'开' if validated.respond_all else '关'}，"
            f"触发词={len(validated.trigger_words)} 个"
        ),
    )
    return GroupChatSettingsSchema.model_validate(config.group_chat.model_dump())


@app.get("/api/bot/group/groups", response_model=GroupListResponse)
async def list_bot_groups() -> GroupListResponse:
    raw_items = await database.list_groups()
    items = [GroupItemSchema(**item) for item in raw_items]
    return GroupListResponse(total=len(items), items=items)


@app.get(
    "/api/bot/group/groups/{group_id}/sessions",
    response_model=GroupSessionListResponse,
)
async def list_bot_group_sessions(group_id: int) -> GroupSessionListResponse:
    raw_items = await database.list_group_sessions(group_id=group_id)
    items = [GroupSessionSummary(**item) for item in raw_items]
    return GroupSessionListResponse(
        group_id=group_id,
        total=len(items),
        items=items,
    )


@app.get(
    "/api/bot/group/groups/{group_id}/sessions/{session_id}",
    response_model=GroupSessionDetailResponse,
)
async def get_bot_group_session_detail(
    group_id: int,
    session_id: int,
) -> GroupSessionDetailResponse:
    detail = await database.get_group_session_detail(
        group_id=group_id,
        session_id=session_id,
    )
    if detail is None:
        raise HTTPException(status_code=404, detail="群聊会话不存在")
    return GroupSessionDetailResponse(**detail)


@app.patch(
    "/api/bot/group/groups/{group_id}/sessions/{session_id}",
    response_model=GroupSessionSummary,
)
async def update_bot_group_session(
    group_id: int,
    session_id: int,
    payload: GroupSessionUpdateRequest,
) -> GroupSessionSummary:
    kwargs: dict[str, Any] = {}
    if payload.title is not None:
        kwargs["title"] = payload.title
    if payload.mode is not None:
        kwargs["mode"] = payload.mode

    if payload.reset_model:
        kwargs["provider"] = None
        kwargs["model"] = None
    elif payload.provider is not None or payload.model is not None:
        provider_val, model_val = _validate_session_model_override(
            payload.provider,
            payload.model,
        )
        kwargs["provider"] = provider_val
        kwargs["model"] = model_val

    try:
        updated = await database.update_group_session(
            group_id=group_id,
            session_id=session_id,
            **kwargs,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return GroupSessionSummary(**updated)


@app.post(
    "/api/bot/group/groups/{group_id}/sessions/{session_id}/clear",
    response_model=GroupSessionSummary,
)
async def clear_bot_group_session(
    group_id: int,
    session_id: int,
) -> GroupSessionSummary:
    try:
        cleared = await database.clear_group_session(
            group_id=group_id,
            session_id=session_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    _record_event(
        "INFO",
        "bot.group",
        f"已清空群聊 {group_id} 会话 #{session_id} 的上下文",
    )
    return GroupSessionSummary(**cleared)


@app.delete(
    "/api/bot/group/groups/{group_id}/sessions/{session_id}",
    response_model=GroupSessionDeleteResponse,
)
async def delete_bot_group_session(
    group_id: int,
    session_id: int,
) -> GroupSessionDeleteResponse:
    try:
        result = await database.delete_group_session(
            group_id=group_id,
            session_id=session_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    _record_event(
        "INFO",
        "bot.group",
        f"已删除群聊 {group_id} 的会话 #{session_id}",
    )
    return GroupSessionDeleteResponse(**result)


async def _build_permissions_response() -> PermissionsConfigResponse:
    raw_users = await database.list_private_users()
    known_users = {
        str(item["id"]): KnownUserBrief(
            full_name=item["full_name"],
            username=item["username"],
        )
        for item in raw_users
    }
    raw_groups = await database.list_groups()
    for grp in raw_groups:
        known_users[str(grp["id"])] = KnownUserBrief(
            full_name=f"[群] {grp['title']}",
            username=grp["username"],
        )
    return PermissionsConfigResponse(
        mode=config.permissions.mode,
        admin=list(config.permissions.admin),
        whitelist=list(config.permissions.whitelist),
        blacklist=list(config.permissions.blacklist),
        known_users=known_users,
    )


@app.get("/api/bot/permissions", response_model=PermissionsConfigResponse)
async def get_bot_permissions() -> PermissionsConfigResponse:
    return await _build_permissions_response()


@app.put("/api/bot/permissions", response_model=PermissionsConfigResponse)
async def update_bot_permissions(
    payload: PermissionsConfigUpdateRequest,
) -> PermissionsConfigResponse:
    raw_cfg = config.model_dump()
    raw_cfg["permissions"] = {
        "mode": payload.mode,
        "admin": payload.admin,
        "whitelist": payload.whitelist,
        "blacklist": payload.blacklist,
    }
    validated = Config.model_validate(raw_cfg)
    config.permissions = validated.permissions
    save_config(config)
    tgbot.sync_permissions()

    mode_label = "白名单" if payload.mode == "whitelist" else "黑名单"
    _record_event(
        "INFO",
        "bot.permissions",
        f"已更新访问权限（模式：{mode_label}，管理员 {len(payload.admin)} 人）",
    )
    return await _build_permissions_response()


def _build_models_response() -> ModelsConfigResponse:
    provider_views: list[ModelProviderView] = []
    for p in config.providers:
        limits_map: dict[str, ModelLimitView] = {}
        for model_name in p.models:
            resolved = model_registry.resolve_limits(p.name, model_name)
            limits_map[model_name] = ModelLimitView(
                max_context=resolved.max_context,
                max_output=resolved.max_output,
                auto_max_context=resolved.auto_max_context,
                auto_max_output=resolved.auto_max_output,
                manual_max_context=resolved.manual_max_context,
                manual_max_output=resolved.manual_max_output,
                source=resolved.source,
            )
        provider_views.append(
            ModelProviderView(
                name=p.name,
                type=p.type,
                base_url=p.base_url,
                api_key_masked=_mask_token(p.api_key),
                api_key_configured=bool(p.api_key),
                models=list(p.models),
                model_limits=limits_map,
            )
        )

    return ModelsConfigResponse(
        default_provider=config.default_provider,
        default_model=config.default_model,
        providers=provider_views,
        catalog_synced_at=model_registry.fetched_at,
        catalog_model_count=model_registry.model_count,
    )


@app.get("/api/models", response_model=ModelsConfigResponse)
async def get_models_config() -> ModelsConfigResponse:
    return _build_models_response()


@app.post("/api/models/catalog/refresh", response_model=ModelsConfigResponse)
async def refresh_models_catalog() -> ModelsConfigResponse:
    try:
        await model_registry.refresh(force=True)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"同步 models.dev 目录失败：{exc}",
        ) from exc

    _record_event(
        "INFO",
        "llm.catalog",
        f"已手动同步 models.dev 元数据（{model_registry.model_count} 条索引）",
    )
    return _build_models_response()


@app.post("/api/models/fetch", response_model=FetchProviderModelsResponse)
async def fetch_provider_models(
    payload: FetchProviderModelsRequest,
) -> FetchProviderModelsResponse:
    resolved_key = (payload.api_key or "").strip()
    if not resolved_key and payload.original_name:
        for existing in config.providers:
            if existing.name == payload.original_name:
                resolved_key = existing.api_key.strip()
                break

    if not resolved_key:
        raise HTTPException(status_code=422, detail="请先填写 API Key")

    if payload.type == "anthropic":
        url = (
            f"{payload.base_url}/models"
            if payload.base_url.endswith("/v1")
            else f"{payload.base_url}/v1/models"
        )
        headers = {
            "x-api-key": resolved_key,
            "anthropic-version": "2023-06-01",
            "Accept": "application/json",
        }
    else:
        url = f"{payload.base_url}/models"
        headers = {
            "Authorization": f"Bearer {resolved_key}",
            "Accept": "application/json",
        }

    try:
        resp = await http_client.get(url, headers=headers, timeout=15.0)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"请求上游模型列表失败：{exc}",
        ) from exc

    if resp.status_code >= 400:
        preview = " ".join(resp.text.split())[:200]
        raise HTTPException(
            status_code=502,
            detail=f"上游返回 HTTP {resp.status_code}：{preview or resp.reason_phrase}",
        )

    try:
        raw_body = resp.json()
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"解析上游模型列表 JSON 失败：{exc}",
        ) from exc

    raw_items: Any = None
    if isinstance(raw_body, dict):
        raw_items = raw_body.get("data")
        if not isinstance(raw_items, list):
            raw_items = raw_body.get("models")
    elif isinstance(raw_body, list):
        raw_items = raw_body

    if not isinstance(raw_items, list):
        raise HTTPException(
            status_code=502,
            detail="上游返回的模型列表格式无法识别（缺少 data 或 models 数组）",
        )

    seen: set[str] = set()
    models: list[str] = []
    for item in raw_items:
        model_id = ""
        if isinstance(item, str):
            model_id = item.strip()
        elif isinstance(item, dict):
            raw_id = item.get("id") or item.get("name")
            if isinstance(raw_id, str):
                model_id = raw_id.strip()
        if model_id and model_id not in seen:
            seen.add(model_id)
            models.append(model_id)

    models.sort(key=str.lower)
    return FetchProviderModelsResponse(models=models, total=len(models))


@app.put("/api/models", response_model=ModelsConfigResponse)
async def update_models_config(
    payload: ModelsConfigUpdateRequest,
) -> ModelsConfigResponse:
    existing_keys = {p.name: p.api_key for p in config.providers}
    resolved_providers: list[dict[str, object]] = []

    for item in payload.providers:
        cleaned_key = item.api_key.strip() if item.api_key is not None else ""
        if not cleaned_key:
            lookup_name = (
                item.original_name.strip()
                if item.original_name is not None and item.original_name.strip()
                else item.name
            )
            cleaned_key = existing_keys.get(lookup_name, "")
            if not cleaned_key:
                raise HTTPException(
                    status_code=422,
                    detail=f"新增提供商 {item.name!r} 必须填写 API Key",
                )

        resolved_limits = {
            model_name.strip(): ModelLimitConfig(
                max_context=limit_input.max_context,
                max_output=limit_input.max_output,
            ).model_dump()
            for model_name, limit_input in item.model_limits.items()
            if model_name.strip()
            and (
                limit_input.max_context is not None
                or limit_input.max_output is not None
            )
        }

        resolved_providers.append(
            {
                "name": item.name,
                "type": item.type,
                "base_url": item.base_url,
                "api_key": cleaned_key,
                "models": item.models,
                "model_limits": resolved_limits,
            }
        )

    raw_cfg = config.model_dump()
    raw_cfg["default_provider"] = payload.default_provider
    raw_cfg["default_model"] = payload.default_model
    raw_cfg["providers"] = resolved_providers

    try:
        validated = Config.model_validate(raw_cfg)
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.default_provider = validated.default_provider
    config.default_model = validated.default_model
    config.providers = validated.providers
    save_config(config)
    llmagent.create_agents()

    _record_event(
        "INFO",
        "llm.models",
        f"已更新模型配置（默认：{config.default_provider} / {config.default_model}）",
    )
    return _build_models_response()


class PersonaItemSchema(BaseModel):
    id: str
    name: str
    description: str = ""
    prompt: str = ""
    tools: list[str] | None = None


class PersonaGroupSchema(BaseModel):
    active_id: str | None = None
    items: list[PersonaItemSchema] = Field(default_factory=list)


class PersonasResponse(BaseModel):
    agent: PersonaGroupSchema
    chat: PersonaGroupSchema


def _build_personas_response() -> PersonasResponse:
    return PersonasResponse(
        agent=PersonaGroupSchema(
            active_id=config.personas.agent.active_id,
            items=[
                PersonaItemSchema(
                    id=item.id,
                    name=item.name,
                    description=item.description,
                    prompt=item.prompt,
                    tools=list(item.tools) if item.tools is not None else None,
                )
                for item in config.personas.agent.items
            ],
        ),
        chat=PersonaGroupSchema(
            active_id=config.personas.chat.active_id,
            items=[
                PersonaItemSchema(
                    id=item.id,
                    name=item.name,
                    description=item.description,
                    prompt=item.prompt,
                    tools=list(item.tools) if item.tools is not None else None,
                )
                for item in config.personas.chat.items
            ],
        ),
    )


@app.get("/api/personas", response_model=PersonasResponse)
async def get_personas() -> PersonasResponse:
    return _build_personas_response()


@app.put("/api/personas", response_model=PersonasResponse)
async def update_all_personas(payload: PersonasResponse) -> PersonasResponse:
    raw_cfg = config.model_dump()
    raw_cfg["personas"] = payload.model_dump()

    try:
        validated = Config.model_validate(raw_cfg)
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.personas = validated.personas
    save_config(config)

    agent_active = config.personas.get_active_persona("agent")
    chat_active = config.personas.get_active_persona("chat")
    _record_event(
        "INFO",
        "personas",
        (
            f"已更新人设预设（Agent：{agent_active.name if agent_active else '已停用'}，"
            f"Chat：{chat_active.name if chat_active else '已停用'}）"
        ),
    )
    return _build_personas_response()


@app.put("/api/personas/{mode}", response_model=PersonasResponse)
async def update_personas(
    mode: PersonaMode,
    payload: PersonaGroupSchema,
) -> PersonasResponse:
    raw_cfg = config.model_dump()
    raw_cfg.setdefault("personas", {})
    raw_cfg["personas"][mode] = payload.model_dump()

    try:
        validated = Config.model_validate(raw_cfg)
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.personas = validated.personas
    save_config(config)

    active_persona = config.personas.get_active_persona(mode)
    mode_label = "Agent" if mode == "agent" else "Chat"
    active_label = active_persona.name if active_persona else "已停用"
    _record_event(
        "INFO",
        "personas",
        f"已更新 {mode_label} 人设预设（当前生效：{active_label}）",
    )
    return _build_personas_response()


class TerminalToolConfigSchema(BaseModel):
    enabled: bool = True
    workspace_root: str
    shell: str
    timeout_seconds: int = Field(default=30, ge=1, le=300)


class FileToolsConfigSchema(BaseModel):
    enabled: bool = True
    read_enabled: bool = True
    write_enabled: bool = True
    edit_enabled: bool = True
    restrict_to_workspace: bool = False
    max_lines: int = Field(default=500, ge=20, le=5000)
    max_chars: int = Field(default=32000, ge=1000, le=200000)
    max_media_bytes: int = Field(default=10 * 1024 * 1024, ge=65536, le=20 * 1024 * 1024)
    max_diff_chars: int = Field(default=8000, ge=500, le=100000)


class SSHProfileSchema(BaseModel):
    name: str
    host: str
    port: int = Field(default=22, ge=1, le=65535)
    username: str = "root"
    auth_type: Literal["key", "password"] = "key"
    key_path: str = ""
    password: str = ""
    description: str = ""


class SSHToolConfigSchema(BaseModel):
    enabled: bool = False
    timeout_seconds: int = Field(default=30, ge=1, le=300)
    profiles: list[SSHProfileSchema] = Field(default_factory=list)


class ImageGenToolConfigSchema(BaseModel):
    enabled: bool = False
    base_url: str = "https://api.openai.com/v1"
    api_key: str = ""
    model: str = "gpt-image-1"
    default_size: str = "1024x1024"
    timeout_seconds: int = Field(default=120, ge=10, le=600)


class ToolCatalogItemSchema(BaseModel):
    id: str
    name: str
    category: str
    description: str
    tool_name: str
    enabled: bool


class ToolsConfigResponse(BaseModel):
    catalog: list[ToolCatalogItemSchema]
    terminal: TerminalToolConfigSchema
    file_tools: FileToolsConfigSchema
    ssh: SSHToolConfigSchema
    image_gen: ImageGenToolConfigSchema
    resolved_workspace_root: str


class TerminalTestRequest(BaseModel):
    command: str = Field(min_length=1, max_length=2000)
    pwd: str | None = Field(default=None, max_length=1000)
    timeout_seconds: int | None = Field(default=None, ge=1, le=300)


class TerminalTestResponse(BaseModel):
    exit_code: int
    timed_out: bool
    cwd: str
    duration_ms: int
    stdout: str
    stderr: str
    compressed: bool = False
    full_output_path: str | None = None


def _build_tools_response() -> ToolsConfigResponse:
    catalog = [
        ToolCatalogItemSchema(
            id=item["id"],
            name=item["name"],
            category=item["category"],
            description=item["description"],
            tool_name=item["tool_name"],
            enabled=config.tools.is_tool_enabled(item["id"]),
        )
        for item in TOOL_CATALOG
    ]
    return ToolsConfigResponse(
        catalog=catalog,
        terminal=TerminalToolConfigSchema.model_validate(
            config.tools.terminal.model_dump()
        ),
        file_tools=FileToolsConfigSchema.model_validate(
            config.tools.file_tools.model_dump()
        ),
        ssh=SSHToolConfigSchema.model_validate(
            config.tools.ssh.model_dump()
        ),
        image_gen=ImageGenToolConfigSchema.model_validate(
            config.tools.image_gen.model_dump()
        ),
        resolved_workspace_root=str(resolve_workspace_root()),
    )


@app.get("/api/tools", response_model=ToolsConfigResponse)
async def get_tools_config() -> ToolsConfigResponse:
    return _build_tools_response()


@app.put("/api/tools/terminal", response_model=ToolsConfigResponse)
async def update_terminal_tool_config(
    payload: TerminalToolConfigSchema,
) -> ToolsConfigResponse:
    try:
        validated = TerminalToolConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.tools.terminal = validated
    save_config(config)
    _record_event(
        "INFO",
        "tools",
        (
            f"已更新终端工具配置（状态={'开启' if validated.enabled else '关闭'}，"
            f"工作区={validated.workspace_root}）"
        ),
    )
    return _build_tools_response()


@app.put("/api/tools/file", response_model=ToolsConfigResponse)
async def update_file_tools_config(
    payload: FileToolsConfigSchema,
) -> ToolsConfigResponse:
    try:
        validated = FileToolsConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.tools.file_tools = validated
    save_config(config)
    _record_event(
        "INFO",
        "tools",
        (
            f"已更新文件工具配置（状态={'开启' if validated.enabled else '关闭'}，"
            f"读/写/编={int(validated.read_enabled)}/{int(validated.write_enabled)}/{int(validated.edit_enabled)}，"
            f"仅限工作区={'是' if validated.restrict_to_workspace else '否'}）"
        ),
    )
    return _build_tools_response()


@app.put("/api/tools/ssh", response_model=ToolsConfigResponse)
async def update_ssh_tool_config(
    payload: SSHToolConfigSchema,
) -> ToolsConfigResponse:
    try:
        validated = SSHToolConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.tools.ssh = validated
    save_config(config)
    _record_event(
        "INFO",
        "tools",
        (
            f"已更新 SSH 工具配置（状态={'开启' if validated.enabled else '关闭'}，"
            f"Profile 数量={len(validated.profiles)}）"
        ),
    )
    return _build_tools_response()


@app.put("/api/tools/image-gen", response_model=ToolsConfigResponse)
async def update_image_gen_tool_config(
    payload: ImageGenToolConfigSchema,
) -> ToolsConfigResponse:
    try:
        validated = ImageGenToolConfig(**payload.model_dump())
    except ValidationError as exc:
        first_msg = exc.errors()[0].get("msg", str(exc)) if exc.errors() else str(exc)
        raise HTTPException(status_code=422, detail=first_msg) from exc

    config.tools.image_gen = validated
    save_config(config)
    _record_event(
        "INFO",
        "tools",
        (
            f"已更新图片生成工具配置（状态={'开启' if validated.enabled else '关闭'}，"
            f"模型={validated.model}）"
        ),
    )
    return _build_tools_response()


@app.post("/api/tools/terminal/test", response_model=TerminalTestResponse)
async def test_terminal_tool(
    payload: TerminalTestRequest,
) -> TerminalTestResponse:
    try:
        result = await execute_terminal_command(
            payload.command,
            user_id=0,
            session_id=0,
            pwd=payload.pwd,
            timeout_seconds=payload.timeout_seconds,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return TerminalTestResponse(**result)


class LogEntrySchema(BaseModel):
    seq: int
    timestamp: str
    level: str
    logger: str
    message: str
    traceback: str | None = None


class LogsResponse(BaseModel):
    items: list[LogEntrySchema]
    latest_seq: int
    total_buffered: int
    counts: dict[str, int]


class LogsClearResponse(BaseModel):
    status: str
    cleared: int


@app.get("/api/logs", response_model=LogsResponse)
async def get_logs(
    level: str | None = None,
    q: str | None = None,
    after_seq: int = Query(default=0, ge=0),
    limit: int = Query(default=200, ge=1, le=1000),
) -> LogsResponse:
    data = memory_log_handler.query(
        level=level,
        keyword=q,
        after_seq=after_seq,
        limit=limit,
    )
    return LogsResponse(
        items=[LogEntrySchema(**item) for item in data["items"]],
        latest_seq=data["latest_seq"],
        total_buffered=data["total_buffered"],
        counts=data["counts"],
    )


@app.delete("/api/logs", response_model=LogsClearResponse)
async def clear_logs() -> LogsClearResponse:
    cleared = memory_log_handler.clear()
    return LogsClearResponse(status="ok", cleared=cleared)


if WEB_DIST_DIR.is_dir():
    _assets_dir = WEB_DIST_DIR / "assets"
    if _assets_dir.is_dir():
        app.mount(
            "/assets",
            StaticFiles(directory=_assets_dir),
            name="web-assets",
        )

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str) -> FileResponse:
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")

        dist_root = WEB_DIST_DIR.resolve()
        if full_path:
            target = (WEB_DIST_DIR / full_path).resolve()
            if target.is_relative_to(dist_root) and target.is_file():
                return FileResponse(target)

        index_file = WEB_DIST_DIR / "index.html"
        if index_file.is_file():
            return FileResponse(index_file)

        raise HTTPException(status_code=404, detail="Not Found")
