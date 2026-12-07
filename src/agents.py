from collections.abc import Sequence
from contextlib import asynccontextmanager
import re

import pydantic_ai
from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage, UserContent
from pydantic_ai.models.anthropic import AnthropicModel
from pydantic_ai.models.openai import OpenAIChatModel, OpenAIResponsesModel
from pydantic_ai.providers.anthropic import AnthropicProvider
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai.providers import Provider

from src.config import PersonaMode, config
from src.interface import http_client
from src.model_registry import model_registry
from src.tools import ToolRunDeps, build_toolsets

pydantic_ai.BANNER_ENABLED = False

SESSION_TITLE_PROMPT = (
    "Generate a concise, descriptive title for the chat session based on the first exchange below.\n"
    "Rules:\n"
    "- Use the same language as the user's message.\n"
    "- Keep it short: 4-14 Chinese characters or 3-6 English words (max 30 characters).\n"
    "- Output ONLY the raw title text with no quotes, markdown, prefixes, numbering, or trailing punctuation.\n\n"
    "User:\n{user_message}\n\n"
    "Assistant:\n{assistant_reply}"
)


def _clean_generated_title(raw: str, max_len: int = 40) -> str:
    first_line = ""
    for line in raw.splitlines():
        stripped = line.strip()
        if stripped:
            first_line = stripped
            break
    if not first_line:
        return ""

    cleaned = re.sub(r"^(?:title|标题)\s*[:：]\s*", "", first_line, flags=re.IGNORECASE)
    while True:
        prev = cleaned
        cleaned = cleaned.strip(" \"'`“”‘’《》【】[]")
        cleaned = cleaned.rstrip("。.!?！？:;：")
        if cleaned == prev:
            break
    cleaned = " ".join(cleaned.split()).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip()
    return cleaned

class LLMAgent:
    def __init__(self) -> None:
        self.create_agents()

    def create_agents(self):
        self.providers: dict[str, Provider] = {}
        self.agents: dict[str, Agent] = {}

        for item in config.providers:
            if item.type == "anthropic":
                self.providers[item.name] = AnthropicProvider(
                    base_url=item.base_url,
                    api_key=item.api_key,
                    http_client=http_client
                )
                self.agents[item.name] = Agent()
            else:
                self.providers[item.name] = OpenAIProvider(
                    base_url=item.base_url,
                    api_key=item.api_key,
                    http_client=http_client
                )
                self.agents[item.name] = Agent()

    def _resolve_agent_and_model(
        self,
        provider_name: str,
        model_name: str,
    ) -> tuple[Agent, AnthropicModel | OpenAIResponsesModel | OpenAIChatModel]:
        for item in config.providers:
            if item.name != provider_name:
                continue
            provider = self.providers[item.name]
            agent = self.agents[item.name]
            if item.type == "anthropic":
                return agent, AnthropicModel(model_name=model_name, provider=provider)
            if item.type == "openai-responses":
                return agent, OpenAIResponsesModel(
                    model_name=model_name, provider=provider
                )
            return agent, OpenAIChatModel(model_name=model_name, provider=provider)
        raise ValueError(f"不存在的 Provider: {provider_name}")

    @staticmethod
    def _merge_model_settings(
        provider_name: str,
        model_name: str,
        kwargs: dict,
    ) -> dict:
        manual_output = model_registry.get_manual_max_output(
            provider_name, model_name
        )
        if manual_output is None:
            return kwargs

        merged_kwargs = dict(kwargs)
        existing_settings = merged_kwargs.get("model_settings")
        if existing_settings is None:
            merged_kwargs["model_settings"] = {"max_tokens": manual_output}
        elif isinstance(existing_settings, dict) and "max_tokens" not in existing_settings:
            merged_kwargs["model_settings"] = {
                **existing_settings,
                "max_tokens": manual_output,
            }
        return merged_kwargs

    @staticmethod
    def _merge_instructions(
        persona_mode: PersonaMode | None,
        kwargs: dict,
    ) -> dict:
        if persona_mode is None or "instructions" in kwargs:
            return kwargs

        active_prompt = config.personas.get_active_prompt(persona_mode)
        if not active_prompt:
            return kwargs

        merged_kwargs = dict(kwargs)
        merged_kwargs["instructions"] = active_prompt
        return merged_kwargs

    @staticmethod
    def _merge_tools(
        persona_mode: PersonaMode | None,
        tool_deps: ToolRunDeps | None,
        kwargs: dict,
    ) -> dict:
        if tool_deps is None or "toolsets" in kwargs:
            return kwargs

        toolsets = build_toolsets(persona_mode)
        if not toolsets:
            return kwargs

        merged_kwargs = dict(kwargs)
        merged_kwargs["toolsets"] = toolsets
        merged_kwargs["deps"] = tool_deps
        return merged_kwargs

    async def run(
            self,
            prompt: str | Sequence[UserContent],
            message_context: list[ModelMessage] | None,
            provider_name: str,
            model_name: str,
            persona_mode: PersonaMode | None = None,
            tool_deps: ToolRunDeps | None = None,
            **kwargs
        ):
        agent, model = self._resolve_agent_and_model(provider_name, model_name)
        merged_kwargs = self._merge_model_settings(provider_name, model_name, kwargs)
        merged_kwargs = self._merge_instructions(persona_mode, merged_kwargs)
        merged_kwargs = self._merge_tools(persona_mode, tool_deps, merged_kwargs)
        return await agent.run(
            user_prompt=prompt,
            message_history=message_context,
            model=model,
            **merged_kwargs,
        )

    @asynccontextmanager
    async def run_stream(
        self,
        prompt: str | Sequence[UserContent],
        message_context: list[ModelMessage] | None,
        provider_name: str,
        model_name: str,
        persona_mode: PersonaMode | None = None,
        tool_deps: ToolRunDeps | None = None,
        **kwargs,
    ):
        agent, model = self._resolve_agent_and_model(provider_name, model_name)
        merged_kwargs = self._merge_model_settings(provider_name, model_name, kwargs)
        merged_kwargs = self._merge_instructions(persona_mode, merged_kwargs)
        merged_kwargs = self._merge_tools(persona_mode, tool_deps, merged_kwargs)
        async with agent.run_stream(
            user_prompt=prompt,
            message_history=message_context,
            model=model,
            **merged_kwargs,
        ) as result:
            yield result

    async def generate_session_title(
        self,
        *,
        user_message: str,
        assistant_reply: str,
        provider_name: str,
        model_name: str,
    ) -> str:
        prompt = SESSION_TITLE_PROMPT.format(
            user_message=user_message[:600],
            assistant_reply=assistant_reply[:600],
        )
        result = await self.run(
            prompt=prompt,
            message_context=None,
            provider_name=provider_name,
            model_name=model_name,
        )
        return _clean_generated_title(str(result.output))

llmagent = LLMAgent()