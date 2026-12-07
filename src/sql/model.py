from typing import NamedTuple

from pydantic_ai.messages import ModelMessage
from tortoise import fields
from tortoise.models import Model


class SessionState(NamedTuple):
    """当前会话加载后的运行时状态。"""

    session_id: int
    user_id: int
    topic_id: int
    title: str
    title_status: str
    mode: str
    provider_name: str
    model_name: str
    provider_override: str | None
    model_override: str | None
    messages: list[ModelMessage]


class GroupSessionState(NamedTuple):
    """群聊会话加载后的运行时状态。"""

    session_id: int
    group_id: int
    topic_id: int
    title: str
    mode: str
    provider_name: str
    model_name: str
    provider_override: str | None
    model_override: str | None
    flow_cursor: int
    messages: list[ModelMessage]


class TGUser(Model):
    id = fields.BigIntegerField(primary_key=True, generated=False)
    full_name = fields.CharField(max_length=129)
    username = fields.CharField(max_length=32, null=True)

    class Meta(Model.Meta):
        table = "users"


class PrivateSession(Model):
    id = fields.BigIntegerField(primary_key=True)
    user = fields.ForeignKeyField(
        "models.TGUser",
        related_name="sessions",
        on_delete=fields.CASCADE,
    )
    topic_id = fields.BigIntegerField(default=0, db_index=True)
    title = fields.CharField(max_length=120, default="新对话")
    title_status = fields.CharField(max_length=16, default="pending")
    mode = fields.CharField(max_length=16, default="agent")
    is_active = fields.BooleanField(default=True, db_index=True)
    provider = fields.CharField(max_length=255, null=True)
    model = fields.CharField(max_length=255, null=True)
    context = fields.JSONField(default=list)
    message_count = fields.IntField(default=0)
    created_at = fields.DatetimeField(auto_now_add=True)
    updated_at = fields.DatetimeField(auto_now=True)

    class Meta(Model.Meta):
        table = "private_sessions"
        indexes = (
            ("user_id", "topic_id", "is_active"),
            ("user_id", "updated_at"),
        )


class TGGroup(Model):
    id = fields.BigIntegerField(primary_key=True, generated=False)
    title = fields.CharField(max_length=255)
    username = fields.CharField(max_length=64, null=True)
    is_forum = fields.BooleanField(default=False)
    updated_at = fields.DatetimeField(auto_now=True)

    class Meta(Model.Meta):
        table = "groups"


class GroupSession(Model):
    id = fields.BigIntegerField(primary_key=True)
    group = fields.ForeignKeyField(
        "models.TGGroup",
        related_name="sessions",
        on_delete=fields.CASCADE,
    )
    topic_id = fields.BigIntegerField(default=0, db_index=True)
    title = fields.CharField(max_length=120, default="群聊对话")
    mode = fields.CharField(max_length=16, default="chat")
    provider = fields.CharField(max_length=255, null=True)
    model = fields.CharField(max_length=255, null=True)
    context = fields.JSONField(default=list)
    message_count = fields.IntField(default=0)
    flow_cursor = fields.BigIntegerField(default=0)
    created_at = fields.DatetimeField(auto_now_add=True)
    updated_at = fields.DatetimeField(auto_now=True)

    class Meta(Model.Meta):
        table = "group_sessions"
        indexes = (
            ("group_id", "topic_id"),
            ("group_id", "updated_at"),
        )


class GroupFlowMessage(Model):
    id = fields.BigIntegerField(primary_key=True)
    group = fields.ForeignKeyField(
        "models.TGGroup",
        related_name="flow_messages",
        on_delete=fields.CASCADE,
    )
    topic_id = fields.BigIntegerField(default=0, db_index=True)
    message_id = fields.BigIntegerField(default=0)
    sender_id = fields.BigIntegerField()
    content = fields.TextField()
    created_at = fields.DatetimeField(auto_now_add=True)

    class Meta(Model.Meta):
        table = "group_flow_messages"
        indexes = (("group_id", "topic_id", "id"),)
