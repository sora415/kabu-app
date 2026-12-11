#!/usr/bin/env python3
"""通知の送り先（Discord）。

Discord の「Webhook URL」を1本もらうだけで、サーバーからメッセージを送れます。
アプリの登録もAPIキーも不要で、PCでもスマホでも届きます。
追加インストールは不要（Python標準ライブラリのみ）。
"""
import json
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

JST = timezone(timedelta(hours=9))
HTTP_TIMEOUT = 15
UA = "KabuWatch/1.0 (personal alert)"

COLORS = {
    "restock": 0x2ecc71,   # 在庫復活 … 緑
    "price": 0x3498db,     # 値下がり … 青
    "news": 0xf1c40f,      # お知らせ … 黄
    "sedori": 0x9b59b6,    # 転売ウォッチ … 紫
    "test": 0x95a5a6,
}


def looks_like_webhook(url):
    u = (url or "").strip()
    return u.startswith("https://discord.com/api/webhooks/") or \
        u.startswith("https://discordapp.com/api/webhooks/") or \
        u.startswith("https://canary.discord.com/api/webhooks/")


def send_discord(webhook, title, body, link=None, kind="news"):
    """Discord に1通送る。成功したら True。"""
    if not looks_like_webhook(webhook):
        return False, "Discord の Webhook URL が正しくありません"

    embed = {
        "title": str(title or "通知")[:250],
        "description": str(body or "")[:1800],
        "color": COLORS.get(kind, COLORS["news"]),
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "footer": {"text": "株アプリ 監視"},
    }
    if link and str(link).startswith(("http://", "https://")):
        embed["url"] = str(link)

    data = json.dumps({"embeds": [embed]}).encode("utf-8")
    req = urllib.request.Request(webhook, data=data, method="POST", headers={
        "Content-Type": "application/json",
        "User-Agent": UA,
    })
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            return (200 <= r.status < 300), ""
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return False, "Webhook が見つかりません（URLを作り直してください）"
        if e.code == 429:
            return False, "送りすぎです。少し待ってください"
        return False, f"Discord エラー HTTP {e.code}"
    except Exception as e:
        return False, f"Discord に送れませんでした: {e}"
