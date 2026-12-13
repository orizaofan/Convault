from __future__ import annotations

from .base import MessagingAdapter
from .feishu import FeishuAdapter
from .mock import MockAdapter
from .telegram import TelegramAdapter
from .whatsapp import WhatsAppAdapter


def build_adapters() -> dict[str, MessagingAdapter]:
    adapters: list[MessagingAdapter] = [MockAdapter(), TelegramAdapter(), WhatsAppAdapter(), FeishuAdapter()]
    return {a.provider: a for a in adapters}
