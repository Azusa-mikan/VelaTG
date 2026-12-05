from typing import Any

from telegram import Update
from telegram.ext import (
    Application,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
    ExtBot,
    JobQueue
)

from src.config import config
from src.agents import llmagent
from src.sql import database
from src.log import tg_log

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
        self.app = self.init_app(config.telegram.token)
        self.register_handler()
        self.admin = set(config.permissions.admin)

    def init_app(self, token: str) -> App:
        app = Application.builder()
        app.token(token)
        app.post_init(self.on_startup)
        app.post_shutdown(self.on_shutdown)
        return app.build()

    async def on_startup(self, app: App):
        await database.init_db()

    async def on_shutdown(self, app: App):
        await database.close_db()
        await llmagent.httpx2.aclose()

    def register_handler(self):
        self.app.add_handler(CommandHandler("start", self.handler_start))
        self.app.add_handler(
            MessageHandler(filters.TEXT & ~filters.COMMAND, self.handler_echo)
        )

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
        await msg.reply_text(text="你好呀")

    async def handler_echo(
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
                username=user.username
            )

        if chat.type != "private":
            return

        if user.id not in self.admin:
            return

        llm_context = await database.get_context(
            user_id=(user.id)
        )
        if llm_context is None:
            result = await llmagent.run(
                prompt=(msg.text or ""),
                message_context=None,
                provider_name=config.default_provider,
                model_name=config.default_model
            )
            await msg.reply_text(result.output)
            await database.update_context(
                user_id=user.id,
                context=result.all_messages_json(),
                provider=config.default_provider,
                model=config.default_model
            )
            return

        result = await llmagent.run(
            prompt=(msg.text or ""),
            message_context=llm_context.context,
            provider_name=llm_context.provider_name,
            model_name=llm_context.model_name
        )
        await msg.reply_text(result.output)
        await database.update_context(
            user_id=user.id,
            context=result.all_messages_json(),
            provider=llm_context.provider_name,
            model=llm_context.model_name
        )
        return

    def run(self) -> None:
        self.app.run_polling()

tgbot = TGBot()