#!/usr/bin/env python3
"""転売（せどり）仕入れ監視エンジン。

無料で使える公式APIだけを使います（スクレイピングはしません）:
  - Yahoo!ショッピング 商品検索 v3   https://developer.yahoo.co.jp/
  - 楽天市場 商品検索 API            https://webservice.rakuten.co.jp/

やること:
  1. 登録された「ウォッチ条件」ごとに両サイトを検索する
  2. 目標仕入れ値以下・在庫あり・除外ワードなし の商品だけ残す
  3. 想定売値から販売手数料と送料を引いて「想定利益」を計算する
  4. 前回までに見つけていない新しい商品だけを通知する

追加インストールは不要（Python標準ライブラリのみ）。server.py から読み込まれます。
"""
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import unicodedata
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
JST = timezone(timedelta(hours=9))

YAHOO_URL = "https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch"
RAKUTEN_URL = "https://app.rakuten.co.jp/services/api/IchibaItem/Search/20220601"

# APIキーの置き場所（設定ファイルは画面から保存できる）
CONFIG_FILE = os.path.join(BASE_DIR, "sedori_config.json")

WATCH_FILE = os.path.join(BASE_DIR, "sedori_watches.json")
SEEN_FILE = os.path.join(BASE_DIR, "sedori_seen.json")
HITS_FILE = os.path.join(BASE_DIR, "sedori_hits.json")

MAX_HITS_KEPT = 300          # 発見履歴として残す最大件数
SEEN_TTL_DAYS = 14           # 「もう見た商品」を覚えておく日数
MARKET_CACHE_HOURS = 6       # 相場参考値を取り直す間隔
HTTP_TIMEOUT = 20
UA = "SedoriWatch/1.0 (+personal use)"

DEFAULT_FEE_PCT = 10.0       # メルカリの販売手数料 10%

# どのジャンルでも弾きたい「本体ではないグッズ」のワード。
# キーワード検索は「商品名を含む別商品」を大量に拾うため、ここが効く。
# 例: 「ポケモンカード リザードン」で "デッキシールド メガリザードンX"(カードスリーブ) が出る
COMMON_EXCLUDE = [
    "ケース", "カバー", "ステッカー", "シール", "キーホルダー", "ストラップ",
    "ポーチ", "バッグ", "Tシャツ", "タオル", "クリアファイル", "ポスター",
    "カレンダー", "下敷き", "マグカップ", "アクリルスタンド", "缶バッジ",
]

# ジャンルごとの既定値（送料の目安と、よくある除外ワード）
GENRES = {
    "game": {
        "label": "ゲーム機・家電・PC周辺",
        "ship": 1000,
        "exclude": ["ジャンク", "訳あり", "故障", "部品取り", "付属品のみ", "空箱",
                    "ケーブル", "充電", "スタンド", "フィルム", "プロテクター",
                    "グリップ", "収納", "ホルダー", "アダプター", "変換", "シェル",
                    "説明書", "周辺機器", "交換用"],
    },
    "card": {
        "label": "トレカ（ポケカ・遊戯王など）",
        "ship": 210,
        "exclude": ["ダメージ", "傷あり", "プレイ用", "コピー", "自作", "オリカ",
                    "代用", "デッキシールド", "スリーブ", "デッキケース",
                    "プレイマット", "バインダー", "サプライ", "ローダー",
                    "ファイル", "収納"],
    },
    "hobby": {
        "label": "フィギュア・プラモ・ホビー",
        "ship": 800,
        "exclude": ["ジャンク", "訳あり", "箱なし", "パーツ欠品", "空箱",
                    "フェイスパーツ", "かすたむ", "交換用", "台座", "専用",
                    "ディスプレイ", "工具", "塗料", "ニッパー"],
    },
    "apparel": {
        "label": "スニーカー・アパレル",
        "ship": 800,
        "exclude": ["偽物", "コピー", "加工", "訳あり", "片足", "キッズ", "ジュニア",
                    "ウォレット", "財布", "カードケース", "靴紐", "シューレース",
                    "シューキーパー", "防水スプレー", "インソール", "ソックス",
                    "靴下", "クリーナー"],
    },
    "other": {
        "label": "その他",
        "ship": 500,
        "exclude": ["ジャンク", "訳あり"],
    },
}

_file_lock = threading.Lock()


def _config():
    d = _load_json(CONFIG_FILE, {})
    return d if isinstance(d, dict) else {}


def yahoo_appid():
    """Yahoo!のアプリケーションID。環境変数が優先、なければ画面で保存した値。"""
    return (os.environ.get("YAHOO_APPID") or _config().get("yahoo_appid") or "").strip()


def rakuten_appid():
    """楽天のアプリID。環境変数が優先、なければ画面で保存した値。"""
    return (os.environ.get("RAKUTEN_APPID") or _config().get("rakuten_appid") or "").strip()


def discord_webhook():
    """Discord の Webhook URL。環境変数が優先、なければ画面で保存した値。"""
    return (os.environ.get("DISCORD_WEBHOOK") or _config().get("discord_webhook") or "").strip()


def _mask(key):
    """キーの一部だけを見せる（画面に全部は出さない）。"""
    if not key:
        return ""
    return (key[:6] + "…" + key[-4:]) if len(key) > 14 else "設定済み"


def key_status():
    y, r, d = yahoo_appid(), rakuten_appid(), discord_webhook()
    return {
        "yahoo_ready": bool(y),
        "rakuten_ready": bool(r),
        "discord_ready": bool(d),
        "yahoo_masked": _mask(y),
        "rakuten_masked": _mask(r),
        "discord_masked": ("…/" + d.rsplit("/", 1)[-1][-6:]) if d else "",
        "yahoo_from_env": bool((os.environ.get("YAHOO_APPID") or "").strip()),
        "rakuten_from_env": bool((os.environ.get("RAKUTEN_APPID") or "").strip()),
        "discord_from_env": bool((os.environ.get("DISCORD_WEBHOOK") or "").strip()),
    }


def save_keys(yahoo=None, rakuten=None, discord=None):
    """画面から入力されたAPIキーをファイルに保存する。空文字なら削除。"""
    with _file_lock:
        c = _load_json(CONFIG_FILE, {})
        if not isinstance(c, dict):
            c = {}
        if yahoo is not None:
            y = str(yahoo).strip()
            if y:
                c["yahoo_appid"] = y
            else:
                c.pop("yahoo_appid", None)
        if rakuten is not None:
            r = str(rakuten).strip()
            if r:
                c["rakuten_appid"] = r
            else:
                c.pop("rakuten_appid", None)
        if discord is not None:
            d = str(discord).strip()
            if d:
                if "/api/webhooks/" not in d:
                    raise ValueError("Discord の Webhook URL は https://discord.com/api/webhooks/… の形です")
                c["discord_webhook"] = d
            else:
                c.pop("discord_webhook", None)
        _save_json(CONFIG_FILE, c)
    return key_status()


_call_lock = threading.Lock()
_last_call = {}


# ----------------------------------------------------------------------
# ファイル読み書き
# ----------------------------------------------------------------------
def _load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _save_json(path, obj):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception as e:
        print("[sedori] 保存失敗:", path, e)


def _now_iso():
    return datetime.now(JST).isoformat(timespec="seconds")


# ----------------------------------------------------------------------
# 通信（1秒に1回までのレート制限を守る）
# ----------------------------------------------------------------------
def _throttle(host, min_interval=1.3):
    """同じサイトへの連続アクセスを1秒以上空ける（Yahoo!は1クエリ/秒が上限）。"""
    with _call_lock:
        prev = _last_call.get(host, 0.0)
        wait = min_interval - (time.time() - prev)
        if wait > 0:
            time.sleep(wait)
        _last_call[host] = time.time()


def _get_json(base_url, params):
    """GETしてJSONを返す。失敗したら (None, エラー文) を返す。"""
    host = urllib.parse.urlparse(base_url).netloc
    clean = {k: v for k, v in params.items() if v not in (None, "")}
    url = base_url + "?" + urllib.parse.urlencode(clean)
    _throttle(host)
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            return json.loads(r.read().decode("utf-8")), None
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace")[:200]
        except Exception:
            pass
        if e.code == 429:
            return None, "アクセスが多すぎます（しばらく待ってください）"
        return None, f"HTTP {e.code} {body}"
    except Exception as e:
        return None, f"通信失敗: {e}"


# ----------------------------------------------------------------------
# 各サイトの検索
# ----------------------------------------------------------------------
def _as_int(v, default=0):
    try:
        return int(float(v))
    except Exception:
        return default


def yahoo_search(keyword="", jan="", price_to=None, condition="any",
                 results=30, cheapest_first=True, price_from=None):
    """Yahoo!ショッピングを検索して、共通形式の商品リストを返す。"""
    appid = yahoo_appid()
    if not appid:
        return [], "Yahoo!のアプリケーションIDが未設定です（画面の⚙️設定から入力できます）"
    params = {
        "appid": appid,
        "results": max(1, min(int(results), 50)),
        "in_stock": "true",
        "sort": "+price" if cheapest_first else "-score",
    }
    if jan:
        params["jan_code"] = jan
    elif keyword:
        params["query"] = keyword
    else:
        return [], "キーワードかJANコードが必要です"
    if price_to:
        params["price_to"] = _as_int(price_to)
    if price_from:
        params["price_from"] = _as_int(price_from)
    if condition in ("new", "used"):
        params["condition"] = condition

    data, err = _get_json(YAHOO_URL, params)
    if err:
        return [], "Yahoo: " + err
    if not isinstance(data, dict) or "hits" not in data:
        # 短時間に連続アクセスすると、エラーではなく中身の無い応答が返ることがある
        return [], "Yahoo: 応答に商品リストがありません（アクセス制限の可能性）"
    items = []
    for h in data.get("hits") or []:
        if not isinstance(h, dict):
            continue
        price = _as_int(h.get("price"))
        if price <= 0:
            continue
        img = h.get("image") or {}
        seller = h.get("seller") or {}
        items.append({
            "source": "Yahoo",
            "title": str(h.get("name") or "").strip(),
            "price": price,
            "url": str(h.get("url") or ""),
            "image": str(img.get("medium") or img.get("small") or ""),
            "shop": str(seller.get("name") or ""),
            "code": str(h.get("code") or ""),
            "condition": str(h.get("condition") or ""),
            "jan": str(h.get("janCode") or ""),
        })
    return items, None


def rakuten_search(keyword="", jan="", price_to=None, exclude=None,
                   results=30, cheapest_first=True, price_from=None):
    """楽天市場を検索して、共通形式の商品リストを返す。"""
    appid = rakuten_appid()
    if not appid:
        return [], "楽天のアプリIDが未設定です（任意。無くてもYahoo!だけで動きます）"
    q = jan or keyword
    if not q:
        return [], "キーワードかJANコードが必要です"
    params = {
        "applicationId": appid,
        "format": "json",
        "keyword": q,
        "hits": max(1, min(int(results), 30)),
        "availability": 1,                      # 在庫ありのみ
        "sort": "+itemPrice" if cheapest_first else "standard",
        "formatVersion": 2,
    }
    if price_to:
        params["maxPrice"] = _as_int(price_to)
    if price_from:
        params["minPrice"] = _as_int(price_from)
    if exclude:
        # 楽天は検索時点で除外ワードを指定できる（最大で数語まで）
        params["NGKeyword"] = " ".join(list(exclude)[:5])

    data, err = _get_json(RAKUTEN_URL, params)
    if err:
        return [], "楽天: " + err
    if not isinstance(data, dict) or "Items" not in data:
        return [], "楽天: 応答に商品リストがありません（アクセス制限の可能性）"
    items = []
    for it in data.get("Items") or []:
        # formatVersion=2 なら中身が直接入る。1の場合は {"Item": {...}}
        node = it.get("Item") if isinstance(it, dict) and "Item" in it else it
        if not isinstance(node, dict):
            continue
        price = _as_int(node.get("itemPrice"))
        if price <= 0:
            continue
        imgs = node.get("mediumImageUrls") or []
        first = ""
        if imgs:
            first = imgs[0] if isinstance(imgs[0], str) else (imgs[0] or {}).get("imageUrl", "")
        items.append({
            "source": "楽天",
            "title": str(node.get("itemName") or "").strip(),
            "price": price,
            "url": str(node.get("itemUrl") or ""),
            "image": str(first or ""),
            "shop": str(node.get("shopName") or ""),
            "code": str(node.get("itemCode") or ""),
            "condition": "",
            "jan": "",
        })
    return items, None


# ----------------------------------------------------------------------
# 判定・計算
# ----------------------------------------------------------------------
def _norm(text):
    """比較用に文字をそろえる。

    ・全角→半角、大文字→小文字（NFKC正規化）
    ・スペースを全部取る
    これで "Switch2" と "Switch 2"、"ＮＩＫＥ" と "nike" が同じ扱いになる。
    """
    t = unicodedata.normalize("NFKC", str(text or "")).lower()
    return "".join(t.split())


def auto_require(keyword):
    """キーワードを単語に分け「タイトルに必ず入っていてほしい語」を作る。

    例: "Nintendo Switch 本体" -> ["Nintendo", "Switch", "本体"]
    これで「SWITCH用ケーブル」のような別商品を弾ける。
    """
    raw = (keyword or "").replace("\u3000", " ")
    words = [w.strip() for w in raw.split(" ") if len(w.strip()) >= 2]
    return words[:6]


def matches_required(title, words):
    """必須ワードが全部タイトルに入っていれば True（スペース・全角半角は無視）。"""
    t = _norm(title)
    for w in words or []:
        w = _norm(w)
        if w and w not in t:
            return False
    return True


def is_excluded(title, words):
    """タイトルに除外ワードが含まれていれば True（スペース・全角半角は無視）。"""
    t = _norm(title)
    for w in words or []:
        w = _norm(w)
        if w and w in t:
            return True
    return False


def _median(nums):
    s = sorted(n for n in nums if n > 0)
    if not s:
        return 0
    n = len(s)
    return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) // 2


def market_price(items):
    """検索結果から相場の参考値を出す（極端に安い付属品などを外して中央値）。"""
    prices = [i["price"] for i in items if i.get("price")]
    if len(prices) < 3:
        return _median(prices)
    m = _median(prices)
    if m <= 0:
        return 0
    trimmed = [p for p in prices if 0.4 * m <= p <= 2.5 * m]
    return _median(trimmed) if len(trimmed) >= 3 else m


def estimate_profit(buy, sell, fee_pct=DEFAULT_FEE_PCT, ship=0):
    """想定利益を計算する。利益 = 売値 − 仕入値 − 販売手数料 − 送料。"""
    buy = _as_int(buy)
    sell = _as_int(sell)
    ship = _as_int(ship)
    try:
        fee_pct = float(fee_pct)
    except Exception:
        fee_pct = DEFAULT_FEE_PCT
    fee = int(round(sell * fee_pct / 100.0))
    profit = sell - buy - fee - ship
    rate = round(profit / sell * 100, 1) if sell > 0 else 0.0
    return {"buy": buy, "sell": sell, "fee": fee, "ship": ship,
            "profit": profit, "rate": rate}


# ----------------------------------------------------------------------
# ウォッチ条件の管理
# ----------------------------------------------------------------------
def normalize_watch(raw):
    """画面から来たウォッチ条件を、欠けている項目を補って整える。"""
    raw = raw or {}
    genre = raw.get("genre") if raw.get("genre") in GENRES else "other"
    g = GENRES[genre]

    exclude = raw.get("exclude")
    if isinstance(exclude, str):
        exclude = [w.strip() for w in exclude.replace("、", ",").split(",")]
    if not isinstance(exclude, list) or not any(str(w).strip() for w in exclude):
        # 既定は「共通の付属品ワード」＋「ジャンル固有ワード」
        exclude = list(dict.fromkeys(COMMON_EXCLUDE + g["exclude"]))
    exclude = [str(w).strip() for w in exclude if str(w).strip()][:60]

    ship = raw.get("ship")
    ship = _as_int(ship, g["ship"]) if ship not in (None, "") else g["ship"]

    cond = raw.get("condition")
    if cond not in ("new", "used", "any"):
        cond = "any"

    wid = str(raw.get("id") or "").strip()
    if not wid:
        wid = "w" + str(int(time.time() * 1000))

    keyword = str(raw.get("keyword") or "").strip()
    jan = "".join(ch for ch in str(raw.get("jan") or "") if ch.isdigit())

    # 必須ワード（未指定ならキーワードから自動生成）
    require = raw.get("require")
    if isinstance(require, str):
        require = [w.strip() for w in require.replace("\u3001", ",").split(",")]
    if not isinstance(require, list) or not any(str(w).strip() for w in require):
        require = auto_require(keyword)
    require = [str(w).strip() for w in require if str(w).strip()][:8]

    return {
        "id": wid,
        "name": str(raw.get("name") or keyword or jan or "無題")[:60],
        "keyword": keyword,
        "jan": jan,
        "genre": genre,
        "target": _as_int(raw.get("target")),
        "sell": _as_int(raw.get("sell")),
        "condition": cond,
        "exclude": exclude,
        "require": require,
        "min_price": _as_int(raw.get("min_price")),
        "ship": ship,
        "fee_pct": float(raw.get("fee_pct") or DEFAULT_FEE_PCT),
        "min_profit": _as_int(raw.get("min_profit"), 500),
        "max_rate": float(raw.get("max_rate") or 60.0),
        "enabled": bool(raw.get("enabled", True)),
        "created": str(raw.get("created") or _now_iso()),
        "market_cache": raw.get("market_cache") or {},
    }


def load_watches():
    data = _load_json(WATCH_FILE, [])
    return [normalize_watch(w) for w in data] if isinstance(data, list) else []


def save_watches(watches):
    with _file_lock:
        _save_json(WATCH_FILE, watches)


def upsert_watch(raw):
    """ウォッチを追加（同じidがあれば上書き）。整えた結果を返す。"""
    w = normalize_watch(raw)
    if not w["keyword"] and not w["jan"]:
        raise ValueError("商品名（キーワード）かJANコードを入れてください")
    if w["target"] <= 0:
        raise ValueError("目標仕入れ値を1円以上で入れてください")
    with _file_lock:
        items = _load_json(WATCH_FILE, [])
        items = [x for x in items if isinstance(x, dict)]
        replaced = False
        for i, x in enumerate(items):
            if str(x.get("id")) == w["id"]:
                w["created"] = x.get("created") or w["created"]
                w["market_cache"] = x.get("market_cache") or {}
                items[i] = w
                replaced = True
                break
        if not replaced:
            items.append(w)
        _save_json(WATCH_FILE, items)
    return w


def delete_watch(wid):
    wid = str(wid)
    with _file_lock:
        items = [x for x in _load_json(WATCH_FILE, []) if isinstance(x, dict)]
        kept = [x for x in items if str(x.get("id")) != wid]
        _save_json(WATCH_FILE, kept)
        seen = _load_json(SEEN_FILE, {})
        seen.pop(wid, None)
        _save_json(SEEN_FILE, seen)
    return len(items) - len(kept)


def _update_market_cache(wid, price):
    with _file_lock:
        items = [x for x in _load_json(WATCH_FILE, []) if isinstance(x, dict)]
        for x in items:
            if str(x.get("id")) == str(wid):
                x["market_cache"] = {"price": _as_int(price), "at": _now_iso()}
                break
        _save_json(WATCH_FILE, items)


# ----------------------------------------------------------------------
# 「もう見た商品」の記録
# ----------------------------------------------------------------------
def _item_key(item):
    return (item.get("code") or item.get("url") or item.get("title") or "")[:200]


def _prune_seen(seen):
    limit = (datetime.now(JST) - timedelta(days=SEEN_TTL_DAYS)).isoformat()
    for wid, m in list(seen.items()):
        if not isinstance(m, dict):
            seen[wid] = {}
            continue
        seen[wid] = {k: v for k, v in m.items() if str(v) >= limit}
    return seen


def load_hits():
    data = _load_json(HITS_FILE, [])
    return data if isinstance(data, list) else []


def _add_hits(new_hits):
    if not new_hits:
        return
    with _file_lock:
        hits = _load_json(HITS_FILE, [])
        hits = new_hits + ([h for h in hits if isinstance(h, dict)])
        _save_json(HITS_FILE, hits[:MAX_HITS_KEPT])


def clear_hits():
    with _file_lock:
        _save_json(HITS_FILE, [])


# ----------------------------------------------------------------------
# 1件のウォッチを調べる
# ----------------------------------------------------------------------
def evaluate(watch, use_cache=True):
    """1つのウォッチ条件で両サイトを検索し、候補商品と相場を返す。

    戻り値: {"candidates": [...], "market": 相場参考値, "sell": 使った想定売値,
             "scanned": 調べた件数, "notes": [エラーなど]}
    """
    w = normalize_watch(watch)
    notes = []

    # --- 1. 先に相場参考値を調べ、想定売値を決める ---
    #     （検索の前に決めるのが大事。下限価格の計算に使うため）
    sell = w["sell"]
    market = _as_int((w.get("market_cache") or {}).get("price"))
    cache_at = str((w.get("market_cache") or {}).get("at") or "")
    stale = True
    if use_cache and cache_at:
        try:
            stale = datetime.fromisoformat(cache_at) < datetime.now(JST) - timedelta(hours=MARKET_CACHE_HOURS)
        except Exception:
            stale = True
    if stale or market <= 0:
        ref, err2 = yahoo_search(w["keyword"], w["jan"], None, w["condition"],
                                 results=30, cheapest_first=False)
        if err2:
            notes.append(err2)
        ref = [x for x in ref if matches_required(x["title"], w["require"])
               and not is_excluded(x["title"], w["exclude"])]
        new_market = market_price(ref)
        if new_market > 0:
            market = new_market
            _update_market_cache(w["id"], market)
    if sell <= 0:
        sell = market

    # --- 2. 価格の下限を決める ---
    #     相場の35%を下回る価格帯は、ほぼ「付属品・グッズ・別商品」なので探さない。
    #     検索リクエスト自体に下限を渡すので、30件の枠をムダにしない。
    base = w["min_price"] if w["min_price"] > 0 else int(w["target"] * 0.2)
    guard = int(market * 0.35) if market > 0 else 0
    floor = max(base, guard)

    # 目標仕入れ値が下限を下回る＝相場に対して非現実的に安い条件。
    # そのまま検索すると別商品だらけになるので、ここで止めて理由を返す。
    if floor >= w["target"] > 0:
        return {
            "candidates": [], "market": market, "sell": sell, "floor": floor,
            "scanned": 0, "skipped": {"word": 0, "cheap": 0, "exclude": 0, "toogood": 0},
            "notes": notes, "watch": w,
            "warning": (f"目標仕入れ値 {w['target']:,}円 は相場 {market:,}円 に対して低すぎます"
                        f"（相場の35%＝{guard:,}円 未満）。この価格帯は付属品や別商品ばかりで、"
                        f"本物の出品はほぼありません。目標仕入れ値を上げるか、"
                        f"JANコードを指定して商品を特定してください。"),
        }

    # --- 3. 下限〜目標仕入れ値の範囲で、在庫のある商品を安い順に探す ---
    items = []
    y, err = yahoo_search(w["keyword"], w["jan"], w["target"], w["condition"],
                          price_from=floor)
    if err:
        notes.append(err)
    items += y
    r, err = rakuten_search(w["keyword"], w["jan"], w["target"], w["exclude"],
                            price_from=floor)
    if err:
        notes.append(err)
    items += r

    # --- 4. 条件でふるい分けして利益を計算する ---
    seen_titles = set()
    candidates = []
    skipped = {"word": 0, "cheap": 0, "exclude": 0, "toogood": 0}
    for it in items:
        key = _item_key(it)
        if not key or key in seen_titles:
            continue
        seen_titles.add(key)
        if not matches_required(it["title"], w["require"]):
            skipped["word"] += 1
            continue
        if is_excluded(it["title"], w["exclude"]):
            skipped["exclude"] += 1
            continue
        if floor > 0 and it["price"] < floor:
            skipped["cheap"] += 1
            continue
        if it["price"] > w["target"]:
            continue
        est = estimate_profit(it["price"], sell, w["fee_pct"], w["ship"])
        if est["profit"] < w["min_profit"]:
            continue
        row = dict(it)
        row.update(est)
        row["market"] = market
        # 利益率が高すぎるものは「同名の別商品」の可能性が高い。
        # 捨てずに残すが、⚠要確認として扱い、プッシュ通知はしない。
        row["needs_check"] = est["rate"] > w["max_rate"]
        if row["needs_check"]:
            skipped["toogood"] += 1
        candidates.append(row)

    candidates.sort(key=lambda x: x["profit"], reverse=True)
    # JAN指定なら「同一商品の相場」なので信頼できる。
    # キーワード指定だと似た商品の中央値なので、あくまで参考値。
    exact = bool(w["jan"])
    for c in candidates:
        c["market_exact"] = exact
    return {"candidates": candidates, "market": market, "sell": sell,
            "market_exact": exact, "floor": floor, "scanned": len(items),
            "skipped": skipped, "notes": notes, "watch": w}


# ----------------------------------------------------------------------
# 全ウォッチを巡回して、新しい商品だけ通知する
# ----------------------------------------------------------------------
def check_watches(notify=None):
    """登録された全ウォッチを調べ、新規の候補があれば notify(payload) を呼ぶ。

    notify は server.py が渡す「全端末にプッシュ通知を送る関数」。
    """
    watches = [w for w in load_watches() if w.get("enabled", True)]
    if not watches:
        return {"watches": 0, "found": 0, "sent": 0, "notes": []}

    with _file_lock:
        seen = _prune_seen(_load_json(SEEN_FILE, {}))

    all_notes = []
    new_hits = []
    sent = 0
    now = _now_iso()

    for w in watches:
        try:
            res = evaluate(w)
        except Exception as e:
            all_notes.append(f"{w['name']}: 検索失敗 {e}")
            continue
        all_notes += res["notes"]

        wid = w["id"]
        known = seen.setdefault(wid, {})
        fresh = []
        for c in res["candidates"]:
            key = _item_key(c)
            if key in known:
                continue
            known[key] = now
            row = dict(c)
            row["watch_id"] = wid
            row["watch_name"] = w["name"]
            row["found_at"] = now
            fresh.append(row)

        if not fresh:
            continue
        new_hits += fresh

        # 通知するのは「利益率が現実的な候補」だけ。
        # 要確認（利益率が高すぎる＝別商品の疑い）は画面で見てもらう。
        solid = [x for x in fresh if not x.get("needs_check")]
        # 想定売値が未入力＆キーワード指定だけの場合、利益計算の根拠が弱い。
        # 履歴には残すが、プッシュ通知は送らない（誤通知を防ぐ）。
        if not w["sell"] and not w["jan"]:
            solid = []
        if not solid:
            continue

        # 1ウォッチにつき通知は1通だけ（通知が大量に飛ぶのを防ぐ）
        best = solid[0]
        extra = f"（ほか{len(solid) - 1}件）" if len(solid) > 1 else ""
        body = (f"{best['price']:,}円 [{best['source']}] "
                f"想定利益 +{best['profit']:,}円 ({best['rate']}%){extra}\n"
                f"{best['title'][:60]}")
        if notify:
            try:
                if notify({
                    "title": f"🔔 {w['name']}",
                    "body": body,
                    "url": "./sedori.html",
                    "tag": "sedori-" + wid,
                }):
                    sent += 1
            except Exception as e:
                all_notes.append(f"通知失敗: {e}")

    with _file_lock:
        _save_json(SEEN_FILE, seen)
    _add_hits(new_hits)

    return {"watches": len(watches), "found": len(new_hits),
            "needs_check": sum(1 for x in new_hits if x.get("needs_check")), "sent": sent,
            "notes": all_notes[:10], "at": now}


def status():
    """APIキーの設定状況などを返す（画面の案内に使う）。"""
    st = key_status()
    st.update({
        "genres": {k: {"label": v["label"], "ship": v["ship"],
                       "exclude": list(dict.fromkeys(COMMON_EXCLUDE + v["exclude"]))}
                   for k, v in GENRES.items()},
        "common_exclude": COMMON_EXCLUDE,
        "default_fee_pct": DEFAULT_FEE_PCT,
        "watches": len(load_watches()),
    })
    return st
