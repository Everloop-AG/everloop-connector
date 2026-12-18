# EverLoop plug-and-play — FROZEN contract

Single source of truth for the three layers that let an edu-team package talk to EverLoop:

| File | Layer | Who consumes it |
|---|---|---|
| `connector.d.ts` | Package → connector SDK surface | everloop-connector (impl), FE + sample app (types) |
| `messages.d.ts` | iframe ↔ host, over one `MessagePort` | connector (send), FE host adaptor (relay) |
| `message_protocol.schema.json` | the subset the backend receives via `/events` | Backend (Ajv validation) |
| `http.d.ts` | host adaptor ↔ backend | FE host adaptor (call), Backend (implement) |

## The one rule (anti-drift)

This directory is **canonical** in `everloop-connector/contract/`. It is **vendored verbatim** into:
- `Everloop-CMS-Backend/plug-and-play/contract/`
- `Everloop-CMS/contract/`

`contractHash.txt` is `sha256` over the four files concatenated in `LC_ALL=C` filename order — `connector.d.ts`, `http.d.ts`, `message_protocol.schema.json`, `messages.d.ts` (LF bytes, no trailing concatenation separator). Each repo checks its vendored hash against this value and **fails loudly on drift** — same mechanism as `everloop-rules.json`'s `rulesHash`. To change the contract: edit here, re-stamp `contractHash.txt`, re-vendor. Never edit a vendored copy.

## Model (LOCKED — see `00-ARCHITECTURE-LOCK.md`)

- The **package decides** game rules + coin **amounts**; EverLoop **stores + guards** (never decides a score/achievement/amount). There is no `scored`/`achievement`/`reward`/`bucks_paid` here — that was the reverted model.
- Writes (`earn`/`purchase`/`set-state`/`log-event`) carry a client `event_id` = idempotency key; the backend inserts-before-credit and replays the stored confirm on a duplicate.
- Every message is **untrusted input**: `additionalProperties:false`, bounded strings, type-checked before any Mongo query; opaque blobs are size-capped and never interpreted/rendered as HTML.
- **Pilot = coins OFF** (`rewards_enabled=false`): `earn` returns `{status:"accepted", credited:0, suppressed:true}` and writes a `source:"suppressed"` audit row; nothing is paid, no retroactive pay when later enabled.

## Transport (reused from the connector)

`everloop:hello` (package → host window, connector ≥ 2.1: "a page is here", no data) → `everloop:init` (+ transferred port) → `everloop:ready` → `everloop:context` → then request/`everloop:confirm` pairs keyed by `event_id`. This runs **once per page** the package loads, so multi-page packages work; connectors older than 2.1 send no hello and get the init on the iframe's `load` event.

The init is posted with `targetOrigin "*"`. It has to be: the package iframe is sandboxed without `allow-same-origin`, so its origin is opaque (`"null"`) and a browser silently drops a message addressed to `play_origin` (measured in Chrome). The init carries no secret; the transferred `MessagePort` is the private channel, the host accepts a hello only from its own iframe's window, and the session pass stays host-side. Preview mode (no host within ~1.5s, or `?everloop_preview=`) simulates confirms locally.

To change the contract: edit the files here, then `npm run contract:stamp` (re-stamps `contractHash.txt` and re-vendors inside this repo), then copy the five files to the two CMS repos.

## Consuming the types (important)

`messages.d.ts` / `http.d.ts` declare `SCHEMA_VERSION = 1` and `API_BASE = "/api/v1"` as `export const` inside **`.d.ts`** files — these emit **no JS**, so importing them as runtime values is `undefined`. Until a v2 moves them to a real `.ts`, consumers must **import the contract files as types only** (`import type { ... }`) and **mirror the two constants locally** (`const SCHEMA_VERSION = 1 as const`). The message interfaces already pin `schema_version: 1` as a literal, so TypeScript still enforces agreement. The FE (`Everloop-CMS`) and BE (`Everloop-CMS-Backend`, via `src/types/plug-and-play/contract.ts`) both do this.

## `student_id` at the API boundary

The contract types `student_id` as a bare `string`. It is the student's **`SuID`** (what the student portal uses everywhere; `studentInformation` has no Mongo `_id`). The backend resolves it to the owned Student `_id` via `req.user.students`, and that resolution **is** the cross-student ownership gate (an unknown/non-owned id → 403). A raw Mongo `_id` is also accepted (for existing API callers/tests).
