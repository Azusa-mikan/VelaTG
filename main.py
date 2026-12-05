from src.sql import database
from src.bot import tgbot

with database.db_context:
    tgbot.run()