import httpx2
import pydantic_ai
from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage
from pydantic_ai.models.anthropic import AnthropicModel
from pydantic_ai.models.openai import OpenAIChatModel, OpenAIResponsesModel
from pydantic_ai.providers.anthropic import AnthropicProvider
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai.providers import Provider

from src.config import config

pydantic_ai.BANNER_ENABLED = False

class LLMAgent:
    def __init__(self) -> None:
        self.create_agents()

    def create_agents(self):
        self.httpx2 = httpx2.AsyncClient(timeout=60)
        self.providers: dict[str, Provider] = {}
        self.agents: dict[str, Agent] = {}

        for item in config.providers:
            if item.type == "anthropic":
                self.providers[item.name] = AnthropicProvider(
                    base_url=item.base_url,
                    api_key=item.api_key,
                    http_client=self.httpx2
                )
                self.agents[item.name] = Agent()
            else:
                self.providers[item.name] = OpenAIProvider(
                    base_url=item.base_url,
                    api_key=item.api_key,
                    http_client=self.httpx2
                )
                self.agents[item.name] = Agent()

    async def run(
            self,
            prompt: str,
            message_context: list[ModelMessage] | None,
            provider_name: str,
            model_name: str,
            **kwargs
        ):
        for item in config.providers:
            if item.name == provider_name:
                if item.type == "anthropic":
                    return await self.agents[item.name].run(
                        user_prompt=prompt,
                        message_history=message_context,
                        model=AnthropicModel(
                            model_name=model_name,
                            provider=self.providers[item.name]
                        ),
                        **kwargs
                    )
                elif item.type == "openai-responses":
                    return await self.agents[item.name].run(
                        user_prompt=prompt,
                        message_history=message_context,
                        model=OpenAIResponsesModel(
                            model_name=model_name,
                            provider=self.providers[item.name]
                        ),
                        **kwargs
                    )
                else:
                    return await self.agents[item.name].run(
                        user_prompt=prompt,
                        message_history=message_context,
                        model=OpenAIChatModel(
                            model_name=model_name,
                            provider=self.providers[item.name]
                        ),
                        **kwargs
                    )
        else:
            raise ValueError(f"不存在的 Provider: {provider_name}")

llmagent = LLMAgent()