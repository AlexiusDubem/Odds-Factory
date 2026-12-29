"""Minimal Telegram alert helper for GitHub Actions continuous learning failures/promotions."""

from __future__ import annotations

import os
from typing import Optional

import requests


def send_telegram_alert(message: str, token: Optional[str] = None, chat_id: Optional[str] = None) -> bool:
    bot_token = (token or os.getenv("TELEGRAM_BOT_TOKEN") or "").strip()
    target_chat = (chat_id or os.getenv("TELEGRAM_ALERT_CHAT_ID") or os.getenv("TELEGRAM_ADMIN_CHAT_ID") or "").strip()
    if not bot_token or not target_chat:
        return False
    try:
        resp = requests.post(
            f"https://api.telegram.org/bot{bot_token}/sendMessage",
            json={
                "chat_id": target_chat,
                "text": str(message or "")[:3800],
                "disable_web_page_preview": True,
            },
            timeout=10,
        )
        return resp.ok
    except Exception:
        return False
