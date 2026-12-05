from typing import NamedTuple

from tortoise import fields
from tortoise.models import Model
from pydantic_ai.messages import ModelMessage

class SessionsContext(NamedTuple):
    provider_name: str
    model_name: str
    context: list[ModelMessage]


class TGUser(Model):
    id = fields.BigIntegerField(primary_key=True, generated=False)
    full_name = fields.CharField(max_length=129)
    username = fields.CharField(max_length=32, null=True)

    class Meta(Model.Meta):
        table = "users"

class Agentsessions(Model):
    id = fields.BigIntegerField(primary_key=True)
    userid = fields.BigIntegerField()
    topic_id = fields.BigIntegerField()
    context = fields.JSONField()
    provider = fields.CharField(max_length=255, null=True)
    model = fields.CharField(max_length=255, null=True)

    class Meta(Model.Meta):
        table = "contexts"
