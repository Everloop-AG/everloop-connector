---
name: everloop-package
description: Turn a self-contained web app (a quiz, game or activity) into an EverLoop-ready package so it can communicate with EverLoop. Use when an Edu-team app needs to talk to EverLoop, or the user says "make this EverLoop ready", "package for EverLoop", "add EverLoop coins/wallet/inventory", or "wire up the connector". It checks EverLoop's house rules, injects the connector, wires the data-layer API into the app's logic (with your confirmation), builds manifest.json with stable IDs, and packs a zip with index.html at the root that passes EverLoop upload first time.
---

# EverLoop Package skill

You turn an ordinary web app into an **EverLoop package**. Work through four steps in order: **check → connect → manifest → pack**. Never skip the author's confirmation on code edits, and **never weaken a house rule to make a check pass** — if something can't be fixed, report it and stop.

## The one idea the whole thing rests on

> **The PACKAGE decides the game rules and the coin AMOUNTS. EverLoop STORES and GUARDS — it never decides a score, an achievement or a payout amount.**

The app runs inside a locked-down iframe with **no network, no cookies, no storage**. Its *only* channel is a small library called the **connector** (`everloop-connector.js`), which exposes a global `window.EverLoop` object (the `EverLoopConnector` from `contract/connector.d.ts`). Everything the app does with EverLoop goes through it:

- **Reads** (Promise-returning):
  `EverLoop.getContext()` → `{studentName, level, picture, subject, academicYear, currentLessonWeek}`;
  `EverLoop.getWallet(subject)` → `{subject, balance, lifetime_earned}`;
  `EverLoop.getInventory(subject)` → `InventoryItem[]`;
  `EverLoop.getState(slot)` → opaque blob you previously saved, or `null`.
- **Writes** (each returns a Promise that resolves with EverLoop's authoritative confirm; reject means the server rejected it):
  `EverLoop.setState(slot, blob)` — opaque, size-capped resume blob;
  `EverLoop.earn({subject, amount, source, event_id})` — the **package supplies the amount**; EverLoop applies kill-switch → daily cap → idempotency → tag → wallet/ledger;
  `EverLoop.purchase({subject, item_key, price, event_id})` — atomic debit + inventory row;
  `EverLoop.logEvent({type, subject?, data?, event_id})` — append-only; the package defines the meaning.
- **Lifecycle:** `EverLoop.onReady(cb)`, `EverLoop.isReady()`, `EverLoop.isPreview()`.

Every write carries a client `event_id` (a `crypto.randomUUID()`) — the correlation id and the server **idempotency key**: a retried write with the same `event_id` replays the stored confirm, it never double-pays. **Pilot = coins OFF:** `earn` returns `{status:"accepted", credited:0, suppressed:true}` — the event is recorded and audited, nothing is paid, and there is no retroactive pay when coins are later enabled. The package must never invent a balance, store progress locally, or show an item it wasn't given back by `getInventory`/a `purchase` confirm.

The bundled files you work with live beside this skill:
- `./everloop-connector.js` and `./everloop-connector.d.ts` — copy into the app.
- `./contract/` — the frozen contract (`connector.d.ts`, `messages.d.ts`, `http.d.ts`, `message_protocol.schema.json`, `contractHash.txt`). `check`/`pack` hash it against `contractHash.txt` and fail on drift.
- `./scripts/check.mjs` — the rule + contract-hash checker (identical to EverLoop's upload checker).
- `./scripts/pack.mjs` — the packer (validates, stamps rulesHash + contractHash, zips).
- `./everloop-rules.json` — the house rules both checkers share.

---

## Step 1 — check

Run the rule checker over the app and explain every finding in plain words.

```
node ./scripts/check.mjs <app-dir>
```

It prints each issue as `MUST FIX` (blocking) or `review` (advisory) with the file, line and a suggested fix. For every **MUST FIX**, either apply the fix (confirm with the author first) or, if you can't, list it and stop — do not proceed to pack. Common fixes:
- External `<script>`/`<link>`/font/image URLs → download the asset into `./assets` and use a relative path.
- `fetch`/`XHR`/`WebSocket` → remove; route data through `EverLoop.*` calls instead.
- `localStorage`/`sessionStorage`/`cookie` for progress → replace with `EverLoop.setState(slot, blob)` + `EverLoop.getState(slot)` on resume.

The checker uses the exact same `everloop-rules.json` the server uses, so "check passes" means "upload will pass" for these rules.

## Step 2 — connect

Make the app actually talk to EverLoop.

1. **Add the connector.** Copy `everloop-connector.js` into the app (e.g. `./everloop-connector.js`) and load it in `index.html` **before** the app's own scripts:
   ```html
   <script src="./everloop-connector.js"></script>
   ```
   For a framework app, operate on the **built output** (the static `index.html` + bundled assets that will be zipped). If only source is available, build it first, then instrument the build.

2. **Find the app's key moments and wire the data-layer calls.** Read the code and locate where the app:
   - **awards coins** (the package's own rules decide the amount) → `await EverLoop.earn({ subject, amount, source, event_id: crypto.randomUUID() })`. Treat `credited:0 / suppressed:true` as success (coins-OFF pilot) — show nothing paid, keep playing.
   - **spends coins** on an item → `await EverLoop.purchase({ subject, item_key, price, event_id: crypto.randomUUID() })`; on reject (e.g. `insufficient_funds`) keep the item locked.
   - **autosaves mid-activity** → `await EverLoop.setState(slot, <your blob>)`; restore it with `await EverLoop.getState(slot)` on load.
   - **records a domain event** (the package defines its meaning) → `await EverLoop.logEvent({ type, subject, data, event_id: crypto.randomUUID() })`.

   **Propose each wiring point to the author and get confirmation before editing** — you are changing their logic. Mint a fresh `event_id` per write; reuse it only when retrying the SAME write (idempotency).

3. **Render from EverLoop, not from local state.** The wallet, inventory and saved state are EverLoop's, not the app's. Read them on load (and after each write) and paint from what comes back — never from a locally-guessed balance or item list:
   ```js
   const ctx = await EverLoop.getContext();
   renderWallet(await EverLoop.getWallet(ctx.subject));
   renderInventory(await EverLoop.getInventory(ctx.subject));
   ```
   After a `purchase`, re-read `getWallet`/`getInventory` (or use the confirm's `balance`) — do not decrement a local counter.

4. **Verify locally in preview.** Open `index.html` directly in a browser (or with `?everloop_preview=<any>`). The connector enters **preview mode**, serves context/wallet from `window.EVERLOOP_PREVIEW` (or sensible defaults) and simulates the confirms locally — `earn` returns suppressed, `purchase` debits a fake balance, `setState`/`getState` round-trip in memory. Nothing is saved or paid. Confirm the app reads, writes, and repaints from the connector.

## Step 3 — manifest

Create/update `manifest.json` at the app root describing the package. Infer structure from the app (levels, topics, activities, achievements). **Keep IDs permanent: never regenerate an existing ID on a re-run** — reuse whatever is already in `manifest.json` / `.everloop/id-map.json`; only add IDs for genuinely new items.

```json
{
  "packageId": "math-primary",
  "version": "1.0.0",
  "title": "Primary Maths",
  "level": "P1",
  "subject": "math",
  "entry": "index.html",
  "activities": [
    { "id": "fractions-quiz-1", "title": "Fractions I", "topic": "Fractions", "type": "quiz", "maxScore": 10 }
  ],
  "achievements": [
    { "id": "fractions-master", "kind": "badge", "title": "Fractions Master", "icon": "assets/badge.png", "description": "Complete all fractions quizzes", "checkedBy": "app" }
  ]
}
```

Rules: IDs match `[a-z0-9-]{3,64}`, unique within the package, and **permanent across versions**; `entry` is always `index.html`; `subject` is the single subject this package binds to (EverLoop stores it verbatim); every achievement `icon` path must exist in the package; `type` is `activity` or `quiz`; `kind` is `badge`, `tiered` or `counter`; `checkedBy` is `app` or `everloop`. `activities`/`achievements` are descriptive metadata — EverLoop does **not** compute scores, badges or payouts from them. The package owns its game rules and the coin amounts it passes to `earn`; do not put reward amounts in the manifest.

## Step 4 — pack

```
node ./scripts/pack.mjs <app-dir> [--version 1.2.0]
```

This validates the manifest, confirms `index.html` and the connector are present, stamps the shared-rules hash (`rulesHash`), the frozen **contract hash** (`contractHash`, verified against `contract/contractHash.txt`) and the connector version into the manifest, bumps the version (patch by default), records IDs in `.everloop/id-map.json` (warning if a previously-used ID disappeared — a rename/drop EverLoop will ask about), and writes `<packageId>-<version>.zip` with `index.html` at the root. It prints a summary (activities, achievements, file count, size). Hand that zip to the EverLoop upload screen.

If pack reports a problem, fix it and re-run — do not hand over a zip that pack rejected.
