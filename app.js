/* Inventaire loisir — appli web (PWA), dérivée de l'inventaire Solustoc. Aucune donnée n'est stockée sur GitHub :
   tout reste sur le téléphone (IndexedDB) puis part vers le relais Google (Drive + Sheet de Brice). */
(function () {
  "use strict";
  var CFG = window.APP_CONFIG || {};
  var $ = function (id) { return document.getElementById(id); };

  // ---------- Utilitaires ----------
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function num(v) { var n = parseFloat(String(v).replace(",", ".")); return isFinite(n) ? n : 0; }
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    return Math.random().toString(36).slice(2, 14);
  }
  function clean(s) { return String(s || "").trim().replace(/[\\/:*?"<>|#%]+/g, "-").replace(/\s+/g, " "); }
  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove("show"); }, 2200);
  }
  function fmt(n) { return Number(n).toLocaleString("fr-FR", { maximumFractionDigits: 2 }); }

  // ---------- Base locale (IndexedDB) ----------
  var db;
  function openDb() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open("inventaire-loisir", 1);
      r.onupgradeneeded = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains("lines")) d.createObjectStore("lines", { keyPath: "id" });
        if (!d.objectStoreNames.contains("palettes")) d.createObjectStore("palettes", { keyPath: "id" });
      };
      r.onsuccess = function () { db = r.result; res(); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function tx(store, mode, fn) {
    return new Promise(function (res, rej) {
      var t = db.transaction(store, mode), s = t.objectStore(store), out = fn(s);
      t.oncomplete = function () { res(out && out.result !== undefined ? out.result : undefined); };
      t.onerror = function () { rej(t.error); };
      t.onabort = function () { rej(t.error); };
    });
  }
  function getAll(store) { return tx(store, "readonly", function (s) { return s.getAll(); }); }
  function put(store, v) { return tx(store, "readwrite", function (s) { return s.put(v); }); }

  // ---------- Session ----------
  var session = null; // {name, code, lot}
  function loadSession() { try { return JSON.parse(localStorage.getItem("inv_session")); } catch (e) { return null; } }
  function saveSession() { try { localStorage.setItem("inv_session", JSON.stringify(session)); } catch (e) {} }

  // ---------- État ----------
  var currentClosed = false;   // la palette ouverte est-elle terminée ?
  var currentPalette = null;   // nom
  var editingId = null;        // id de la ligne en cours de modification
  var photos = [];             // [{blob, url}] du formulaire
  var syncing = false;
  var lastError = "";

  // ---------- Navigation ----------
  function show(view) {
    ["vLogin", "vPalettes", "vArticle"].forEach(function (v) { $(v).hidden = (v !== view); });
    $("bar").hidden = (view === "vLogin");
    $("backBtn").hidden = (view !== "vArticle");
    if (view === "vPalettes") { $("barTitle").textContent = "Palettes"; }
    window.scrollTo(0, 0);
  }

  // ---------- Connexion ----------
  function initLogin() {
    var dl = $("lotList"); dl.innerHTML = (CFG.LOTS || []).map(function (l) { return '<option value="' + esc(l) + '">'; }).join("");
    var cl = $("clientList"); cl.innerHTML = (CFG.CLIENTS || []).map(function (c) {
      return '<option value="' + esc(c[0]) + '">' + esc(c[1]) + "</option>";
    }).join("");
    var s = loadSession();
    if (s) { $("loginLot").value = s.lot || ""; }
    else if (CFG.LOTS && CFG.LOTS[0]) $("loginLot").value = CFG.LOTS[0];
  }

  function call(payload) {
    return fetch(CFG.SCRIPT_URL, { method: "POST", body: JSON.stringify(payload) })
      .then(function (r) { return r.json(); });
  }

  function doLogin() {
    var name = "", code = $("loginCode").value.trim(), lot = clean($("loginLot").value).toUpperCase();
    var msg = $("loginMsg"); msg.textContent = ""; msg.className = "msg";
    if (!lot || (!code && CFG.SCRIPT_URL)) { msg.textContent = "Le code et le lot sont obligatoires."; return; }
    var btn = $("loginBtn"); btn.disabled = true; btn.textContent = "Vérification…";
    var done = function (offline, nomCode) {
      name = nomCode || name || "Inconnu";
      session = { name: name, code: code, lot: lot };
      saveSession();
      btn.disabled = false; btn.textContent = "Commencer";
      $("loginCode").value = "";
      if (offline) toast("Hors ligne : le code sera vérifié à l'envoi.");
      enterPalettes();
    };
    var fail = function (m) { btn.disabled = false; btn.textContent = "Commencer"; msg.textContent = m; };
    if (!CFG.SCRIPT_URL) { done(false); return; }
    call({ action: "check", code: code, helper: name }).then(function (r) {
      if (r && r.ok) done(false, r.name); else fail("Code refusé. Vérifie-le auprès de Brice.");
    }).catch(function () {
      // Pas de réseau : on laisse commencer, le code sera contrôlé à l'envoi.
      if (!navigator.onLine) done(true); else fail("Le relais ne répond pas. Réessaie dans un instant.");
    });
  }

  function logout() {
    session = null; try { localStorage.removeItem("inv_session"); } catch (e) {}
    $("menuDlg").close(); initLogin(); show("vLogin");
  }

  // ---------- Palettes ----------
  function palId(lot, name) { return lot + "|" + name; }

  function enterPalettes() {
    $("barSub").textContent = session.lot + " · " + session.name;
    show("vPalettes"); renderPalettes(); updateChip(); sync();
  }

  function renderPalettes() {
    Promise.all([getAll("palettes"), getAll("lines")]).then(function (r) {
      var allPals = r[0].filter(function (p) { return p.lot === session.lot; });
      var pals = allPals.filter(function (p) { return !p.deleted; });
      var lines = r[1].filter(function (l) { return l.lot === session.lot && !l.deleted; });
      // palettes vues uniquement par les lignes (sécurité) — sauf si la palette a été supprimée
      lines.forEach(function (l) {
        if (allPals.some(function (p) { return p.name === l.palette && p.deleted; })) return;
        if (!pals.some(function (p) { return p.name === l.palette; })) pals.push({ id: palId(l.lot, l.palette), lot: l.lot, name: l.palette, created: l.created });
      });
      pals.sort(function (a, b) { return (b.created || 0) - (a.created || 0); });
      $("palEmpty").hidden = pals.length > 0;
      $("palList").innerHTML = pals.map(function (p) {
        var ls = lines.filter(function (l) { return l.palette === p.name; });
        var tot = ls.reduce(function (a, l) { return a + l.total; }, 0);
        return '<li class="tap" data-pal="' + esc(p.name) + '"><div><div class="t">' + esc(p.name) +
          '</div><div class="s">' + ls.length + " article(s) · " + fmt(tot) + ' pièces <span class="tag ' +
          (p.closed ? "sent" : "pending") + '">' + (p.closed ? "terminée ✓" : "en cours") + '</span></div></div><div class="acts"><button type="button" class="delPal" data-delpal="' +
          esc(p.name) + '" aria-label="Supprimer la palette ' + esc(p.name) + '">🗑</button><span>›</span></div></li>';
      }).join("");
    });
  }

  function createPalette() {
    var name = clean($("newPalName").value), msg = $("palMsg"); msg.textContent = "";
    if (!name) { msg.textContent = "Donne un nom à la palette."; return; }
    getAll("palettes").then(function (all) {
      var exists = all.some(function (p) { return p.id === palId(session.lot, name); });
      var go = function () { $("newPalName").value = ""; openPalette(name); };
      if (exists) {
        // palette supprimée puis recréée sous le même nom : on la remet à zéro
        var old = all.filter(function (p) { return p.id === palId(session.lot, name); })[0];
        if (old && old.deleted) {
          old.deleted = false; old.closed = false; old.closedAt = null; old.created = Date.now(); old.sync = "pending";
          put("palettes", old).then(function () { sync(); go(); });
          return;
        }
        go(); return;
      }
      put("palettes", { id: palId(session.lot, name), lot: session.lot, name: name, created: Date.now() }).then(go);
    });
  }

  // ---------- Article ----------
  function openPalette(name) {
    currentPalette = name; editingId = null;
    $("artPal").textContent = name; $("barTitle").textContent = name;
    getAll("palettes").then(function (all) {
      var p = all.filter(function (x) { return x.id === palId(session.lot, name); })[0];
      currentClosed = !!(p && p.closed);
      applyClosed(); resetForm(); show("vArticle"); renderLines();
    });
  }

  function applyClosed() {
    $("artForm").hidden = currentClosed;
    $("closedBox").hidden = !currentClosed;
    $("closeBtn").hidden = currentClosed;
  }

  // Palette suivante : AD 1-1 → AD 1-2 ; DAM 1 → DAM 2 ; sans numéro → ajoute « 2 ».
  function nextName(n) {
    var m = /^(.*?)(\d+)(\s*)$/.exec(n);
    return m ? m[1] + (parseInt(m[2], 10) + 1) + m[3] : n + " 2";
  }

  function setPaletteState(name, closed) {
    var id = palId(session.lot, name);
    return getAll("palettes").then(function (all) {
      var p = all.filter(function (x) { return x.id === id; })[0] || { id: id, lot: session.lot, name: name, created: Date.now() };
      p.closed = closed; p.closedAt = closed ? Date.now() : null; p.sync = "pending";
      return put("palettes", p);
    });
  }

  function closePalette() {
    getAll("lines").then(function (all) {
      var ls = all.filter(function (l) { return l.lot === session.lot && l.palette === currentPalette && !l.deleted; });
      if (!ls.length) { toast("Aucun article dans cette palette."); return; }
      var tot = ls.reduce(function (a, l) { return a + l.total; }, 0);
      if (!confirm("Terminer la palette " + currentPalette + " ?\n" + ls.length + " article(s), " + fmt(tot) +
        " pièces.\nElle sera verrouillée (tu pourras la rouvrir si besoin).")) return;
      return setPaletteState(currentPalette, true).then(function () {
        var done = currentPalette, next = nextName(done);
        toast("Palette " + done + " terminée ✓");
        show("vPalettes"); renderPalettes(); $("newPalName").value = next; updateChip(); sync();
      });
    });
  }

  // Supprime une palette et tous ses articles (sur le téléphone et, à l'envoi, dans le Sheet : lignes « SUPPRIMÉ »).
  function deletePalette(name) {
    getAll("lines").then(function (all) {
      var ls = all.filter(function (l) { return l.lot === session.lot && l.palette === name && !l.deleted; });
      var msg = "Supprimer la palette " + name + " ?\n" +
        (ls.length ? ls.length + " article(s) seront supprimés avec elle." : "Elle est vide.") + "\nCette action est définitive.";
      if (!confirm(msg)) return;
      var now = Date.now();
      return Promise.all(all.filter(function (l) { return l.lot === session.lot && l.palette === name && !l.deleted; }).map(function (l) {
        l.deleted = true; l.sync = "pending"; l.updated = now; return put("lines", l);
      })).then(function () {
        return getAll("palettes");
      }).then(function (pals) {
        var id = palId(session.lot, name);
        var p = pals.filter(function (x) { return x.id === id; })[0] || { id: id, lot: session.lot, name: name, created: now };
        p.deleted = true; p.sync = "pending";
        return put("palettes", p);
      }).then(function () {
        toast("Palette " + name + " supprimée");
        renderPalettes(); updateChip(); sync();
      });
    });
  }

  function reopenPalette() {
    setPaletteState(currentPalette, false).then(function () {
      currentClosed = false; applyClosed(); renderLines(); updateChip(); sync();
    });
  }

  // ---------- Plusieurs tailles / variantes : une ligne du Sheet par taille, une seule photo ----------
  var varMode = false;
  function addVarRow(label, qty) {
    var d = document.createElement("div"); d.className = "row gap varRow";
    d.innerHTML = '<input class="vLab" type="text" placeholder="Taille (ex. M)" autocapitalize="characters" value="' + esc(label || "") + '">' +
      '<input class="vQty" type="number" inputmode="numeric" min="0" step="1" placeholder="Qté" value="' + esc(qty || "") + '">' +
      '<button type="button" class="icon vDel" aria-label="Retirer cette taille">×</button>';
    $("varRows").appendChild(d);
    return d;
  }
  function setVarMode(on) {
    varMode = !!on;
    $("varBox").hidden = !varMode; $("varToggle").hidden = varMode; $("qtyBox").hidden = varMode;
    $("varRows").innerHTML = "";
    if (varMode) { addVarRow(); addVarRow(); addVarRow(); }
    updateTotal();
  }
  function varList() {
    var out = [];
    Array.prototype.forEach.call($("varRows").querySelectorAll(".varRow"), function (r) {
      var lab = r.querySelector(".vLab").value.trim(), q = num(r.querySelector(".vQty").value);
      if (q > 0) out.push({ label: lab, qty: q });
    });
    return out;
  }

  function resetForm(keepClient) {
    var c = keepClient ? $("fClient").value : "";
    $("artForm").reset(); $("fClient").value = c; setVarMode(false);
    photos.forEach(function (p) { URL.revokeObjectURL(p.url); }); photos = [];
    editingId = null; $("editBanner").hidden = true; $("saveBtn").textContent = "Enregistrer et article suivant";
    $("artMsg").textContent = ""; clearAi(); renderThumbs(); updateTotal();
  }

  function updateTotal() {
    var ppc = num($("fPpc").value), c = num($("fCartons").value), v = num($("fVrac").value),
        cpp = num($("fCpp").value), pr = num($("fPrix").value);
    var base = varMode ? varList().reduce(function (a, x) { return a + x.qty; }, 0) : (ppc * c + v);
    var total = base * ($("fRetrait").checked ? -1 : 1);
    $("tTotal").textContent = fmt(total);
    $("tPal").textContent = (!varMode && cpp > 0 && c > 0) ? ("≈ " + fmt(Math.round(c / cpp * 100) / 100) + " palette(s) à " + fmt(cpp) + " colis") : "";
    $("tVal").textContent = (pr > 0 && total > 0) ? ("Valeur prix public : " + fmt(Math.round(total * pr * 100) / 100) + " €") : "";
  }

  function renderThumbs() {
    $("thumbs").innerHTML = "";
    photos.forEach(function (p, i) {
      var d = document.createElement("div"); d.className = "thumb";
      var im = document.createElement("img"); im.src = p.url; im.alt = "photo " + (i + 1);
      var b = document.createElement("button"); b.type = "button"; b.textContent = "×"; b.setAttribute("aria-label", "Retirer la photo");
      b.onclick = function () { URL.revokeObjectURL(p.url); photos.splice(i, 1); renderThumbs(); };
      d.appendChild(im); d.appendChild(b); $("thumbs").appendChild(d);
    });
    $("aiBtn").hidden = !CFG.SCRIPT_URL;
    $("aiBtn").disabled = photos.length < 1;
    $("aiBtn").textContent = photos.length < 1 ? "✨ Lire les photos (IA) — prends d'abord une photo" : "✨ Lire les photos (IA)";
    var full = photos.length >= (CFG.MAX_PHOTOS || 5);
    $("camBtn").classList.toggle("disabled", full); $("photoBtn").classList.toggle("disabled", full); $("photoBtn2").classList.toggle("disabled", full);
  }

  function compress(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        var side = CFG.PHOTO_MAX_SIDE || 1600, w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, side / Math.max(w, h));
        var cv = document.createElement("canvas"); cv.width = Math.round(w * k); cv.height = Math.round(h * k);
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(url);
        cv.toBlob(function (b) { b ? res(b) : rej(new Error("compress")); }, "image/jpeg", CFG.PHOTO_QUALITY || 0.72);
      };
      img.onerror = function () { URL.revokeObjectURL(url); rej(new Error("image")); };
      img.src = url;
    });
  }

  function onPhoto(ev) {
    var f = ev.target.files && ev.target.files[0]; ev.target.value = "";
    if (!f) return;
    if (photos.length >= (CFG.MAX_PHOTOS || 5)) { toast("Maximum " + (CFG.MAX_PHOTOS || 5) + " photos."); return; }
    openCrop(f);
  }

  // ---------- Lecture de l'étiquette par IA ----------
  function clearAi() {
    ["fRef", "fDesig", "fPpc", "fDluo", "fComment"].forEach(function (id) { $(id).classList.remove("ai"); });
    $("aiMsg").textContent = ""; $("aiMsg").className = "msg";
  }

  var AI_ERR = {
    NO_KEY: "La lecture par IA n'est pas encore activée. Tape à la main.",
    PLAFOND_JOUR: "Limite de lectures IA atteinte pour aujourd'hui. Tape à la main.",
    CODE_INVALIDE: "Code refusé : reconnecte-toi.",
    IA_401: "La clé de l'IA est refusée. Préviens Brice.", IA_402: "Plus de crédit sur le compte IA. Préviens Brice.",
    IA_429: "L'IA est saturée, réessaie dans un instant."
  };

  // Lecture IA automatique : 4 s après la dernière photo (le temps d'en prendre 2 à 4), l'IA choisit le titre en français.
  var aiTimer = null;
  function scheduleAi() {
    if (!CFG.SCRIPT_URL) return;
    clearTimeout(aiTimer);
    $("aiMsg").className = "msg"; $("aiMsg").textContent = "✨ L'IA va lire les photos dans quelques secondes (prends les autres photos de l'article)…";
    aiTimer = setTimeout(function () { if (photos.length && !$("aiBtn").disabled) readLabel(); }, 4000);
  }

  function readLabel() {
    if (!photos.length) { return; }
    if (!navigator.onLine) { $("aiMsg").textContent = "Pas de réseau : la lecture IA est impossible, tape à la main."; return; }
    var btn = $("aiBtn"), msg = $("aiMsg"); clearAi();
    btn.disabled = true; btn.textContent = "Lecture en cours…";
    Promise.all(photos.map(function (p) { return blobToDataUrl(p.blob); })).then(function (urls) {
      return call({ action: "ocr", code: session.code, images: urls });
    }).then(function (r) {
      if (!r || !r.ok) { msg.textContent = AI_ERR[r && r.error] || ("Lecture impossible (" + ((r && r.error) || "erreur") + "). Tape à la main."); return; }
      var d = r.data || {}, filled = 0;
      var put2 = function (id, v) { if (v) { $(id).value = v; $(id).classList.add("ai"); filled++; } };
      put2("fRef", d.ref); put2("fDesig", d.designation); put2("fPpc", d.ppc || ""); put2("fDluo", d.dluo);
      if (d.origine && !$("fComment").value.trim()) { $("fComment").value = "Texte d'origine : " + d.origine; $("fComment").classList.add("ai"); filled++; }
      updateTotal();
      if (filled) { msg.className = "msg ok"; msg.textContent = "✨ Lu par IA : vérifie les champs en jaune avant d'enregistrer."; }
      else msg.textContent = "Rien de lisible sur ces photos. Tape à la main ou reprends-en une plus nette.";
    }).catch(function () { msg.textContent = "Lecture impossible (réseau). Tape à la main."; })
      .then(function () { btn.disabled = photos.length < 1; btn.textContent = "✨ Lire les photos (IA)"; });
  }

  // ---------- Cadrage de la photo ----------
  var crop = { url: null, dw: 0, dh: 0, r: { x: 0, y: 0, w: 0, h: 0 }, drag: null };

  function applyCrop() {
    var s = $("cropRect").style, r = crop.r;
    s.left = r.x + "px"; s.top = r.y + "px"; s.width = r.w + "px"; s.height = r.h + "px";
  }

  function openCrop(file) {
    var im = $("cropImg");
    if (crop.url) URL.revokeObjectURL(crop.url);
    crop.url = URL.createObjectURL(file);
    im.onload = function () {
      $("cropDlg").showModal();
      var measure = function (n) {
        crop.dw = im.clientWidth; crop.dh = im.clientHeight; // lire la taille force la mise en page
        if (!(crop.dw > 0 && crop.dh > 0) && n < 20) { setTimeout(function () { measure(n + 1); }, 50); return; }
        crop.r = { x: crop.dw * 0.06, y: crop.dh * 0.06, w: crop.dw * 0.88, h: crop.dh * 0.88 };
        applyCrop();
      };
      measure(0);
    };
    im.onerror = function () { toast("Photo illisible, réessaie."); };
    im.src = crop.url;
  }

  function closeCrop() {
    try { $("cropDlg").close(); } catch (e) {}
    if (crop.url) { URL.revokeObjectURL(crop.url); crop.url = null; }
    $("cropImg").removeAttribute("src");
  }

  function cropMove(e) {
    var d = crop.drag; if (!d) return;
    var dx = e.clientX - d.sx, dy = e.clientY - d.sy, r = d.r, MIN = 48, W = crop.dw, H = crop.dh;
    var x1 = r.x, y1 = r.y, x2 = r.x + r.w, y2 = r.y + r.h;
    if (d.mode === "move") {
      var nx = Math.min(Math.max(r.x + dx, 0), W - r.w), ny = Math.min(Math.max(r.y + dy, 0), H - r.h);
      crop.r = { x: nx, y: ny, w: r.w, h: r.h };
    } else {
      if (d.mode.indexOf("l") >= 0) x1 = Math.min(Math.max(r.x + dx, 0), x2 - MIN);
      if (d.mode.indexOf("r") >= 0) x2 = Math.max(Math.min(x2 + dx, W), x1 + MIN);
      if (d.mode.indexOf("t") >= 0) y1 = Math.min(Math.max(r.y + dy, 0), y2 - MIN);
      if (d.mode.indexOf("b") >= 0) y2 = Math.max(Math.min(y2 + dy, H), y1 + MIN);
      crop.r = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    applyCrop();
  }

  function cropDone(full) {
    var im = $("cropImg"), k = im.naturalWidth / crop.dw, r = full ? { x: 0, y: 0, w: crop.dw, h: crop.dh } : crop.r;
    var sx = Math.round(r.x * k), sy = Math.round(r.y * k), sw = Math.round(r.w * k), sh = Math.round(r.h * k);
    var side = CFG.PHOTO_MAX_SIDE || 1600, s = Math.min(1, side / Math.max(sw, sh));
    var cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(sw * s)); cv.height = Math.max(1, Math.round(sh * s));
    cv.getContext("2d").drawImage(im, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
    cv.toBlob(function (b) {
      closeCrop();
      if (!b) { toast("Photo illisible, réessaie."); return; }
      photos.push({ blob: b, url: URL.createObjectURL(b) }); renderThumbs(); scheduleAi();
    }, "image/jpeg", CFG.PHOTO_QUALITY || 0.72);
  }


  // ---------- Appareil photo avec cadre en direct + recadrage automatique ----------
  var cam = { stream: null, size: 0, track: null, torch: false, det: null, miss: 0, timer: null, hist: [], last: 0, lastBox: null, needMove: false, autoShot: true, seed: null, seedUntil: 0, lock: false };
  var CAM_SIZES = [{ n: "auto (suit le produit)", auto: true, w: 0.92, h: 0.84 }, { n: "grand", w: 0.92, h: 0.84 }, { n: "moyen", w: 0.74, h: 0.62 }, { n: "petit", w: 0.54, h: 0.42 }, { n: "plein écran", w: 1, h: 1 }];

  function camGuideRect() {
    var wrap = $("camWrap"), W = wrap.clientWidth, H = wrap.clientHeight, z = CAM_SIZES[cam.size];
    var v = $("camVideo");
    if (z.auto && cam.det && v.videoWidth) {
      var vw = v.videoWidth, vh = v.videoHeight, k = Math.max(W / vw, H / vh), ox = (vw * k - W) / 2, oy = (vh * k - H) / 2;
      var ax = Math.max(0, cam.det.x * vw * k - ox), ay = Math.max(0, cam.det.y * vh * k - oy);
      var aw = Math.min(W - ax, cam.det.w * vw * k), ah = Math.min(H - ay, cam.det.h * vh * k);
      if (aw > W * 0.06 && ah > H * 0.08) return { x: ax, y: ay, w: aw, h: ah, W: W, H: H };
    }
    var fw = (z.auto ? 0.6 : z.w), fh = (z.auto ? 0.5 : z.h);
    var gw = W * fw, gh = H * fh;
    return { x: (W - gw) / 2, y: (H - gh) / 2, w: gw, h: gh, W: W, H: H };
  }


  // Détection du produit : on regroupe les couleurs de l'image (k-means), on repère celles qui forment le fond
  // (elles dominent le pourtour), et le produit est ce qui reste au centre. Un appui sur l'écran choisit le produit.
  var detCv = document.createElement("canvas");
  function detectSubject(v) {
    if (!v.videoWidth) return null;
    var W = 96, H = Math.max(24, Math.round(96 * v.videoHeight / v.videoWidth)), n = W * H;
    detCv.width = W; detCv.height = H;
    var cx = detCv.getContext("2d", { willReadFrequently: true });
    cx.drawImage(v, 0, 0, W, H);
    var d = cx.getImageData(0, 0, W, H).data, x, y, i, j, c;
    var K = 6, cen = [], isBorder = new Uint8Array(n), t = 5;
    for (y = 0; y < H; y++) for (x = 0; x < W; x++) if (x < t || y < t || x >= W - t || y >= H - t) isBorder[y * W + x] = 1;
    var dist = function (p, q) { return Math.abs(d[p * 4] - q[0]) + Math.abs(d[p * 4 + 1] - q[1]) + Math.abs(d[p * 4 + 2] - q[2]); };
    // départ : un pixel du pourtour, puis le pixel le plus éloigné des centres déjà choisis
    var p0 = 0; cen.push([d[0], d[1], d[2]]);
    for (c = 1; c < K; c++) {
      var far = 0, fd = -1;
      for (i = 0; i < n; i += 3) { var m = 1e9; for (j = 0; j < cen.length; j++) { var dd = dist(i, cen[j]); if (dd < m) m = dd; } if (m > fd) { fd = m; far = i; } }
      cen.push([d[far * 4], d[far * 4 + 1], d[far * 4 + 2]]);
    }
    var asg = new Uint8Array(n);
    for (var it = 0; it < 6; it++) {
      var sum = []; for (c = 0; c < K; c++) sum.push([0, 0, 0, 0]);
      for (i = 0; i < n; i++) {
        var bi = 0, bd = 1e9;
        for (c = 0; c < K; c++) { var e = dist(i, cen[c]); if (e < bd) { bd = e; bi = c; } }
        asg[i] = bi; var sm = sum[bi]; sm[0] += d[i * 4]; sm[1] += d[i * 4 + 1]; sm[2] += d[i * 4 + 2]; sm[3]++;
      }
      for (c = 0; c < K; c++) if (sum[c][3]) cen[c] = [sum[c][0] / sum[c][3], sum[c][1] / sum[c][3], sum[c][2] / sum[c][3]];
    }
    // clusters de fond = ceux qui pèsent au moins 12 % du pourtour
    var bc = new Array(K).fill(0), tc = new Array(K).fill(0), bt = 0;
    for (i = 0; i < n; i++) { tc[asg[i]]++; if (isBorder[i]) { bc[asg[i]]++; bt++; } }
    // une couleur est « fond » si elle est aussi présente sur le pourtour que dans le reste de l'image
    var isBg = []; for (c = 0; c < K; c++) isBg.push(bc[c] >= 3 && tc[c] > 0 && (bc[c] / bt) / (tc[c] / n) >= 0.5);
    var m0 = new Uint8Array(n), m = new Uint8Array(n);
    for (i = 0; i < n; i++) m0[i] = isBg[asg[i]] ? 0 : 1;
    // lissage, puis « ouverture » (érosion + dilatation) : coupe les liaisons fines (main, ombre) collées au produit
    for (y = 1; y < H - 1; y++) for (x = 1; x < W - 1; x++) {
      var cnt = 0;
      for (var yy = -1; yy <= 1; yy++) for (var xx = -1; xx <= 1; xx++) cnt += m0[(y + yy) * W + x + xx];
      m[y * W + x] = cnt >= 5 ? 1 : 0;
    }
    var er = new Uint8Array(n), di = new Uint8Array(n);
    for (y = 1; y < H - 1; y++) for (x = 1; x < W - 1; x++) {
      var all = 1;
      for (var ey = -1; ey <= 1 && all; ey++) for (var ex = -1; ex <= 1; ex++) if (!m[(y + ey) * W + x + ex]) { all = 0; break; }
      er[y * W + x] = all;
    }
    for (y = 1; y < H - 1; y++) for (x = 1; x < W - 1; x++) {
      if (er[y * W + x]) for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) di[(y + dy) * W + x + dx] = 1;
    }
    for (i = 0; i < n; i++) m[i] = di[i] & m[i];
    var seed = null;
    if (cam.seed && Date.now() < cam.seedUntil) seed = { x: Math.round(cam.seed.x * (W - 1)), y: Math.round(cam.seed.y * (H - 1)) };
    var seen = new Uint8Array(n), best = null, bestScore = 0, stack = [], cxC = (W >> 1), cyC = (H >> 1);
    for (i = 0; i < n; i++) {
      if (!m[i] || seen[i]) continue;
      var x0 = W, y0 = H, x1 = 0, y1 = 0, area = 0, sx = 0, sy = 0, hasSeed = false, hasCenter = false, pix = [];
      stack.length = 0; stack.push(i); seen[i] = 1;
      while (stack.length) {
        var p = stack.pop(), px = p % W, py = (p - px) / W;
        area++; sx += px; sy += py; pix.push(p);
        if (seed && Math.abs(px - seed.x) <= 2 && Math.abs(py - seed.y) <= 2) hasSeed = true;
        if (Math.abs(px - cxC) <= 3 && Math.abs(py - cyC) <= 3) hasCenter = true;
        if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
        var nb = [p - 1, p + 1, p - W, p + W];
        for (var k = 0; k < 4; k++) { var q = nb[k]; if (q >= 0 && q < n && m[q] && !seen[q]) { if ((k === 0 && px === 0) || (k === 1 && px === W - 1)) continue; seen[q] = 1; stack.push(q); } }
      }
      if (area < n * 0.01) continue;
      var touch = (x0 <= 1) + (y0 <= 1) + (x1 >= W - 2) + (y1 >= H - 2);
      if (touch >= 3 && !hasSeed) continue; // colle à 3 bords : c'est le fond
      var bw0 = x1 - x0 + 1, bh0 = y1 - y0 + 1;
      if (touch >= 1 && !hasSeed && (bw0 > 3 * bh0 || bh0 > 3 * bw0)) continue; // bande étroite le long d'un bord
      var dc = Math.hypot(sx / area - W / 2, sy / area - H / 2) / Math.hypot(W / 2, H / 2);
      var score = hasSeed ? 1e9 : area * Math.pow(1 - 0.8 * dc, 2) * (hasCenter ? 2.5 : 1);
      if (score > bestScore) { bestScore = score; best = { x0: x0, y0: y0, x1: x1, y1: y1, pix: pix }; }
    }
    if (!best) return null;
    var bw = best.x1 - best.x0 + 1, bh = best.y1 - best.y0 + 1, mx = bw * 0.015 + 0.4, my = bh * 0.015 + 0.4;
    var rx = Math.max(0, best.x0 - mx), ry = Math.max(0, best.y0 - my);
    var rw = Math.min(W - rx, bw + 2 * mx), rh = Math.min(H - ry, bh + 2 * my);
    if (rw * rh > 0.92 * n || rw < W * 0.05 || rh < H * 0.05) return null;
    return { x: rx / W, y: ry / H, w: rw / W, h: rh / H, pix: best.pix, W: W, H: H };
  }

  // Contour réel du produit, dessiné en direct sur la vidéo (arêtes de la zone détectée)
  function drawOutline(r) {
    var cv = $("camOver"), W = r ? r.W : 96, H = r ? r.H : 54, S = 4;
    if (cv.width !== W * S) { cv.width = W * S; cv.height = H * S; }
    var cx = cv.getContext("2d"); cx.clearRect(0, 0, cv.width, cv.height);
    if (!r || !r.pix) return;
    var g = new Uint8Array(W * H), i, p;
    for (i = 0; i < r.pix.length; i++) g[r.pix[i]] = 1;
    cx.fillStyle = "rgba(34,197,94,.18)";
    for (i = 0; i < r.pix.length; i++) { p = r.pix[i]; cx.fillRect((p % W) * S, Math.floor(p / W) * S, S, S); }
    cx.beginPath();
    for (i = 0; i < r.pix.length; i++) {
      p = r.pix[i]; var x = p % W, y = (p - x) / W, X = x * S, Y = y * S;
      if (x === 0 || !g[p - 1]) { cx.moveTo(X, Y); cx.lineTo(X, Y + S); }
      if (x === W - 1 || !g[p + 1]) { cx.moveTo(X + S, Y); cx.lineTo(X + S, Y + S); }
      if (y === 0 || !g[p - W]) { cx.moveTo(X, Y); cx.lineTo(X + S, Y); }
      if (y === H - 1 || !g[p + W]) { cx.moveTo(X, Y + S); cx.lineTo(X + S, Y + S); }
    }
    cx.lineWidth = 2.5; cx.lineJoin = "round"; cx.lineCap = "round";
    cx.strokeStyle = cam.lock ? "#22c55e" : "#fbbf24"; cx.shadowColor = "rgba(0,0,0,.6)"; cx.shadowBlur = 4;
    cx.stroke();
  }

  // Auto-déclenchement : quand le cadre colle au produit et ne bouge plus (≈ 1,2 s), la photo part toute seule.
  function boxOk(r) {
    // produit entier dans l'image, ni minuscule ni collé aux bords, plutôt au centre
    var cxm = r.x + r.w / 2, cym = r.y + r.h / 2;
    return r.x > 0.02 && r.y > 0.02 && r.x + r.w < 0.98 && r.y + r.h < 0.98 &&
      r.w * r.h > 0.03 && r.w * r.h < 0.8 && Math.abs(cxm - 0.5) < 0.28 && Math.abs(cym - 0.5) < 0.28;
  }
  function boxStable(list) {
    for (var i = 1; i < list.length; i++) {
      var p = list[i - 1], q = list[i];
      if (!p || !q) return false;
      if (Math.abs(p.x - q.x) > 0.03 || Math.abs(p.y - q.y) > 0.03 || Math.abs(p.w - q.w) > 0.04 || Math.abs(p.h - q.h) > 0.04) return false;
    }
    return true;
  }
  function camState(st) {
    var g = $("camGuide");
    g.style.borderColor = st === "lock" ? "#22c55e" : st === "track" ? "#fbbf24" : "#fff";
    g.style.boxShadow = "0 0 0 100vmax rgba(0,0,0," + (st === "lock" ? ".62" : ".5") + ")";
  }

  function camAutoTick() {
    if (!cam.stream || !$("camDlg").open) return;
    if (cam.size !== 0) { drawOutline(null); return; }
    var r = detectSubject($("camVideo")), a = cam.det;
    drawOutline(r);
    if (r) { cam.miss = 0; cam.det = a ? { x: a.x + (r.x - a.x) * 0.5, y: a.y + (r.y - a.y) * 0.5, w: a.w + (r.w - a.w) * 0.5, h: a.h + (r.h - a.h) * 0.5 } : r; }
    else if (++cam.miss > 3) cam.det = null;
    camLayout();
    cam.hist.push(r); if (cam.hist.length > 5) cam.hist.shift();
    var now = Date.now();
    // après une photo, on attend que le produit change de place ou disparaisse avant d'en reprendre une
    if (cam.needMove) {
      if (!r || !cam.lastBox || Math.abs(r.x - cam.lastBox.x) > 0.12 || Math.abs(r.y - cam.lastBox.y) > 0.12 || Math.abs(r.w - cam.lastBox.w) > 0.15) cam.needMove = false;
      camState(r ? "track" : "idle"); return;
    }
    cam.lock = false;
    var ready = r && boxOk(r) && cam.hist.length >= 5 && boxStable(cam.hist);
    if (!ready) { camState(r ? "track" : "idle"); if (r) $("camMsg").textContent = "Cadre trouvé : garde le téléphone immobile…"; return; }
    camState("lock"); cam.lock = true; drawOutline(r);
    if (!cam.autoShot) { $("camMsg").textContent = "Cadrage parfait ✔ appuie sur le bouton rond."; return; }
    if (now - cam.last < 2500) return;
    $("camMsg").textContent = "Cadrage parfait ✔ photo !";
    cam.last = now; cam.lastBox = r; cam.needMove = true; cam.hist = [];
    try { if (navigator.vibrate) navigator.vibrate(60); } catch (e) {}
    setTimeout(camShot, 350); // le cadre reste vert un court instant avant la photo
  }

  function camLayout() {
    var g = camGuideRect(), s = $("camGuide").style;
    s.left = g.x + "px"; s.top = g.y + "px"; s.width = g.w + "px"; s.height = g.h + "px";
    s.borderColor = CAM_SIZES[cam.size].w === 1 ? "transparent" : "#fff";
    $("camSize").textContent = "Cadre : " + CAM_SIZES[cam.size].n;
    $("camCount").textContent = "📷 " + photos.length + " / " + (CFG.MAX_PHOTOS || 5);
  }

  function openCam() {
    if (photos.length >= (CFG.MAX_PHOTOS || 5)) { toast("Maximum " + (CFG.MAX_PHOTOS || 5) + " photos."); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $("fPhoto").click(); return; }
    $("camDlg").showModal();
    $("camMsg").textContent = "Ouverture de la caméra…";
    navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } } })
      .then(function (st) {
        cam.stream = st; cam.track = st.getVideoTracks()[0];
        var v = $("camVideo"); v.srcObject = st;
        var p = v.play(); if (p && p.catch) p.catch(function () {});
        $("camMsg").textContent = "Vise le produit (ou touche-le à l'écran) : le cadre se place dessus. Quand il devient vert, la photo part.";
        try { var cp = cam.track.getCapabilities ? cam.track.getCapabilities() : {}; $("camTorch").hidden = !cp.torch; } catch (e) {}
        try { if (cam.track.applyConstraints) cam.track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(function () {}); } catch (e) {}
        setTimeout(camLayout, 50); setTimeout(camLayout, 400);
        clearInterval(cam.timer); cam.timer = setInterval(camAutoTick, 250);
      })
      .catch(function () {
        closeCam();
        toast("Caméra non autorisée : j'ouvre l'appareil photo du téléphone.");
        $("fPhoto").click();
      });
  }

  function closeCam() {
    clearInterval(cam.timer); cam.det = null; cam.miss = 0; cam.hist = []; cam.needMove = false;
    if (cam.stream) { cam.stream.getTracks().forEach(function (t) { t.stop(); }); }
    cam.stream = null; cam.track = null; cam.torch = false;
    try { $("camVideo").srcObject = null; } catch (e) {}
    try { $("camDlg").close(); } catch (e) {}
    renderThumbs();
  }

  function camShot() {
    var v = $("camVideo");
    if (!cam.stream || !v.videoWidth) { return; }
    if (photos.length >= (CFG.MAX_PHOTOS || 5)) { closeCam(); return; }
    var g = camGuideRect(), vw = v.videoWidth, vh = v.videoHeight;
    // la vidéo est affichée en « cover » : on retrouve la zone de la vidéo qui est sous le rectangle
    var k = Math.max(g.W / vw, g.H / vh), ox = (vw * k - g.W) / 2, oy = (vh * k - g.H) / 2;
    var sx = Math.max(0, Math.round((g.x + ox) / k)), sy = Math.max(0, Math.round((g.y + oy) / k));
    var sw = Math.min(vw - sx, Math.round(g.w / k)), sh = Math.min(vh - sy, Math.round(g.h / k));
    var side = CFG.PHOTO_MAX_SIDE || 1600, s = Math.min(1, side / Math.max(sw, sh));
    var cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(sw * s)); cv.height = Math.max(1, Math.round(sh * s));
    cv.getContext("2d").drawImage(v, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
    var f = $("camFlash"); f.classList.add("on"); setTimeout(function () { f.classList.remove("on"); }, 80);
    cv.toBlob(function (b) {
      if (!b) { toast("Photo illisible, réessaie."); return; }
      photos.push({ blob: b, url: URL.createObjectURL(b) });
      camLayout(); scheduleAi();
      if (photos.length >= (CFG.MAX_PHOTOS || 5)) { closeCam(); }
      else { $("camMsg").textContent = "Photo " + photos.length + " prise ✔ Bouge vers la suivante (dos, code-barres…) ou « Terminé »."; }
    }, "image/jpeg", CFG.PHOTO_QUALITY || 0.72);
  }

  function bindCam() {
    $("camBtn").onclick = openCam;
    $("camShot").onclick = camShot;
    $("camWrap").addEventListener("click", function (e) {
      if (cam.size !== 0 || !cam.stream) return;
      var r = $("camWrap").getBoundingClientRect(), v = $("camVideo");
      if (!v.videoWidth) return;
      var k = Math.max(r.width / v.videoWidth, r.height / v.videoHeight), ox = (v.videoWidth * k - r.width) / 2, oy = (v.videoHeight * k - r.height) / 2;
      cam.seed = { x: Math.min(1, Math.max(0, ((e.clientX - r.left + ox) / k) / v.videoWidth)), y: Math.min(1, Math.max(0, ((e.clientY - r.top + oy) / k) / v.videoHeight)) };
      cam.seedUntil = Date.now() + 6000; cam.det = null; cam.hist = []; cam.needMove = false;
      $("camMsg").textContent = "Produit choisi : le cadre se place dessus…";
    });
    $("camClose").onclick = closeCam;
    $("camSize").onclick = function () { cam.size = (cam.size + 1) % CAM_SIZES.length; drawOutline(null); cam.det = null; cam.miss = 0; cam.hist = []; camState("idle"); camLayout(); };
    $("camAuto").onclick = function () { cam.autoShot = !cam.autoShot; $("camAuto").textContent = "⚡ Auto : " + (cam.autoShot ? "OUI" : "NON"); };
    $("camTorch").onclick = function () {
      cam.torch = !cam.torch;
      try { cam.track.applyConstraints({ advanced: [{ torch: cam.torch }] }).catch(function () {}); } catch (e) {}
    };
    $("camDlg").addEventListener("cancel", function (e) { e.preventDefault(); closeCam(); });
    window.addEventListener("resize", function () { if ($("camDlg").open) camLayout(); });
    window.addEventListener("orientationchange", function () { setTimeout(function () { if ($("camDlg").open) camLayout(); }, 300); });
  }

  function bindCrop() {
    $("cropRect").addEventListener("pointerdown", function (e) {
      e.preventDefault();
      crop.drag = { mode: e.target.getAttribute("data-h") || "move", sx: e.clientX, sy: e.clientY, r: { x: crop.r.x, y: crop.r.y, w: crop.r.w, h: crop.r.h } };
      try { $("cropRect").setPointerCapture(e.pointerId); } catch (x) {}
    });
    $("cropRect").addEventListener("pointermove", cropMove);
    ["pointerup", "pointercancel"].forEach(function (t) { $("cropRect").addEventListener(t, function () { crop.drag = null; }); });
    $("cropOk").onclick = function () { cropDone(false); };
    $("cropFull").onclick = function () { cropDone(true); };
    $("cropCancel").onclick = closeCrop;
    $("cropDlg").addEventListener("cancel", function (e) { e.preventDefault(); closeCrop(); });
  }

  function saveLine(ev) {
    ev.preventDefault();
    var msg = $("artMsg"); msg.textContent = "";
    var ref = $("fRef").value.trim(), desig = $("fDesig").value.trim();
    var ppc = num($("fPpc").value), cartons = num($("fCartons").value), vrac = num($("fVrac").value);
    if (!ref && !desig) { msg.textContent = "Il faut au moins une référence ou une désignation."; return; }
    var retrait = $("fRetrait").checked, base = Math.abs(ppc * cartons + vrac), totalNow = retrait ? -base : base;
    var vars = varMode ? varList() : null;
    if (varMode) {
      if (!vars.length) { msg.textContent = "Mets au moins une taille avec sa quantité."; return; }
      if (vars.some(function (x) { return !x.label; })) { msg.textContent = "Chaque quantité a besoin d'une taille (ex. M)."; return; }
    } else if (base === 0) { msg.textContent = "Renseigne pièces par colis × nombre de colis, ou des pièces en vrac."; return; }
    if (photos.length < 1 && !retrait) { msg.textContent = "Prends au moins une photo."; return; } // un retrait n'exige pas de photo

    if (varMode) { saveVariants(vars, ref, desig, retrait); return; }

    getAll("lines").then(function (all) {
      var existing = editingId ? all.filter(function (l) { return l.id === editingId; })[0] : null;
      var inPal = all.filter(function (l) { return l.lot === session.lot && l.palette === currentPalette; });
      var line = existing || {
        id: uid(), lot: session.lot, palette: currentPalette,
        seq: inPal.reduce(function (m, l) { return Math.max(m, l.seq || 0); }, 0) + 1,
        helper: session.name, created: Date.now(), photoNames: []
      };
      line.ref = ref; line.designation = desig; line.dluo = $("fDluo").value.trim();
      line.ppc = ppc; line.cartons = cartons; line.vrac = vrac; line.cpp = num($("fCpp").value);
      line.prix = num($("fPrix").value); line.client = $("fClient").value.trim().toUpperCase();
      line.comment = $("fComment").value.trim();
      line.total = totalNow; line.retrait = retrait;
      line.photos = photos.map(function (p) { return p.blob; });
      line.shared = false; // une ligne modifiée a sa propre photo
      line.photoNames = line.photos.map(function (b, i) {
        return clean(line.lot + "_" + line.palette + "_" + line.seq + "_" + line.id.slice(0, 5) + "_" + (i + 1)) + ".jpg";
      });
      line.updated = Date.now(); line.sync = "pending"; line.deleted = false;
      return put("lines", line);
    }).then(function () {
      toast(editingId ? "Article mis à jour ✓" : "Article enregistré ✓");
      resetForm(true); renderLines(); updateChip(); sync();
      $("fRef").focus();
    }).catch(function () { msg.textContent = "Enregistrement impossible sur ce téléphone (mémoire pleine ?)."; });
  }

  // Une ligne par taille : même photo (un seul fichier au Drive, le même lien sur chaque ligne), mêmes champs communs.
  function saveVariants(vars, ref, desig, retrait) {
    var msg = $("artMsg"), now = Date.now(), gid = uid();
    getAll("lines").then(function (all) {
      var inPal = all.filter(function (l) { return l.lot === session.lot && l.palette === currentPalette; });
      var seq = inPal.reduce(function (m, l) { return Math.max(m, l.seq || 0); }, 0);
      var firstSeq = seq + 1;
      var blobs = photos.map(function (p) { return p.blob; });
      var names = blobs.map(function (b, i) { return clean(session.lot + "_" + currentPalette + "_" + firstSeq + "_" + gid.slice(0, 5) + "_" + (i + 1)) + ".jpg"; });
      return Promise.all(vars.map(function (x, k) {
        var d = desig ? desig + " – " + x.label : x.label;
        return put("lines", {
          id: k === 0 ? gid : uid(), lot: session.lot, palette: currentPalette, seq: firstSeq + k, helper: session.name, created: now + k,
          ref: ref, designation: d, dluo: $("fDluo").value.trim(), ppc: 0, cartons: 0, vrac: x.qty, cpp: 0,
          prix: num($("fPrix").value), client: $("fClient").value.trim().toUpperCase(), comment: $("fComment").value.trim(),
          total: retrait ? -x.qty : x.qty, retrait: retrait, photos: blobs, photoNames: names, shared: blobs.length > 0,
          updated: now + k, sync: "pending", deleted: false
        });
      }));
    }).then(function () {
      toast(vars.length + " tailles enregistrées ✓");
      resetForm(true); renderLines(); updateChip(); sync();
      $("fRef").focus();
    }).catch(function () { msg.textContent = "Enregistrement impossible sur ce téléphone (mémoire pleine ?)."; });
  }

  function renderLines() {
    getAll("lines").then(function (all) {
      var ls = all.filter(function (l) { return l.lot === session.lot && l.palette === currentPalette && !l.deleted; })
        .sort(function (a, b) { return b.seq - a.seq; });
      var tot = ls.reduce(function (a, l) { return a + l.total; }, 0);
      $("artPalStats").textContent = "· " + ls.length + " article(s) · " + fmt(tot) + " pièces";
      $("lineList").innerHTML = ls.map(function (l) {
        return '<li data-id="' + esc(l.id) + '"><div><div class="t">' + esc(l.designation || l.ref) + '</div><div class="s">' +
          (l.ref ? esc(l.ref) + " · " : "") + fmt(l.total) + " pièces · " + (l.photos ? l.photos.length : 0) + ' photo(s) <span class="tag ' +
          (l.sync === "sent" ? "sent" : "pending") + '">' + (l.sync === "sent" ? "envoyé" : "à envoyer") + '</span></div></div>' +
          (currentClosed ? "" : '<div class="acts"><button data-act="edit" aria-label="Modifier">✏️</button><button data-act="del" aria-label="Supprimer">🗑️</button></div>') + '</li>';
      }).join("");
    });
  }

  function editLine(id) {
    getAll("lines").then(function (all) {
      var l = all.filter(function (x) { return x.id === id; })[0]; if (!l) return;
      resetForm(false); editingId = id;
      $("fRef").value = l.ref || ""; $("fDesig").value = l.designation || ""; $("fDluo").value = l.dluo || "";
      $("fPpc").value = l.ppc || ""; $("fCartons").value = l.cartons || ""; $("fVrac").value = l.vrac || "";
      $("fRetrait").checked = !!l.retrait;
      $("fCpp").value = l.cpp || ""; $("fPrix").value = l.prix || ""; $("fClient").value = l.client || ""; $("fComment").value = l.comment || "";
      photos = (l.photos || []).map(function (b) { return { blob: b, url: URL.createObjectURL(b) }; });
      renderThumbs(); updateTotal();
      $("varToggle").hidden = true; // la saisie par tailles ne sert qu'à créer
      $("editBanner").hidden = false; $("saveBtn").textContent = "Mettre à jour l'article";
      window.scrollTo(0, 0);
    });
  }

  function deleteLine(id) {
    if (!confirm("Supprimer cet article ?")) return;
    getAll("lines").then(function (all) {
      var l = all.filter(function (x) { return x.id === id; })[0]; if (!l) return;
      l.deleted = true; l.sync = "pending"; l.updated = Date.now();
      return put("lines", l);
    }).then(function () { renderLines(); updateChip(); sync(); });
  }

  // ---------- Scan code-barres ----------
  var scanner = null;
  function loadScanLib() {
    return new Promise(function (res, rej) {
      if (window.Html5Qrcode) return res();
      var s = document.createElement("script");
      s.src = "https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js";
      s.onload = res; s.onerror = function () { rej(new Error("lib")); };
      document.head.appendChild(s);
    });
  }
  function openScan() {
    $("scanMsg").textContent = "Chargement de la caméra…"; $("scanDlg").showModal();
    loadScanLib().then(function () {
      scanner = new Html5Qrcode("reader");
      return scanner.start({ facingMode: "environment" }, { fps: 10, qrbox: { width: 260, height: 150 } }, function (txt) {
        $("fRef").value = txt; closeScan(); toast("Code lu : " + txt);
      }, function () {});
    }).then(function () { $("scanMsg").textContent = "Place le code-barres dans le cadre."; })
      .catch(function () { $("scanMsg").textContent = "Scan impossible (caméra refusée ou pas de réseau). Tape la référence à la main."; });
  }
  function closeScan() {
    var done = function () { try { $("scanDlg").close(); } catch (e) {} scanner = null; };
    if (scanner) { scanner.stop().then(function () { scanner.clear(); done(); }).catch(done); } else done();
  }

  // ---------- Envoi vers le relais ----------
  function blobToDataUrl(b) {
    return new Promise(function (res, rej) {
      var r = new FileReader(); r.onload = function () { res(r.result); }; r.onerror = rej; r.readAsDataURL(b);
    });
  }

  function pendingLines() { return getAll("lines").then(function (all) { return all.filter(function (l) { return l.sync === "pending"; }); }); }

  function pendingCount() {
    return Promise.all([pendingLines(), getAll("palettes")]).then(function (r) {
      return r[0].length + r[1].filter(function (p) { return p.sync === "pending"; }).length;
    });
  }

  function syncPalettes() {
    return getAll("palettes").then(function (all) {
      var p = all.filter(function (x) { return x.sync === "pending"; })[0];
      if (!p) return;
      return getAll("lines").then(function (ls) {
        ls = ls.filter(function (l) { return l.lot === p.lot && l.palette === p.name && !l.deleted; });
        var tot = ls.reduce(function (a, l) { return a + l.total; }, 0), ver = JSON.stringify([p.closed, p.closedAt, !!p.deleted]);
        return call({ action: "palette", code: session.code, helper: session.name,
          palette: { lot: p.lot, name: p.name, closed: !!p.closed, closedAt: p.closedAt, articles: ls.length, pieces: tot, deleted: !!p.deleted } })
          .then(function (r) {
            if (!r || !r.ok) { lastError = (r && r.error) || "réponse invalide"; throw new Error("stop"); }
            lastError = "";
            return getAll("palettes").then(function (a2) {
              var cur = a2.filter(function (x) { return x.id === p.id; })[0];
              if (cur && JSON.stringify([cur.closed, cur.closedAt, !!cur.deleted]) === ver) { cur.sync = "sent"; return put("palettes", cur); }
            });
          }).then(function () { return syncPalettes(); });
      });
    });
  }

  function updateChip() {
    pendingCount().then(function (n) {
      var p = { length: n };
      var c = $("syncChip");
      if (!CFG.SCRIPT_URL) { c.textContent = "Local seulement"; return; }
      if (lastError && p.length) c.textContent = "⚠ " + p.length + " à envoyer";
      else if (p.length) c.textContent = "⏳ " + p.length + " à envoyer";
      else c.textContent = "✓ Tout est envoyé";
      $("mInfo").textContent = lastError ? ("Dernier incident : " + lastError) : "";
    });
  }

  function sendOne(l) {
    return Promise.all((l.photos || []).map(blobToDataUrl)).then(function (urls) {
      var payload = {
        action: "save", code: session.code, helper: session.name,
        line: {
          id: l.id, lot: l.lot, palette: l.palette, seq: l.seq, client: l.client, ref: l.ref, designation: l.designation,
          dluo: l.dluo, ppc: l.ppc, cartons: l.cartons, vrac: l.vrac, cpp: l.cpp, prix: l.prix, total: l.total,
          comment: (l.retrait ? "RETRAIT (correction) " : "") + (l.comment || ""), deleted: !!l.deleted, updated: l.updated, helper: l.helper
        },
        photos: l.deleted ? [] : urls.map(function (u, i) { return { name: l.photoNames[i], data: u, shared: !!l.shared }; })
      };
      return call(payload);
    });
  }

  function sync() {
    if (syncing || !session || !CFG.SCRIPT_URL || !navigator.onLine) { updateChip(); return Promise.resolve(); }
    syncing = true;
    var loop = function () {
      return pendingLines().then(function (list) {
        if (!list.length) return syncPalettes();
        var l = list[0], stamp = l.updated;
        return sendOne(l).then(function (r) {
          if (!r || !r.ok) {
            var err = (r && r.error) || "réponse invalide";
            if (err === "CODE_INVALIDE") { lastError = "code refusé"; toast("Code refusé : reconnecte-toi."); throw new Error("stop"); }
            lastError = err; throw new Error("stop");
          }
          lastError = "";
          return getAll("lines").then(function (all) {
            var cur = all.filter(function (x) { return x.id === l.id; })[0];
            if (cur && cur.updated === stamp) { cur.sync = "sent"; return put("lines", cur); } // pas modifié entre-temps
          });
        }).then(function () { updateChip(); return loop(); });
      });
    };
    return loop().catch(function (e) { if (!lastError) lastError = "réseau"; })
      .then(function () { syncing = false; updateChip(); if (!$("vArticle").hidden) renderLines(); if (!$("vPalettes").hidden) renderPalettes(); });
  }

  // ---------- Sauvegarde CSV locale ----------
  function exportCsv() {
    getAll("lines").then(function (all) {
      var ls = all.filter(function (l) { return !l.deleted; });
      var head = ["Lot", "N° palette", "Client", "EAN / réf", "Pièces par colis", "Nb colis", "Pièces en vrac", "Quantité totale",
        "Désignation", "DLUO/DLC", "Colis par palette", "Prix public", "Valeur totale", "Commentaires", "Photos", "Aidant", "Envoyé"];
      var rows = ls.map(function (l) {
        return [l.lot, l.palette, l.client, l.ref, l.ppc, l.cartons, l.vrac, l.total, l.designation, l.dluo, l.cpp, l.prix,
          l.prix ? Math.round(l.prix * l.total * 100) / 100 : "", l.comment, (l.photoNames || []).join(" ; "), l.helper, l.sync === "sent" ? "oui" : "non"];
      });
      var csv = [head].concat(rows).map(function (r) {
        return r.map(function (v) { v = String(v == null ? "" : v); return '"' + v.replace(/"/g, '""') + '"'; }).join(";");
      }).join("\r\n");
      var a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
      a.download = "inventaire-" + (session ? session.lot : "lot") + "-" + new Date().toISOString().slice(0, 10) + ".csv";
      document.body.appendChild(a); a.click(); a.remove();
    });
  }

  // ---------- Branchements ----------
  function bind() {
    bindCrop();
    $("loginBtn").onclick = doLogin;
    $("loginCode").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
    $("newPalBtn").onclick = createPalette;
    $("newPalName").addEventListener("keydown", function (e) { if (e.key === "Enter") createPalette(); });
    $("palList").addEventListener("click", function (e) {
      var del = e.target.closest("button[data-delpal]");
      if (del) { e.stopPropagation(); deletePalette(del.getAttribute("data-delpal")); return; }
      var li = e.target.closest("li[data-pal]"); if (li) openPalette(li.getAttribute("data-pal"));
    });
    $("backBtn").onclick = function () { $("barTitle").textContent = "Palettes"; show("vPalettes"); renderPalettes(); };
    $("artForm").addEventListener("submit", saveLine);
    ["fPpc", "fCartons", "fCpp", "fVrac", "fPrix"].forEach(function (id) { $(id).addEventListener("input", updateTotal); });
    $("fRetrait").addEventListener("change", updateTotal);
    $("varToggle").onclick = function () { setVarMode(true); };
    $("varOff").onclick = function () { setVarMode(false); };
    $("varAdd").onclick = function () { addVarRow().querySelector(".vLab").focus(); };
    $("varPreset").onclick = function () {
      $("varRows").innerHTML = ""; ["S", "M", "L", "XL", "XXL"].forEach(function (t) { addVarRow(t); });
      $("varRows").querySelector(".vQty").focus(); updateTotal();
    };
    $("varRows").addEventListener("input", updateTotal);
    $("varRows").addEventListener("click", function (e) {
      var b = e.target.closest(".vDel"); if (b) { b.closest(".varRow").remove(); updateTotal(); }
    });
    bindCam(); $("fPhoto").addEventListener("change", onPhoto); $("fPhotoGal").addEventListener("change", onPhoto);
    $("scanBtn").onclick = openScan; $("scanClose").onclick = closeScan;
    $("scanDlg").addEventListener("cancel", function (e) { e.preventDefault(); closeScan(); });
    $("cancelEdit").onclick = function () { resetForm(false); };
    $("lineList").addEventListener("click", function (e) {
      var b = e.target.closest("button[data-act]"); if (!b) return;
      var id = b.closest("li").getAttribute("data-id");
      if (b.getAttribute("data-act") === "edit") editLine(id); else deleteLine(id);
    });
    $("syncChip").onclick = function () { lastError = ""; sync().then(function () { toast($("syncChip").textContent); }); };
    $("menuBtn").onclick = function () { updateChip(); $("menuDlg").showModal(); };
    $("mClose").onclick = function () { $("menuDlg").close(); };
    $("mSync").onclick = function () { $("menuDlg").close(); lastError = ""; sync(); };
    $("mCsv").onclick = exportCsv; $("mLogout").onclick = function () {
      pendingLines().then(function (p) {
        if (p.length && !confirm(p.length + " article(s) ne sont pas encore envoyés. Changer de personne quand même ? (Ils restent sur ce téléphone.)")) return;
        logout();
      });
    };
    window.addEventListener("online", sync);
    $("closeBtn").onclick = closePalette; $("reopenBtn").onclick = reopenPalette;
    $("aiBtn").onclick = readLabel;
    ["fRef", "fDesig", "fPpc", "fDluo", "fComment"].forEach(function (id) {
      $(id).addEventListener("input", function () { $(id).classList.remove("ai"); });
    });
    setInterval(function () { pendingCount().then(function (n) { if (n) sync(); }); }, 25000);
  }

  // ---------- Démarrage ----------
  openDb().then(function () {
    initLogin(); bind();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    var s = loadSession();
    if (s && s.name && s.lot && (s.code || !CFG.SCRIPT_URL)) { session = s; enterPalettes(); } else show("vLogin");
    if ("serviceWorker" in navigator && /^https?:/.test(location.protocol)) navigator.serviceWorker.register("sw.js").catch(function () {});
  }).catch(function () {
    document.body.innerHTML = '<main><h1>Inventaire loisir</h1><p>Ce navigateur bloque le stockage local (navigation privée ?). Ouvre l\'appli dans un onglet normal.</p></main>';
  });
})();
