/* 転売ウォッチ：画面の動き（フレームワークなし・素のJavaScript） */

const $ = (id) => document.getElementById(id);
const yen = (n) => (Number(n) || 0).toLocaleString("ja-JP") + "円";
const sign = (n) => (Number(n) >= 0 ? "+" : "") + (Number(n) || 0).toLocaleString("ja-JP") + "円";

/* 外部サイトの商品名をそのまま埋め込まないための安全処理 */
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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

function showMsg(el, text, kind) {
  el.className = "s-msg " + (kind || "");
  el.innerHTML = text;
  el.classList.remove("s-hide");
}

/* ------------------------------------------------------------------ */
/* 状態の表示                                                          */
/* ------------------------------------------------------------------ */
async function loadStatus() {
  try {
    STATUS = await api("/api/sedori/status");
  } catch (e) {
    $("statusText").textContent = "状態を取得できませんでした: " + e.message;
    return;
  }

  const g = $("f_genre");
  if (!g.options.length) {
    for (const [key, v] of Object.entries(STATUS.genres || {})) {
      const o = document.createElement("option");
      o.value = key;
      o.textContent = v.label;
      g.appendChild(o);
    }
    applyGenre();
  }

  const lines = [];
  lines.push(`巡回: <b>${STATUS.interval_min}分ごと</b>　監視中: <b>${STATUS.watches}件</b>`);

  if (!STATUS.yahoo_ready) {
    lines.push("⚠️ まだ検索できません。下の<b>⚙️ APIキーの設定</b>を開いて、Yahoo!のアプリケーションIDを入れてください。");
  } else if (!STATUS.rakuten_ready) {
    lines.push("✅ Yahoo!ショッピングを検索します（楽天IDは未設定・任意なのでこのままでOK）");
  } else {
    lines.push("✅ Yahoo!ショッピング＋楽天市場を検索します");
  }
  lines.push(STATUS.push_ready
    ? `通知: 準備OK（登録済み ${STATUS.subscribers} 台）`
    : "通知: サーバー側のVAPIDキーが未設定です");
  $("statusText").innerHTML = lines.join("<br>");
}

/* ------------------------------------------------------------------ */
/* APIキーの設定                                                       */
/* ------------------------------------------------------------------ */
async function loadConfig(initial) {
  let c;
  try { c = await api("/api/sedori/config"); } catch (e) { return; }
  const parts = [];
  const label = (name, ready, masked, fromEnv) => {
    if (!ready) return name + " 未設定";
    const detail = [masked === "設定済み" ? "" : masked, fromEnv ? "環境変数" : ""]
      .filter(Boolean).join(" / ");
    return name + " 設定済み" + (detail ? `（${detail}）` : "");
  };
  parts.push(label("Yahoo!", c.yahoo_ready, esc(c.yahoo_masked), c.yahoo_from_env));
  if (c.rakuten_ready) parts.push(label("楽天", true, esc(c.rakuten_masked), c.rakuten_from_env));
  if (c.discord_ready) parts.push(label("Discord", true, esc(c.discord_masked), c.discord_from_env));
  $("cfgState").textContent = "— " + parts.join(" ／ ");
  /* 最初の表示のときだけ開閉を決める。
     保存直後に畳むと「保存しました」が隠れてしまうため。 */
  if (initial) $("cfgCard").open = !c.yahoo_ready;
  if (c.yahoo_from_env) {
    $("c_yahoo").disabled = true;
    $("c_yahoo").placeholder = "環境変数 YAHOO_APPID が優先されています";
  }
  if (c.discord_from_env) {
    $("c_discord").disabled = true;
    $("c_discord").placeholder = "環境変数 DISCORD_WEBHOOK が優先されています";
  } else if (c.discord_ready) {
    $("c_discord").placeholder = "設定済み（変えるときだけ入力）";
  }
}

async function saveConfig() {
  const y = $("c_yahoo").value.trim();
  const r = $("c_rakuten").value.trim();
  const d = $("c_discord").value.trim();
  if (!y && !r && !d) {
    showMsg($("cfgMsg"), "入力してから保存してください。", "err");
    return;
  }
  $("cfgSave").disabled = true;
  try {
    const body = {};
    if (y) body.yahoo_appid = y;
    if (r) body.rakuten_appid = r;
    if (d) body.discord_webhook = d;
    await api("/api/sedori/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    $("c_yahoo").value = "";
    $("c_rakuten").value = "";
    $("c_discord").value = "";
    showMsg($("cfgMsg"), "✅ 保存しました。そのまま検索できます。", "ok");
    await Promise.all([loadConfig(false), loadStatus()]);
  } catch (e) {
    showMsg($("cfgMsg"), "❌ " + esc(e.message), "err");
  } finally {
    $("cfgSave").disabled = false;
  }
}

function applyGenre() {
  const key = $("f_genre").value;
  const g = (STATUS && STATUS.genres && STATUS.genres[key]) || null;
  if (!g) return;
  $("f_ship").value = g.ship;
  $("f_exclude").value = (g.exclude || []).join(", ");
}

/* ------------------------------------------------------------------ */
/* JANコードを探す                                                     */
/* ------------------------------------------------------------------ */
async function lookupJan() {
  const kw = $("f_keyword").value.trim();
  const box = $("lookupResult");
  if (!kw) {
    showMsg($("formMsg"), "先に検索キーワードを入れてください。", "err");
    return;
  }
  box.classList.remove("s-hide");
  box.innerHTML = '<div class="s-empty" style="padding:12px">検索中…</div>';

  let d;
  try {
    d = await api("/api/sedori/lookup?keyword=" + encodeURIComponent(kw));
  } catch (e) {
    box.innerHTML = `<div class="s-empty" style="padding:12px">検索に失敗しました: ${esc(e.message)}</div>`;
    return;
  }

  const items = (d.items || []).filter((i) => i.jan);
  if (!items.length) {
    const why = d.error ? esc(d.error) : "この商品にはJANコードが登録されていません";
    box.innerHTML = `<div class="s-empty" style="padding:12px">JAN付きの商品が見つかりませんでした。<br>${why}<br>
      キーワードのまま監視する場合は、<b>想定売値を手で入れてください</b>（精度が上がります）。</div>`;
    return;
  }

  /* 同じJANはまとめて、価格の幅を出す */
  const byJan = new Map();
  for (const it of items) {
    const cur = byJan.get(it.jan) || { jan: it.jan, title: it.title, image: it.image, min: it.price, max: it.price, n: 0 };
    cur.min = Math.min(cur.min, it.price);
    cur.max = Math.max(cur.max, it.price);
    cur.n += 1;
    if (it.title.length < cur.title.length) cur.title = it.title;
    byJan.set(it.jan, cur);
  }

  box.innerHTML =
    '<div class="s-empty" style="padding:10px 11px 4px">タップするとJANコードが入ります</div>' +
    [...byJan.values()].map((p) => `
      <div class="s-lookup-item" data-jan="${esc(p.jan)}" data-title="${esc(p.title)}"
           data-min="${p.min}" data-max="${p.max}">
        ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : '<img alt="">'}
        <div>
          <div class="t">${esc(p.title.slice(0, 70))}</div>
          <div class="m">JAN ${esc(p.jan)}　${yen(p.min)}〜${yen(p.max)}（${p.n}件）</div>
        </div>
      </div>`).join("");

  box.querySelectorAll(".s-lookup-item").forEach((el) => {
    el.addEventListener("click", () => {
      $("f_jan").value = el.dataset.jan;
      if (!$("f_name").value.trim()) $("f_name").value = el.dataset.title.slice(0, 30);
      const min = Number(el.dataset.min), max = Number(el.dataset.max);
      showMsg($("formMsg"),
        `JANコード <b>${esc(el.dataset.jan)}</b> を設定しました。<br>
         このJANの現在の価格帯は <b>${yen(min)}〜${yen(max)}</b> です。<br>
         「目標仕入れ値」はこれより安い金額を、「想定売値」は<b>メルカリで売り切れた価格</b>を見て入れてください。`,
        "ok");
      box.classList.add("s-hide");
    });
  });
}

/* ------------------------------------------------------------------ */
/* フォームの読み書き                                                  */
/* ------------------------------------------------------------------ */
function readForm() {
  return {
    id: EDITING_ID,
    name: $("f_name").value.trim(),
    keyword: $("f_keyword").value.trim(),
    jan: $("f_jan").value.trim(),
    genre: $("f_genre").value,
    target: $("f_target").value,
    sell: $("f_sell").value,
    min_profit: $("f_minprofit").value,
    ship: $("f_ship").value,
    fee_pct: $("f_fee").value,
    min_price: $("f_minprice").value,
    max_rate: $("f_maxrate").value,
    condition: $("f_condition").value,
    require: $("f_require").value,
    exclude: $("f_exclude").value,
  };
}

function fillForm(w) {
  EDITING_ID = w.id || "";
  $("f_name").value = w.name || "";
  $("f_keyword").value = w.keyword || "";
  $("f_jan").value = w.jan || "";
  $("f_genre").value = w.genre || "other";
  $("f_target").value = w.target || "";
  $("f_sell").value = w.sell || "";
  $("f_minprofit").value = w.min_profit != null ? w.min_profit : 1000;
  $("f_ship").value = w.ship != null ? w.ship : "";
  $("f_fee").value = w.fee_pct != null ? w.fee_pct : 10;
  $("f_minprice").value = w.min_price || 0;
  $("f_maxrate").value = w.max_rate || 60;
  $("f_condition").value = w.condition || "any";
  $("f_require").value = (w.require || []).join(", ");
  $("f_exclude").value = (w.exclude || []).join(", ");
  $("saveBtn").textContent = "💾 変更を保存";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function resetForm() {
  EDITING_ID = "";
  ["f_name", "f_keyword", "f_jan", "f_target", "f_sell", "f_require"].forEach((k) => ($(k).value = ""));
  $("f_minprofit").value = 1000;
  $("f_minprice").value = 0;
  $("f_maxrate").value = 60;
  $("f_fee").value = 10;
  $("f_condition").value = "any";
  applyGenre();
  $("saveBtn").textContent = "💾 保存して監視開始";
  $("previewResult").innerHTML = "";
}

/* ------------------------------------------------------------------ */
/* お試し検索                                                          */
/* ------------------------------------------------------------------ */
function renderPreview(d) {
  const box = $("previewResult");
  if (d.warning) {
    box.innerHTML = `<div class="s-msg warn">⚠️ ${esc(d.warning)}</div>`;
    return;
  }
  const exact = d.market_exact
    ? '<span class="s-badge-ok">同一商品の相場</span>'
    : "<b>※参考値</b>（似た商品の中央値なので正確ではありません）";
  const sk = d.skipped || {};
  const cands = d.candidates || [];

  let html = `<div class="s-prev"><div class="sum">
    相場: <b>${yen(d.market)}</b> ${exact}<br>
    利益計算に使った想定売値: <b>${yen(d.sell)}</b><br>
    検索した価格帯: ${yen(d.floor)} 〜 ${yen((d.watch && d.watch.target) || 0)}<br>
    調べた件数: ${d.scanned}件 →
    名前が違う ${sk.word || 0} / 除外ワード ${sk.exclude || 0} / 利益率が高すぎ ${sk.toogood || 0}
    → <b>候補 ${cands.length}件</b>`;
  if (d.notes && d.notes.length) {
    html += `<br><span style="color:var(--muted)">${esc(d.notes.join(" / "))}</span>`;
  }
  html += "</div>";

  if (!cands.length) {
    html += '<div class="s-empty">条件に合う商品は今ありませんでした。目標仕入れ値を上げるか、最低利益を下げてみてください。</div>';
  } else {
    html += cands.slice(0, 10).map((c) => `
      <div class="cand">
        ${c.needs_check ? "⚠️要確認" : "✅"}
        <b>${yen(c.price)}</b> → 利益 <span style="color:var(--up)">${sign(c.profit)}</span>
        (${c.rate}%) <span style="color:var(--muted)">[${esc(c.source)}]</span><br>
        <a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.title.slice(0, 60))}</a>
      </div>`).join("");
    if (cands.some((c) => c.needs_check)) {
      html += '<div class="s-msg warn">⚠️要確認 は利益率が高すぎるものです。<b>同じ名前の別商品</b>（ケース・付属品など）の可能性が高いので、リンクを開いて確認してください。通知は飛びません。</div>';
    }
  }
  box.innerHTML = html + "</div>";
}

async function preview() {
  const f = readForm();
  if (!f.keyword && !f.jan) {
    showMsg($("formMsg"), "検索キーワードかJANコードを入れてください。", "err");
    return;
  }
  if (!Number(f.target)) {
    showMsg($("formMsg"), "目標仕入れ値を入れてください。", "err");
    return;
  }
  $("formMsg").classList.add("s-hide");
  $("previewBtn").disabled = true;
  $("previewResult").innerHTML = '<div class="s-empty">検索中…（10秒ほどかかります）</div>';
  try {
    const q = new URLSearchParams(f).toString();
    renderPreview(await api("/api/sedori/preview?" + q));
  } catch (e) {
    $("previewResult").innerHTML = `<div class="s-msg err">${esc(e.message)}</div>`;
  } finally {
    $("previewBtn").disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* 保存・一覧・削除                                                    */
/* ------------------------------------------------------------------ */
async function save() {
  const f = readForm();
  $("saveBtn").disabled = true;
  try {
    const d = await api("/api/sedori/watches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ watch: f }),
    });
    showMsg($("formMsg"), `✅ 「${esc(d.watch.name)}」を監視リストに登録しました。`, "ok");
    resetForm();
    await Promise.all([loadWatches(), loadStatus()]);
  } catch (e) {
    showMsg($("formMsg"), esc(e.message), "err");
  } finally {
    $("saveBtn").disabled = false;
  }
}

async function loadWatches() {
  const box = $("watchList");
  let d;
  try {
    d = await api("/api/sedori/watches");
  } catch (e) {
    box.innerHTML = `<div class="s-empty">読み込み失敗: ${esc(e.message)}</div>`;
    return;
  }
  const ws = d.watches || [];
  $("watchCount").textContent = ws.length ? `(${ws.length}件)` : "";
  if (!ws.length) {
    box.innerHTML = '<div class="s-empty">まだありません。上のフォームから追加してください。<br>最初は<b>JANコードを指定したウォッチ</b>がおすすめです（精度が高い）。</div>';
    return;
  }
  box.innerHTML = ws.map((w) => {
    const how = w.jan ? `JAN ${esc(w.jan)}` : `キーワード「${esc(w.keyword)}」`;
    const sell = w.sell ? yen(w.sell) : "自動（相場の参考値）";
    const warn = (!w.jan && !w.sell)
      ? '<br><span style="color:#e8b457">⚠️ JANも想定売値も未設定のため、履歴に残すだけで通知はしません</span>'
      : "";
    return `<div class="s-watch">
      <div class="wh"><span class="wn">${esc(w.name)}</span>
        <span style="font-size:11px;color:var(--muted)">${esc((STATUS.genres[w.genre] || {}).label || w.genre)}</span></div>
      <div class="wc">
        ${how}<br>
        目標仕入れ値 <b>${yen(w.target)}</b> 以下 ／ 想定売値 ${sell}<br>
        最低利益 ${yen(w.min_profit)} ／ 送料 ${yen(w.ship)} ／ 手数料 ${w.fee_pct}%${warn}
      </div>
      <div class="wb">
        <button data-act="test" data-id="${esc(w.id)}">🧪 今すぐ試す</button>
        <button data-act="edit" data-id="${esc(w.id)}">✏️ 編集</button>
        <button data-act="del" class="del" data-id="${esc(w.id)}">🗑 削除</button>
      </div>
    </div>`;
  }).join("");

  box.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", () => handleWatchAction(b.dataset.act, b.dataset.id, ws));
  });
}

async function handleWatchAction(act, id, ws) {
  const w = ws.find((x) => x.id === id);
  if (!w) return;
  if (act === "edit") { fillForm(w); return; }
  if (act === "del") {
    if (!confirm(`「${w.name}」を削除します。よろしいですか？`)) return;
    try {
      await api("/api/sedori/watches/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      await Promise.all([loadWatches(), loadStatus()]);
    } catch (e) { alert("削除に失敗しました: " + e.message); }
    return;
  }
  if (act === "test") {
    fillForm(w);
    await preview();
  }
}

/* ------------------------------------------------------------------ */
/* 見つかった商品                                                      */
/* ------------------------------------------------------------------ */
async function loadHits() {
  const box = $("hitList");
  let d;
  try {
    d = await api("/api/sedori/hits");
  } catch (e) {
    box.innerHTML = `<div class="s-empty">読み込み失敗: ${esc(e.message)}</div>`;
    return;
  }
  const hits = d.hits || [];
  if (!hits.length) {
    box.innerHTML = '<div class="s-empty">まだ見つかっていません。<br>「⚡ 今すぐ探す」を押すか、巡回を待ってください。</div>';
    return;
  }
  box.innerHTML = hits.slice(0, 50).map((h) => `
    <div class="s-hit ${h.needs_check ? "check" : ""}">
      ${h.image ? `<img src="${esc(h.image)}" alt="" loading="lazy">` : '<img alt="">'}
      <div class="hb">
        <div class="hn">${esc(h.watch_name)} ${h.needs_check ? "⚠️要確認" : ""}</div>
        <div class="ht">${esc(h.title)}</div>
        <div class="hp">${yen(h.price)} → 利益 <span class="hprofit">${sign(h.profit)}</span> (${h.rate}%)</div>
        <div class="hmeta">
          ${esc(h.source)}${h.shop ? " / " + esc(h.shop.slice(0, 20)) : ""}
          ／ 想定売値 ${yen(h.sell)}${h.market_exact ? "" : "（参考値）"}
          ／ 手数料 ${yen(h.fee)} ＋ 送料 ${yen(h.ship)}<br>
          ${esc(String(h.found_at || "").replace("T", " ").slice(0, 16))}
        </div>
        ${h.needs_check ? '<div class="warnline">利益率が高すぎます。同名の別商品（付属品など）の可能性が高いので必ず確認してください。</div>' : ""}
        <a href="${esc(h.url)}" target="_blank" rel="noopener">商品ページを開く →</a>
      </div>
    </div>`).join("");
}

/* ------------------------------------------------------------------ */
/* 今すぐ探す／通知の購読                                              */
/* ------------------------------------------------------------------ */
async function checkNow() {
  const btn = $("checkBtn");
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = "探しています…";
  try {
    const r = await api("/api/sedori/check", { method: "POST" });
    let m = `巡回しました：${r.watches}件を調べて、新しい商品 <b>${r.found}件</b>、通知 ${r.sent}通。`;
    if (r.needs_check) m += `<br>うち ${r.needs_check}件 は⚠️要確認（通知していません）。`;
    if (r.notes && r.notes.length) m += `<br><span style="color:var(--muted)">${esc(r.notes.join(" / "))}</span>`;
    showMsg($("statusHint"), m, r.found ? "ok" : "");
    await loadHits();
  } catch (e) {
    showMsg($("statusHint"), esc(e.message), "err");
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

function b64ToUint8(base64) {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

async function enablePush() {
  const hint = $("statusHint");
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      throw new Error("この端末/ブラウザは通知に対応していません。iPhoneの場合は、Safariの共有メニューから「ホーム画面に追加」してから開いてください。");
    }
    const key = await api("/api/push/publicKey");
    if (!key.available) throw new Error("サーバー側の通知設定（VAPIDキー）がまだです。");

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
    await api("/api/sedori/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: sub }),
    });
    showMsg(hint, "✅ 通知を登録しました。アプリを閉じていても、商品が見つかると通知が届きます。", "ok");
    await loadStatus();
  } catch (e) {
    showMsg(hint, "❌ " + esc(e.message), "err");
  }
}

/* ------------------------------------------------------------------ */
/* 起動                                                               */
/* ------------------------------------------------------------------ */
$("cfgSave").addEventListener("click", saveConfig);
$("f_genre").addEventListener("change", applyGenre);
$("lookupBtn").addEventListener("click", lookupJan);
$("previewBtn").addEventListener("click", preview);
$("saveBtn").addEventListener("click", save);
$("checkBtn").addEventListener("click", checkNow);
$("pushBtn").addEventListener("click", enablePush);
$("clearHitsBtn").addEventListener("click", async () => {
  if (!confirm("発見履歴を消します。よろしいですか？")) return;
  await api("/api/sedori/hits/clear", { method: "POST" });
  loadHits();
});

(async function init() {
  await loadStatus();
  await Promise.all([loadConfig(true), loadWatches(), loadHits()]);
})();
