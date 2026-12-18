# test-harness/ — click-to-validate E2E for the EverLoop event protocol

A dedicated **test package** that fires every connector event type, plus a tiny **local host**
so you can click buttons and watch the EverLoop backend **receive and validate** each event —
**without AWS/CloudFront** (the package is loaded from local disk, not `play.<domain>`).

```
test-harness/
├── event-harness/              # THE PACKAGE (packed into event-harness-<v>.zip)
│   ├── index.html              #   Home: who is playing, saved progress, "Run every event"
│   ├── pages/earn.html         #   earn, with any amount
│   ├── pages/shop.html         #   purchase + inventory
│   ├── pages/save.html         #   setState / getState
│   ├── pages/log.html          #   logEvent
│   ├── pages/guard.html        #   requests EverLoop must refuse + the same request sent twice
│   ├── assets/{app.css,tester.js,logo.svg}
│   ├── everloop-connector.js
│   └── manifest.json
└── host/
    └── host.html               # local host adaptor: handshake + relay to POST /launches/:id/events
```

Each tab is a separate HTML file on purpose: opening one loads a new page inside the frame, so it also
tests that EverLoop reconnects on every page of a multi-page package. Nothing is inline (no inline
script, style or handler), so the package also runs under a strict content security policy.

The package talks only to `window.EverLoop` (real connector, real transport).

## Try it on a real deployment (the usual way)

```
npm run pack:tester          # writes test-harness/event-harness/event-harness-<version>.zip
```

Upload that zip in EverLoop Admin → Packages → Upload Package, wait for **Ready to publish**, press
**Preview**. The package should show **CONNECTED TO EVERLOOP**, and the **EverLoop received** list under it
should show a line for every button you press, with EverLoop's answer. Switch tabs: each one adds
"The game opened another page and reconnected". On the Guard tab the three red buttons must come back
**Rejected** (a malformed message, a purchase the wallet cannot cover, an oversized save).

Admin preview is a test mode: a pretend student, 100 pretend coins, nothing saved. To see real writes, use
the local host below or play the published package as a student.

## Drive real events against a local backend (no AWS)

`host.html` plays the privileged host the FE normally plays: it does the `everloop:init → ready → context`
handshake over a `MessagePort` on every page load and relays each request to the backend, forwarding the
server's `everloop:confirm` back.

**1. Run the backend locally** (defaults to `http://localhost:5000`):

```
# in Everloop-CMS-Backend/
npm run dev
```

**2. (optional) Seed a balance** so `purchase` succeeds (`earn` is suppressed in the coins-OFF pilot):

```
npm run seed:quest-wallet <student_id> <subject> 500
```

**3. Mint a launch + session pass** (dev script — no guardian login needed):

```
npm run dev:launch <student_id> <subject> event-harness
```

Use a real Student **`_id`** from your dev DB and the same `<subject>` you seeded. It prints a
`launch_id` and a `sessionPass` (valid ~15 min).

**4. Serve the harness over http** (the sandboxed iframe + `MessagePort` need a real origin — don't
open `file://`):

```
# in everloop-connector/
npx serve test-harness -l 8080     # or:  (cd test-harness && python -m http.server 8080)
```

**5. Open the host** → `http://localhost:8080/host/host.html`
- paste the **Backend API base** (`http://localhost:5000/api/v1`), **launch_id** and **sessionPass**
- press **Connect & load package**
- click the buttons in the package (or **Run all events →**)

**6. Watch the backend console.** Every event logs one line at the choke point:

```
[PnP][events] ← everloop:earn event_id=… launch=…
[PnP][events] → everloop:earn event_id=… launch=… accepted (credited=0 suppressed=true)
[PnP][events] ← everloop:purchase …
[PnP][events] → everloop:purchase … accepted (balance=475)
```

## What you should see

| Action | Confirm | Backend log |
|---|---|---|
| `getContext` / `getWallet` | served from the handshake snapshot | *(no round-trip)* |
| `getInventory` / `getState` | current rows / saved blob | `→ … accepted` |
| `earn` | `credited:0, suppressed:true` (coins OFF) | `accepted (credited=0 suppressed=true)` |
| `purchase` | debits wallet → inventory row, or `insufficient_funds` | `accepted (balance=…)` / `rejected (reason=insufficient_funds)` |
| `setState` → `getState` | opaque blob round-trips | `→ … accepted` |
| `logEvent` | `accepted` (append-only) | `→ everloop:log-event … accepted` |
| re-click a write (same `event_id`) | **identical** confirm, no double write | replayed from `app_launch_events` |

### Validation probes (host-side, bypass the iframe)

The host's **Validation probes** POST deliberately-malformed bodies straight to the events endpoint to
prove the Ajv gate rejects them **before any dispatch** — each returns
`status:"rejected", reject_reason:"schema_validation_failed"` and logs a `✗ rejected` line:
extra field (`additionalProperties:false`), bad `event_id` pattern, wrong `amount` type, unknown
message type, and a prototype-pollution key.

## Notes

- **Not** a browser E2E of the hosted path — CloudFront serving + the FE host adaptor are AWS-gated
  (see `docs/plug-n-play-feature/PROTOTYPE-CHECKLIST.md`). This exercises the **identical** backend
  path (same bytes, same Ajv gate, same `processEvent` dispatch); only the transport/origin differs.
- The dev-launch script bypasses `studentAuth` + the cross-student gate **on purpose** (dev-only, like
  `seed:quest-wallet`). Never expose it as an endpoint.
- In production the package runs in a **cross-origin** sandboxed iframe on `play.<domain>`; here it's
  same static server for convenience. The connector behaves identically either way.
