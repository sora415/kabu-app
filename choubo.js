/* ======================================================================
   帳簿（レシート登録・在庫管理・確定申告）
   ----------------------------------------------------------------------
   ・データはこの端末のブラウザの中（localStorage）に保存します。
     サーバーには一切送りません＝再デプロイでも消えません。
   ・レシート写真だけは容量が大きいので IndexedDB に入れます。
   ・バックアップ（書き出し／復元）は「⚙️ 設定」タブから。
   ====================================================================== */
(function () {
  "use strict";

  // ====================================================================
  // 1. 決まりごと（科目・販売先・手数料）
  // ====================================================================

  /* 経費の科目。確定申告の用紙（収支内訳書・青色申告決算書）と同じ言葉。
     よく使う順に並べてある。 */
  var CATEGORIES = [
    { v: "荷造運賃",   t: "荷造運賃（発送の送料・梱包材）" },
    { v: "支払手数料", t: "支払手数料（販売手数料・振込手数料）" },
    { v: "通信費",     t: "通信費（スマホ・ネット回線）" },
    { v: "消耗品費",   t: "消耗品費（10万円未満の備品・文具）" },
    { v: "旅費交通費", t: "旅費交通費（仕入れの電車代・ガソリン代）" },
    { v: "水道光熱費", t: "水道光熱費（電気・水道・ガス）" },
    { v: "地代家賃",   t: "地代家賃（家賃・倉庫代・駐車場代）" },
    { v: "広告宣伝費", t: "広告宣伝費（出品の宣伝費）" },
    { v: "新聞図書費", t: "新聞図書費（本・資料・有料情報）" },
    { v: "租税公課",   t: "租税公課（事業税・印紙代）" },
    { v: "接待交際費", t: "接待交際費（打合せ・手土産）" },
    { v: "損害保険料", t: "損害保険料（事業用の保険）" },
    { v: "修繕費",     t: "修繕費（機材の修理）" },
    { v: "福利厚生費", t: "福利厚生費" },
    { v: "外注工賃",   t: "外注工賃（人に頼んだ作業代）" },
    { v: "給料賃金",   t: "給料賃金（人を雇った場合）" },
    { v: "利子割引料", t: "利子割引料（借入金の利息）" },
    { v: "雑費",       t: "雑費（どれにも当てはまらない物）" }
  ];

  /* 科目を選んだときに出す、初心者向けのひとこと説明 */
  var CAT_HINT = {
    "荷造運賃": "お客さんへ送るときの送料・ダンボール・プチプチ・ガムテープなど。<b>仕入れのときの送料は仕入れ画面</b>で入れてください。",
    "支払手数料": "メルカリなどの販売手数料・振込手数料。<b>売れた物の手数料は「売れた」登録で自動集計</b>されるので、ここには入れないでください（二重になります）。",
    "通信費": "スマホ代・自宅のネット回線代。自分用にも使っているなら「仕事で使った割合」を下げてください（例: 30〜50）。",
    "消耗品費": "1個10万円未満の物。プリンター・カメラ・棚・文具など。10万円以上は減価償却になるので税務署に相談を。",
    "旅費交通費": "仕入れに行った電車代・バス代・高速代・ガソリン代・駐車場代。",
    "水道光熱費": "自宅兼事務所なら、仕事で使う部屋の面積や時間の割合で按分します（例: 10〜20）。",
    "地代家賃": "自宅家賃なら、仕事で使う面積の割合で按分します（例: 10〜25）。",
    "広告宣伝費": "出品を目立たせる有料オプションなど。",
    "新聞図書費": "相場を調べる本・有料サイト・セミナー資料など。",
    "租税公課": "個人事業税・収入印紙・固定資産税など。<b>所得税と住民税は経費になりません。</b>",
    "接待交際費": "取引先との飲食・手土産。個人の飲食は経費になりません。",
    "損害保険料": "商品や機材にかけた保険。自分の生命保険は経費ではなく所得控除です。",
    "修繕費": "パソコンや機材の修理代。",
    "福利厚生費": "従業員がいる場合のみ。ひとり事業主の自分用は経費になりません。",
    "外注工賃": "撮影や梱包を人に頼んだときの代金。",
    "給料賃金": "家族以外の従業員の給料。家族へ払う場合は事前の届出が必要です。",
    "利子割引料": "事業用の借入金の利息部分のみ（元本の返済は経費ではありません）。",
    "雑費": "どの科目にも当てはまらない物。金額が大きくなるなら科目を分けた方が無難です。"
  };

  /* 販売先ごとの販売手数料（％）の初期値。設定タブで変更できる。 */
  var DEFAULT_FEES = {
    "メルカリ": 10,
    "ヤフオク!": 10,
    "ラクマ": 4.5,
    "Amazon": 15,
    "PayPayフリマ": 5,
    "eBay": 13,
    "実店舗・手渡し": 0,
    "その他": 0
  };

  var STATUS_LABEL = { zaiko: "在庫中", listed: "出品中", sold: "売れた", haiki: "廃棄・返品" };
  var LS_KEY = "choubo_v1";

  // ====================================================================
  // 2. 小さな道具
  // ====================================================================

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  /* 1234567 → 「1,234,567」 */
  function yen(n) {
    var v = Math.round(Number(n) || 0);
    var sign = v < 0 ? "-" : "";
    return sign + Math.abs(v).toLocaleString("ja-JP");
  }
  function yenc(n) { return yen(n) + " 円"; }

  function num(v, def) {
    var n = parseFloat(v);
    return isFinite(n) ? n : (def || 0);
  }
  function intv(v, def) {
    var n = parseInt(String(v).replace(/[^\d-]/g, ""), 10);
    return isFinite(n) ? n : (def || 0);
  }

  function todayStr() {
    var d = new Date();
    var m = String(d.getMonth() + 1).padStart(2, "0");
    var dd = String(d.getDate()).padStart(2, "0");
    return d.getFullYear() + "-" + m + "-" + dd;
  }
  function thisYear() { return new Date().getFullYear(); }

  /* 「2026-12-23」→「12/23」 */
  function md(s) {
    if (!s || s.length < 10) return s || "";
    return Number(s.slice(5, 7)) + "/" + Number(s.slice(8, 10));
  }
  function yearOf(s) { return (s || "").slice(0, 4); }

  /* 2つの日付の差（日数） */
  function daysBetween(a, b) {
    var ta = Date.parse(a + "T00:00:00");
    var tb = Date.parse(b + "T00:00:00");
    if (!isFinite(ta) || !isFinite(tb)) return 0;
    return Math.round((tb - ta) / 86400000);
  }

  function newId(prefix) {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function showMsg(el, text, kind) {
    if (!el) return;
    el.className = "s-msg " + (kind || "");
    el.innerHTML = text;
    el.classList.remove("s-hide");
  }
  function hideMsg(el) { if (el) el.classList.add("s-hide"); }

  /* ファイルとして保存させる */
  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  /* CSV（Excelで文字化けしないようBOMを付ける） */
  function toCsv(rows) {
    return "\ufeff" + rows.map(function (r) {
      return r.map(function (c) {
        var s = String(c == null ? "" : c);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(",");
    }).join("\r\n");
  }
  function saveCsv(name, rows) {
    download(name, toCsv(rows), "text/csv;charset=utf-8");
  }

  function bytesLabel(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + " KB";
    return (n / 1024 / 1024).toFixed(1) + " MB";
  }

  // ====================================================================
  // 3. データの保存（localStorage）
  // ====================================================================

  var DB = { v: 1, receipts: [], items: [], settings: {} };

  function load() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) {
        var o = JSON.parse(raw);
        DB.receipts = Array.isArray(o.receipts) ? o.receipts : [];
        DB.items = Array.isArray(o.items) ? o.items : [];
        DB.settings = (o.settings && typeof o.settings === "object") ? o.settings : {};
      }
    } catch (e) {
      console.error("帳簿データを読めませんでした", e);
    }
    if (!DB.settings.fees) DB.settings.fees = {};
    Object.keys(DEFAULT_FEES).forEach(function (k) {
      if (typeof DB.settings.fees[k] !== "number") DB.settings.fees[k] = DEFAULT_FEES[k];
    });
  }

  function save() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(DB));
      return true;
    } catch (e) {
      alert("保存できませんでした。ブラウザの保存容量がいっぱいかもしれません。\n設定タブからバックアップを保存して、古いレシート写真を減らしてください。\n\n" + e);
      return false;
    }
  }

  // ====================================================================
  // 4. レシート写真の保存（IndexedDB）
  // ====================================================================

  var idbOk = ("indexedDB" in window);

  function idb() {
    return new Promise(function (res, rej) {
      var req = indexedDB.open("choubo_photos", 1);
      req.onupgradeneeded = function () {
        if (!req.result.objectStoreNames.contains("photos")) req.result.createObjectStore("photos");
      };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error); };
    });
  }

  function idbRun(mode, fn) {
    if (!idbOk) return Promise.reject(new Error("この端末では写真を保存できません"));
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction("photos", mode);
        var out = fn(tx.objectStore("photos"));
        /* out は IDBRequest。result が undefined（＝写真なし）でも
           リクエスト自体を返さないよう "result" in out で判定する。 */
        tx.oncomplete = function () {
          res(out && typeof out === "object" && "result" in out ? out.result : out);
        };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }

  function photoPut(id, blob) { return idbRun("readwrite", function (st) { return st.put(blob, id); }); }
  function photoGet(id) { return idbRun("readonly", function (st) { return st.get(id); }); }
  function photoDel(id) { return idbRun("readwrite", function (st) { return st.delete(id); }); }

  /* 写真は大きすぎるので、長辺1280pxのJPEGに縮めてから保存する */
  function shrinkImage(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var max = 1280;
        var w = img.naturalWidth, h = img.naturalHeight;
        var scale = Math.min(1, max / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(h * scale));
        var cv = document.createElement("canvas");
        cv.width = cw; cv.height = ch;
        cv.getContext("2d").drawImage(img, 0, 0, cw, ch);
        URL.revokeObjectURL(url);
        cv.toBlob(function (b) {
          if (b) res(b); else rej(new Error("画像を変換できませんでした"));
        }, "image/jpeg", 0.72);
      };
      img.onerror = function () { URL.revokeObjectURL(url); rej(new Error("画像を読めませんでした")); };
      img.src = url;
    });
  }

  function blobToDataUrl(blob) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(fr.result); };
      fr.onerror = function () { rej(fr.error); };
      fr.readAsDataURL(blob);
    });
  }
  function dataUrlToBlob(durl) {
    var parts = String(durl).split(",");
    var mime = (parts[0].match(/:(.*?);/) || [])[1] || "image/jpeg";
    var bin = atob(parts[1] || "");
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  // ====================================================================
  // 5. 計算のきまり
  // ====================================================================

  /* 1点の原価（仕入れ値＋按分した送料は登録時に cost へ入れ込み済み） */
  function itemCost(it) { return intv(it.cost); }

  /* 1点の利益 ＝ 売値 −（販売手数料 ＋ 送料 ＋ 原価） */
  function itemProfit(it) {
    if (it.status !== "sold") return 0;
    return intv(it.sellPrice) - intv(it.fee) - intv(it.shipCost) - itemCost(it);
  }

  /* その日（D）の時点で在庫として持っていたか */
  function heldAt(it, dateStr) {
    if (!it.buyDate || it.buyDate > dateStr) return false;      // まだ買っていない
    if (!it.outDate) return true;                                // まだ手元にある
    return it.outDate > dateStr;                                 // その日より後に手放した
  }

  function feeFor(channel) {
    var f = DB.settings.fees[channel];
    return typeof f === "number" ? f : 0;
  }

  /* 経費レシートの「実際に経費にできる金額」（家事按分したあと） */
  function keihiAmount(r) {
    var ratio = intv(r.ratio, 100);
    if (ratio <= 0 || ratio > 100) ratio = 100;
    return Math.round(intv(r.total) * ratio / 100);
  }

  /* データのある年＋今年を並べる */
  function knownYears() {
    var set = {};
    set[thisYear()] = true;
    DB.receipts.forEach(function (r) { if (yearOf(r.date)) set[yearOf(r.date)] = true; });
    DB.items.forEach(function (it) {
      if (yearOf(it.buyDate)) set[yearOf(it.buyDate)] = true;
      if (yearOf(it.outDate)) set[yearOf(it.outDate)] = true;
    });
    return Object.keys(set).sort().reverse();
  }

  function fillYearSelect(sel, keep) {
    if (!sel) return;
    var years = knownYears();
    var cur = keep || sel.value || String(thisYear());
    sel.innerHTML = years.map(function (y) {
      return '<option value="' + y + '">' + y + " 年</option>";
    }).join("");
    sel.value = years.indexOf(cur) >= 0 ? cur : years[0];
  }

  // ====================================================================
  // 6. タブの切り替え
  // ====================================================================

  var views = {};
  function initTabs() {
    Array.prototype.forEach.call(document.querySelectorAll(".c-view"), function (v) {
      views[v.dataset.view] = v;
    });
    Array.prototype.forEach.call(document.querySelectorAll("#cTabs .tab"), function (btn) {
      btn.addEventListener("click", function () {
        Array.prototype.forEach.call(document.querySelectorAll("#cTabs .tab"), function (b) {
          b.classList.toggle("active", b === btn);
        });
        Object.keys(views).forEach(function (k) {
          views[k].classList.toggle("s-hide", k !== btn.dataset.view);
        });
        window.scrollTo(0, 0);
        renderAll();
      });
    });
  }

  // ====================================================================
  // 7. 明暗テーマ（株アプリと同じ設定を使う）
  // ====================================================================
  function initTheme() {
    var saved = localStorage.getItem("theme");
    if (saved === "light") document.documentElement.setAttribute("data-theme", "light");
    var btn = $("themeToggle");
    function paint() {
      btn.textContent = document.documentElement.getAttribute("data-theme") === "light" ? "☀️" : "🌙";
    }
    paint();
    btn.addEventListener("click", function () {
      var light = document.documentElement.getAttribute("data-theme") === "light";
      if (light) {
        document.documentElement.removeAttribute("data-theme");
        localStorage.setItem("theme", "dark");
      } else {
        document.documentElement.setAttribute("data-theme", "light");
        localStorage.setItem("theme", "light");
      }
      paint();
    });
  }

  // ====================================================================
  // 8. レシート登録：仕入れ
  // ====================================================================

  var shPhotoBlob = null;
  var kePhotoBlob = null;

  function addShLine(name, cost, qty) {
    var div = document.createElement("div");
    div.className = "c-line";
    div.innerHTML =
      '<label class="f nm"><span>品名</span>' +
        '<input type="text" placeholder="例: ゲームボーイ本体" /></label>' +
      '<label class="f cs"><span>仕入値（円）</span>' +
        '<input type="number" inputmode="numeric" min="0" placeholder="0" /></label>' +
      '<label class="f qt"><span>個数</span>' +
        '<input type="number" inputmode="numeric" min="1" value="1" /></label>' +
      '<button class="rm" type="button" title="この行を消す">✖️</button>';
    div.querySelector(".nm input").value = name || "";
    if (cost != null) div.querySelector(".cs input").value = cost;
    if (qty != null) div.querySelector(".qt input").value = qty;
    div.querySelector(".rm").addEventListener("click", function () {
      var lines = $("shLines");
      if (lines.children.length <= 1) {
        div.querySelector(".nm input").value = "";
        div.querySelector(".cs input").value = "";
        div.querySelector(".qt input").value = "1";
      } else {
        div.remove();
      }
      paintShTotal();
    });
    div.addEventListener("input", paintShTotal);
    $("shLines").appendChild(div);
  }

  function readShLines() {
    return Array.prototype.map.call($("shLines").children, function (div) {
      return {
        name: div.querySelector(".nm input").value.trim(),
        cost: intv(div.querySelector(".cs input").value),
        qty: Math.max(1, intv(div.querySelector(".qt input").value, 1))
      };
    }).filter(function (l) { return l.name || l.cost > 0; });
  }

  function paintShTotal() {
    var lines = readShLines();
    var goods = lines.reduce(function (a, l) { return a + l.cost * l.qty; }, 0);
    var extra = intv($("sh_extra").value);
    var pieces = lines.reduce(function (a, l) { return a + l.qty; }, 0);
    $("shTotal").innerHTML = "合計 " + yenc(goods + extra) +
      "<small>品物 " + yen(goods) + " 円 ＋ 送料など " + yen(extra) + " 円" +
      (pieces ? "　／　在庫に入る点数 " + pieces + " 点" : "") + "</small>";
  }

  function clearShForm() {
    $("sh_date").value = todayStr();
    $("sh_shop").value = "";
    $("sh_extra").value = "";
    $("sh_memo").value = "";
    $("sh_photo").value = "";
    $("shLines").innerHTML = "";
    addShLine();
    shPhotoBlob = null;
    $("shPhotoPrev").classList.add("s-hide");
    $("shPhotoPrev").innerHTML = "";
    hideMsg($("shMsg"));
    paintShTotal();
  }

  function saveShiire() {
    hideMsg($("shMsg"));
    var date = $("sh_date").value;
    if (!date) { showMsg($("shMsg"), "買った日を入れてください。", "err"); return; }

    var lines = readShLines();
    if (!lines.length) { showMsg($("shMsg"), "買った品物を1行以上入れてください。", "err"); return; }
    var bad = lines.filter(function (l) { return !l.name; });
    if (bad.length) { showMsg($("shMsg"), "品名が空の行があります。品名を入れるか、その行を ✖️ で消してください。", "err"); return; }

    var pieces = lines.reduce(function (a, l) { return a + l.qty; }, 0);
    var extra = intv($("sh_extra").value);

    /* 送料などを点数で割って、1点ずつの原価に上乗せする。
       割り切れない分は先頭の品物から1円ずつ足して、合計がぴったり合うようにする。 */
    var per = Math.floor(extra / pieces);
    var rest = extra - per * pieces;

    var rid = newId("r");
    var newItems = [];
    lines.forEach(function (l) {
      for (var i = 0; i < l.qty; i++) {
        var add = per + (rest > 0 ? 1 : 0);
        if (rest > 0) rest--;
        newItems.push({
          id: newId("i"),
          receiptId: rid,
          name: l.name,
          buyDate: date,
          cost: l.cost + add,
          status: "zaiko",
          listPrice: 0,
          outDate: "",
          soldDate: "",
          sellPrice: 0,
          feePct: 0,
          fee: 0,
          shipCost: 0,
          channel: "",
          memo: "",
          created: new Date().toISOString()
        });
      }
    });

    var total = newItems.reduce(function (a, it) { return a + it.cost; }, 0);
    var receipt = {
      id: rid,
      kind: "shiire",
      date: date,
      shop: $("sh_shop").value.trim(),
      category: "",
      total: total,
      ratio: 100,
      payment: $("sh_pay").value,
      memo: $("sh_memo").value.trim(),
      photo: false,
      created: new Date().toISOString()
    };

    var blob = shPhotoBlob;
    var finish = function () {
      DB.receipts.push(receipt);
      DB.items = DB.items.concat(newItems);
      if (!save()) return;
      clearShForm();
      renderAll();
      showMsg($("shMsg"),
        "✅ 登録しました（合計 " + yenc(total) + "）。<b>" + pieces + " 点</b>を「📦 在庫」に入れました。", "ok");
    };

    if (blob) {
      receipt.photo = true;
      photoPut(rid, blob).then(finish).catch(function (e) {
        receipt.photo = false;
        finish();
        showMsg($("shMsg"), "登録しましたが、写真だけ保存できませんでした（" + esc(e.message || e) + "）。", "warn");
      });
    } else {
      finish();
    }
  }

  // ====================================================================
  // 9. レシート登録：経費
  // ====================================================================

  function paintKeTotal() {
    var total = intv($("ke_total").value);
    var ratio = intv($("ke_ratio").value, 100);
    if (ratio <= 0 || ratio > 100) ratio = 100;
    var amt = Math.round(total * ratio / 100);
    $("keTotal").innerHTML = "経費にできる金額 " + yenc(amt) +
      "<small>支払った金額 " + yen(total) + " 円 × 仕事で使った割合 " + ratio + "％</small>";
  }

  function clearKeForm() {
    $("ke_date").value = todayStr();
    $("ke_shop").value = "";
    $("ke_total").value = "";
    $("ke_ratio").value = "100";
    $("ke_memo").value = "";
    $("ke_photo").value = "";
    kePhotoBlob = null;
    $("kePhotoPrev").classList.add("s-hide");
    $("kePhotoPrev").innerHTML = "";
    hideMsg($("keMsg"));
    paintKeTotal();
  }

  function saveKeihi() {
    hideMsg($("keMsg"));
    var date = $("ke_date").value;
    if (!date) { showMsg($("keMsg"), "支払った日を入れてください。", "err"); return; }
    var total = intv($("ke_total").value);
    if (total <= 0) { showMsg($("keMsg"), "金額を1円以上で入れてください。", "err"); return; }
    var ratio = intv($("ke_ratio").value, 100);
    if (ratio <= 0 || ratio > 100) { showMsg($("keMsg"), "仕事で使った割合は 1〜100 の間で入れてください。", "err"); return; }

    var rid = newId("r");
    var receipt = {
      id: rid,
      kind: "keihi",
      date: date,
      shop: $("ke_shop").value.trim(),
      category: $("ke_cat").value,
      total: total,
      ratio: ratio,
      payment: $("ke_pay").value,
      memo: $("ke_memo").value.trim(),
      photo: false,
      created: new Date().toISOString()
    };

    var blob = kePhotoBlob;
    var finish = function () {
      DB.receipts.push(receipt);
      if (!save()) return;
      var amt = keihiAmount(receipt);
      clearKeForm();
      renderAll();
      showMsg($("keMsg"), "✅ 登録しました。経費に入れた金額は <b>" + yenc(amt) + "</b> です。", "ok");
    };

    if (blob) {
      receipt.photo = true;
      photoPut(rid, blob).then(finish).catch(function (e) {
        receipt.photo = false;
        finish();
        showMsg($("keMsg"), "登録しましたが、写真だけ保存できませんでした（" + esc(e.message || e) + "）。", "warn");
      });
    } else {
      finish();
    }
  }

  // ====================================================================
  // 10. 写真の選択
  // ====================================================================

  function hookPhoto(inputId, prevId, setter) {
    $(inputId).addEventListener("change", function () {
      var f = this.files && this.files[0];
      var prev = $(prevId);
      if (!f) { setter(null); prev.classList.add("s-hide"); prev.innerHTML = ""; return; }
      shrinkImage(f).then(function (blob) {
        setter(blob);
        var url = URL.createObjectURL(blob);
        prev.innerHTML = '<img alt="レシート" src="' + url + '" />' +
          '<div class="c-psize">保存サイズ ' + bytesLabel(blob.size) + '（長辺1280pxに縮小しました）</div>';
        prev.classList.remove("s-hide");
      }).catch(function (e) {
        setter(null);
        prev.innerHTML = '<div class="c-psize">写真を読み込めませんでした: ' + esc(e.message || e) + "</div>";
        prev.classList.remove("s-hide");
      });
    });
  }

  // ====================================================================
  // 11. ダイアログ（売れた登録・編集・写真表示）
  // ====================================================================

  function openModal(title, bodyHtml, buttons) {
    $("modalTitle").textContent = title;
    $("modalBody").innerHTML = bodyHtml;
    hideMsg($("modalMsg"));
    var foot = $("modalFoot");
    foot.innerHTML = "";
    (buttons || []).forEach(function (b) {
      var el = document.createElement("button");
      el.className = b.primary ? "s-primary" : "s-ghost";
      el.textContent = b.label;
      if (b.danger) el.style.color = "var(--down)";
      el.addEventListener("click", b.onClick);
      foot.appendChild(el);
    });
    $("modal").classList.remove("s-hide");
    document.body.style.overflow = "hidden";
  }
  function closeModal() {
    $("modal").classList.add("s-hide");
    $("modalBody").innerHTML = "";
    document.body.style.overflow = "";
  }

  /* レシート写真を大きく表示 */
  function viewPhoto(receiptId) {
    photoGet(receiptId).then(function (blob) {
      if (!blob) { alert("写真が見つかりませんでした。"); return; }
      var url = URL.createObjectURL(blob);
      openModal("🧾 レシートの写真", '<img class="full" alt="レシート" src="' + url + '" />', [
        { label: "⬇️ 写真を保存", onClick: function () {
            var a = document.createElement("a");
            a.href = url; a.download = "receipt-" + receiptId + ".jpg";
            document.body.appendChild(a); a.click(); document.body.removeChild(a);
          } },
        { label: "閉じる", primary: true, onClick: closeModal }
      ]);
    }).catch(function (e) { alert("写真を読めませんでした: " + (e.message || e)); });
  }

  // ---- 売れた登録 ----
  function openSellDialog(itemId) {
    var it = DB.items.filter(function (x) { return x.id === itemId; })[0];
    if (!it) return;

    var chOpts = Object.keys(DB.settings.fees).map(function (c) {
      return '<option value="' + esc(c) + '"' + (it.channel === c ? " selected" : "") + ">" + esc(c) + "</option>";
    }).join("");

    openModal("💴 売れた登録：" + it.name,
      '<div class="s-field"><label>原価（仕入れ値＋送料など）</label>' +
      '<input type="text" value="' + yenc(itemCost(it)) + '" disabled /></div>' +
      '<div class="s-grid2">' +
        '<div class="s-field"><label for="m_sd">売れた日 <span class="s-req">必須</span></label>' +
        '<input id="m_sd" type="date" value="' + esc(it.soldDate || todayStr()) + '" /></div>' +
        '<div class="s-field"><label for="m_sp">売れた値段（円） <span class="s-req">必須</span></label>' +
        '<input id="m_sp" type="number" inputmode="numeric" min="0" value="' + (it.sellPrice || "") + '" /></div>' +
      '</div>' +
      '<div class="s-field"><label for="m_ch">どこで売れた？</label><select id="m_ch">' + chOpts + "</select></div>" +
      '<div class="s-grid2">' +
        '<div class="s-field"><label for="m_fp">販売手数料（％）</label>' +
        '<input id="m_fp" type="number" inputmode="decimal" min="0" step="0.1" /></div>' +
        '<div class="s-field"><label for="m_fe">販売手数料（円・自動計算）</label>' +
        '<input id="m_fe" type="number" inputmode="numeric" min="0" /></div>' +
      '</div>' +
      '<p class="s-hint" style="margin:-6px 0 12px">％を変えると円が自動で入ります。実際に引かれた金額が分かるなら、円の方を直接直してください。</p>' +
      '<div class="s-field"><label for="m_sc">お客さんへ送った送料（円・自分が払った分）</label>' +
      '<input id="m_sc" type="number" inputmode="numeric" min="0" value="' + (it.shipCost || "") + '" /></div>' +
      '<div class="s-field"><label for="m_mm">メモ（任意）</label>' +
      '<input id="m_mm" type="text" value="' + esc(it.memo || "") + '" /></div>' +
      '<div class="c-profit" id="m_pf">　</div>',
      [
        { label: "💾 売れたことを登録", primary: true, onClick: function () {
            var sd = $("m_sd").value;
            var sp = intv($("m_sp").value);
            if (!sd) { showMsg($("modalMsg"), "売れた日を入れてください。", "err"); return; }
            if (sp <= 0) { showMsg($("modalMsg"), "売れた値段を1円以上で入れてください。", "err"); return; }
            it.status = "sold";
            it.soldDate = sd;
            it.outDate = sd;
            it.sellPrice = sp;
            it.channel = $("m_ch").value;
            it.feePct = num($("m_fp").value, 0);
            it.fee = intv($("m_fe").value);
            it.shipCost = intv($("m_sc").value);
            it.memo = $("m_mm").value.trim();
            if (!save()) return;
            closeModal();
            renderAll();
          } },
        { label: "やめる", onClick: closeModal }
      ]);

    var fp = $("m_fp"), fe = $("m_fe"), sp = $("m_sp"), ch = $("m_ch"), sc = $("m_sc");
    fp.value = it.status === "sold" ? it.feePct : feeFor(ch.value);
    fe.value = it.status === "sold" ? it.fee : Math.round(intv(sp.value) * num(fp.value, 0) / 100);

    function calcFee() { fe.value = Math.round(intv(sp.value) * num(fp.value, 0) / 100); paintProfit(); }
    function paintProfit() {
      var profit = intv(sp.value) - intv(fe.value) - intv(sc.value) - itemCost(it);
      var rate = intv(sp.value) > 0 ? (profit / intv(sp.value) * 100) : 0;
      $("m_pf").innerHTML =
        '<span style="color:var(--' + (profit >= 0 ? "up" : "down") + ')">利益 ' + yenc(profit) + "</span>" +
        "<small>売値 " + yen(sp.value) + " − 手数料 " + yen(fe.value) + " − 送料 " + yen(sc.value) +
        " − 原価 " + yen(itemCost(it)) + "　／　利益率 " + rate.toFixed(1) + "％</small>";
    }
    ch.addEventListener("change", function () { fp.value = feeFor(ch.value); calcFee(); });
    fp.addEventListener("input", calcFee);
    sp.addEventListener("input", calcFee);
    fe.addEventListener("input", paintProfit);
    sc.addEventListener("input", paintProfit);
    paintProfit();
  }

  // ---- 在庫の編集 ----
  function openItemDialog(itemId) {
    var it = DB.items.filter(function (x) { return x.id === itemId; })[0];
    if (!it) return;
    openModal("✏️ 在庫の編集：" + it.name,
      '<div class="s-field"><label for="e_nm">品名</label>' +
      '<input id="e_nm" type="text" value="' + esc(it.name) + '" /></div>' +
      '<div class="s-grid2">' +
        '<div class="s-field"><label for="e_bd">仕入れた日</label>' +
        '<input id="e_bd" type="date" value="' + esc(it.buyDate) + '" /></div>' +
        '<div class="s-field"><label for="e_cs">原価（仕入れ値＋送料など・円）</label>' +
        '<input id="e_cs" type="number" inputmode="numeric" min="0" value="' + intv(it.cost) + '" /></div>' +
      '</div>' +
      '<div class="s-field"><label for="e_lp">出品価格（任意・円）</label>' +
      '<input id="e_lp" type="number" inputmode="numeric" min="0" value="' + (it.listPrice || "") + '" /></div>' +
      '<div class="s-field"><label for="e_mm">メモ（任意）</label>' +
      '<input id="e_mm" type="text" value="' + esc(it.memo || "") + '" /></div>' +
      '<p class="s-hint">原価を直すと、確定申告の「仕入高」と「棚卸」も自動で直ります。</p>',
      [
        { label: "💾 保存", primary: true, onClick: function () {
            it.name = $("e_nm").value.trim() || it.name;
            it.buyDate = $("e_bd").value || it.buyDate;
            it.cost = intv($("e_cs").value);
            it.listPrice = intv($("e_lp").value);
            it.memo = $("e_mm").value.trim();
            if (!save()) return;
            closeModal();
            renderAll();
          } },
        { label: "やめる", onClick: closeModal }
      ]);
  }

  // ====================================================================
  // 12. 一覧の表示：レシート
  // ====================================================================

  function renderReceipts() {
    var sel = $("recYear");
    var y = sel.value || String(thisYear());
    var list = DB.receipts.filter(function (r) { return yearOf(r.date) === y; })
      .sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });

    $("recCount").textContent = list.length ? list.length + " 件（" + y + "年）" : "";
    var box = $("recList");

    if (!list.length) {
      box.innerHTML = '<div class="s-empty">' + y + "年のレシートはまだありません。上のフォームから登録してください。</div>";
      return;
    }

    box.innerHTML = list.map(function (r) {
      var isShiire = r.kind === "shiire";
      var items = DB.items.filter(function (it) { return it.receiptId === r.id; });
      var detail;
      if (isShiire) {
        var names = {};
        items.forEach(function (it) { names[it.name] = (names[it.name] || 0) + 1; });
        detail = Object.keys(names).map(function (n) {
          return esc(n) + (names[n] > 1 ? " ×" + names[n] : "");
        }).join("、") || "（品物なし）";
      } else {
        detail = esc(r.category) + (r.ratio < 100 ? "（仕事 " + r.ratio + "％ → " + yenc(keihiAmount(r)) + "）" : "");
      }
      var sold = items.filter(function (it) { return it.status === "sold"; }).length;

      return '<div class="c-row">' +
        '<div class="rtop">' +
          (r.photo ? '<img class="thumb" data-photo="' + r.id + '" alt="レシート" src="icons/icon-192.png" />' : "") +
          '<div class="rbody">' +
            '<div class="rh">' +
              '<div class="rn">' + (isShiire ? "🛒 " : "🧰 ") + esc(r.shop || "（店名なし）") +
                '<span class="c-pill">' + md(r.date) + "</span></div>" +
              '<div class="rp">' + yenc(r.total) + "</div>" +
            "</div>" +
            '<div class="rm2">' + detail +
              (isShiire && items.length ? "　｜　" + items.length + " 点中 " + sold + " 点が売れた" : "") +
              (r.payment ? "　｜　" + esc(r.payment) : "") +
              (r.memo ? "<br>📝 " + esc(r.memo) : "") +
            "</div>" +
            '<div class="rb">' +
              (r.photo ? '<button data-photo="' + r.id + '">🧾 写真を見る</button>' : "") +
              '<button data-editr="' + r.id + '">✏️ 編集</button>' +
              '<button class="del" data-delr="' + r.id + '">🗑 削除</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";
    }).join("");

    /* レシート写真のサムネイルを読み込む */
    Array.prototype.forEach.call(box.querySelectorAll("img.thumb[data-photo]"), function (img) {
      photoGet(img.dataset.photo).then(function (blob) {
        if (blob) img.src = URL.createObjectURL(blob);
      }).catch(function () {});
    });
    Array.prototype.forEach.call(box.querySelectorAll("[data-photo]"), function (el) {
      el.addEventListener("click", function () { viewPhoto(el.dataset.photo); });
    });
    Array.prototype.forEach.call(box.querySelectorAll("[data-editr]"), function (el) {
      el.addEventListener("click", function () { openReceiptDialog(el.dataset.editr); });
    });
    Array.prototype.forEach.call(box.querySelectorAll("[data-delr]"), function (el) {
      el.addEventListener("click", function () { deleteReceipt(el.dataset.delr); });
    });
  }

  /* 登録済みレシートの修正。打ち間違えても削除せずに直せるようにする。 */
  function openReceiptDialog(rid) {
    var r = DB.receipts.filter(function (x) { return x.id === rid; })[0];
    if (!r) return;
    var isShiire = r.kind === "shiire";
    var items = DB.items.filter(function (it) { return it.receiptId === rid; });

    var body =
      '<div class="s-grid2">' +
        '<div class="s-field"><label for="r_dt">日付</label>' +
        '<input id="r_dt" type="date" value="' + esc(r.date) + '" /></div>' +
        '<div class="s-field"><label for="r_sp">' + (isShiire ? "お店の名前" : "支払先") + "</label>" +
        '<input id="r_sp" type="text" value="' + esc(r.shop || "") + '" /></div>' +
      "</div>";

    if (isShiire) {
      body += '<p class="s-hint" style="margin:-6px 0 12px">' +
        "このレシートからできた在庫は <b>" + items.length + " 点</b>（合計 " + yenc(r.total) + "）。" +
        "日付を直すと、在庫の仕入日も一緒に直ります。<b>金額や品名は「📦 在庫」タブの「✏️ 編集」</b>から1点ずつ直してください。</p>";
    } else {
      var opts = CATEGORIES.map(function (c) {
        return '<option value="' + esc(c.v) + '"' + (r.category === c.v ? " selected" : "") + ">" + esc(c.t) + "</option>";
      }).join("");
      body +=
        '<div class="s-field"><label for="r_ct">科目</label><select id="r_ct">' + opts + "</select></div>" +
        '<div class="s-grid2">' +
          '<div class="s-field"><label for="r_tt">金額（税込・円）</label>' +
          '<input id="r_tt" type="number" inputmode="numeric" min="0" value="' + intv(r.total) + '" /></div>' +
          '<div class="s-field"><label for="r_rt">仕事で使った割合（％）</label>' +
          '<input id="r_rt" type="number" inputmode="numeric" min="1" max="100" value="' + intv(r.ratio, 100) + '" /></div>' +
        "</div>" +
        '<div class="c-profit" id="r_amt">　</div>';
    }

    body +=
      '<div class="s-field"><label for="r_mm">メモ</label>' +
      '<input id="r_mm" type="text" value="' + esc(r.memo || "") + '" /></div>' +
      '<div class="s-field"><label for="r_ph">レシートの写真を' + (r.photo ? "差し替える" : "あとから足す") + "</label>" +
      '<input id="r_ph" type="file" accept="image/*" capture="environment" /></div>' +
      '<div id="r_pv" class="c-photoprev s-hide"></div>';

    var newPhoto = null;

    openModal((isShiire ? "✏️ 仕入れレシートの編集" : "✏️ 経費レシートの編集"), body, [
      { label: "💾 保存", primary: true, onClick: function () {
          var d = $("r_dt").value;
          if (!d) { showMsg($("modalMsg"), "日付を入れてください。", "err"); return; }
          var oldDate = r.date;
          r.date = d;
          r.shop = $("r_sp").value.trim();
          r.memo = $("r_mm").value.trim();

          if (isShiire) {
            /* 仕入日がずれると棚卸の計算も変わるので、在庫の仕入日もそろえる */
            if (d !== oldDate) {
              items.forEach(function (it) { if (it.buyDate === oldDate) it.buyDate = d; });
            }
          } else {
            var tt = intv($("r_tt").value);
            if (tt <= 0) { showMsg($("modalMsg"), "金額を1円以上で入れてください。", "err"); return; }
            var rt = intv($("r_rt").value, 100);
            if (rt <= 0 || rt > 100) { showMsg($("modalMsg"), "割合は 1〜100 で入れてください。", "err"); return; }
            r.category = $("r_ct").value;
            r.total = tt;
            r.ratio = rt;
          }

          var done = function () {
            if (!save()) return;
            closeModal();
            fillAllYearSelects();
            renderAll();
          };
          if (newPhoto) {
            r.photo = true;
            photoPut(r.id, newPhoto).then(done).catch(function () { r.photo = false; done(); });
          } else {
            done();
          }
        } },
      { label: "やめる", onClick: closeModal }
    ]);

    if (!isShiire) {
      var paint = function () {
        var tt = intv($("r_tt").value), rt = intv($("r_rt").value, 100);
        if (rt <= 0 || rt > 100) rt = 100;
        $("r_amt").innerHTML = "経費にできる金額 " + yenc(Math.round(tt * rt / 100)) +
          "<small>支払った金額 " + yen(tt) + " 円 × " + rt + "％</small>";
      };
      $("r_tt").addEventListener("input", paint);
      $("r_rt").addEventListener("input", paint);
      paint();
    }

    $("r_ph").addEventListener("change", function () {
      var f = this.files && this.files[0];
      var pv = $("r_pv");
      if (!f) { newPhoto = null; pv.classList.add("s-hide"); return; }
      shrinkImage(f).then(function (blob) {
        newPhoto = blob;
        pv.innerHTML = '<img alt="レシート" src="' + URL.createObjectURL(blob) + '" />' +
          '<div class="c-psize">保存サイズ ' + bytesLabel(blob.size) + "（保存を押すと入れ替わります）</div>";
        pv.classList.remove("s-hide");
      }).catch(function (e) {
        newPhoto = null;
        pv.innerHTML = '<div class="c-psize">写真を読み込めませんでした: ' + esc(e.message || e) + "</div>";
        pv.classList.remove("s-hide");
      });
    });
  }

  function deleteReceipt(rid) {
    var r = DB.receipts.filter(function (x) { return x.id === rid; })[0];
    if (!r) return;
    var items = DB.items.filter(function (it) { return it.receiptId === rid; });
    var soldItems = items.filter(function (it) { return it.status === "sold"; });

    var msg = "このレシートを削除します。よろしいですか？\n\n" +
      (r.shop || "（店名なし）") + "　" + r.date + "　" + yenc(r.total);
    if (items.length) {
      msg += "\n\n⚠️ このレシートから作った在庫 " + items.length + " 点も一緒に消えます。";
      if (soldItems.length) msg += "\n⚠️ そのうち " + soldItems.length + " 点は「売れた」記録済みです。売上もなくなります。";
    }
    if (!confirm(msg)) return;

    DB.receipts = DB.receipts.filter(function (x) { return x.id !== rid; });
    DB.items = DB.items.filter(function (it) { return it.receiptId !== rid; });
    if (!save()) return;
    if (r.photo) photoDel(rid).catch(function () {});
    renderAll();
  }

  // ====================================================================
  // 13. 一覧の表示：在庫
  // ====================================================================

  var stockFilter = "active";

  function renderStock() {
    var today = todayStr();
    var active = DB.items.filter(function (it) { return it.status === "zaiko" || it.status === "listed"; });
    var costSum = active.reduce(function (a, it) { return a + itemCost(it); }, 0);
    var old90 = active.filter(function (it) { return daysBetween(it.buyDate, today) >= 90; });

    $("stockStats").innerHTML =
      stat("在庫の点数", active.length + ' <small>点</small>') +
      stat("在庫の原価合計", yen(costSum) + ' <small>円</small>') +
      stat("出品中", active.filter(function (it) { return it.status === "listed"; }).length + ' <small>点</small>') +
      stat("90日以上の売れ残り", old90.length + ' <small>点</small>', old90.length ? "warn" : "");

    var q = ($("stQuery").value || "").trim().toLowerCase();
    var list = DB.items.filter(function (it) {
      if (stockFilter === "active") { if (it.status !== "zaiko" && it.status !== "listed") return false; }
      else if (stockFilter !== "all" && it.status !== stockFilter) return false;
      if (q && it.name.toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) {
      var ka = (a.outDate || a.buyDate), kb = (b.outDate || b.buyDate);
      return ka < kb ? 1 : ka > kb ? -1 : 0;
    });

    $("stCount").textContent = list.length + " 点";
    var box = $("stList");
    if (!list.length) {
      box.innerHTML = '<div class="s-empty">あてはまる品物がありません。' +
        (DB.items.length ? "しぼりこみを変えてみてください。" : "「🧾 レシート登録」の仕入れから登録すると、ここに入ります。") + "</div>";
      return;
    }

    box.innerHTML = list.map(function (it) {
      var days = daysBetween(it.buyDate, it.outDate || today);
      var cls = it.status === "sold" ? "sold" : it.status === "listed" ? "listed" : it.status === "haiki" ? "haiki" : "";
      var pill = it.status === "sold" ? '<span class="c-pill p-sold">売れた</span>'
        : it.status === "listed" ? '<span class="c-pill p-listed">出品中</span>'
        : it.status === "haiki" ? '<span class="c-pill p-haiki">廃棄・返品</span>'
        : '<span class="c-pill">在庫中</span>';

      var right, meta;
      if (it.status === "sold") {
        var p = itemProfit(it);
        right = '<div class="rp" style="color:var(--' + (p >= 0 ? "up" : "down") + ')">' + yen(p) + " 円</div>";
        meta = "売値 <b>" + yen(it.sellPrice) + "</b> − 手数料 " + yen(it.fee) + " − 送料 " + yen(it.shipCost) +
          " − 原価 " + yen(itemCost(it)) + "<br>" +
          "仕入 " + esc(it.buyDate) + " → 売却 " + esc(it.soldDate) + "（" + days + "日）" +
          (it.channel ? "　｜　" + esc(it.channel) : "");
      } else {
        right = '<div class="rp">' + yen(itemCost(it)) + " 円</div>";
        meta = "原価 <b>" + yen(itemCost(it)) + "</b> 円　｜　仕入 " + esc(it.buyDate) +
          "（" + days + "日前" + (days >= 90 ? " ⚠️" : "") + "）" +
          (it.listPrice ? "<br>出品価格 " + yen(it.listPrice) + " 円 → 見込み利益 約 " +
            yen(it.listPrice - Math.round(it.listPrice * feeFor("メルカリ") / 100) - itemCost(it)) + " 円（メルカリ想定）" : "");
      }

      var btns = "";
      if (it.status === "zaiko" || it.status === "listed") {
        btns += '<button class="go" data-sell="' + it.id + '">💴 売れた</button>';
        btns += it.status === "zaiko"
          ? '<button data-list="' + it.id + '">🏷 出品中にする</button>'
          : '<button data-unlist="' + it.id + '">↩️ 在庫に戻す</button>';
        btns += '<button data-haiki="' + it.id + '">🗑 廃棄・返品</button>';
      } else if (it.status === "sold") {
        btns += '<button data-sell="' + it.id + '">✏️ 売上を直す</button>';
        btns += '<button data-unsell="' + it.id + '">↩️ 在庫に戻す</button>';
      } else {
        btns += '<button data-unlist="' + it.id + '">↩️ 在庫に戻す</button>';
      }
      btns += '<button data-edit="' + it.id + '">✏️ 編集</button>';
      btns += '<button class="del" data-deli="' + it.id + '">🗑 削除</button>';

      return '<div class="c-row ' + cls + '">' +
        '<div class="rh"><div class="rn">' + esc(it.name) + pill + "</div>" + right + "</div>" +
        '<div class="rm2">' + meta + (it.memo ? "<br>📝 " + esc(it.memo) : "") + "</div>" +
        '<div class="rb">' + btns + "</div>" +
      "</div>";
    }).join("");

    hookItemButtons(box);
  }

  function stat(k, v, cls) {
    return '<div class="c-stat ' + (cls || "") + '"><div class="k">' + k + '</div><div class="v">' + v + "</div></div>";
  }

  function hookItemButtons(box) {
    function on(attr, fn) {
      Array.prototype.forEach.call(box.querySelectorAll("[data-" + attr + "]"), function (el) {
        el.addEventListener("click", function () { fn(el.getAttribute("data-" + attr)); });
      });
    }
    on("sell", openSellDialog);
    on("edit", openItemDialog);
    on("list", function (id) { setStatus(id, "listed", ""); });
    on("unlist", function (id) { setStatus(id, "zaiko", ""); });
    on("haiki", function (id) {
      var d = prompt("廃棄・返品した日を入れてください（YYYY-MM-DD）", todayStr());
      if (!d) return;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) { alert("日付は 2026-12-23 のような形で入れてください。"); return; }
      setStatus(id, "haiki", d);
    });
    on("unsell", function (id) {
      if (!confirm("売れた記録を取り消して、在庫に戻します。よろしいですか？")) return;
      var it = DB.items.filter(function (x) { return x.id === id; })[0];
      if (!it) return;
      it.status = "zaiko"; it.outDate = ""; it.soldDate = "";
      it.sellPrice = 0; it.fee = 0; it.feePct = 0; it.shipCost = 0; it.channel = "";
      if (save()) renderAll();
    });
    on("deli", function (id) {
      var it = DB.items.filter(function (x) { return x.id === id; })[0];
      if (!it) return;
      if (!confirm("「" + it.name + "」を帳簿から完全に削除します。\n（買った記録ごと消えます。売れていない物を捨てた場合は「🗑 廃棄・返品」の方を使ってください）")) return;
      DB.items = DB.items.filter(function (x) { return x.id !== id; });
      if (save()) renderAll();
    });
  }

  function setStatus(id, status, outDate) {
    var it = DB.items.filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    it.status = status;
    it.outDate = outDate || "";
    if (status !== "sold") { it.soldDate = ""; it.sellPrice = 0; it.fee = 0; it.shipCost = 0; }
    if (save()) renderAll();
  }

  // ====================================================================
  // 14. 一覧の表示：売上
  // ====================================================================

  function soldInYear(y) {
    return DB.items.filter(function (it) {
      return it.status === "sold" && yearOf(it.soldDate) === y;
    }).sort(function (a, b) { return a.soldDate < b.soldDate ? 1 : a.soldDate > b.soldDate ? -1 : 0; });
  }

  function renderSales() {
    var y = $("saYear").value || String(thisYear());
    var list = soldInYear(y);

    var sales = list.reduce(function (a, it) { return a + intv(it.sellPrice); }, 0);
    var cogs = list.reduce(function (a, it) { return a + itemCost(it); }, 0);
    var fees = list.reduce(function (a, it) { return a + intv(it.fee); }, 0);
    var ships = list.reduce(function (a, it) { return a + intv(it.shipCost); }, 0);
    var profit = sales - cogs - fees - ships;

    $("saYearLabel").textContent = y + " 年";
    $("saStats").innerHTML =
      stat("売れた点数", list.length + ' <small>点</small>') +
      stat("売上（合計）", yen(sales) + ' <small>円</small>') +
      stat("かかったお金", yen(cogs + fees + ships) + ' <small>円</small>') +
      stat("利益（ざっくり）", yen(profit) + ' <small>円</small>', profit >= 0 ? "up" : "down");

    /* 月ごと */
    var months = [];
    for (var m = 1; m <= 12; m++) {
      var key = y + "-" + String(m).padStart(2, "0");
      var rows = list.filter(function (it) { return it.soldDate.slice(0, 7) === key; });
      if (!rows.length) continue;
      months.push({
        m: m,
        n: rows.length,
        sales: rows.reduce(function (a, it) { return a + intv(it.sellPrice); }, 0),
        profit: rows.reduce(function (a, it) { return a + itemProfit(it); }, 0)
      });
    }
    $("saMonthly").innerHTML = months.length
      ? '<table class="c-tbl"><thead><tr><th>月</th><th class="n">点数</th><th class="n">売上</th><th class="n">利益</th></tr></thead><tbody>' +
        months.map(function (r) {
          return "<tr><td>" + r.m + ' 月</td><td class="n">' + r.n + '</td><td class="n">' + yen(r.sales) +
            '</td><td class="n" style="color:var(--' + (r.profit >= 0 ? "up" : "down") + ')">' + yen(r.profit) + "</td></tr>";
        }).join("") +
        '<tr class="sum"><td>合計</td><td class="n">' + list.length + '</td><td class="n">' + yen(sales) +
        '</td><td class="n">' + yen(profit) + "</td></tr></tbody></table>"
      : '<div class="s-empty">' + y + "年に売れた物はまだありません。</div>";

    /* 明細 */
    $("saCount").textContent = list.length + " 点";
    var box = $("saList");
    if (!list.length) {
      box.innerHTML = '<div class="s-empty">「📦 在庫」タブで、売れた品物の「💴 売れた」ボタンを押すとここに入ります。</div>';
      return;
    }
    box.innerHTML = list.map(function (it) {
      var p = itemProfit(it);
      var rate = intv(it.sellPrice) > 0 ? (p / intv(it.sellPrice) * 100) : 0;
      return '<div class="c-row sold">' +
        '<div class="rh"><div class="rn">' + esc(it.name) +
          '<span class="c-pill">' + md(it.soldDate) + "</span></div>" +
          '<div class="rp" style="color:var(--' + (p >= 0 ? "up" : "down") + ')">' + yen(p) + " 円</div></div>" +
        '<div class="rm2">売値 <b>' + yen(it.sellPrice) + "</b> − 手数料 " + yen(it.fee) +
          " − 送料 " + yen(it.shipCost) + " − 原価 " + yen(itemCost(it)) +
          "<br>利益率 " + rate.toFixed(1) + "％" + (it.channel ? "　｜　" + esc(it.channel) : "") +
          "　｜　仕入 " + esc(it.buyDate) + "（" + daysBetween(it.buyDate, it.soldDate) + "日で売却）" +
          (it.memo ? "<br>📝 " + esc(it.memo) : "") + "</div>" +
        '<div class="rb"><button class="go" data-sell="' + it.id + '">✏️ 直す</button>' +
          '<button data-unsell="' + it.id + '">↩️ 在庫に戻す</button></div>' +
      "</div>";
    }).join("");
    hookItemButtons(box);
  }

  // ====================================================================
  // 15. 確定申告の集計
  //   売上原価 ＝ 期首商品棚卸高 ＋ 当期仕入高 − 期末商品棚卸高
  //   （売れた分だけが経費になる、という決まり）
  // ====================================================================

  function taxSummary(y) {
    var s = y + "-01-01";
    var e = y + "-12-31";
    var prevEnd = (Number(y) - 1) + "-12-31";

    var sold = soldInYear(y);

    /* ① 売上 */
    var sales = sold.reduce(function (a, it) { return a + intv(it.sellPrice); }, 0);

    /* ② 売上原価 */
    var kishu = DB.items.filter(function (it) { return heldAt(it, prevEnd); })
      .reduce(function (a, it) { return a + itemCost(it); }, 0);
    var shiire = DB.items.filter(function (it) { return it.buyDate >= s && it.buyDate <= e; })
      .reduce(function (a, it) { return a + itemCost(it); }, 0);
    var kimatsu = DB.items.filter(function (it) { return heldAt(it, e); })
      .reduce(function (a, it) { return a + itemCost(it); }, 0);
    var cogs = kishu + shiire - kimatsu;

    /* ③ 経費（科目ごと） */
    var exp = {};
    function addExp(cat, amt) { exp[cat] = (exp[cat] || 0) + amt; }

    /* 売れた物から自動で拾う分 */
    var feeSum = sold.reduce(function (a, it) { return a + intv(it.fee); }, 0);
    var shipSum = sold.reduce(function (a, it) { return a + intv(it.shipCost); }, 0);
    if (feeSum) addExp("支払手数料", feeSum);
    if (shipSum) addExp("荷造運賃", shipSum);

    /* 経費レシートから拾う分 */
    DB.receipts.forEach(function (r) {
      if (r.kind !== "keihi") return;
      if (r.date < s || r.date > e) return;
      addExp(r.category || "雑費", keihiAmount(r));
    });

    var expTotal = Object.keys(exp).reduce(function (a, k) { return a + exp[k]; }, 0);

    return {
      year: y,
      soldCount: sold.length,
      sales: sales,
      kishu: kishu, shiire: shiire, kimatsu: kimatsu, cogs: cogs,
      exp: exp, expTotal: expTotal,
      autoFee: feeSum, autoShip: shipSum,
      gross: sales - cogs,
      income: sales - cogs - expTotal,
      stockCount: DB.items.filter(function (it) { return heldAt(it, e); }).length
    };
  }

  function renderTax() {
    var y = $("taxYear").value || String(thisYear());
    var t = taxSummary(y);

    /* ① 売上 */
    $("taxSales").innerHTML =
      '<table class="c-tbl"><tbody>' +
      '<tr><td>売上（収入）金額<span class="sub">' + y + "年に売れた " + t.soldCount +
        ' 点の売値の合計。手数料や送料を引く前の金額です。</span></td><td class="n">' + yen(t.sales) + "</td></tr>" +
      "</tbody></table>";

    /* ② 売上原価 */
    $("taxCogs").innerHTML =
      '<table class="c-tbl"><tbody>' +
      '<tr><td>期首商品棚卸高<span class="sub">' + (Number(y) - 1) + "年12月31日の時点で持っていた売り物の原価（＝前年からの持ち越し）</span></td>" +
        '<td class="n">' + yen(t.kishu) + "</td></tr>" +
      '<tr><td>仕入金額<span class="sub">' + y + "年に仕入れた売り物の原価の合計（送料など込み）</span></td>" +
        '<td class="n">' + yen(t.shiire) + "</td></tr>" +
      '<tr><td>小計</td><td class="n">' + yen(t.kishu + t.shiire) + "</td></tr>" +
      '<tr class="minus"><td>期末商品棚卸高<span class="sub">' + y + "年12月31日に売れ残っていた " + t.stockCount +
        " 点の原価。来年に持ち越すので、ここで差し引きます。</span></td>" +
        '<td class="n">− ' + yen(t.kimatsu) + "</td></tr>" +
      '<tr class="sum"><td>差引原価（売上原価）</td><td class="n">' + yen(t.cogs) + "</td></tr>" +
      "</tbody></table>";

    /* ③ 経費 */
    var cats = Object.keys(t.exp).sort(function (a, b) { return t.exp[b] - t.exp[a]; });
    $("taxExp").innerHTML = cats.length
      ? '<table class="c-tbl"><tbody>' + cats.map(function (c) {
          var auto = "";
          if (c === "支払手数料" && t.autoFee) auto = '<span class="sub">うち ' + yen(t.autoFee) + " 円は売れた物の販売手数料から自動集計</span>";
          if (c === "荷造運賃" && t.autoShip) auto = '<span class="sub">うち ' + yen(t.autoShip) + " 円は売れた物の発送送料から自動集計</span>";
          return "<tr><td>" + esc(c) + auto + '</td><td class="n">' + yen(t.exp[c]) + "</td></tr>";
        }).join("") +
        '<tr class="sum"><td>経費 合計</td><td class="n">' + yen(t.expTotal) + "</td></tr></tbody></table>"
      : '<div class="s-empty">' + y + "年の経費はまだありません。</div>";

    /* ④ もうけ */
    $("taxResult").innerHTML =
      '<div class="c-big ' + (t.income >= 0 ? "up" : "down") + '">' + yen(t.income) + " 円</div>" +
      '<div class="c-formula">' +
        "売上 <b>" + yen(t.sales) + "</b> − 売上原価 <b>" + yen(t.cogs) + "</b> − 経費 <b>" + yen(t.expTotal) + "</b>" +
        "<br>＝ <b>" + yen(t.income) + " 円</b>（確定申告書の「所得金額」に書く数字）" +
      "</div>" +
      '<p class="s-hint" style="margin-top:12px">' +
        (t.income > 0
          ? "ここから、青色申告特別控除・国民健康保険料・国民年金・基礎控除（48万円）などを引いた残りに税金がかかります。" +
            "<b>会社員で副業の場合、この所得が年20万円を超えると確定申告が必要</b>です（住民税の申告は20万円以下でも必要）。"
          : "赤字です。青色申告なら赤字を3年間くりこして、来年以降の黒字と相殺できます。") +
      "</p>";
  }

  // ====================================================================
  // 16. CSVの書き出し
  // ====================================================================

  function csvSummary() {
    var y = $("taxYear").value;
    var t = taxSummary(y);
    var rows = [
      ["確定申告 年間集計", y + "年（1月1日〜12月31日）"],
      [],
      ["項目", "金額（円）", "説明"],
      ["売上（収入）金額", t.sales, y + "年に売れた " + t.soldCount + " 点の売値の合計"],
      ["期首商品棚卸高", t.kishu, (Number(y) - 1) + "年末に持っていた売り物の原価"],
      ["仕入金額", t.shiire, y + "年に仕入れた売り物の原価（送料など込み）"],
      ["小計", t.kishu + t.shiire, "期首棚卸＋仕入"],
      ["期末商品棚卸高", t.kimatsu, y + "年末に売れ残った " + t.stockCount + " 点の原価（差し引く）"],
      ["差引原価（売上原価）", t.cogs, "期首棚卸＋仕入−期末棚卸"],
      ["差引金額（売上総利益）", t.gross, "売上−売上原価"],
      []
    ];
    rows.push(["経費の内訳", "金額（円）", ""]);
    Object.keys(t.exp).sort(function (a, b) { return t.exp[b] - t.exp[a]; }).forEach(function (c) {
      rows.push([c, t.exp[c], ""]);
    });
    rows.push(["経費 合計", t.expTotal, ""]);
    rows.push([]);
    rows.push(["所得金額", t.income, "売上−売上原価−経費（※青色申告特別控除・各種所得控除を引く前）"]);
    rows.push([]);
    rows.push(["※消費税は税込のまま計算（免税事業者を想定）。減価償却は含みません。"]);
    saveCsv("確定申告_集計_" + y + ".csv", rows);
  }

  function csvSales() {
    var y = $("taxYear").value;
    var rows = [["売れた日", "品名", "販売先", "売値", "販売手数料", "手数料率(%)", "送料", "原価", "利益", "利益率(%)", "仕入日", "在庫日数", "メモ"]];
    soldInYear(y).slice().reverse().forEach(function (it) {
      var p = itemProfit(it);
      rows.push([
        it.soldDate, it.name, it.channel, intv(it.sellPrice), intv(it.fee), num(it.feePct, 0),
        intv(it.shipCost), itemCost(it), p,
        intv(it.sellPrice) > 0 ? (p / intv(it.sellPrice) * 100).toFixed(1) : "",
        it.buyDate, daysBetween(it.buyDate, it.soldDate), it.memo || ""
      ]);
    });
    saveCsv("売上明細_" + y + ".csv", rows);
  }

  function csvExpenses() {
    var y = $("taxYear").value;
    var rows = [["日付", "支払先", "科目", "支払金額", "仕事割合(%)", "経費にした金額", "支払方法", "レシート写真", "メモ"]];
    DB.receipts.filter(function (r) { return r.kind === "keihi" && yearOf(r.date) === y; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; })
      .forEach(function (r) {
        rows.push([r.date, r.shop, r.category, intv(r.total), intv(r.ratio, 100),
          keihiAmount(r), r.payment, r.photo ? "あり" : "なし", r.memo || ""]);
      });
    var t = taxSummary(y);
    if (t.autoFee) rows.push(["（自動集計）", "各販売サイト", "支払手数料", t.autoFee, 100, t.autoFee, "", "", "売れた物の販売手数料の合計"]);
    if (t.autoShip) rows.push(["（自動集計）", "配送会社", "荷造運賃", t.autoShip, 100, t.autoShip, "", "", "売れた物の発送送料の合計"]);
    saveCsv("経費明細_" + y + ".csv", rows);
  }

  function csvStock() {
    var y = $("taxYear").value;
    var e = y + "-12-31";
    var rows = [["棚卸表（" + y + "年12月31日 時点の在庫）"], [],
      ["品名", "仕入日", "原価", "状態", "出品価格", "メモ"]];
    var held = DB.items.filter(function (it) { return heldAt(it, e); })
      .sort(function (a, b) { return a.buyDate < b.buyDate ? -1 : 1; });
    held.forEach(function (it) {
      rows.push([it.name, it.buyDate, itemCost(it), STATUS_LABEL[it.status] || it.status, intv(it.listPrice) || "", it.memo || ""]);
    });
    rows.push(["合計 " + held.length + " 点", "", held.reduce(function (a, it) { return a + itemCost(it); }, 0), "", "", ""]);
    saveCsv("棚卸表_" + y + ".csv", rows);
  }

  // ====================================================================
  // 17. 設定：バックアップ
  // ====================================================================

  function doBackup() {
    var withPhotos = $("bkPhotos").checked;
    showMsg($("bkMsg"), "バックアップを作っています…", "");

    var base = { app: "choubo", v: 1, savedAt: new Date().toISOString(),
                 receipts: DB.receipts, items: DB.items, settings: DB.settings, photos: {} };

    var job = Promise.resolve();
    if (withPhotos && idbOk) {
      var withPhoto = DB.receipts.filter(function (r) { return r.photo; });
      job = withPhoto.reduce(function (chain, r) {
        return chain.then(function () {
          return photoGet(r.id).then(function (blob) {
            if (!blob) return null;
            return blobToDataUrl(blob).then(function (d) { base.photos[r.id] = d; });
          }).catch(function () { return null; });
        });
      }, Promise.resolve());
    }

    job.then(function () {
      var text = JSON.stringify(base);
      var name = "帳簿バックアップ_" + todayStr() + ".json";
      download(name, text, "application/json");
      showMsg($("bkMsg"),
        "✅ <b>" + esc(name) + "</b> を保存しました（" + bytesLabel(text.length) + "）。<br>" +
        "このファイルを iCloud や Google ドライブなど、<b>端末が壊れても残る場所</b>に置いてください。", "ok");
    }).catch(function (e) {
      showMsg($("bkMsg"), "バックアップに失敗しました: " + esc(e.message || e), "err");
    });
  }

  function doRestore(file) {
    var fr = new FileReader();
    fr.onload = function () {
      var o;
      try { o = JSON.parse(fr.result); } catch (e) {
        showMsg($("bkMsg"), "このファイルは読めませんでした（JSONではないようです）。", "err"); return;
      }
      if (!o || o.app !== "choubo" || !Array.isArray(o.receipts)) {
        showMsg($("bkMsg"), "帳簿のバックアップファイルではないようです。", "err"); return;
      }
      var nr = o.receipts.length, ni = (o.items || []).length;
      var np = o.photos ? Object.keys(o.photos).length : 0;
      if (!confirm("バックアップを復元します。\n\nレシート " + nr + " 件 / 在庫 " + ni + " 点 / 写真 " + np + " 枚\n\n" +
                   "⚠️ 今このブラウザに入っているデータは、すべて置きかえられます。よろしいですか？")) return;

      DB.receipts = o.receipts;
      DB.items = o.items || [];
      DB.settings = o.settings || {};
      if (!DB.settings.fees) DB.settings.fees = {};
      Object.keys(DEFAULT_FEES).forEach(function (k) {
        if (typeof DB.settings.fees[k] !== "number") DB.settings.fees[k] = DEFAULT_FEES[k];
      });
      if (!save()) return;

      var ph = o.photos || {};
      var keys = Object.keys(ph);
      keys.reduce(function (chain, k) {
        return chain.then(function () { return photoPut(k, dataUrlToBlob(ph[k])).catch(function () {}); });
      }, Promise.resolve()).then(function () {
        fillAllYearSelects();
        renderFees();
        renderAll();
        showMsg($("bkMsg"), "✅ 復元しました（レシート " + nr + " 件 / 在庫 " + ni + " 点 / 写真 " + keys.length + " 枚）。", "ok");
      });
    };
    fr.onerror = function () { showMsg($("bkMsg"), "ファイルを読めませんでした。", "err"); };
    fr.readAsText(file);
  }

  function renderUsage() {
    var el = $("bkUsage");
    var bytes = 0;
    try { bytes = (localStorage.getItem(LS_KEY) || "").length; } catch (e) {}
    var photoN = DB.receipts.filter(function (r) { return r.photo; }).length;
    var txt = "いまの帳簿データ: レシート " + DB.receipts.length + " 件／在庫・売上 " + DB.items.length +
      " 点（文字データ " + bytesLabel(bytes) + "）／レシート写真 " + photoN + " 枚";
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (est) {
        if (est && est.usage != null) {
          el.textContent = txt + "／このサイトが使っている容量 " + bytesLabel(est.usage) +
            (est.quota ? "（上限の目安 " + bytesLabel(est.quota) + "）" : "");
        } else { el.textContent = txt; }
      }).catch(function () { el.textContent = txt; });
    } else { el.textContent = txt; }
  }

  // ====================================================================
  // 18. 設定：手数料率
  // ====================================================================

  function renderFees() {
    $("feeRows").innerHTML = Object.keys(DB.settings.fees).map(function (c) {
      return '<div class="c-fee"><label for="fee_' + esc(c) + '">' + esc(c) + "</label>" +
        '<input id="fee_' + esc(c) + '" type="number" inputmode="decimal" min="0" max="100" step="0.1" value="' +
        DB.settings.fees[c] + '" /><span class="pct">％</span></div>';
    }).join("");
  }

  function saveFees() {
    Object.keys(DB.settings.fees).forEach(function (c) {
      var el = $("fee_" + c);
      if (el) {
        var v = num(el.value, 0);
        DB.settings.fees[c] = Math.min(100, Math.max(0, v));
      }
    });
    if (save()) {
      renderFees();
      showMsg($("feeMsg"), "✅ 保存しました。次に「売れた」を登録するときから、この手数料率が入ります。", "ok");
    }
  }

  // ====================================================================
  // 19. 設定：サンプルデータ・全消去
  // ====================================================================

  function addDemo() {
    if (DB.receipts.some(function (r) { return r.demo; })) {
      showMsg($("demoMsg"), "すでにサンプルが入っています。", "warn"); return;
    }
    var y = thisYear();
    function d(m, day) { return y + "-" + String(m).padStart(2, "0") + "-" + String(day).padStart(2, "0"); }

    var r1 = newId("r"), r2 = newId("r"), r3 = newId("r");
    DB.receipts.push(
      { id: r1, kind: "shiire", date: d(3, 12), shop: "【サンプル】ハードオフ〇〇店", category: "",
        total: 5400, ratio: 100, payment: "現金", memo: "ジャンクコーナーで購入", photo: false, demo: true, created: new Date().toISOString() },
      { id: r2, kind: "shiire", date: d(11, 5), shop: "【サンプル】リサイクル〇〇", category: "",
        total: 3200, ratio: 100, payment: "クレジットカード", memo: "", photo: false, demo: true, created: new Date().toISOString() },
      { id: r3, kind: "keihi", date: d(3, 20), shop: "【サンプル】ダイソー", category: "荷造運賃",
        total: 880, ratio: 100, payment: "現金", memo: "プチプチ・ダンボール", photo: false, demo: true, created: new Date().toISOString() }
    );

    function mk(rid, name, buy, cost, extra) {
      var o = { id: newId("i"), receiptId: rid, name: "【サンプル】" + name, buyDate: buy, cost: cost,
        status: "zaiko", listPrice: 0, outDate: "", soldDate: "", sellPrice: 0, feePct: 0, fee: 0,
        shipCost: 0, channel: "", memo: "", demo: true, created: new Date().toISOString() };
      Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; });
      DB.items.push(o);
      return o;
    }
    /* 売れた物（利益が出る例・損した例） */
    mk(r1, "ゲーム機本体", d(3, 12), 3000, {
      status: "sold", outDate: d(4, 2), soldDate: d(4, 2), sellPrice: 8800,
      channel: "メルカリ", feePct: 10, fee: 880, shipCost: 900, listPrice: 8800
    });
    mk(r1, "ソフト詰め合わせ", d(3, 12), 2400, {
      status: "sold", outDate: d(5, 18), soldDate: d(5, 18), sellPrice: 3000,
      channel: "メルカリ", feePct: 10, fee: 300, shipCost: 520, listPrice: 3000
    });
    /* 売れ残り（期末棚卸になる例） */
    mk(r2, "フィギュア", d(11, 5), 1800, { status: "listed", listPrice: 4500 });
    mk(r2, "カメラ用レンズ", d(11, 5), 1400, {});

    if (!save()) return;
    fillAllYearSelects();
    renderAll();
    showMsg($("demoMsg"),
      "✅ サンプルを入れました。「📊 確定申告」タブを見ると、<b>売れた2点だけが売上原価になり、売れ残り2点は期末棚卸として差し引かれる</b>のが分かります。", "ok");
  }

  function delDemo() {
    var n = DB.receipts.filter(function (r) { return r.demo; }).length +
            DB.items.filter(function (it) { return it.demo; }).length;
    if (!n) { showMsg($("demoMsg"), "サンプルは入っていません。", "warn"); return; }
    DB.receipts = DB.receipts.filter(function (r) { return !r.demo; });
    DB.items = DB.items.filter(function (it) { return !it.demo; });
    if (!save()) return;
    fillAllYearSelects();
    renderAll();
    showMsg($("demoMsg"), "🧹 サンプルを消しました（自分で入れたデータは残っています）。", "ok");
  }

  function wipeAll() {
    if (!confirm("帳簿のデータを全部消します。元に戻せません。\n\n先にバックアップは保存しましたか？")) return;
    if (!confirm("本当に消していいですか？（最後の確認）")) return;
    var ids = DB.receipts.filter(function (r) { return r.photo; }).map(function (r) { return r.id; });
    DB.receipts = []; DB.items = [];
    save();
    ids.reduce(function (chain, id) {
      return chain.then(function () { return photoDel(id).catch(function () {}); });
    }, Promise.resolve()).then(function () {
      fillAllYearSelects();
      renderAll();
      alert("全部消しました。");
    });
  }

  // ====================================================================
  // 20. 画面の描き直し
  // ====================================================================

  function fillAllYearSelects() {
    fillYearSelect($("recYear"));
    fillYearSelect($("saYear"));
    fillYearSelect($("taxYear"));
  }

  function renderAll() {
    renderReceipts();
    renderStock();
    renderSales();
    renderTax();
    renderUsage();
  }

  // ====================================================================
  // 21. 起動
  // ====================================================================

  function init() {
    load();
    initTheme();
    initTabs();

    /* 科目の選択肢 */
    $("ke_cat").innerHTML = CATEGORIES.map(function (c) {
      return '<option value="' + esc(c.v) + '">' + esc(c.t) + "</option>";
    }).join("");
    function paintCatHint() {
      $("catHint").innerHTML = CAT_HINT[$("ke_cat").value] || "";
    }
    $("ke_cat").addEventListener("change", paintCatHint);
    paintCatHint();

    /* 仕入れ／経費の切り替え */
    Array.prototype.forEach.call(document.querySelectorAll("#kindSeg .c-seg-btn"), function (b) {
      b.addEventListener("click", function () {
        Array.prototype.forEach.call(document.querySelectorAll("#kindSeg .c-seg-btn"), function (x) {
          x.classList.toggle("active", x === b);
        });
        $("formShiire").classList.toggle("s-hide", b.dataset.kind !== "shiire");
        $("formKeihi").classList.toggle("s-hide", b.dataset.kind !== "keihi");
      });
    });

    /* 在庫のしぼりこみ */
    Array.prototype.forEach.call(document.querySelectorAll("#stFilter .c-seg-btn"), function (b) {
      b.addEventListener("click", function () {
        Array.prototype.forEach.call(document.querySelectorAll("#stFilter .c-seg-btn"), function (x) {
          x.classList.toggle("active", x === b);
        });
        stockFilter = b.dataset.f;
        renderStock();
      });
    });
    $("stQuery").addEventListener("input", renderStock);

    /* 仕入れフォーム */
    $("shAddLine").addEventListener("click", function () { addShLine(); });
    $("sh_extra").addEventListener("input", paintShTotal);
    $("shSave").addEventListener("click", saveShiire);
    $("shClear").addEventListener("click", function () {
      if (confirm("入力した内容を消します。よろしいですか？")) clearShForm();
    });
    hookPhoto("sh_photo", "shPhotoPrev", function (b) { shPhotoBlob = b; });

    /* 経費フォーム */
    $("ke_total").addEventListener("input", paintKeTotal);
    $("ke_ratio").addEventListener("input", paintKeTotal);
    $("keSave").addEventListener("click", saveKeihi);
    $("keClear").addEventListener("click", function () {
      if (confirm("入力した内容を消します。よろしいですか？")) clearKeForm();
    });
    hookPhoto("ke_photo", "kePhotoPrev", function (b) { kePhotoBlob = b; });

    /* 年の選択 */
    fillAllYearSelects();
    $("recYear").addEventListener("change", renderReceipts);
    $("saYear").addEventListener("change", renderSales);
    $("taxYear").addEventListener("change", renderTax);

    /* CSV */
    $("csvSum").addEventListener("click", csvSummary);
    $("csvSales").addEventListener("click", csvSales);
    $("csvExp").addEventListener("click", csvExpenses);
    $("csvStock").addEventListener("click", csvStock);

    /* 設定 */
    renderFees();
    $("feeSave").addEventListener("click", saveFees);
    $("bkSave").addEventListener("click", doBackup);
    $("bkLoad").addEventListener("click", function () { $("bkFile").click(); });
    $("bkFile").addEventListener("change", function () {
      if (this.files && this.files[0]) doRestore(this.files[0]);
      this.value = "";
    });
    $("demoAdd").addEventListener("click", addDemo);
    $("demoDel").addEventListener("click", delDemo);
    $("wipeBtn").addEventListener("click", wipeAll);

    /* ダイアログ */
    $("modalClose").addEventListener("click", closeModal);
    $("modal").addEventListener("click", function (e) { if (e.target === $("modal")) closeModal(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !$("modal").classList.contains("s-hide")) closeModal();
    });

    clearShForm();
    clearKeForm();
    renderAll();

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
