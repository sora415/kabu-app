/* ===========================================================
   イマドリ － 1日1回だけ投稿できるリアル投稿アプリ
   仕組み:
     ・サーバーが「今日のモーメント時刻」をルームごとに決める
     ・開いてから2分以内に、外カメラ→自撮りを連続で撮って投稿
     ・自分が投稿するまで他の人の投稿は見えない（サーバー側でも隠す）
   =========================================================== */
"use strict";

const STORE_KEY = "imadori:v1";
const API = "/api/imadori";

/* 画面全体で持ちまわる状態 */
const S = {
  me: { uid: "", nick: "", room: "" },
  state: null,        // サーバーから来た最新の状況
  offset: 0,          // サーバー時刻 - 端末時刻（ミリ秒）
  view: "feed",
  timer: null,
  poll: null,
  cap: null,          // 撮影中のデータ
};

/* ---------- 便利関数 ---------- */
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => Date.now() + S.offset;

function toast(text, ms = 2200) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

function mmss(sec) {
  sec = Math.max(0, Math.floor(sec));
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
}

function lateLabel(sec) {
  if (!sec) return "";
  if (sec < 60) return "おくれ " + sec + "秒";
  if (sec < 3600) return "おくれ " + Math.floor(sec / 60) + "分";
  return "おくれ " + Math.floor(sec / 3600) + "時間";
}

/* ---------- 保存（この端末のユーザー情報） ---------- */
function loadMe() {
  try {
    const d = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    S.me.uid = d.uid || "";
    S.me.nick = d.nick || "";
    S.me.room = d.room || "";
  } catch (e) { /* 壊れていたら初期状態 */ }
  if (!S.me.uid) {
    S.me.uid = "u" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    saveMe();
  }
}
function saveMe() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S.me)); } catch (e) {}
}

/* ---------- 通信 ---------- */
async function apiGet(name, params) {
  const q = new URLSearchParams(Object.assign({ uid: S.me.uid }, params || {}));
  const res = await fetch(`${API}/${name}?${q}`, { cache: "no-store" });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { ok: res.ok, status: res.status, data };
}
async function apiPost(name, body) {
  const res = await fetch(`${API}/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ uid: S.me.uid, nick: S.me.nick, room: S.me.room }, body || {})),
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { ok: res.ok, status: res.status, data };
}

/* ===========================================================
   1. はじめの設定（なまえ＋ルーム）
   =========================================================== */
function showSetup(message) {
  $("setup").hidden = false;
  $("app").hidden = true;
  $("nickInput").value = S.me.nick || "";
  $("setupMsg").textContent = message || "";
  stopTimers();
}

async function createRoom() {
  const nick = $("nickInput").value.trim();
  if (!nick) return ($("setupMsg").textContent = "なまえを入れてください");
  S.me.nick = nick; saveMe();
  $("createRoomBtn").disabled = true;
  const { ok, data } = await apiPost("room", {});
  $("createRoomBtn").disabled = false;
  if (!ok) return ($("setupMsg").textContent = data.message || "ルームを作れませんでした");
  S.me.room = data.room; saveMe();
  enterApp();
  toast("ルーム " + data.room + " を作りました");
}

async function joinRoom() {
  const nick = $("nickInput").value.trim();
  const room = $("roomInput").value.trim().toUpperCase();
  if (!nick) return ($("setupMsg").textContent = "なまえを入れてください");
  if (room.length < 4) return ($("setupMsg").textContent = "ルームコードを入れてください");
  S.me.nick = nick; S.me.room = room; saveMe();
  $("joinRoomBtn").disabled = true;
  const { ok, data } = await apiPost("join", { room });
  $("joinRoomBtn").disabled = false;
  if (!ok) { S.me.room = ""; saveMe(); return ($("setupMsg").textContent = data.message || "参加できませんでした"); }
  enterApp();
  toast("ルーム " + room + " に参加しました");
}

/* ===========================================================
   2. アプリ本体の起動とくり返し更新
   =========================================================== */
function enterApp() {
  $("setup").hidden = true;
  $("app").hidden = false;
  $("roomChip").textContent = "ROOM " + S.me.room;
  $("copyRoom").textContent = S.me.room;
  $("nickEdit").value = S.me.nick;
  switchView("feed");
  refresh();
  startTimers();
}

function startTimers() {
  stopTimers();
  S.timer = setInterval(tickMoment, 1000);
  S.poll = setInterval(() => { if (!document.hidden && S.view !== "capture") refresh(); }, 20000);
}
function stopTimers() {
  clearInterval(S.timer); clearInterval(S.poll);
  S.timer = S.poll = null;
}

async function refresh() {
  if (!S.me.room) return showSetup();
  const { ok, status, data } = await apiGet("state", { room: S.me.room });
  if (!ok) {
    if (status === 404) { S.me.room = ""; saveMe(); showSetup("ルームが見つかりませんでした。作り直すか、コードを確認してください"); }
    return;
  }
  S.state = data;
  S.offset = data.nowTs * 1000 - Date.now();
  if (data.me && data.me.nick && data.me.nick !== S.me.nick) { S.me.nick = data.me.nick; saveMe(); }
  tickMoment();
  renderFeed();
}

/* ---------- モーメント表示（1秒ごと） ---------- */
function tickMoment() {
  const st = S.state;
  if (!st) return;
  const m = st.moment;
  const bar = $("momentBar");
  const action = $("momentAction");
  // モーメント時刻はサーバーが「開くまで」教えてくれない（のぞき見ふせぎ）
  const opened = !!m.opened;
  const secLeft = opened ? m.ts + m.windowSec - Math.floor(now() / 1000) : 0;
  const inWindow = opened && secLeft > 0;

  bar.classList.toggle("open", inWindow && !st.me.posted);
  action.hidden = st.me.posted;
  action.textContent = inWindow ? "いま撮る" : "撮る";

  if (st.me.posted) {
    const mine = (st.posts || []).find((p) => p.mine);
    $("momentIcon").textContent = "✅";
    $("momentTitle").textContent = "今日は投稿ずみ";
    $("momentSub").textContent =
      (mine ? mine.time + " に投稿" : "投稿しました") +
      (mine && mine.lateSec ? "（" + lateLabel(mine.lateSec) + "）" : "") +
      " ・ みんなの投稿 " + st.postedCount + "件";
  } else if (inWindow) {
    $("momentIcon").textContent = "📸";
    $("momentTitle").textContent = "イマドリの時間！";
    $("momentSub").textContent = "のこり " + mmss(secLeft) + " ・ 今の自分を撮ろう";
  } else if (opened) {
    $("momentIcon").textContent = "🕒";
    $("momentTitle").textContent = "今日のモーメントは " + (m.time || "") + " でした";
    $("momentSub").textContent = "いまから投稿すると「おくれ」が付きます";
  } else {
    $("momentIcon").textContent = "⏳";
    $("momentTitle").textContent = "今日のモーメントはまだ";
    $("momentSub").textContent = "9:00〜22:00のどこかで、とつぜん開きます";
  }
}

/* ===========================================================
   3. フィードの表示
   =========================================================== */
function renderFeed() {
  const st = S.state;
  const feed = $("feed");
  if (!st) return;

  $("lockNote").hidden = !st.locked;
  $("lockCount").textContent = !st.locked ? ""
    : st.postedCount > 0
      ? "今日はこのルームで " + st.postedCount + "人が投稿ずみ"
      : "まだ誰も投稿していません";

  const posts = st.posts || [];
  $("feedEmpty").hidden = posts.length > 0;

  feed.innerHTML = posts.map((p) => (p.locked ? lockedCard(p) : postCard(p))).join("");
  bindFeedEvents();
}

function lockedCard(p) {
  return `
  <article class="post locked">
    <div class="post-photo"><div class="lock-big">🔒</div></div>
    <div class="post-meta">
      <span class="who">${esc(p.nick)}</span>
      <span class="when">${esc(p.time)}</span>
      <span class="badge-retake">自分が投稿すると見られます</span>
    </div>
  </article>`;
}

function postCard(p) {
  const rx = (p.reactions || [])
    .map((r) => `<button class="rx ${r.mine ? "mine" : ""}" data-react="${esc(r.emoji)}" data-id="${esc(p.id)}" data-date="${esc(p.date)}">${esc(r.emoji)}<span class="n">${r.count}</span></button>`)
    .join("");
  const emojis = (S.state.emojis || [])
    .map((e) => `<button class="rx" data-react="${esc(e)}" data-id="${esc(p.id)}" data-date="${esc(p.date)}">${esc(e)}</button>`)
    .join("");
  const comments = (p.comments || [])
    .map((c) => `<div class="comment"><span class="cwho">${esc(c.nick)}</span>${esc(c.text)}</div>`)
    .join("");

  return `
  <article class="post" data-id="${esc(p.id)}">
    <div class="post-photo" data-swap>
      <img class="main" src="${esc(p.main)}" alt="" loading="lazy" />
      <img class="inset" src="${esc(p.self)}" alt="" loading="lazy" />
      <div class="hint">タップで入れかえ</div>
      ${p.caption ? `<div class="caption">${esc(p.caption)}</div>` : ""}
    </div>
    <div class="post-meta">
      <span class="who">${esc(p.nick)}${p.mine ? "（じぶん）" : ""}</span>
      <span class="when">${esc(p.time)}</span>
      ${p.lateSec ? `<span class="badge-late">${esc(lateLabel(p.lateSec))}</span>` : ""}
      ${p.retakes ? `<span class="badge-retake">撮り直し${p.retakes}回</span>` : ""}
      ${p.mine ? `<button class="badge-retake" data-del="${esc(p.id)}" data-date="${esc(p.date)}" style="background:none;border:none;text-decoration:underline">削除</button>` : ""}
    </div>
    <div class="rx-row">${rx}<button class="rx add" data-open-rx>＋</button></div>
    <div class="rx-row rx-picker" hidden>${emojis}</div>
    <div class="comments">${comments}</div>
    <form class="comment-form" data-id="${esc(p.id)}" data-date="${esc(p.date)}">
      <input type="text" maxlength="140" placeholder="コメントする" />
      <button type="submit">送信</button>
    </form>
  </article>`;
}

function bindFeedEvents() {
  // 写真タップで外カメラ／自撮りを入れかえ
  document.querySelectorAll("#feed [data-swap]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      if (ev.target.closest("button")) return;
      const main = el.querySelector("img.main");
      const inset = el.querySelector("img.inset");
      const a = main.src; main.src = inset.src; inset.src = a;
    });
  });
  // リアクション
  document.querySelectorAll("#feed [data-react]").forEach((b) => {
    b.addEventListener("click", async () => {
      const r = await apiPost("react", { postId: b.dataset.id, date: b.dataset.date, emoji: b.dataset.react });
      if (!r.ok) return toast(r.data.message || "リアクションできませんでした");
      refresh();
    });
  });
  // ＋でぜんぶの絵文字を出す
  document.querySelectorAll("#feed [data-open-rx]").forEach((b) => {
    b.addEventListener("click", () => {
      const picker = b.closest(".post").querySelector(".rx-picker");
      picker.hidden = !picker.hidden;
    });
  });
  // コメント
  document.querySelectorAll("#feed .comment-form").forEach((f) => {
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const input = f.querySelector("input");
      const text = input.value.trim();
      if (!text) return;
      input.value = "";
      const r = await apiPost("comment", { postId: f.dataset.id, date: f.dataset.date, text });
      if (!r.ok) return toast(r.data.message || "コメントできませんでした");
      refresh();
    });
  });
  // 削除
  document.querySelectorAll("#feed [data-del]").forEach((b) => {
    b.addEventListener("click", async () => {
      if (!confirm("この投稿を削除しますか？")) return;
      const r = await apiPost("delete", { postId: b.dataset.del, date: b.dataset.date });
      if (!r.ok) return toast(r.data.message || "削除できませんでした");
      toast("削除しました");
      refresh();
    });
  });
}

/* ===========================================================
   4. 撮影（外カメラ → 自撮りを続けて撮る）
   =========================================================== */
function newCap() {
  return { stream: null, facing: "environment", main: null, self: null, retakes: 0, busy: false };
}

async function openCapture() {
  S.cap = S.cap || newCap();
  S.cap.main = S.cap.self = null;
  $("capPreview").hidden = true;
  $("capDone").hidden = true;
  $("capFallback").hidden = true;
  $("capControls").hidden = false;
  $("capMsg").textContent = "";
  $("capMsg").className = "msg center";
  $("shutter").disabled = false;
  showCaptureNotice();
  await startLive(S.cap.facing);
}

function showCaptureNotice() {
  const el = $("capNotice");
  const st = S.state;
  const m = st && st.moment;
  if (!m) { el.hidden = true; return; }
  if (st.me.posted) {
    el.hidden = false;
    el.textContent = "今日はもう投稿ずみです。ここで撮り直すと、今の投稿が置きかわります。";
  } else if (!m.opened) {
    el.hidden = false;
    el.textContent = "⏳ まだ今日のモーメントが開いていません。開くまで投稿できません（通知をオンにしておくと見逃しません）。";
  } else if (!m.inWindow) {
    el.hidden = false;
    el.textContent = "🕒 2分の時間を過ぎています。いま投稿すると「おくれ」の印が付きます。";
  } else {
    el.hidden = true;
  }
}

async function startLive(facing) {
  const video = $("video");
  stopLive();
  $("capBadge").textContent = facing === "user" ? "自撮り" : "外カメラ";
  video.classList.toggle("mirror", facing === "user");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showFallback("この端末・ブラウザではカメラを直接使えません");
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facing }, width: { ideal: 1440 }, height: { ideal: 1920 } },
      audio: false,
    });
    S.cap.stream = stream;
    S.cap.facing = facing;
    video.srcObject = stream;
    await video.play().catch(() => {});
    for (let i = 0; i < 60 && !video.videoWidth; i++) await sleep(50);
  } catch (e) {
    const why = e && e.name === "NotAllowedError"
      ? "カメラの使用が許可されませんでした"
      : location.protocol === "http:" && location.hostname !== "localhost"
        ? "カメラは https でしか使えません（スマホはRenderのURLで開いてください）"
        : "カメラを開けませんでした（" + (e && e.name) + "）";
    showFallback(why);
  }
}

function stopLive() {
  if (S.cap && S.cap.stream) {
    S.cap.stream.getTracks().forEach((t) => t.stop());
    S.cap.stream = null;
  }
  $("video").srcObject = null;
}

function showFallback(message) {
  stopLive();
  $("capControls").hidden = true;
  $("capFallback").hidden = false;
  $("capMsg").textContent = message || "";
  $("fallbackState").textContent = "①と②の両方を選ぶと投稿できます";
}

/* 映像の1コマをJPEGのデータURLにする（大きすぎないように縮小） */
function frameToJpeg(source, maxDim, mirror) {
  const sw = source.videoWidth || source.naturalWidth;
  const sh = source.videoHeight || source.naturalHeight;
  if (!sw || !sh) return null;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.round(sw * scale), h = Math.round(sh * scale);
  const c = $("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d");
  ctx.save();
  if (mirror) { ctx.translate(w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(source, 0, 0, w, h);
  ctx.restore();
  let q = 0.72, url = c.toDataURL("image/jpeg", q);
  while (url.length > 1_050_000 && q > 0.34) { q -= 0.12; url = c.toDataURL("image/jpeg", q); }
  return url;
}

function flash() {
  const f = $("capFlash");
  f.classList.remove("go");
  void f.offsetWidth;
  f.classList.add("go");
}

async function shoot() {
  if (!S.cap || S.cap.busy) return;
  S.cap.busy = true;
  $("shutter").disabled = true;
  const video = $("video");
  const first = S.cap.facing;
  const second = first === "user" ? "environment" : "user";
  try {
    // 1枚目（いま映っているカメラ）
    flash();
    S.cap.main = frameToJpeg(video, 1080, first === "user");
    if (!S.cap.main) throw new Error("1枚目を撮れませんでした");

    // 2枚目（反対のカメラへ自動で切り替え）
    $("capBadge").textContent = second === "user" ? "自撮り…" : "外カメラ…";
    await startLive(second);
    if (!S.cap.stream) {            // 切り替え失敗 → 同じカメラで2枚目
      await startLive(first);
      await sleep(400);
    } else {
      await sleep(600);             // 明るさが落ち着くのを待つ
    }
    flash();
    S.cap.self = frameToJpeg($("video"), 760, S.cap.facing === "user");
    if (!S.cap.self) throw new Error("2枚目を撮れませんでした");

    stopLive();
    showPreview();
  } catch (e) {
    $("capMsg").textContent = e.message || "撮影に失敗しました";
  } finally {
    S.cap.busy = false;
    $("shutter").disabled = false;
  }
}

function showPreview() {
  $("previewMain").src = S.cap.main;
  $("previewSelf").src = S.cap.self;
  $("capPreview").hidden = false;
  $("capControls").hidden = true;
  $("capDone").hidden = false;
  $("retakeNote").textContent = S.cap.retakes ? "撮り直し " + S.cap.retakes + " 回" : "";
  const st = S.state;
  const m = st && st.moment;
  if (m && m.opened) {
    const left = m.ts + m.windowSec - Math.floor(now() / 1000);
    $("capTimer").hidden = left <= 0;
    if (left > 0) $("capTimer").textContent = "のこり " + mmss(left);
  } else {
    $("capTimer").hidden = true;
  }
}

async function retake() {
  S.cap.retakes++;
  $("capPreview").hidden = true;
  $("capDone").hidden = true;
  $("capControls").hidden = false;
  await startLive(S.cap.facing === "user" ? "user" : "environment");
}

async function submitPost() {
  if (!S.cap || !S.cap.main || !S.cap.self) return toast("先に写真を撮ってください");
  $("postBtn").disabled = true;
  $("capMsg").className = "msg center";
  $("capMsg").textContent = "送信中…";
  const r = await apiPost("post", {
    main: S.cap.main, self: S.cap.self,
    caption: $("captionInput").value.trim(),
    retakes: S.cap.retakes,
  });
  $("postBtn").disabled = false;
  if (!r.ok) {
    $("capMsg").textContent = r.data.message || "投稿できませんでした";
    return;
  }
  $("captionInput").value = "";
  S.cap = newCap();
  toast(r.data.lateSec ? "投稿しました（" + lateLabel(r.data.lateSec) + "）" : "投稿しました！");
  switchView("feed");
  await refresh();
}

/* ---------- 写真を選ぶ方式（カメラが使えないとき） ---------- */
function fileToJpeg(file, maxDim) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error("ファイルがありません"));
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const out = frameToJpeg(img, maxDim, false);
      URL.revokeObjectURL(url);
      out ? resolve(out) : reject(new Error("画像を読めませんでした"));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("画像を読めませんでした")); };
    img.src = url;
  });
}

async function onPickFile(which, input) {
  try {
    const url = await fileToJpeg(input.files[0], which === "main" ? 1080 : 760);
    S.cap = S.cap || newCap();
    S.cap[which] = url;
    input.closest(".file-btn").classList.add("done");
    if (S.cap.main && S.cap.self) {
      $("capFallback").hidden = true;
      showPreview();
    } else {
      $("fallbackState").textContent = which === "main" ? "次に②の自撮りを選んでください" : "①の外カメラの写真も選んでください";
    }
  } catch (e) {
    $("capMsg").textContent = e.message;
  }
}

/* ===========================================================
   5. 思い出
   =========================================================== */
async function loadMemories() {
  const { ok, data } = await apiGet("memories", { room: S.me.room });
  const grid = $("memGrid");
  if (!ok) { grid.innerHTML = ""; $("memEmpty").hidden = false; return; }
  const items = data.items || [];
  $("memEmpty").hidden = items.length > 0;
  grid.innerHTML = items.map((p) => `
    <div class="mem-cell">
      <img src="${esc(p.main)}" alt="" loading="lazy" />
      <div class="d">${esc(p.date.slice(5))} ${esc(p.time)}</div>
    </div>`).join("");
}

/* ===========================================================
   6. 画面の切り替え
   =========================================================== */
function switchView(name) {
  S.view = name;
  $("feedView").hidden = name !== "feed";
  $("captureView").hidden = name !== "capture";
  $("memView").hidden = name !== "mem";
  document.querySelectorAll(".tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.view === name));
  if (name !== "capture") stopLive();
  if (name === "capture") openCapture();
  if (name === "mem") loadMemories();
}

/* ===========================================================
   7. 通知（Web Push）
   =========================================================== */
function b64ToUint8(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const s = (b64 + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(s);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent);
const isStandalone =
  window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;

async function updatePushState() {
  const el = $("pushState");
  const btn = $("pushBtn");
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    el.textContent = isIOS && !isStandalone
      ? "iPhoneは「ホーム画面に追加」してから開くと通知が使えます"
      : "このブラウザは通知に対応していません";
    btn.disabled = true;
    return;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration("./");
    const sub = reg && (await reg.pushManager.getSubscription());
    if (sub && Notification.permission === "granted") {
      el.textContent = "オン（モーメントが開くと通知が届きます）";
      btn.textContent = "オン";
      btn.disabled = true;
    } else {
      el.textContent = "オフ（いつ開くか分からないので、通知をおすすめ）";
      btn.textContent = "オンにする";
      btn.disabled = false;
    }
  } catch (e) {
    el.textContent = "状態を確認できませんでした";
  }
}

async function enablePush() {
  const msg = $("sheetMsg");
  msg.className = "msg";
  try {
    if (isIOS && !isStandalone) {
      msg.textContent = "iPhoneでは、共有ボタン →「ホーム画面に追加」で開くと通知を使えます";
      return;
    }
    const keyRes = await fetch("/api/push/publicKey").then((r) => r.json());
    if (!keyRes.available || !keyRes.key) {
      msg.textContent = "サーバー側の通知設定（VAPID鍵）がまだです。ローカル起動なら自動で作られます";
      return;
    }
    const reg = await navigator.serviceWorker.register("sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { msg.textContent = "通知が許可されませんでした"; return; }
    const sub =
      (await reg.pushManager.getSubscription()) ||
      (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToUint8(keyRes.key),
      }));
    const r = await apiPost("subscribe", { subscription: sub.toJSON ? sub.toJSON() : sub });
    if (!r.ok) { msg.textContent = r.data.message || "通知の登録に失敗しました"; return; }
    msg.className = "msg ok";
    msg.textContent = "通知をオンにしました";
    updatePushState();
  } catch (e) {
    msg.textContent = "通知の設定に失敗しました：" + (e && e.message);
  }
}

/* ===========================================================
   8. 設定シート
   =========================================================== */
function openSheet() {
  $("sheet").hidden = false;
  $("sheetMsg").textContent = "";
  $("copyRoom").textContent = S.me.room;
  $("nickEdit").value = S.me.nick;
  updatePushState();
}

async function copyRoom() {
  try {
    await navigator.clipboard.writeText(S.me.room);
    toast("ルームコード " + S.me.room + " をコピーしました");
  } catch (e) {
    toast("コード： " + S.me.room);
  }
}

async function saveNick() {
  const v = $("nickEdit").value.trim();
  if (!v || v === S.me.nick) return;
  S.me.nick = v; saveMe();
  await apiPost("join", { room: S.me.room });
  $("roomChip").textContent = "ROOM " + S.me.room;
  toast("なまえを変えました");
  refresh();
}

async function demoNow() {
  if (!confirm("テスト用に、今日のモーメントを「今」にします。よろしいですか？")) return;
  const r = await apiPost("demo", {});
  if (!r.ok) return toast(r.data.message || "できませんでした");
  $("sheet").hidden = true;
  toast("モーメントを開きました！2分以内に撮ろう");
  await refresh();
}

/* ===========================================================
   9. 画面の配線（イベント登録）
   =========================================================== */
function wire() {
  $("createRoomBtn").addEventListener("click", createRoom);
  $("joinRoomBtn").addEventListener("click", joinRoom);
  $("roomInput").addEventListener("keydown", (e) => { if (e.key === "Enter") joinRoom(); });

  $("roomChip").addEventListener("click", copyRoom);
  $("settingsBtn").addEventListener("click", openSheet);
  $("sheetClose").addEventListener("click", () => ($("sheet").hidden = true));
  $("sheet").addEventListener("click", (e) => { if (e.target.id === "sheet") $("sheet").hidden = true; });
  $("copyRoom").addEventListener("click", copyRoom);
  $("nickEdit").addEventListener("change", saveNick);
  $("pushBtn").addEventListener("click", enablePush);
  $("demoBtn").addEventListener("click", demoNow);
  $("leaveBtn").addEventListener("click", () => {
    if (!confirm("ルームを変更します。投稿はサーバーに残ります。よろしいですか？")) return;
    S.me.room = ""; saveMe();
    $("sheet").hidden = true;
    showSetup("なまえとルームを選びなおしてください");
  });

  $("momentAction").addEventListener("click", () => switchView("capture"));
  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => switchView(t.dataset.view)));

  $("shutter").addEventListener("click", shoot);
  $("capCancel").addEventListener("click", () => switchView("feed"));
  $("capFlip").addEventListener("click", async () => {
    S.cap.facing = S.cap.facing === "user" ? "environment" : "user";
    await startLive(S.cap.facing);
  });
  $("retakeBtn").addEventListener("click", retake);
  $("postBtn").addEventListener("click", submitPost);
  $("fileMain").addEventListener("change", (e) => onPickFile("main", e.target));
  $("fileSelf").addEventListener("change", (e) => onPickFile("self", e.target));

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { stopLive(); }
    else if (S.me.room && !$("app").hidden) refresh();
  });

  // 通知をタップして開いたとき、すぐ撮影画面へ
  if (location.hash === "#shoot") setTimeout(() => switchView("capture"), 400);
}

/* ---------- 起動 ---------- */
(function main() {
  loadMe();
  wire();
  S.cap = newCap();
  if (S.me.room && S.me.nick) enterApp();
  else showSetup();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {});
  }
})();
