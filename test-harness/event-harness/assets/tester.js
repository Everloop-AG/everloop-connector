/*
 * EverLoop Event Tester — one script shared by every page.
 * Ordinary app code: no network, no storage. Everything goes through window.EverLoop.
 * Buttons carry data-call="<name>"; inputs are read by id. Each page loads the
 * connector first, then this file.
 */
(function () {
  "use strict";
  var EverLoop = window.EverLoop;
  var subject = "demo"; // replaced by the subject EverLoop gives us

  function $(id) { return document.getElementById(id); }
  function val(id, fallback) { var el = $(id); return el && el.value !== "" ? el.value : fallback; }
  function num(id, fallback) { var n = Number(val(id, fallback)); return isNaN(n) ? fallback : n; }
  // A fresh id per write: it is also EverLoop's "do this only once" key.
  function newId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx".replace(/x/g, function () { return ((Math.random() * 16) | 0).toString(16); });
  }

  function log(text, cls) {
    var box = $("log");
    if (!box) return;
    if (box.getAttribute("data-empty") === "1") { box.textContent = ""; box.removeAttribute("data-empty"); }
    var line = document.createElement("div");
    if (cls) line.className = cls;
    line.textContent = text;
    box.insertBefore(line, box.firstChild);
  }
  function ok(label, payload) { log("✓ " + label + " → " + JSON.stringify(payload), "ok"); }
  function bad(label, err) { log("✗ " + label + " → " + ((err && (err.reject_reason || err.message)) || err), "bad"); }

  function setText(id, text) { var el = $(id); if (el) el.textContent = text; }

  // Header: who is playing + balance, straight from EverLoop.
  function paintHeader() {
    return EverLoop.getContext().then(function (ctx) {
      subject = ctx.subject;
      setText("who-name", ctx.studentName || "—");
      setText("fact-student", ctx.studentName || "—");
      setText("fact-subject", ctx.subject);
      setText("fact-level", ctx.level || "—");
      setText("fact-year", ctx.academicYear || "—");
      setText("fact-week", ctx.currentLessonWeek == null ? "—" : String(ctx.currentLessonWeek));
      return EverLoop.getWallet(ctx.subject);
    }).then(function (w) {
      setText("who-coins", String(w.balance));
      setText("fact-coins", w.balance + " (earned in total: " + w.lifetime_earned + ")");
    });
  }

  function paintInventory() {
    var list = $("inventory");
    if (!list) return Promise.resolve();
    return EverLoop.getInventory(subject).then(function (items) {
      list.textContent = items.length ? items.map(function (i) { return i.item_key + " (" + i.price + ")"; }).join(", ") : "nothing bought yet";
    });
  }

  function paintSaved() {
    var box = $("saved-on-home");
    if (!box) return Promise.resolve();
    return EverLoop.getState("progress").then(function (blob) {
      box.textContent = blob == null ? "nothing saved yet — save something on the Save page, then come back here" : JSON.stringify(blob);
    });
  }

  // ---- one function per button -------------------------------------------------
  var calls = {
    getContext: function () { return EverLoop.getContext().then(function (r) { ok("getContext()", r); }); },
    getWallet: function () { return EverLoop.getWallet(subject).then(function (r) { ok("getWallet()", r); }); },
    getInventory: function () { return EverLoop.getInventory(subject).then(function (r) { ok("getInventory()", r); return paintInventory(); }); },

    earn: function () {
      var amount = num("earn-amount", 10), source = val("earn-source", "practice");
      return EverLoop.earn({ subject: subject, amount: amount, source: source, event_id: newId() })
        .then(function (r) { ok("earn(" + amount + ', "' + source + '")', r); return paintHeader(); });
    },

    purchase: function (btn) {
      var item = (btn && btn.getAttribute("data-item")) || val("buy-item", "hat-red");
      var price = btn && btn.hasAttribute("data-price") ? Number(btn.getAttribute("data-price")) : num("buy-price", 25);
      return EverLoop.purchase({ subject: subject, item_key: item, price: price, event_id: newId() })
        .then(function (r) { ok('purchase("' + item + '", ' + price + ")", r); })
        .then(function () { return paintHeader(); }).then(paintInventory);
    },

    setState: function () {
      var slot = val("state-slot", "progress");
      var blob = { note: val("state-note", "level 3, 2 stars"), savedAt: new Date().toISOString() };
      return EverLoop.setState(slot, blob).then(function (r) { ok('setState("' + slot + '")', r); });
    },
    getState: function () {
      var slot = val("state-slot", "progress");
      return EverLoop.getState(slot).then(function (r) { ok('getState("' + slot + '")', r); });
    },

    logEvent: function () {
      var type = val("log-type", "level-complete");
      return EverLoop.logEvent({ type: type, subject: subject, data: { note: val("log-note", "from the event tester") }, event_id: newId() })
        .then(function (r) { ok('logEvent("' + type + '")', r); });
    },

    // ---- messages EverLoop should refuse (it guards; the package only asks) -----
    badAmount: function () {
      return EverLoop.earn({ subject: subject, amount: "ten", source: "bad-amount", event_id: newId() })
        .then(function (r) { bad("earn with a word as the amount was ACCEPTED (it should be refused)", JSON.stringify(r)); });
    },
    tooExpensive: function () {
      return EverLoop.purchase({ subject: subject, item_key: "golden-castle", price: 999999, event_id: newId() })
        .then(function (r) { bad("an unaffordable purchase was ACCEPTED (it should be refused)", JSON.stringify(r)); });
    },
    tooBig: function () {
      return EverLoop.setState("too-big", new Array(20001).join("x"))
        .then(function (r) { bad("a save that is too big was ACCEPTED (it should be refused)", JSON.stringify(r)); });
    },
    sameTwice: function () {
      var id = newId(), input = { subject: subject, item_key: "sticker", price: 1, event_id: id };
      return EverLoop.purchase(input).then(function (first) {
        return EverLoop.purchase(input).then(function (second) {
          var same = JSON.stringify(first) === JSON.stringify(second);
          log((same ? "✓" : "✗") + " same request sent twice → " + (same ? "one purchase, same answer both times" : "answers differ: " + JSON.stringify([first, second])), same ? "ok" : "bad");
          return paintHeader();
        });
      });
    },

    runAll: function () {
      var order = ["getContext", "getWallet", "earn", "setState", "getState", "logEvent", "purchase", "getInventory"];
      log("── running every event ──", "note");
      var chain = Promise.resolve();
      order.forEach(function (name) {
        chain = chain.then(function () { return calls[name](); }).catch(function (e) { bad(name, e); });
      });
      return chain.then(function () { log("── done ──", "note"); });
    },
  };

  function wire() {
    Array.prototype.forEach.call(document.querySelectorAll("button[data-call]"), function (btn) {
      btn.addEventListener("click", function () {
        var name = btn.getAttribute("data-call");
        var expectRefusal = btn.hasAttribute("data-expect-refusal");
        Promise.resolve().then(function () { return calls[name](btn); }).catch(function (e) {
          if (expectRefusal) log("✓ EverLoop refused it, as it should → " + ((e && (e.reject_reason || e.message)) || e), "ok");
          else bad(name, e);
        });
      });
    });
    // Mark the tab for this page.
    var here = document.body.getAttribute("data-page");
    Array.prototype.forEach.call(document.querySelectorAll("nav.tabs a"), function (a) {
      if (a.getAttribute("data-tab") === here) a.className = "here";
    });
  }

  wire();
  EverLoop.onReady(function () {
    var mode = $("mode");
    if (mode) {
      if (EverLoop.isPreview()) { mode.textContent = "NOT CONNECTED (local preview)"; mode.className = "pill"; }
      else { mode.textContent = "CONNECTED TO EVERLOOP"; mode.className = "pill live"; }
    }
    setText("connector-version", "connector v" + EverLoop.version);
    paintHeader().then(paintInventory).then(paintSaved).catch(function (e) { bad("start-up", e); });
  });
})();
