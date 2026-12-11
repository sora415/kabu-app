#!/usr/bin/env python3
"""ページ監視エンジン：公式ストアの在庫・抽選の受付開始・量販店の価格を見張る。

3つのモードがあります。
  stock … 商品ページが「在庫あり」に変わったら通知（在庫復活・販売開始）
  news  … お知らせページ/RSSに新しい記事が出て、キーワードを含んだら通知（抽選の受付開始など）
  price … 商品ページの価格を読み、目標価格以下になったら通知

必ず守っていること（相手のサイトに迷惑をかけないため）
  - robots.txt で自動アクセスが禁止されているページは監視しない
  - 同じサイトへのアクセスは最低5秒あける
  - 1ページあたりの確認間隔は最短5分（既定は10分）
  - ページを「見る」だけ。ログイン・カート投入・購入は一切しない

追加インストールは不要（Python標準ライブラリのみ）。server.py から読み込まれます。
"""
import html as htmlmod
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
JST = timezone(timedelta(hours=9))

WATCH_FILE = os.path.join(BASE_DIR, "watch_pages.json")
SEEN_FILE = os.path.join(BASE_DIR, "watch_seen.json")
HITS_FILE = os.path.join(BASE_DIR, "watch_hits.json")

UA = "KabuWatch/1.0 (personal restock alert; non-commercial)"
HTTP_TIMEOUT = 20
MAX_BYTES = 3_000_000        # 1ページあたりの読み込み上限
HOST_GAP_SEC = 5.0           # 同じサイトへの連続アクセスの最低間隔
MIN_INTERVAL_MIN = 5         # 確認間隔の下限
DEFAULT_INTERVAL_MIN = 10
MAX_WATCHES = 40
MAX_HITS_KEPT = 300
SEEN_TTL_DAYS = 60
ROBOTS_TTL_SEC = 24 * 3600

MODES = {
    "stock": "在庫（在庫あり に変わったら通知）",
    "news": "お知らせ・抽選（新しい記事が出たら通知）",
    "price": "価格（目標価格以下になったら通知）",
}

# 「売り切れ」を表す言い回し
SOLD_WORDS = [
    "売り切れ", "売切れ", "在庫切れ", "品切れ", "完売", "SOLD OUT", "SOLDOUT",
    "入荷待ち", "入荷未定", "販売終了", "取扱い終了", "取り扱いできません",
    "お取り扱いできません", "販売を終了", "受付終了", "在庫なし", "OUT OF STOCK",
]
# 「買える」を表す言い回し
BUY_WORDS = [
    "カートに入れる", "カートへ入れる", "かごに入れる", "カートに追加", "買い物かごに入れる",
    "今すぐ購入", "ご購入手続き", "購入手続きへ", "レジに進む", "ご注文手続き",
    "在庫あり", "お取り寄せ", "注文する", "ADD TO CART", "BUY NOW", "ADD TO BAG",
]
# 抽選・予約の受付開始でよく使われる言葉（news モードの既定キーワード）
NEWS_DEFAULT_KEYWORDS = ["抽選", "応募", "受付", "予約", "販売", "当選", "先行"]
# 数字のすぐ前にあったら「商品価格ではない」と判断する言葉
PRICE_NG = ["送料", "ポイント", "手数料", "値引", "割引", "クーポン", "還元",
            "配送", "会費", "月額", "税", "差額"]

_file_lock = threading.Lock()
_call_lock = threading.Lock()
_last_call = {}
_robots_cache = {}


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
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def _now_iso():
    return datetime.now(JST).isoformat(timespec="seconds")


def _parse_iso(s):
    try:
        return datetime.fromisoformat(str(s))
    except Exception:
        return None


# ----------------------------------------------------------------------
# HTTP（ていねいに取りに行く）
# ----------------------------------------------------------------------
def _throttle(host):
    with _call_lock:
        prev = _last_call.get(host, 0.0)
        wait = HOST_GAP_SEC - (time.time() - prev)
        if wait > 0:
            time.sleep(wait)
        _last_call[host] = time.time()


def _decode(raw, ctype):
    """日本語サイトは UTF-8 以外もあるので、文字コードを推測して文字列にする。"""
    enc = None
    m = re.search(r'charset\s*=\s*["\']?([\w\-]+)', ctype or "", re.I)
    if m:
        enc = m.group(1)
    if not enc:
        head = raw[:3000].decode("ascii", "replace")
        m = re.search(r'charset\s*=\s*["\']?([\w\-]+)', head, re.I)
        if m:
            enc = m.group(1)
    for e in ([enc] if enc else []) + ["utf-8", "cp932", "euc-jp"]:
        try:
            return raw.decode(e)
        except Exception:
            continue
    return raw.decode("utf-8", "replace")


def _fetch(url, accept="text/html,application/xhtml+xml,application/xml,*/*"):
    """URLを取得して (本文, 最終URL, ステータス, エラー文) を返す。"""
    try:
        parts = urllib.parse.urlparse(url)
    except Exception:
        return None, url, 0, "URLの形式が正しくありません"
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return None, url, 0, "http:// か https:// で始まるURLを入れてください"

    _throttle(parts.netloc)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": accept,
        "Accept-Language": "ja,en;q=0.8",
    })
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            raw = r.read(MAX_BYTES)
            ctype = r.headers.get("Content-Type", "")
            return _decode(raw, ctype), r.geturl(), r.status, None
    except urllib.error.HTTPError as e:
        note = {
            401: "ログインが必要なページのようです",
            403: "サイト側に自動アクセスを断られました（このページは監視できません）",
            404: "ページが見つかりません（URLを確認してください）",
            429: "アクセスしすぎです。間隔を長くしてください",
        }.get(e.code, f"HTTP {e.code}")
        return None, url, e.code, note
    except Exception as e:
        return None, url, 0, f"つながりませんでした: {e}"


def robots_allowed(url):
    """robots.txt を見て、このURLを自動で取りに行ってよいか判断する。"""
    try:
        p = urllib.parse.urlparse(url)
        base = f"{p.scheme}://{p.netloc}"
    except Exception:
        return True, ""

    with _call_lock:
        cached = _robots_cache.get(base)
    if cached and time.time() - cached[1] < ROBOTS_TTL_SEC:
        rp = cached[0]
    else:
        rp = urllib.robotparser.RobotFileParser()
        text, _, status, _err = _fetch(base + "/robots.txt", accept="text/plain,*/*")
        if status in (401, 403) or status >= 500:
            # 「見せない」「サーバー障害中」は、断られたものとして扱う（RFC 9309）
            rp.disallow_all = True
        elif text is None:
            rp.allow_all = True          # robots.txt が無い（404）／一時的な通信失敗 → 許可あつかい
        else:
            try:
                rp.parse(text.splitlines())
            except Exception:
                rp.allow_all = True
        with _call_lock:
            _robots_cache[base] = (rp, time.time())

    try:
        ok = rp.can_fetch(UA, url)
    except Exception:
        ok = True
    if ok:
        return True, ""
    return False, "このサイトは robots.txt で自動アクセスを断っています。監視できません。"


# ----------------------------------------------------------------------
# HTMLの読み取り
# ----------------------------------------------------------------------
def strip_tags(html):
    s = re.sub(r"(?is)<(script|style|noscript|template)[^>]*>.*?</\1>", " ", html or "")
    s = re.sub(r"(?s)<[^>]+>", " ", s)
    s = htmlmod.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


def _find_words(text, words):
    up = text.upper()
    return [w for w in words if w.upper() in up]


def _to_int(s):
    try:
        return int(re.sub(r"[^\d]", "", str(s)))
    except Exception:
        return 0


def extract_price(html):
    """ページから価格を読む。(価格, 確度, 根拠) を返す。確度 high は構造化データ由来。"""
    # ① JSON-LD（商品ページの正式な書き方。一番あてになる）
    for m in re.finditer(r'(?is)<script[^>]+application/ld\+json[^>]*>(.*?)</script>', html or ""):
        try:
            data = json.loads(m.group(1).strip())
        except Exception:
            continue
        for node in _walk(data):
            if not isinstance(node, dict):
                continue
            price = node.get("price") or node.get("lowPrice")
            if price and ("Offer" in str(node.get("@type", "")) or "price" in node):
                v = _to_int(price)
                if 10 <= v <= 9_999_999:
                    return v, "high", "JSON-LD"

    # ② meta タグ
    for pat in (r'(?is)<meta[^>]+itemprop=["\']price["\'][^>]+content=["\']([^"\']+)["\']',
                r'(?is)<meta[^>]+content=["\']([^"\']+)["\'][^>]+itemprop=["\']price["\']',
                r'(?is)<meta[^>]+property=["\']product:price:amount["\'][^>]+content=["\']([^"\']+)["\']'):
        m = re.search(pat, html or "")
        if m:
            v = _to_int(m.group(1))
            if 10 <= v <= 9_999_999:
                return v, "high", "metaタグ"

    # ③ 本文から「￥1,234」「1,234円」を拾う。
    #    数字の「すぐ前」に何が書いてあるかで、商品価格か送料かを見分ける。
    text = strip_tags(html)
    best = (0, -99)
    for m in re.finditer(r"[¥￥]\s*([0-9][0-9,，]{1,9})|([0-9][0-9,，]{1,9})\s*円", text):
        v = _to_int(m.group(1) or m.group(2))
        if not (10 <= v <= 9_999_999):
            continue
        before = text[max(0, m.start() - 14): m.start()]
        after = text[m.end(): m.end() + 10]
        score = 0
        if any(w in before for w in PRICE_NG) or any(w in after for w in ("以上", "還元", "お得")):
            score -= 10
        near = text[max(0, m.start() - 26): m.end() + 8]
        for w, pt in (("販売価格", 4), ("税込", 3), ("価格", 2), ("当店", 1)):
            if w in near:
                score += pt
        if score > best[1] or (score == best[1] and v > best[0]):
            best = (v, score)
    if best[0] and best[1] > -5:
        return best[0], "low", "本文から自動読み取り"
    return 0, "none", ""


def _walk(node):
    """JSON の中身を再帰的に全部たどる。"""
    yield node
    if isinstance(node, dict):
        for v in node.values():
            yield from _walk(v)
    elif isinstance(node, list):
        for v in node:
            yield from _walk(v)


def extract_links(html, page_url):
    """ページ内のリンクを (文字, URL) で取り出す。お知らせ一覧の記事を拾うのに使う。"""
    out = []
    seen = set()
    for m in re.finditer(r'(?is)<a\b[^>]*href\s*=\s*["\']([^"\']+)["\'][^>]*>(.*?)</a>', html or ""):
        href, label = m.group(1).strip(), strip_tags(m.group(2))
        if not label or len(label) < 4 or len(label) > 160:
            continue
        if href.startswith(("#", "javascript:", "mailto:", "tel:")):
            continue
        try:
            url = urllib.parse.urljoin(page_url, href)
        except Exception:
            continue
        if url in seen:
            continue
        seen.add(url)
        out.append({"title": label, "url": url})
        if len(out) >= 400:
            break
    return out


def find_feed_url(html, page_url):
    """HTMLの <link rel="alternate" type="application/rss+xml"> からRSSのURLを探す。"""
    for m in re.finditer(r"(?is)<link[^>]+>", html or ""):
        tag = m.group(0)
        if not re.search(r'rel\s*=\s*["\']?alternate', tag, re.I):
            continue
        if not re.search(r'type\s*=\s*["\']?application/(rss|atom)\+xml', tag, re.I):
            continue
        h = re.search(r'href\s*=\s*["\']([^"\']+)', tag, re.I)
        if h:
            try:
                return urllib.parse.urljoin(page_url, h.group(1).strip())
            except Exception:
                return None
    return None


def parse_feed(text, page_url):
    """RSS / Atom を読む。フィードでなければ None。"""
    head = (text or "")[:400].lstrip()
    if not head.startswith("<?xml") and "<rss" not in head and "<feed" not in head:
        return None
    try:
        root = ET.fromstring(text)
    except Exception:
        return None
    items = []
    for item in root.iter():
        tag = item.tag.split("}")[-1].lower()
        if tag not in ("item", "entry"):
            continue
        title, link = "", ""
        for child in item:
            ct = child.tag.split("}")[-1].lower()
            if ct == "title" and not title:
                title = strip_tags(child.text or "")
            elif ct == "link" and not link:
                link = (child.get("href") or child.text or "").strip()
        if title:
            items.append({"title": title,
                          "url": urllib.parse.urljoin(page_url, link) if link else page_url})
        if len(items) >= 200:
            break
    return items or None


# ----------------------------------------------------------------------
# 在庫の判定
# ----------------------------------------------------------------------
def _shopify_stock(url):
    """Shopify製のストアなら商品JSONで在庫を正確に取れる。取れなければ None。"""
    base = url.split("?")[0].split("#")[0].rstrip("/")
    if "/products/" not in base:
        return None
    if not robots_allowed(base + ".js")[0]:
        return None
    text, _u, _s, err = _fetch(base + ".js", accept="application/json")
    if err or not text:
        return None
    try:
        data = json.loads(text)
    except Exception:
        return None
    variants = data.get("variants")
    if not isinstance(variants, list) or not variants:
        return None
    available = any(bool(v.get("available")) for v in variants)
    price = 0
    for v in variants:
        p = _to_int(v.get("price"))
        if p and (not price or p < price):
            price = p
    if price > 100000 and price % 100 == 0:
        price = price // 100          # Shopify は「銭」単位で返すことがある
    return {"in_stock": available, "price": price,
            "title": str(data.get("title") or "")[:120], "how": "Shopify商品データ"}


def judge_stock(html):
    """ページの文字から在庫あり/なしを判定する。分からなければ None。"""
    text = strip_tags(html)
    sold = _find_words(text, SOLD_WORDS)
    buy = _find_words(text, BUY_WORDS)
    if buy and not sold:
        return True, f"「{buy[0]}」が見つかりました"
    if sold and not buy:
        return False, f"「{sold[0]}」が見つかりました"
    if buy and sold:
        return False, f"「{buy[0]}」と「{sold[0]}」の両方があります（売り切れ扱い）"
    return None, "在庫を表す言葉が見つかりませんでした"


# ----------------------------------------------------------------------
# ウォッチ（監視条件）の管理
# ----------------------------------------------------------------------
def _split_words(v):
    """「a, b, c」や ["a","b"] を ["a","b","c"] にする。空なら空のまま返す。"""
    if isinstance(v, str):
        v = [w.strip() for w in v.replace("、", ",").replace("\n", ",").split(",")]
    if not isinstance(v, list):
        v = []
    return [str(w).strip() for w in v if str(w).strip()][:20]


def normalize_watch(raw):
    raw = raw or {}
    mode = raw.get("mode") if raw.get("mode") in MODES else "stock"
    wid = str(raw.get("id") or "").strip() or "p" + str(int(time.time() * 1000))
    url = str(raw.get("url") or "").strip()

    interval = _to_int(raw.get("interval_min")) or DEFAULT_INTERVAL_MIN
    interval = max(MIN_INTERVAL_MIN, min(interval, 1440))

    # キーワードは「欄ごと無い」ときだけ既定値を入れる。
    # 空欄で送られたら空のまま＝「新しい記事すべてを通知」という意味にする。
    if raw.get("keywords") is None:
        keywords = list(NEWS_DEFAULT_KEYWORDS) if mode == "news" else []
    else:
        keywords = _split_words(raw.get("keywords"))

    return {
        "id": wid,
        "name": str(raw.get("name") or url or "無題")[:60],
        "url": url,
        "mode": mode,
        "keywords": keywords,
        "exclude": _split_words(raw.get("exclude")),
        "target": _to_int(raw.get("target")),
        "interval_min": interval,
        "enabled": bool(raw.get("enabled", True)),
        "created": str(raw.get("created") or _now_iso()),
        "last_checked": str(raw.get("last_checked") or ""),
        "last_result": str(raw.get("last_result") or "まだ確認していません"),
        "last_ok": bool(raw.get("last_ok", True)),
        "state": raw.get("state") if isinstance(raw.get("state"), dict) else {},
    }


def load_watches():
    data = _load_json(WATCH_FILE, [])
    return [normalize_watch(w) for w in data] if isinstance(data, list) else []


def save_watches(watches):
    with _file_lock:
        _save_json(WATCH_FILE, watches)


def upsert_watch(raw):
    w = normalize_watch(raw)
    if not w["url"]:
        raise ValueError("監視したいページのURLを入れてください")
    if not w["url"].startswith(("http://", "https://")):
        raise ValueError("URLは http:// か https:// で始めてください")
    if w["mode"] == "price" and w["target"] <= 0:
        raise ValueError("価格モードでは「目標価格」を1円以上で入れてください")

    ok, why = robots_allowed(w["url"])
    if not ok:
        raise ValueError(why)

    watches = load_watches()
    for i, old in enumerate(watches):
        if old["id"] == w["id"]:
            w["created"] = old["created"]
            w["state"] = old["state"] or w["state"]
            watches[i] = w
            save_watches(watches)
            return w
    if len(watches) >= MAX_WATCHES:
        raise ValueError(f"監視できるページは{MAX_WATCHES}件までです。いらないものを消してください")
    watches.append(w)
    save_watches(watches)
    return w


def delete_watch(wid):
    watches = load_watches()
    rest = [w for w in watches if w["id"] != wid]
    if len(rest) != len(watches):
        save_watches(rest)
        with _file_lock:
            seen = _load_json(SEEN_FILE, {})
            if isinstance(seen, dict) and seen.pop(wid, None) is not None:
                _save_json(SEEN_FILE, seen)
        return True
    return False


def set_enabled(wid, enabled):
    watches = load_watches()
    hit = False
    for w in watches:
        if w["id"] == wid:
            w["enabled"] = bool(enabled)
            hit = True
    if hit:
        save_watches(watches)
    return hit


# ----------------------------------------------------------------------
# 見つけたものの履歴
# ----------------------------------------------------------------------
def load_hits():
    data = _load_json(HITS_FILE, [])
    return data if isinstance(data, list) else []


def _add_hits(new_hits):
    if not new_hits:
        return
    with _file_lock:
        hits = _load_json(HITS_FILE, [])
        if not isinstance(hits, list):
            hits = []
        _save_json(HITS_FILE, (new_hits + hits)[:MAX_HITS_KEPT])


def clear_hits():
    with _file_lock:
        _save_json(HITS_FILE, [])


def _prune_seen(seen):
    limit = datetime.now(JST) - timedelta(days=SEEN_TTL_DAYS)
    out = {}
    for wid, items in (seen or {}).items():
        if not isinstance(items, dict):
            continue
        keep = {k: v for k, v in items.items() if (_parse_iso(v) or datetime.now(JST)) > limit}
        if keep:
            out[wid] = keep
    return out


# ----------------------------------------------------------------------
# 1件を調べる
# ----------------------------------------------------------------------
def check_one(watch, known=None):
    """ウォッチを1件調べて結果を返す。known は「もう知らせた記事」の辞書。

    返り値: {"ok", "summary", "hits": [...], "state": {...}}
    hits は「今回あたらしく通知したいもの」。
    """
    known = known if isinstance(known, dict) else {}
    url, mode = watch["url"], watch["mode"]
    state = dict(watch.get("state") or {})
    now = _now_iso()

    ok, why = robots_allowed(url)
    if not ok:
        return {"ok": False, "summary": why, "hits": [], "state": state}

    # --- 在庫モード ---------------------------------------------------
    if mode == "stock":
        shop = _shopify_stock(url)
        if shop:
            in_stock, how, price = shop["in_stock"], shop["how"], shop["price"]
            title = shop["title"] or watch["name"]
        else:
            html, final_url, _st, err = _fetch(url)
            if err:
                return {"ok": False, "summary": err, "hits": [], "state": state}
            in_stock, how = judge_stock(html)
            price = extract_price(html)[0]
            title = _page_title(html) or watch["name"]
            url = final_url
        if in_stock is None:
            return {"ok": False,
                    "summary": "在庫あり/なしを判定できませんでした。" + how,
                    "hits": [], "state": state}

        was = state.get("in_stock")
        state["in_stock"] = in_stock
        state["price"] = price
        state["checked"] = now
        label = "在庫あり" if in_stock else "在庫なし"
        summary = f"{label}（{how}）" + (f"　{price:,}円" if price else "")

        # 通知するのは「なし→あり」に変わったときだけ
        if in_stock and was is not True:
            return {"ok": True, "summary": summary, "state": state, "hits": [{
                "kind": "restock",
                "title": f"🎉 在庫あり：{watch['name']}",
                "detail": (f"{price:,}円　" if price else "") + str(title)[:80],
                "url": url,
            }]}
        return {"ok": True, "summary": summary, "hits": [], "state": state}

    # --- 価格モード ---------------------------------------------------
    if mode == "price":
        shop = _shopify_stock(url)
        if shop and shop["price"]:
            price, conf, how = shop["price"], "high", shop["how"]
            title = shop["title"] or watch["name"]
        else:
            html, final_url, _st, err = _fetch(url)
            if err:
                return {"ok": False, "summary": err, "hits": [], "state": state}
            price, conf, how = extract_price(html)
            title = _page_title(html) or watch["name"]
            url = final_url
        if not price:
            return {"ok": False, "summary": "このページから価格を読み取れませんでした",
                    "hits": [], "state": state}

        prev = _to_int(state.get("price"))
        state["price"] = price
        state["checked"] = now
        target = watch["target"]
        summary = f"{price:,}円（目標 {target:,}円以下／{how}）"
        if conf == "low":
            summary += "　※自動読み取りなので念のため確認してください"

        # 目標以下 かつ 前回から下がった（または初めて目標を下回った）とき通知
        if price <= target and (prev == 0 or price < prev or prev > target):
            mark = "" if conf == "high" else "（自動読み取り・要確認）"
            return {"ok": True, "summary": summary, "state": state, "hits": [{
                "kind": "price",
                "title": f"💰 値下がり：{watch['name']}",
                "detail": f"{price:,}円（目標 {target:,}円）{mark}\n{str(title)[:70]}",
                "url": url,
            }]}
        return {"ok": True, "summary": summary, "hits": [], "state": state}

    # --- お知らせ・抽選モード -----------------------------------------
    text, final_url, _st, err = _fetch(url)
    if err:
        return {"ok": False, "summary": err, "hits": [], "state": state}

    items = parse_feed(text, final_url)
    how = "RSS/Atomフィード"
    if items is None:
        # HTMLページなら、そのページが持っているRSSを探して使う（こちらが正確）
        feed_url = find_feed_url(text, final_url)
        if feed_url and robots_allowed(feed_url)[0]:
            ftext, furl, _fs, ferr = _fetch(feed_url)
            if not ferr and ftext:
                found = parse_feed(ftext, furl)
                if found:
                    items, how = found, "このページのRSS（自動で発見）"
                    state["feed_url"] = feed_url
    if items is None:
        items = extract_links(text, final_url)
        how = "ページ内のリンク"

    kw = watch["keywords"]
    ng = watch["exclude"]
    matched = []
    for it in items:
        t = it["title"]
        if kw and not any(k in t for k in kw):
            continue
        if ng and any(n in t for n in ng):
            continue
        matched.append(it)

    state["checked"] = now
    state["count"] = len(items)
    summary = f"{len(items)}件を読み取り、条件に合うもの{len(matched)}件（{how}）"
    if not matched and how == "ページ内のリンク":
        summary += ("　※このページは記事をあとから表示するつくりかもしれません。"
                    "RSSのURL（.xml など）があれば、そちらを登録すると正確です")

    # 初回（このページをまだ一度も読んでいない）は、今ある記事を覚えるだけで通知しない
    first_run = not state.get("learned")
    state["learned"] = True
    hits = []
    for it in matched[:40]:
        key = it["url"]
        if key in known:
            continue
        known[key] = now
        if first_run:
            continue        # 初回は「既にあった記事」なので通知しない
        hits.append({
            "kind": "news",
            "title": f"📢 {watch['name']}",
            "detail": it["title"][:140],
            "url": it["url"],
        })
    if first_run and matched:
        summary += "　※初回は既存の記事を覚えるだけで通知しません"
    return {"ok": True, "summary": summary, "hits": hits, "state": state, "known": known}


def _page_title(html):
    m = re.search(r"(?is)<title[^>]*>(.*?)</title>", html or "")
    return strip_tags(m.group(1)) if m else ""


# ----------------------------------------------------------------------
# 全部まとめて調べる
# ----------------------------------------------------------------------
def _is_due(w, force=False):
    if force:
        return True
    last = _parse_iso(w.get("last_checked"))
    if not last:
        return True
    return datetime.now(JST) - last >= timedelta(minutes=w["interval_min"])


def check_all(notify=None, force=False):
    """登録された全ページを（間隔が来たものだけ）調べ、新着があれば notify を呼ぶ。"""
    watches = load_watches()
    targets = [w for w in watches if w.get("enabled", True) and _is_due(w, force)]
    if not targets:
        return {"watches": len(watches), "checked": 0, "found": 0, "sent": 0, "notes": []}

    with _file_lock:
        seen = _prune_seen(_load_json(SEEN_FILE, {}))

    notes, new_hits = [], []
    sent = 0
    now = _now_iso()

    for w in targets:
        known = seen.setdefault(w["id"], {})
        try:
            res = check_one(w, known)
        except Exception as e:
            w["last_ok"] = False
            w["last_result"] = f"エラー: {e}"
            w["last_checked"] = now
            notes.append(f"{w['name']}: {e}")
            continue

        if "known" in res:
            seen[w["id"]] = res["known"]
        w["state"] = res["state"]
        w["last_ok"] = bool(res["ok"])
        w["last_result"] = res["summary"]
        w["last_checked"] = now
        if not res["ok"]:
            notes.append(f"{w['name']}: {res['summary']}")

        hits = res["hits"]
        if not hits:
            continue
        for h in hits:
            row = dict(h)
            row["watch_id"] = w["id"]
            row["watch_name"] = w["name"]
            row["found_at"] = now
            new_hits.append(row)

        # 1ページにつき通知は1通だけ（通知が大量に飛ぶのを防ぐ）
        best = hits[0]
        extra = f"\n（ほか{len(hits) - 1}件）" if len(hits) > 1 else ""
        if notify:
            try:
                if notify({
                    "title": best["title"],
                    "body": best["detail"] + extra,
                    "url": "./watch.html",
                    "link": best["url"],
                    "tag": "watch-" + w["id"],
                }):
                    sent += 1
            except Exception as e:
                notes.append(f"通知失敗: {e}")

    # last_checked などを書き戻す
    by_id = {w["id"]: w for w in targets}
    merged = [by_id.get(w["id"], w) for w in watches]
    save_watches(merged)
    with _file_lock:
        _save_json(SEEN_FILE, seen)
    _add_hits(new_hits)

    return {"watches": len(watches), "checked": len(targets), "found": len(new_hits),
            "sent": sent, "notes": notes[:10], "at": now}


def test_watch(draft):
    """保存せずに「今このページはこう見えている」を返す（画面のお試しボタン用）。"""
    w = normalize_watch(draft)
    if not w["url"]:
        return {"error": "URLを入れてください"}
    ok, why = robots_allowed(w["url"])
    if not ok:
        return {"error": why}
    w["state"] = {"learned": True}          # お試しでは「初回なので通知しない」を外す
    res = check_one(w, known={})
    return {
        "ok": res["ok"],
        "summary": res["summary"],
        "state": res["state"],
        "samples": [{"title": h["detail"], "url": h["url"]} for h in res["hits"][:5]],
        "mode": w["mode"],
    }


def status():
    watches = load_watches()
    return {
        "watches": len(watches),
        "enabled": sum(1 for w in watches if w.get("enabled", True)),
        "modes": MODES,
        "min_interval": MIN_INTERVAL_MIN,
        "default_interval": DEFAULT_INTERVAL_MIN,
        "max_watches": MAX_WATCHES,
        "news_keywords": NEWS_DEFAULT_KEYWORDS,
    }
