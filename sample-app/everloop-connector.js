/*!
 * everloop-connector.js — the package's ONLY way to talk to EverLoop.
 * v2.1.0 · schema v1 · zero dependencies · framework-agnostic.
 *
 * MODEL (LOCKED — see contract/connector.d.ts + 00-ARCHITECTURE-LOCK.md):
 *   The PACKAGE decides game rules + coin AMOUNTS; EverLoop STORES + GUARDS.
 *   There is NO EverLoop-decided score / achievement / reward amount. `earn` supplies
 *   the amount; EverLoop applies kill-switch -> daily cap -> idempotency -> tag ->
 *   wallet/ledger and returns the authoritative confirmation.
 *
 * HOW IT WORKS (transport reused verbatim from v1):
 *   The package runs inside a sandboxed, null-origin iframe on play.<everloop-domain>.
 *   It has NO network (CSP connect-src 'none'), NO cookies, NO storage. Its one and
 *   only channel is a single MessagePort that the EverLoop host page transfers in once
 *   at startup (everloop:init). This library owns that port; the package never sees it.
 *
 *   The package only ever talks to window.EverLoop (EverLoopConnector):
 *     reads  : getContext(), getWallet(subject), getInventory(subject), getState(slot)
 *     writes : setState(slot, blob), earn({subject,amount,source,event_id}),
 *              purchase({subject,item_key,price,event_id}), logEvent({type,...,event_id})
 *     status : onReady(cb), isReady(), isPreview()
 *
 *   Each call mints a crypto.randomUUID() event_id (the correlation id and, for writes,
 *   the server idempotency key), posts the matching everloop:<type> message over the
 *   port, and resolves on the everloop:confirm echoing that event_id. The host NEVER
 *   synthesises a verdict — it relays the server's decision. `status:"rejected"` rejects
 *   the promise; `status:"pending"` is surfaced (offline retry) and the promise waits.
 *
 * HANDSHAKE (runs again on EVERY page the package loads, so multi-page packages work):
 *   everloop:hello (package -> host window: "a page is here", carries no data) ->
 *   everloop:init (+ transferred port) -> everloop:ready -> everloop:context (initial
 *   context + wallet snapshot) -> then request/confirm pairs keyed by event_id.
 *   The hello lets the host answer the moment this script runs instead of waiting for the
 *   page's load event, so a slow page is never mistaken for "no EverLoop here". Hosts that
 *   predate the hello still work: they send init on the iframe's load event.
 *
 * PREVIEW MODE: opened outside EverLoop (no host within ~1.5s) or with ?everloop_preview=,
 *   the connector simulates confirms locally so the Edu team can build/test every state.
 *   If a real host answers after preview started, the connector switches to it (live).
 *   Nothing is ever paid. earn mirrors the coins-OFF pilot (credited:0, suppressed:true);
 *   purchase debits a fake in-memory balance; set/get-state round-trips in memory; reads
 *   are served from window.EVERLOOP_PREVIEW.
 */
(function (global) {
  "use strict";

  var SCHEMA_VERSION = 1;
  var LIB_VERSION = "2.1.0";
  var CONFIRM_TIMEOUT_MS = 30000; // reject a pending call if no confirmation ever arrives
  var HANDSHAKE_WAIT_MS = 1500; // if no host init arrives this fast, assume preview
  var HELLO_RETRY_MS = [0, 200, 600, 1200]; // announce this page to the host until it answers

  // ---- internal state -------------------------------------------------------
  var port = null; // the one MessagePort to the EverLoop host (null until handshake)
  var hostOrigin = null; // origin that sent the init (trusted thereafter)
  var ready = false; // true once we've received everloop:context
  var preview = false;
  var pending = {}; // event_id -> { resolve, reject, timer }
  var queued = []; // messages made before ready (flushed after context)
  var readyCbs = [];
  var helloTimers = [];
  // One id per loaded page, so the host can tell a repeated hello from a new page.
  var docId = null;

  // authoritative snapshot, populated by the host on everloop:context.
  var ctx = null; // Context
  var walletSnap = null; // Wallet (for the bound subject)

  // preview-only fake stores (never used when a real host is attached)
  var previewInventory = {}; // subject -> InventoryItem[]
  var previewState = {}; // slot -> blob
  var previewWallet = null; // Wallet

  // ---- helpers --------------------------------------------------------------
  function uuid() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") {
      return global.crypto.randomUUID();
    }
    // RFC4122-ish fallback (preview / very old engines only). Matches ^[A-Za-z0-9_-]{8,64}$.
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function clone(o) {
    return o == null ? o : JSON.parse(JSON.stringify(o));
  }

  function markReady() {
    if (ready) return;
    ready = true;
    for (var i = 0; i < readyCbs.length; i++) {
      try {
        readyCbs[i]();
      } catch (e) {
        console.error("[EverLoop] onReady callback threw:", e);
      }
    }
    // flush anything the package requested before the context arrived
    var q = queued;
    queued = [];
    for (var j = 0; j < q.length; j++) sendNow(q[j]);
  }

  // ---- messaging ------------------------------------------------------------
  function sendNow(msg) {
    if (preview) return simulate(msg);
    try {
      port.postMessage(msg);
    } catch (e) {
      var p = pending[msg.event_id];
      if (p) {
        clearTimeout(p.timer);
        delete pending[msg.event_id];
        p.reject(new Error("EverLoop channel unavailable"));
      }
    }
  }

  // Build a request message, register its promise keyed by event_id, send or queue it.
  // `fields` carries the per-type payload (contract messages.d.ts). Returns the promise
  // that resolves with the confirm payload (or rejects on status:"rejected").
  function request(type, eventId, fields) {
    var msg = { type: "everloop:" + type, schema_version: SCHEMA_VERSION, event_id: eventId };
    if (fields) for (var k in fields) if (fields.hasOwnProperty(k)) msg[k] = fields[k];

    var promise = new Promise(function (resolve, reject) {
      pending[eventId] = {
        resolve: resolve,
        reject: reject,
        timer: setTimeout(function () {
          if (pending[eventId]) {
            delete pending[eventId];
            reject(new Error("EverLoop confirmation timed out for " + type));
          }
        }, CONFIRM_TIMEOUT_MS),
      };
    });

    if (ready || preview) sendNow(msg);
    else queued.push(msg); // fired before handshake — not dropped

    return promise;
  }

  // The host replies to every request with everloop:confirm keyed by event_id.
  function onPortMessage(ev) {
    var m = ev.data || {};
    if (m.type === "everloop:context") {
      ctx = m.context || null;
      walletSnap = m.wallet || null;
      markReady(); // no-op if preview already marked us ready; the snapshot above is now the host's
      return;
    }
    if (m.type === "everloop:confirm") {
      var p = pending[m.event_id];
      if (!p) return; // confirm for a request we don't track (or already settled)
      if (m.status === "pending") return; // interim — keep waiting for the terminal confirm
      clearTimeout(p.timer);
      delete pending[m.event_id];
      if (m.status === "rejected") {
        var err = new Error(m.reject_reason || "EverLoop rejected the request");
        err.status = "rejected";
        err.reject_reason = m.reject_reason;
        p.reject(err);
      } else {
        // accepted — refresh the cached wallet when the payload carries balances
        var payload = m.payload;
        if (payload && typeof payload === "object") {
          if (typeof payload.balance === "number" && walletSnap) {
            walletSnap.balance = payload.balance;
            if (typeof payload.lifetime_earned === "number")
              walletSnap.lifetime_earned = payload.lifetime_earned;
          }
        }
        p.resolve(payload);
      }
      return;
    }
    // unknown message type over the port: ignore (forward-compat)
  }

  // ---- handshake ------------------------------------------------------------
  // The host posts ONE everloop:init carrying the transferred MessagePort. We accept the
  // first such message, trust its origin thereafter, and stop listening on window — so
  // nothing the package (or any other frame) posts to window can be mistaken for the host.
  function onWindowInit(ev) {
    if (!ev.ports || !ev.ports.length) return;
    var m = ev.data || {};
    if (m.type !== "everloop:init") return;
    global.removeEventListener("message", onWindowInit);
    stopHello();
    hostOrigin = ev.origin;
    port = ev.ports[0];
    port.onmessage = onPortMessage;
    if (preview) {
      // A real host answered after preview had started (very slow host). Go live: every
      // call from now on is sent to EverLoop. Calls made during preview were simulated.
      preview = false;
      console.warn("[EverLoop] Host connected after preview started — now live. Earlier calls were simulated.");
    }
    // tell the host we're alive; it replies with everloop:context
    port.postMessage({ type: "everloop:ready", schema_version: SCHEMA_VERSION });
  }

  // Announce this page to the embedding window. The hello carries no data and no secret;
  // the host only uses it as a cue to send everloop:init to its own iframe. Repeated a few
  // times in case the host's listener is not attached yet; stops once init arrives.
  function sayHello() {
    if (port) return;
    try {
      global.parent.postMessage(
        { type: "everloop:hello", schema_version: SCHEMA_VERSION, doc: docId, connector: LIB_VERSION },
        "*"
      );
    } catch (e) {}
  }
  function startHello() {
    docId = uuid();
    // The first hello goes out NOW, while this script is still running, so it always
    // reaches the host before the frame's load event can (the host also offers a port
    // on load, for older connectors; whichever offer arrives first is the one we take).
    sayHello();
    for (var i = 0; i < HELLO_RETRY_MS.length; i++)
      if (HELLO_RETRY_MS[i] > 0) helloTimers.push(setTimeout(sayHello, HELLO_RETRY_MS[i]));
  }
  function stopHello() {
    for (var i = 0; i < helloTimers.length; i++) clearTimeout(helloTimers[i]);
    helloTimers = [];
  }

  function startPreviewIfIsolated() {
    if (port) return; // handshake already happened
    stopHello();
    enterPreview(detectPreset());
  }

  function detectPreset() {
    try {
      var q = (global.location && global.location.search) || "";
      var m = /[?&]everloop_preview=([^&]*)/.exec(q);
      if (m) return decodeURIComponent(m[1]);
    } catch (e) {}
    return "default";
  }

  // ---- preview mode ---------------------------------------------------------
  function enterPreview(preset) {
    if (ready) return;
    preview = true;
    var seed = global.EVERLOOP_PREVIEW || {};
    var subject = (seed.context && seed.context.subject) || (seed.wallet && seed.wallet.subject) || "demo";
    ctx = seed.context || {
      studentName: "Preview Student",
      level: "P3",
      picture: null,
      subject: subject,
      academicYear: "AY2026",
      currentLessonWeek: 1,
    };
    walletSnap = seed.wallet || { subject: subject, balance: 100, lifetime_earned: 100 };
    previewWallet = clone(walletSnap);
    console.info(
      "%c[EverLoop] PREVIEW MODE (" + preset + ") — confirms are simulated locally, nothing is saved or paid.",
      "color:#b36b00;font-weight:bold"
    );
    markReady();
  }

  // Fabricate the NEW confirms so the package's promises resolve locally (contract shapes).
  function simulate(msg) {
    var type = msg.type.replace("everloop:", "");
    console.info("[EverLoop:preview] →", type, msg);
    var payload;

    if (type === "get-context") {
      payload = clone(ctx);
    } else if (type === "get-wallet") {
      payload = clone(previewWallet) || { subject: msg.subject, balance: 0, lifetime_earned: 0 };
    } else if (type === "get-inventory") {
      payload = clone(previewInventory[msg.subject]) || [];
    } else if (type === "get-state") {
      payload = previewState.hasOwnProperty(msg.slot) ? clone(previewState[msg.slot]) : null;
    } else if (type === "set-state") {
      previewState[msg.slot] = clone(msg.blob); // echo-back round-trip
      payload = { status: "accepted", slot: msg.slot };
    } else if (type === "earn") {
      // mirrors coins-OFF pilot: event recorded, 0 paid, suppressed.
      payload = {
        status: "accepted",
        subject: msg.subject,
        credited: 0,
        suppressed: true,
        balance: previewWallet ? previewWallet.balance : 0,
        lifetime_earned: previewWallet ? previewWallet.lifetime_earned : 0,
      };
    } else if (type === "purchase") {
      var bal = previewWallet ? previewWallet.balance : 0;
      if (msg.price > bal) {
        payload = {
          status: "rejected",
          subject: msg.subject,
          item_key: msg.item_key,
          balance: bal,
          reject_reason: "insufficient_funds",
        };
      } else {
        previewWallet.balance = bal - msg.price; // debit the fake in-memory balance
        var inv = previewInventory[msg.subject] || (previewInventory[msg.subject] = []);
        inv.push({ item_key: msg.item_key, price: msg.price, acquired_at: new Date().toISOString() });
        payload = {
          status: "accepted",
          subject: msg.subject,
          item_key: msg.item_key,
          balance: previewWallet.balance,
        };
      }
    } else if (type === "log-event") {
      payload = { status: "accepted" };
    } else {
      payload = { status: "accepted" };
    }

    var confirm = {
      type: "everloop:confirm",
      schema_version: SCHEMA_VERSION,
      event_id: msg.event_id,
      status: (payload && payload.status) || "accepted",
      payload: payload,
    };
    if (payload && payload.reject_reason) confirm.reject_reason = payload.reject_reason;
    // resolve asynchronously, like the real round-trip
    setTimeout(function () {
      onPortMessage({ data: confirm });
    }, 0);
  }

  // ---- public API (EverLoopConnector, contract/connector.d.ts) --------------
  var EverLoop = {
    version: LIB_VERSION,
    schemaVersion: SCHEMA_VERSION,

    // --- context + reads ---
    // getContext/getWallet are served from the everloop:context snapshot delivered at
    // handshake (the contract binds one package = one subject). Fall back to a live
    // request only if the snapshot isn't populated yet (should not happen after onReady).
    getContext: function () {
      if (ctx) return Promise.resolve(clone(ctx));
      return request("get-context", uuid(), null);
    },
    getWallet: function (subject) {
      if (walletSnap && (subject == null || walletSnap.subject === subject))
        return Promise.resolve(clone(walletSnap));
      return request("get-wallet", uuid(), { subject: subject });
    },
    getInventory: function (subject) {
      return request("get-inventory", uuid(), { subject: subject });
    },
    getState: function (slot) {
      return request("get-state", uuid(), { slot: slot });
    },

    // --- writes (requests; EverLoop decides/guards the outcome) ---
    setState: function (slot, blob) {
      return request("set-state", uuid(), { slot: slot, blob: blob });
    },
    earn: function (input) {
      input = input || {};
      return request("earn", input.event_id || uuid(), {
        subject: input.subject,
        amount: input.amount,
        source: input.source,
      });
    },
    purchase: function (input) {
      input = input || {};
      return request("purchase", input.event_id || uuid(), {
        subject: input.subject,
        item_key: input.item_key,
        price: input.price,
      });
    },
    logEvent: function (input) {
      input = input || {};
      var fields = { event_type: input.type };
      if (input.subject !== undefined) fields.subject = input.subject;
      if (input.data !== undefined) fields.data = input.data;
      return request("log-event", input.event_id || uuid(), fields);
    },

    // --- lifecycle ---
    onReady: function (cb) {
      if (typeof cb !== "function") return;
      if (ready) cb();
      else readyCbs.push(cb);
    },
    isReady: function () {
      return ready;
    },
    isPreview: function () {
      return preview;
    },
  };

  // ---- boot -----------------------------------------------------------------
  global.addEventListener("message", onWindowInit);
  // If nothing embeds us (opened directly) OR the host never handshakes, go to preview.
  var notInFrame = global.top === global.self;
  if (!notInFrame) startHello();
  setTimeout(startPreviewIfIsolated, notInFrame ? 0 : HANDSHAKE_WAIT_MS);

  global.EverLoop = EverLoop;
  if (typeof module !== "undefined" && module.exports) module.exports = EverLoop;
})(typeof window !== "undefined" ? window : this);
