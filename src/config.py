import json
import sys
from typing import Literal, Self

from pydantic import BaseModel, model_validator

from src.constants import TG_BASE_URL, TG_BASE_FILE_URL, CONFIG_FILE, DATA_DIR

class TGConfig(BaseModel):
    token: str
    base_url: str = TG_BASE_URL
    base_file_url: str = TG_BASE_FILE_URL

class Permissions(BaseModel):
    mode: Literal["whitelist", "blacklist"] = "whitelist"
    admin: list[int] = []
    whitelist: list[int] = []
    blacklist: list[int] = []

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

class Config(BaseModel):
    telegram: TGConfig
    permissions: Permissions
    default_provider: str
    default_model: str
    providers: list[LLMProvider]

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


def load_config():
    if not CONFIG_FILE.exists():
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        create_config()
        print("默认配置已生成")
        sys.exit(0)
    else:
        return Config.model_validate(json.loads(CONFIG_FILE.read_bytes()))

config = load_config()