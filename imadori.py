#!/usr/bin/env python3
"""イマドリ（BeReal風・1日1回のリアル投稿アプリ）のサーバー側。

仕組みのポイント
  ・1日1回、ルームごとに「モーメント（撮影タイム）」がランダムな時刻に開く
  ・モーメント時刻は「日付＋ルームコード」から計算する（＝保存不要・再起動しても同じ）
  ・開いてから2分以内に投稿しないと「遅れて投稿」の印が付く
  ・自分が今日投稿するまで、他の人の投稿は見えない（サーバー側で隠す）
  ・写真はファイルとして保存し、JSONには情報だけ入れる（JSONが重くならないように）

追加インストールは不要（Python標準ライブラリのみ）。
"""
import base64
import hashlib
import json
import os
import random
import re
import shutil
import string
import threading
import time
from datetime import datetime, timezone, timedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.path.join(BASE_DIR, "imadori_data.json")
MEDIA_DIR = os.path.join(BASE_DIR, "imadori_media")
JST = timezone(timedelta(hours=9))

# ---- 制限（公開URLで動かすので、容量と荒らし対策に上限を付ける）----
WINDOW_SEC = 120            # モーメントが開いてから何秒以内が「時間内」か（2分）
DAY_START_MIN = 9 * 60      # モーメントが出る時間帯の開始（9:00）
DAY_END_MIN = 22 * 60       # 同・終了（22:00）
KEEP_DAYS = 14              # 何日分の投稿を残すか
MAX_IMG_BYTES = 900 * 1024  # 写真1枚の上限（約900KB）
MAX_POSTS_PER_DAY = 80      # 1ルーム1日あたりの投稿数上限
MAX_ROOMS = 300             # ルーム数の上限
MAX_MEMBERS = 50            # 1ルームの人数上限
MAX_COMMENTS = 100          # 1投稿のコメント数上限
NICK_MAX = 16
CAPTION_MAX = 120
COMMENT_MAX = 140
ROOM_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # 見間違えやすい I O 0 1 は除く
EMOJIS = ["😂", "😍", "😮", "🥲", "🔥", "👍"]

_lock = threading.RLock()


# ======================================================================
# 保存ファイルの読み書き
# ======================================================================
def _empty_data():
    return {"rooms": {}, "subs": {}, "pushed": {}}


def load_data():
    try:
        with open(DATA_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return _empty_data()
    if not isinstance(d, dict):
        return _empty_data()
    for k, v in _empty_data().items():
        d.setdefault(k, v)
    return d


def save_data(d):
    tmp = DATA_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False)
    os.replace(tmp, DATA_FILE)


# ======================================================================
# 日付・モーメント時刻
# ======================================================================
def today_str(ts=None):
    dt = datetime.fromtimestamp(ts if ts else time.time(), JST)
    return dt.strftime("%Y-%m-%d")


def day_start_ts(date_str):
    """その日の0:00(JST)のUNIX時刻。"""
    dt = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=JST)
    return int(dt.timestamp())


def moment_ts(date_str, room):
    """日付とルームコードから、その日のモーメント時刻を決める。
    ハッシュから計算するので毎回同じ値になり、保存しなくてもブレない。"""
    seed = hashlib.sha256(f"{date_str}|{room}|imadori".encode("utf-8")).digest()
    span = DAY_END_MIN - DAY_START_MIN
    minute = DAY_START_MIN + (int.from_bytes(seed[:4], "big") % span)
    return day_start_ts(date_str) + minute * 60


def effective_moment_ts(data, date_str, room):
    """テスト用の「今すぐ開始」で上書きされていればそれを返す。"""
    r = data["rooms"].get(room) or {}
    ov = ((r.get("days") or {}).get(date_str) or {}).get("momentOverride")
    if isinstance(ov, (int, float)):
        return int(ov)
    return moment_ts(date_str, room)


def hhmm(ts):
    return datetime.fromtimestamp(ts, JST).strftime("%H:%M")


# ======================================================================
# 小道具
# ======================================================================
def new_room_code(data):
    for _ in range(500):
        code = "".join(random.choice(ROOM_CHARS) for _ in range(6))
        if code not in data["rooms"]:
            return code
    raise RuntimeError("ルームコードを作れませんでした")


def clean_text(s, limit):
    s = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", str(s or "")).strip()
    return s[:limit]


def norm_room(s):
    s = re.sub(r"[^A-Za-z0-9]", "", str(s or "")).upper()
    return s[:6]


def norm_uid(s):
    s = re.sub(r"[^A-Za-z0-9_-]", "", str(s or ""))
    return s[:40]


def get_room(data, room, create=False):
    room = norm_room(room)
    if not room:
        return None, None
    r = data["rooms"].get(room)
    if r is None:
        if not create or len(data["rooms"]) >= MAX_ROOMS:
            return room, None
        r = {"created": int(time.time()), "members": {}, "days": {}}
        data["rooms"][room] = r
    return room, r


def get_day(r, date_str, create=False):
    days = r.setdefault("days", {})
    d = days.get(date_str)
    if d is None and create:
        d = {"posts": []}
        days[date_str] = d
    return d


def touch_member(r, uid, nick):
    members = r.setdefault("members", {})
    if uid not in members and len(members) >= MAX_MEMBERS:
        return False
    m = members.setdefault(uid, {})
    if nick:
        m["nick"] = nick
    m["seen"] = int(time.time())
    return True


def nick_of(r, uid, fallback="だれか"):
    return ((r.get("members") or {}).get(uid) or {}).get("nick") or fallback


# ======================================================================
# 写真の保存・削除
# ======================================================================
def media_path(room, date_str, post_id, which):
    return os.path.join(MEDIA_DIR, room, date_str, f"{post_id}-{which}.jpg")


def save_image(room, date_str, post_id, which, data_url):
    """data:image/jpeg;base64,... を受け取りJPEGファイルとして保存する。"""
    s = str(data_url or "")
    if not s.startswith("data:image/jpeg;base64,"):
        raise ValueError("写真はJPEG形式で送ってください")
    raw = base64.b64decode(s.split(",", 1)[1], validate=False)
    if len(raw) < 500:
        raise ValueError("写真が小さすぎます")
    if len(raw) > MAX_IMG_BYTES:
        raise ValueError("写真が大きすぎます")
    if not raw.startswith(b"\xff\xd8"):  # JPEGの先頭2バイト
        raise ValueError("JPEGではありません")
    p = media_path(room, date_str, post_id, which)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(raw)
    return len(raw)


def delete_post_media(room, date_str, post_id):
    for which in ("main", "self"):
        try:
            os.remove(media_path(room, date_str, post_id, which))
        except Exception:
            pass


def prune(data):
    """古い日の投稿と写真を消す（容量が増え続けないように）。"""
    keep_from = today_str(time.time() - KEEP_DAYS * 86400)
    for room, r in list(data["rooms"].items()):
        for date_str in list((r.get("days") or {}).keys()):
            if date_str < keep_from:
                r["days"].pop(date_str, None)
                shutil.rmtree(os.path.join(MEDIA_DIR, room, date_str), ignore_errors=True)
    for date_str in list(data.get("pushed", {}).keys()):
        if date_str < keep_from:
            data["pushed"].pop(date_str, None)


# ======================================================================
# 投稿を画面用の形に変換
# ======================================================================
def post_view(r, post, date_str, uid, room):
    """1件の投稿を、画面に出す形に整える。"""
    rx = post.get("reactions") or {}
    return {
        "id": post["id"],
        "uid": post["uid"],
        "nick": nick_of(r, post["uid"]),
        "mine": post["uid"] == uid,
        "ts": post["ts"],
        "time": hhmm(post["ts"]),
        "date": date_str,
        "lateSec": post.get("lateSec", 0),
        "retakes": post.get("retakes", 0),
        "caption": post.get("caption", ""),
        "main": f"/api/imadori/img?room={room}&date={date_str}&id={post['id']}&which=main&uid={uid}",
        "self": f"/api/imadori/img?room={room}&date={date_str}&id={post['id']}&which=self&uid={uid}",
        "reactions": [
            {"emoji": e, "count": len(u), "mine": uid in u}
            for e, u in rx.items() if u
        ],
        "comments": [
            {"nick": nick_of(r, c["uid"]), "text": c["text"], "time": hhmm(c["ts"]),
             "mine": c["uid"] == uid}
            for c in (post.get("comments") or [])
        ],
    }


def build_state(room, uid):
    """画面がいちばん最初に呼ぶAPI。今の状況を全部まとめて返す。"""
    now = int(time.time())
    date_str = today_str(now)
    with _lock:
        data = load_data()
        room, r = get_room(data, room)
        if r is None:
            return {"error": "room_not_found", "message": "そのルームコードは見つかりませんでした"}
        m_ts = effective_moment_ts(data, date_str, room)
        day = get_day(r, date_str) or {"posts": []}
        posts = day.get("posts") or []
        my_post = next((p for p in posts if p["uid"] == uid), None)
        posted = my_post is not None
        opened = now >= m_ts
        in_window = opened and now - m_ts <= WINDOW_SEC

        if posted:
            # 自分が投稿済み → 新しい順にみんなの投稿を見せる
            visible = [post_view(r, p, date_str, uid, room)
                       for p in sorted(posts, key=lambda p: p["ts"], reverse=True)]
        else:
            # まだ投稿していない → 名前だけ見せて中身は隠す
            visible = [{"locked": True, "nick": nick_of(r, p["uid"]), "time": hhmm(p["ts"]),
                        "id": p["id"]}
                       for p in sorted(posts, key=lambda p: p["ts"], reverse=True)]

        return {
            "ok": True,
            "room": room,
            "nowTs": now,
            "date": date_str,
            # モーメントの時刻は「開くまで」返さない。
            # 返してしまうと、通信の中身を見れば何時に開くか分かってしまうため。
            "moment": ({
                "opened": True,
                "ts": m_ts,
                "time": hhmm(m_ts),
                "inWindow": in_window,
                "secondsLeft": max(0, m_ts + WINDOW_SEC - now) if in_window else 0,
                "windowSec": WINDOW_SEC,
            } if opened else {
                "opened": False,
                "windowSec": WINDOW_SEC,
            }),
            "me": {"uid": uid, "nick": nick_of(r, uid, ""), "posted": posted},
            "memberCount": len(r.get("members") or {}),
            "postedCount": len(posts),
            "locked": not posted,
            "posts": visible,
            "emojis": EMOJIS,
        }


# ======================================================================
# API本体（server.py から呼ばれる）
# ======================================================================
def handle_get(path, query):
    """GET /api/imadori/... → (ステータス, 返すもの)
    返すものが dict ならJSON、("jpeg", bytes) なら画像。"""
    q = {k: (v[0] if v else "") for k, v in (query or {}).items()}
    uid = norm_uid(q.get("uid"))

    if path == "/api/imadori/state":
        if not uid:
            return 400, {"error": "uid required"}
        res = build_state(q.get("room"), uid)
        return (404 if res.get("error") == "room_not_found" else 200), res

    if path == "/api/imadori/img":
        return _handle_img(q, uid)

    if path == "/api/imadori/memories":
        return 200, _handle_memories(q.get("room"), uid)

    if path == "/api/imadori/info":
        # 使い方の説明用。モーメントの時間帯などを返す。
        return 200, {"windowSec": WINDOW_SEC, "keepDays": KEEP_DAYS,
                     "dayStart": DAY_START_MIN // 60, "dayEnd": DAY_END_MIN // 60}

    return 404, {"error": "not found"}


def _handle_img(q, uid):
    room = norm_room(q.get("room"))
    date_str = str(q.get("date") or "")[:10]
    post_id = re.sub(r"[^A-Za-z0-9_-]", "", str(q.get("id") or ""))[:40]
    which = q.get("which") if q.get("which") in ("main", "self") else None
    if not (room and re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str) and post_id and which and uid):
        return 400, {"error": "bad request"}

    with _lock:
        data = load_data()
        r = data["rooms"].get(room)
        if not r:
            return 404, {"error": "room not found"}
        day = get_day(r, date_str)
        posts = (day or {}).get("posts") or []
        post = next((p for p in posts if p["id"] == post_id), None)
        if not post:
            return 404, {"error": "post not found"}
        # 「自分が投稿するまで他人の写真は見えない」をサーバー側でも守る
        if post["uid"] != uid:
            if date_str == today_str() and not any(p["uid"] == uid for p in posts):
                return 403, {"error": "locked", "message": "自分が投稿すると見られます"}

    p = media_path(room, date_str, post_id, which)
    try:
        with open(p, "rb") as f:
            return 200, ("jpeg", f.read())
    except Exception:
        return 404, {"error": "image not found"}


def _handle_memories(room, uid):
    """自分の過去の投稿だけを新しい順に返す（思い出タブ）。"""
    with _lock:
        data = load_data()
        room, r = get_room(data, room)
        if r is None:
            return {"error": "room_not_found", "items": []}
        out = []
        for date_str in sorted((r.get("days") or {}).keys(), reverse=True):
            for p in (r["days"][date_str].get("posts") or []):
                if p["uid"] == uid:
                    out.append(post_view(r, p, date_str, uid, room))
        return {"ok": True, "items": out}


def handle_post(path, body, push_sender=None):
    """POST /api/imadori/... → (ステータス, dict)"""
    body = body if isinstance(body, dict) else {}
    uid = norm_uid(body.get("uid"))
    nick = clean_text(body.get("nick"), NICK_MAX)

    if path == "/api/imadori/room":
        return _create_room(uid, nick)
    if path == "/api/imadori/join":
        return _join_room(body.get("room"), uid, nick)
    if path == "/api/imadori/post":
        return _create_post(body, uid, nick)
    if path == "/api/imadori/react":
        return _react(body, uid)
    if path == "/api/imadori/comment":
        return _comment(body, uid, nick)
    if path == "/api/imadori/delete":
        return _delete(body, uid)
    if path == "/api/imadori/subscribe":
        return _subscribe(body, uid, nick)
    if path == "/api/imadori/demo":
        return _demo_now(body, uid, push_sender)
    return 404, {"error": "not found"}


def _create_room(uid, nick):
    if not uid:
        return 400, {"error": "uid required"}
    with _lock:
        data = load_data()
        if len(data["rooms"]) >= MAX_ROOMS:
            return 507, {"error": "full", "message": "ルームがいっぱいです"}
        code = new_room_code(data)
        data["rooms"][code] = {"created": int(time.time()),
                               "members": {uid: {"nick": nick or "わたし", "seen": int(time.time())}},
                               "days": {}}
        prune(data)
        save_data(data)
    # モーメント時刻はここでも返さない（開くまで誰にも分からないのが面白さなので）
    return 200, {"ok": True, "room": code}


def _join_room(room, uid, nick):
    if not uid:
        return 400, {"error": "uid required"}
    with _lock:
        data = load_data()
        room, r = get_room(data, room)
        if r is None:
            return 404, {"error": "room_not_found", "message": "そのルームコードは見つかりませんでした"}
        if not touch_member(r, uid, nick or "わたし"):
            return 507, {"error": "full", "message": "このルームは人数いっぱいです"}
        save_data(data)
    return 200, {"ok": True, "room": room}


def _create_post(body, uid, nick):
    if not uid:
        return 400, {"error": "uid required"}
    now = int(time.time())
    date_str = today_str(now)
    caption = clean_text(body.get("caption"), CAPTION_MAX)
    try:
        retakes = max(0, min(99, int(body.get("retakes") or 0)))
    except Exception:
        retakes = 0

    with _lock:
        data = load_data()
        room, r = get_room(data, body.get("room"))
        if r is None:
            return 404, {"error": "room_not_found", "message": "そのルームコードは見つかりませんでした"}
        if not touch_member(r, uid, nick):
            return 507, {"error": "full", "message": "このルームは人数いっぱいです"}
        day = get_day(r, date_str, create=True)
        posts = day.setdefault("posts", [])
        if len(posts) >= MAX_POSTS_PER_DAY:
            return 507, {"error": "full", "message": "今日の投稿がいっぱいです"}

        m_ts = effective_moment_ts(data, date_str, room)
        if now < m_ts:
            return 409, {"error": "not_open",
                         "message": "まだ今日のモーメントが開いていません"}
        late = max(0, now - m_ts - WINDOW_SEC)

        old = next((p for p in posts if p["uid"] == uid), None)
        post_id = old["id"] if old else f"{now:x}{random.randrange(16**4):04x}"
        try:
            save_image(room, date_str, post_id, "main", body.get("main"))
            save_image(room, date_str, post_id, "self", body.get("self"))
        except ValueError as e:
            return 400, {"error": "bad_image", "message": str(e)}
        except Exception as e:
            return 500, {"error": "save_failed", "message": f"保存に失敗しました: {e}"}

        post = {
            "id": post_id, "uid": uid, "ts": now, "lateSec": late,
            "retakes": retakes, "caption": caption,
            "reactions": (old or {}).get("reactions") or {},
            "comments": (old or {}).get("comments") or [],
        }
        if old:
            posts[posts.index(old)] = post  # 撮り直し＝差し替え
        else:
            posts.append(post)
        prune(data)
        save_data(data)
    return 200, {"ok": True, "id": post_id, "lateSec": late, "replaced": bool(old)}


def _find_post(r, date_str, post_id):
    day = get_day(r, date_str)
    for p in (day or {}).get("posts") or []:
        if p["id"] == post_id:
            return p
    return None


def _react(body, uid):
    emoji = str(body.get("emoji") or "")
    if emoji not in EMOJIS:
        return 400, {"error": "bad emoji"}
    date_str = str(body.get("date") or today_str())[:10]
    post_id = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("postId") or ""))[:40]
    with _lock:
        data = load_data()
        room, r = get_room(data, body.get("room"))
        if r is None:
            return 404, {"error": "room_not_found"}
        post = _find_post(r, date_str, post_id)
        if not post:
            return 404, {"error": "post not found"}
        if date_str == today_str() and not any(
                p["uid"] == uid for p in (get_day(r, date_str) or {}).get("posts") or []):
            return 403, {"error": "locked", "message": "自分が投稿するとリアクションできます"}
        rx = post.setdefault("reactions", {})
        users = rx.setdefault(emoji, [])
        if uid in users:
            users.remove(uid)       # もう一度押したら取り消し
        else:
            users.append(uid)
        save_data(data)
    return 200, {"ok": True}


def _comment(body, uid, nick):
    text = clean_text(body.get("text"), COMMENT_MAX)
    if not text:
        return 400, {"error": "empty"}
    date_str = str(body.get("date") or today_str())[:10]
    post_id = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("postId") or ""))[:40]
    with _lock:
        data = load_data()
        room, r = get_room(data, body.get("room"))
        if r is None:
            return 404, {"error": "room_not_found"}
        touch_member(r, uid, nick)
        post = _find_post(r, date_str, post_id)
        if not post:
            return 404, {"error": "post not found"}
        if date_str == today_str() and not any(
                p["uid"] == uid for p in (get_day(r, date_str) or {}).get("posts") or []):
            return 403, {"error": "locked", "message": "自分が投稿するとコメントできます"}
        comments = post.setdefault("comments", [])
        if len(comments) >= MAX_COMMENTS:
            return 507, {"error": "full", "message": "コメントがいっぱいです"}
        comments.append({"uid": uid, "text": text, "ts": int(time.time())})
        save_data(data)
    return 200, {"ok": True}


def _delete(body, uid):
    date_str = str(body.get("date") or today_str())[:10]
    post_id = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("postId") or ""))[:40]
    with _lock:
        data = load_data()
        room, r = get_room(data, body.get("room"))
        if r is None:
            return 404, {"error": "room_not_found"}
        day = get_day(r, date_str)
        posts = (day or {}).get("posts") or []
        post = next((p for p in posts if p["id"] == post_id), None)
        if not post:
            return 404, {"error": "post not found"}
        if post["uid"] != uid:
            return 403, {"error": "forbidden", "message": "自分の投稿だけ消せます"}
        posts.remove(post)
        delete_post_media(room, date_str, post_id)
        save_data(data)
    return 200, {"ok": True}


def _subscribe(body, uid, nick):
    """通知の購読を保存する（モーメントが開いたら通知を送るため）。"""
    sub = body.get("subscription")
    if not uid or not isinstance(sub, dict) or not sub.get("endpoint"):
        return 400, {"error": "subscription required"}
    with _lock:
        data = load_data()
        room, r = get_room(data, body.get("room"))
        if r is None:
            return 404, {"error": "room_not_found"}
        touch_member(r, uid, nick)
        data["subs"][sub["endpoint"]] = {"sub": sub, "room": room, "uid": uid,
                                         "ts": int(time.time())}
        save_data(data)
    return 200, {"ok": True}


def _demo_now(body, uid, push_sender):
    """テスト用：今日のモーメントを「今」に書き換えてすぐ試せるようにする。"""
    with _lock:
        data = load_data()
        room, r = get_room(data, body.get("room"))
        if r is None:
            return 404, {"error": "room_not_found"}
        date_str = today_str()
        day = get_day(r, date_str, create=True)
        now = int(time.time())
        day["momentOverride"] = now
        data.setdefault("pushed", {}).setdefault(date_str, [])
        if room in data["pushed"][date_str]:
            data["pushed"][date_str].remove(room)
        save_data(data)
    sent = notify_moment(push_sender, only_room=room) if push_sender else 0
    return 200, {"ok": True, "momentTs": now, "pushed": sent}


# ======================================================================
# 通知（モーメントが開いた瞬間にプッシュ）
# ======================================================================
def notify_moment(push_sender, only_room=None):
    """モーメントが開いたルームの購読者に通知を送る。
    push_sender(sub, payload) は成功でTrue、購読が失効していたらFalseを返す関数。"""
    if push_sender is None:
        return 0
    now = int(time.time())
    date_str = today_str(now)
    sent = 0
    with _lock:
        data = load_data()
        pushed = data.setdefault("pushed", {}).setdefault(date_str, [])
        targets = []
        for room in list(data["rooms"].keys()):
            if only_room and room != only_room:
                continue
            if room in pushed:
                continue
            m_ts = effective_moment_ts(data, date_str, room)
            if now >= m_ts and now - m_ts <= 15 * 60:  # 開いて15分以内だけ通知
                targets.append(room)
        if not targets:
            return 0
        subs = dict(data["subs"])
        dead = []
        for endpoint, info in subs.items():
            if info.get("room") not in targets:
                continue
            payload = {
                "title": "📸 イマドリの時間！",
                "body": "いまから2分。今の自分を撮ろう",
                "tag": "imadori-moment",
                "url": "/imadori/",
            }
            try:
                ok = push_sender(info["sub"], payload)
            except Exception:
                ok = True
            if ok:
                sent += 1
            else:
                dead.append(endpoint)
        for endpoint in dead:
            data["subs"].pop(endpoint, None)
        for room in targets:
            if room not in pushed:
                pushed.append(room)
        prune(data)
        save_data(data)
    return sent


def status():
    """起動ログ用の軽い情報。"""
    with _lock:
        data = load_data()
        return {"rooms": len(data["rooms"]), "subs": len(data["subs"])}
