import json
from typing import Literal, Self

from pydantic import BaseModel, Field, field_validator, model_validator

from src.constants import (
    CONFIG_FILE,
    DATA_DIR,
    DEFAULT_WORKSPACE_ROOT,
    TG_BASE_FILE_URL,
    TG_BASE_URL,
)
from src.log import logger

class TGConfig(BaseModel):
    token: str
    base_url: str = TG_BASE_URL
    base_file_url: str = TG_BASE_FILE_URL

class Permissions(BaseModel):
    mode: Literal["whitelist", "blacklist"] = "whitelist"
    admin: list[int] = []
    whitelist: list[int] = []
    blacklist: list[int] = []

class ModelLimitConfig(BaseModel):
    max_context: int | None = None
    max_output: int | None = None

    @field_validator("max_context", "max_output")
    @classmethod
    def validate_positive(cls, value: int | None) -> int | None:
        if value is not None and value <= 0:
            raise ValueError("Token 上限必须为正整数")
        return value


PersonaMode = Literal["agent", "chat"]


class PersonaItem(BaseModel):
    id: str
    name: str
    description: str = ""
    prompt: str = ""
    tools: list[str] | None = None

    @field_validator("tools")
    @classmethod
    def validate_tools(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        deduped: list[str] = []
        seen: set[str] = set()
        for item in value:
            cleaned = item.strip()
            if not cleaned or cleaned in seen:
                continue
            seen.add(cleaned)
            deduped.append(cleaned)
        return deduped

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("人设 ID 不能为空")
        return cleaned

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("人设名称不能为空")
        if len(cleaned) > 80:
            raise ValueError("人设名称不能超过 80 个字符")
        return cleaned

    @field_validator("description")
    @classmethod
    def validate_description(cls, value: str) -> str:
        return value.strip()


class PersonaGroup(BaseModel):
    active_id: str | None = None
    items: list[PersonaItem] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_persona_group(self) -> Self:
        seen_ids: set[str] = set()
        for item in self.items:
            if item.id in seen_ids:
                raise ValueError(f"人设 ID 重复：{item.id!r}")
            seen_ids.add(item.id)

        if self.active_id is not None:
            cleaned_active = self.active_id.strip()
            self.active_id = cleaned_active or None

        if self.active_id is not None and self.active_id not in seen_ids:
            raise ValueError(f"生效人设 ID 不存在：{self.active_id!r}")

        return self


class PersonasConfig(BaseModel):
    agent: PersonaGroup = Field(default_factory=PersonaGroup)
    chat: PersonaGroup = Field(default_factory=PersonaGroup)

    def get_group(self, mode: PersonaMode) -> PersonaGroup:
        return self.agent if mode == "agent" else self.chat

    def get_active_persona(self, mode: PersonaMode) -> PersonaItem | None:
        group = self.get_group(mode)
        if not group.active_id:
            return None
        for item in group.items:
            if item.id == group.active_id:
                return item
        return None

    def get_active_prompt(self, mode: PersonaMode) -> str | None:
        persona = self.get_active_persona(mode)
        if persona is None:
            return None
        cleaned = persona.prompt.strip()
        return cleaned or None


class LLMProvider(BaseModel):
    name: str
    type: Literal[
        "openai-chat",
        "openai-responses",
        "anthropic",
    ]
    base_url: str
    api_key: str
    models: list[str]
    model_limits: dict[str, ModelLimitConfig] = Field(default_factory=dict)

class PrivateChatConfig(BaseModel):
    stream_draft: bool = True
    default_mode: PersonaMode = "agent"
    auto_title: bool = True


class TerminalToolConfig(BaseModel):
    enabled: bool = True
    workspace_root: str = DEFAULT_WORKSPACE_ROOT
    shell: str = "/bin/bash"
    timeout_seconds: int = Field(default=30, ge=1, le=300)

    @field_validator("workspace_root")
    @classmethod
    def validate_workspace_root(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("工作区根目录不能为空")
        return cleaned

    @field_validator("shell")
    @classmethod
    def validate_shell(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Shell 路径不能为空")
        return cleaned


class SSHProfileConfig(BaseModel):
    name: str
    host: str
    port: int = Field(default=22, ge=1, le=65535)
    username: str = "root"
    auth_type: Literal["key", "password"] = "key"
    key_path: str = ""
    password: str = ""
    description: str = ""

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("SSH Profile 名称不能为空")
        if len(cleaned) > 64:
            raise ValueError("SSH Profile 名称不能超过 64 个字符")
        return cleaned

    @field_validator("host")
    @classmethod
    def validate_host(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("SSH 主机地址不能为空")
        return cleaned

    @field_validator("username")
    @classmethod
    def validate_username(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("SSH 用户名不能为空")
        return cleaned

    @field_validator("key_path", "description")
    @classmethod
    def strip_optional_text(cls, value: str) -> str:
        return value.strip()


class SSHToolConfig(BaseModel):
    enabled: bool = False
    timeout_seconds: int = Field(default=30, ge=1, le=300)
    profiles: list[SSHProfileConfig] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_profiles(self) -> Self:
        seen: set[str] = set()
        for profile in self.profiles:
            if profile.name in seen:
                raise ValueError(f"SSH Profile 名称重复：{profile.name!r}")
            seen.add(profile.name)
        return self


class ImageGenToolConfig(BaseModel):
    enabled: bool = False
    base_url: str = "https://api.openai.com/v1"
    api_key: str = ""
    model: str = "gpt-image-1"
    default_size: str = "1024x1024"
    timeout_seconds: int = Field(default=120, ge=10, le=600)

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        cleaned = value.strip().rstrip("/")
        if not cleaned:
            raise ValueError("生图接口 Base URL 不能为空")
        return cleaned

    @field_validator("api_key", "default_size")
    @classmethod
    def strip_text(cls, value: str) -> str:
        return value.strip()

    @field_validator("model")
    @classmethod
    def validate_model(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("生图模型名称不能为空")
        return cleaned


class FileToolsConfig(BaseModel):
    enabled: bool = True
    read_enabled: bool = True
    write_enabled: bool = True
    edit_enabled: bool = True
    restrict_to_workspace: bool = False
    max_lines: int = Field(default=500, ge=20, le=5000)
    max_chars: int = Field(default=32000, ge=1000, le=200000)
    max_media_bytes: int = Field(default=10 * 1024 * 1024, ge=65536, le=20 * 1024 * 1024)
    max_diff_chars: int = Field(default=8000, ge=500, le=100000)


class ToolsConfig(BaseModel):
    terminal: TerminalToolConfig = Field(default_factory=TerminalToolConfig)
    file_tools: FileToolsConfig = Field(default_factory=FileToolsConfig)
    ssh: SSHToolConfig = Field(default_factory=SSHToolConfig)
    image_gen: ImageGenToolConfig = Field(default_factory=ImageGenToolConfig)

    @model_validator(mode="before")
    @classmethod
    def migrate_legacy_file_read(cls, data: object) -> object:
        if isinstance(data, dict) and "file_tools" not in data and "file_read" in data:
            copied = dict(data)
            copied["file_tools"] = copied.pop("file_read")
            return copied
        return data

    def is_tool_enabled(self, tool_id: str) -> bool:
        if tool_id == "terminal":
            return self.terminal.enabled
        if tool_id in {"file_tools", "file_read"}:
            return self.file_tools.enabled
        if tool_id == "ssh":
            return self.ssh.enabled
        if tool_id == "image_gen":
            return self.image_gen.enabled
        return False

    def enabled_tool_ids(self) -> list[str]:
        ids: list[str] = []
        if self.terminal.enabled:
            ids.append("terminal")
        if self.file_tools.enabled:
            ids.append("file_tools")
        if self.ssh.enabled:
            ids.append("ssh")
        if self.image_gen.enabled:
            ids.append("image_gen")
        return ids


class GroupChatConfig(BaseModel):
    default_mode: PersonaMode = "chat"
    respond_all: bool = False
    trigger_words: list[str] = Field(default_factory=list)
    max_delta_messages: int = Field(default=50, ge=0, le=500)

    @field_validator("trigger_words")
    @classmethod
    def validate_trigger_words(cls, value: list[str]) -> list[str]:
        deduped: list[str] = []
        seen: set[str] = set()
        for item in value:
            cleaned = item.strip()
            if not cleaned or cleaned in seen:
                continue
            seen.add(cleaned)
            deduped.append(cleaned)
        return deduped


class CompactionConfig(BaseModel):
    enabled: bool = True
    threshold_percent: int = Field(default=80, ge=50, le=95)
    keep_recent_turns: int = Field(default=6, ge=1, le=30)


class Config(BaseModel):
    telegram: TGConfig
    permissions: Permissions
    default_provider: str
    default_model: str
    providers: list[LLMProvider]
    personas: PersonasConfig = Field(default_factory=PersonasConfig)
    private_chat: PrivateChatConfig = Field(default_factory=PrivateChatConfig)
    tools: ToolsConfig = Field(default_factory=ToolsConfig)
    group_chat: GroupChatConfig = Field(default_factory=GroupChatConfig)
    compaction: CompactionConfig = Field(default_factory=CompactionConfig)

    @model_validator(mode="after")
    def validate_provider_config(self) -> Self:
        names: set[str] = set()
        selected: LLMProvider | None = None

        for provider in self.providers:
            # 1. Provider 名称不能重复
            if provider.name in names:
                raise ValueError(
                    f"Provider 名称重复：{provider.name!r}"
                )
            names.add(provider.name)

            if provider.name == self.default_provider:
                selected = provider

            valid_models = set(provider.models)
            provider.model_limits = {
                model_key: limit_cfg
                for model_key, limit_cfg in provider.model_limits.items()
                if model_key in valid_models
                and (
                    limit_cfg.max_context is not None
                    or limit_cfg.max_output is not None
                )
            }

        # 2. 默认 Provider 必须存在
        if selected is None:
            raise ValueError(
                f"默认 Provider 不存在：{self.default_provider!r}"
            )

        # 3. 默认模型必须属于该 Provider
        if self.default_model not in selected.models:
            raise ValueError(
                f"默认模型 {self.default_model!r} 不在 "
                f"Provider {selected.name!r} 的 models 中"
            )

        return self

def create_config():
    config = Config(
        telegram=TGConfig(
            token="changeme"
        ),
        permissions=Permissions(),
        default_provider="openai",
        default_model="chat-latest",
        providers=[LLMProvider(
            name="openai",
            type="openai-chat",
            base_url="https://api.openai.com/v1",
            api_key="openai",
            models=["chat-latest"]
        )]
    )
    CONFIG_FILE.write_text(
        data=(config.model_dump_json(
            indent=4,
            ensure_ascii=True
        )),
        encoding="utf-8"
    )
    return config


def load_config():
    if not CONFIG_FILE.exists():
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        cfg = create_config()
        logger.info("默认配置已生成")
        return cfg
    else:
        return Config.model_validate(json.loads(CONFIG_FILE.read_bytes()))

def save_config(cfg: Config) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_file = CONFIG_FILE.with_suffix(".json.tmp")
    tmp_file.write_text(
        data=cfg.model_dump_json(indent=4, ensure_ascii=True),
        encoding="utf-8",
    )
    tmp_file.replace(CONFIG_FILE)


config = load_config()