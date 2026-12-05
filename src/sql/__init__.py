from pathlib import Path
from typing import Any

from tortoise import Tortoise
from tortoise.context import TortoiseContext
from pydantic_ai import ModelMessagesTypeAdapter

from src.sql.model import TGUser, Agentsessions, SessionsContext
from src.config import config
from src.constants import DATA_DIR

class SQLdb:
    def __init__(self, db_path: Path) -> None:
        self.path = db_path
        self.db_context = TortoiseContext()

    async def init_db(self):
        await Tortoise.init(
            db_url=f"sqlite://{self.path.as_posix()}",
            modules={"models": ["src.sql.model"]},
        )
        await Tortoise.generate_schemas()
        return

    async def update_user(
            self,
            user_id: int,
            full_name: str,
            username: str | None = None
        ) -> tuple[TGUser, bool]:
            return await TGUser.update_or_create(
                defaults={
                    "full_name": full_name,
                    "username": username
                },
                id=user_id
            )

    async def update_context(
            self,
            user_id: int,
            context: Any,
            provider: str,
            model: str,
            topic_id: int = 0
        ):
            return await Agentsessions.update_or_create(
                defaults={
                    "context": context,
                    "provider": provider,
                    "model": model
                },
                userid=user_id,
                topic_id=topic_id
            )

    async def get_context(
            self,
            user_id: int,
            topic_id: int = 0
        ):
            result = await Agentsessions.get_or_none(
                userid=user_id,
                topic_id=topic_id,
            )
            if result is None:
                return None
            else:
                return SessionsContext(
                    provider_name=result.provider or config.default_provider,
                    model_name=result.model or config.default_model,
                    context=(ModelMessagesTypeAdapter.validate_python(result.context))
                )

    async def close_db(self):
        await Tortoise.close_connections()
        return

database = SQLdb(db_path=(DATA_DIR / "velatg.db"))