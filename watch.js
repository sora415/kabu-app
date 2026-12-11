/* ページ監視：画面の動き（フレームワークなし・素のJavaScript） */

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* 外部ページのURLをそのままリンクにする前の安全確認 */
function safeUrl(u) {
  const s = String(u || "");
  return /^https?:\/\//i.test(s) ? s : "";
}

let STATUS = null;
let EDITING_ID = "";

async function api(path, opts) {
  const r = await fetch(path, opts);
  let d = {};
  try { d = await r.json(); } catch (e) { /* 本文が空のとき */ }
  if (!r.ok) throw new Error(d.error || `通信エラー (HTTP ${r.status})`);
  return d;
}

function post(path, body) {
  return api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
}

function showMsg(el, text, kind) {
  el.className = "s-msg " + (kind || "");
  el.innerHTML = text;
  el.classList.remove("s-hide");
}

function hideMsg(el) { el.classList.add("s-hide"); }

/* ------------------------------------------------------------------ */
/* モードごとに入力欄を出し分ける                                      */
/* ------------------------------------------------------------------ */
const MODE_HINT = {
  stock: "商品ページを見て、<b>「カートに入れる」などが出たら</b>通知します。売り切れ→在庫あり に変わった瞬間だけ鳴ります。",
  news: "お知らせ一覧やRSSを見て、<b>新しい記事</b>が出たら通知します。抽選・予約の受付開始を知るのに向いています。",
  price: "商品ページの価格を読み取り、<b>目標価格以下</b>になったら通知します。",
};
const URL_HINT = {
  stock: "買いたい商品の<b>商品ページ</b>のURLを貼ってください。",
  news: "<b>お知らせ一覧</b>のURLを貼ってください。RSSのURL（.xml など）があればそちらが正確です。",
  price: "価格が書いてある<b>商品ページ</b>のURLを貼ってください。",
};

function applyMode() {
  const m = $("f_mode").value;
  $("modeHint").innerHTML = MODE_HINT[m] || "";
  $("urlHint").innerHTML = URL_HINT[m] || "";
  $("row_keywords").classList.toggle("s-hide", m !== "news");
  $("row_exclude").classList.toggle("s-hide", m !== "news");
  $("row_target").classList.toggle("s-hide", m !== "price");
  if (m === "news" && !$("f_keywords").value) {
    $("f_keywords").value = (STATUS && STATUS.news_keywords || []).join(", ");
  }
}

/* ------------------------------------------------------------------ */
/* 状態                                                               */
/* ------------------------------------------------------------------ */
async function loadStatus() {
  try {
    STATUS = await api("/api/watch/status");
  } catch (e) {
    $("statusText").textContent = "状態を取得できませんでした: " + e.message;
    return;
  }
  const lines = [];
  lines.push(`監視中: <b>${STATUS.enabled}件</b>（登録 ${STATUS.watches}件／最大 ${STATUS.max_watches}件）`);
  lines.push(`サーバーは<b>${STATUS.loop_min}分ごと</b>に見回り、各ページは設定した間隔で確認します。`);

  if (STATUS.discord_ready) {
    lines.push("✅ Discordに通知します");
  } else if (STATUS.push_ready) {
    lines.push("⚠️ Discord未設定です。下の<b>⚙️ Discord通知の設定</b>を開いて登録すると、確実に届くようになります。");
  } else {
    lines.push("⚠️ 通知先がまだありません。下の<b>⚙️ Discord通知の設定</b>を開いてください。");
  }
  $("statusText").innerHTML = lines.join("<br>");
}

async function loadConfig() {
  let st = {};
  try { st = await api("/api/sedori/config"); } catch (e) { return; }
  const badge = $("cfgState");
  if (st.discord_ready) {
    badge.textContent = "設定済み " + (st.discord_masked || "");
    $("c_discord").placeholder = "設定済み（変えるときだけ入力）";
  } else {
    badge.textContent = "未設定";
    $("cfgCard").open = true;
  }
  if (st.discord_from_env) {
    showMsg($("cfgMsg"), "このサーバーは環境変数 <code>DISCORD_WEBHOOK</code> を使っています（画面の入力より優先）。", "");
  }
}

async function saveConfig() {
  const msg = $("cfgMsg");
  const v = $("c_discord").value.trim();
  if (!v) { showMsg(msg, "❌ ウェブフックURLを貼り付けてください。", "err"); return; }
  try {
    await post("/api/sedori/config", { discord_webhook: v });
    $("c_discord").value = "";
    showMsg(msg, "✅ 保存しました。「📨 テスト送信」で届くか確かめてください。", "ok");
    await loadConfig();
    await loadStatus();
  } catch (e) {
    showMsg(msg, "❌ " + esc(e.message), "err");
  }
}

async function testDiscord() {
  const msg = $("cfgMsg");
  showMsg(msg, "送信中…", "");
  try {
    await post("/api/watch/discord-test");
    showMsg(msg, "✅ 送りました。Discordを確認してください。", "ok");
  } catch (e) {
    showMsg(msg, "❌ " + esc(e.message), "err");
  }
}

/* ------------------------------------------------------------------ */
/* フォーム                                                           */
/* ------------------------------------------------------------------ */
function readForm() {
  return {
    id: EDITING_ID,
    mode: $("f_mode").value,
    name: $("f_name").value.trim(),
    url: $("f_url").value.trim(),
    keywords: $("f_keywords").value,
    exclude: $("f_exclude").value,
    target: $("f_target").value,
    interval_min: $("f_interval").value,
  };
}

function resetForm() {
  EDITING_ID = "";
  $("f_name").value = "";
  $("f_url").value = "";
  $("f_keywords").value = "";
  $("f_exclude").value = "";
  $("f_target").value = "";
  $("f_interval").value = "10";
  $("editBadge").textContent = "";
  $("cancelEdit").classList.add("s-hide");
  $("saveBtn").textContent = "💾 保存して監視を始める";
  hideMsg($("formMsg"));
  applyMode();
}

function editWatch(w) {
  EDITING_ID = w.id;
  $("f_mode").value = w.mode;
  $("f_name").value = w.name;
  $("f_url").value = w.url;
  $("f_keywords").value = (w.keywords || []).join(", ");
  $("f_exclude").value = (w.exclude || []).join(", ");
  $("f_target").value = w.target || "";
  $("f_interval").value = String(w.interval_min || 10);
  $("editBadge").textContent = "編集中";
  $("cancelEdit").classList.remove("s-hide");
  $("saveBtn").textContent = "💾 上書き保存";
  applyMode();
  window.scrollTo({ top: $("f_mode").getBoundingClientRect().top + window.scrollY - 80, behavior: "smooth" });
}

async function testWatch() {
  const msg = $("formMsg");
  const btn = $("testBtn");
  if (!$("f_url").value.trim()) { showMsg(msg, "❌ URLを入れてください。", "err"); return; }
  btn.disabled = true;
  showMsg(msg, "確認中…（10秒ほどかかります）", "");
  try {
    const r = await post("/api/watch/test", { watch: readForm() });
    if (r.error) { showMsg(msg, "❌ " + esc(r.error), "err"); return; }
    let html = (r.ok ? "✅ " : "⚠️ ") + "いま、このページはこう見えています：<br><b>" + esc(r.summary) + "</b>";
    if (r.samples && r.samples.length) {
      html += "<br><br>条件に合った例：<ul style='padding-left:1.1em;margin:4px 0'>";
      for (const s of r.samples) {
        const u = safeUrl(s.url);
        const t = esc(String(s.title).slice(0, 90));
        html += "<li>" + (u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${t}</a>` : t) + "</li>";
      }
      html += "</ul>";
    }
    if (!r.ok) html += "<br>このままだと通知できません。URLを見直すか、別のモードを試してください。";
    showMsg(msg, html, r.ok ? "ok" : "warn");
  } catch (e) {
    showMsg(msg, "❌ " + esc(e.message), "err");
  } finally {
    btn.disabled = false;
  }
}

async function saveWatch() {
  const msg = $("formMsg");
  const btn = $("saveBtn");
  btn.disabled = true;
  try {
    await post("/api/watch/save", { watch: readForm() });
    resetForm();
    showMsg($("formMsg"), "✅ 保存しました。次の見回りから監視を始めます。", "ok");
    await Promise.all([loadList(), loadStatus()]);
  } catch (e) {
    showMsg(msg, "❌ " + esc(e.message), "err");
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* 一覧                                                               */
/* ------------------------------------------------------------------ */
const MODE_LABEL = { stock: "在庫", news: "お知らせ・抽選", price: "価格" };

let WATCHES = [];

async function loadList() {
  let d;
  try { d = await api("/api/watch/list"); } catch (e) { return; }
  WATCHES = d.watches || [];
  $("listCount").textContent = WATCHES.length ? `${WATCHES.length}件` : "";
  const box = $("list");
  if (!WATCHES.length) {
    box.innerHTML = '<p class="s-empty">まだありません。上の「➕ 監視するページを追加」から登録してください。</p>';
    return;
  }
  box.innerHTML = WATCHES.map((w) => {
    const u = safeUrl(w.url);
    const host = u ? new URL(u).hostname : "";
    const when = w.last_checked ? w.last_checked.replace("T", " ").slice(5, 16) : "未確認";
    const mark = w.last_ok ? "" : "⚠️ ";
    const cond = w.mode === "price" ? `目標 ${Number(w.target).toLocaleString("ja-JP")}円以下`
      : w.mode === "news" ? `言葉: ${esc((w.keywords || []).join("・") || "すべて")}` : "在庫あり で通知";
    return `<div class="s-watch" data-id="${esc(w.id)}">
      <div class="wh">
        <span class="wn">${w.enabled ? "" : "⏸ "}${esc(w.name)}</span>
        <span class="s-count">${MODE_LABEL[w.mode] || w.mode} / ${w.interval_min}分</span>
      </div>
      <div class="wc">
        ${cond}<br>
        ${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(host)}</a>` : esc(w.url)}<br>
        ${mark}${esc(w.last_result)} <span class="s-count">(${esc(when)})</span>
      </div>
      <div class="wb">
        <button data-act="edit">編集</button>
        <button data-act="toggle">${w.enabled ? "一時停止" : "再開"}</button>
        <button data-act="del" class="del">削除</button>
      </div>
    </div>`;
  }).join("");
}

$("list").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.closest(".s-watch").dataset.id;
  const w = WATCHES.find((x) => x.id === id);
  if (!w) return;
  if (btn.dataset.act === "edit") { editWatch(w); return; }
  if (btn.dataset.act === "toggle") {
    await post("/api/watch/toggle", { id, enabled: !w.enabled });
  } else if (btn.dataset.act === "del") {
    if (!confirm(`「${w.name}」の監視をやめますか？`)) return;
    await post("/api/watch/delete", { id });
  }
  await Promise.all([loadList(), loadStatus()]);
});

/* ------------------------------------------------------------------ */
/* 見つけたもの                                                        */
/* ------------------------------------------------------------------ */
const KIND_ICON = { restock: "🎉", price: "💰", news: "📢" };

async function loadHits() {
  let d;
  try { d = await api("/api/watch/hits"); } catch (e) { return; }
  const hits = d.hits || [];
  $("hitCount").textContent = hits.length ? `${hits.length}件` : "";
  const box = $("hits");
  if (!hits.length) {
    box.innerHTML = '<p class="s-empty">まだありません。見つかるとここと通知に出ます。</p>';
    return;
  }
  box.innerHTML = hits.slice(0, 60).map((h) => {
    const u = safeUrl(h.url);
    const when = String(h.found_at || "").replace("T", " ").slice(5, 16);
    const body = esc(String(h.detail || "")).replace(/\n/g, "<br>");
    return `<div class="s-hit">
      <div class="hb">
        <div class="hn">${KIND_ICON[h.kind] || "🔔"} ${esc(h.watch_name || "")} <span class="s-count">${esc(when)}</span></div>
        <div class="ht">${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${body}</a>` : body}</div>
      </div>
    </div>`;
  }).join("");
}

/* ------------------------------------------------------------------ */
/* 今すぐ確認 / スマホ通知                                             */
/* ------------------------------------------------------------------ */
async function checkNow() {
  const btn = $("checkBtn");
  const hint = $("statusHint");
  btn.disabled = true;
  showMsg(hint, "確認中…（ページ数ぶん時間がかかります）", "");
  try {
    const r = await post("/api/watch/check");
    let t = `確認 ${r.checked}件 / 新着 ${r.found}件 / 通知 ${r.sent}通`;
    if (r.notes && r.notes.length) t += "<br>" + r.notes.map((n) => "・" + esc(n)).join("<br>");
    showMsg(hint, t, r.found ? "ok" : "");
    await Promise.all([loadList(), loadHits()]);
  } catch (e) {
    showMsg(hint, "❌ " + esc(e.message), "err");
  } finally {
    btn.disabled = false;
  }
}

function b64ToUint8(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

async function enablePush() {
  const hint = $("statusHint");
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      throw new Error("この端末/ブラウザは通知に対応していません。iPhoneの場合は、Safariの共有メニューから「ホーム画面に追加」してから開いてください。");
    }
    const key = await api("/api/push/publicKey");
    if (!key.available) throw new Error("サーバー側の通知設定（VAPIDキー）がまだです。Discordをお使いください。");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("通知が許可されませんでした。端末の設定から許可してください。");
    const reg = await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToUint8(key.key),
      });
    }
    await post("/api/sedori/subscribe", { subscription: sub });
    showMsg(hint, "✅ スマホ通知を登録しました。", "ok");
    await loadStatus();
  } catch (e) {
    showMsg(hint, "❌ " + esc(e.message), "err");
  }
}

/* ------------------------------------------------------------------ */
/* 起動                                                               */
/* ------------------------------------------------------------------ */
$("f_mode").addEventListener("change", applyMode);
$("cfgSave").addEventListener("click", saveConfig);
$("cfgTest").addEventListener("click", testDiscord);
$("testBtn").addEventListener("click", testWatch);
$("saveBtn").addEventListener("click", saveWatch);
$("cancelEdit").addEventListener("click", resetForm);
$("checkBtn").addEventListener("click", checkNow);
$("pushBtn").addEventListener("click", enablePush);
$("clearHitsBtn").addEventListener("click", async (ev) => {
  ev.preventDefault();
  if (!confirm("見つけたものの履歴を消します。よろしいですか？")) return;
  await post("/api/watch/hits/clear");
  await loadHits();
});

(async function init() {
  await loadStatus();
  applyMode();
  await Promise.all([loadConfig(), loadList(), loadHits()]);
})();
