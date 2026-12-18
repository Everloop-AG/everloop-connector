# everloop-connector

The EverLoop **Plug-and-Play SDK** *and* the private **Claude Code marketplace** that ships it to Edu teams.
One repo, two jobs:

- **SDK** (`connector/`, `shared/`, `sample-app/`) — the connector an app uses to talk to EverLoop, and the
  house-rules both the skill and the EverLoop server enforce. Edit here, then `npm run build`.
- **Marketplace** (`.claude-plugin/`, `plugins/`) — the installable plugin wrapping the `everloop-package`
  skill. This is what Edu teams add to Claude Code.

```
.claude-plugin/marketplace.json              # marketplace (repo root → enables `add owner/repo`)
plugins/everloop/
├── .claude-plugin/plugin.json               # plugin manifest (bump "version" to release)
└── skills/everloop-package/                 # the skill
    ├── SKILL.md                             # ← canonical (hand-written)
    ├── scripts/{check,connect,pack}.mjs     # ← canonical (the three commands the skill runs)
    ├── scripts/package-lib.mjs              # ← canonical (find the website, repair, zip, verify)
    ├── everloop-connector.js                # ← generated (minified) by `npm run build`
    ├── everloop-connector.d.ts              # ← generated (== contract/connector.d.ts)
    ├── everloop-rules.json                  # ← generated
    ├── contract/                            # ← generated (frozen contract + contractHash.txt)
    └── scripts/rules-engine.mjs             # ← generated
connector/  shared/  contract/  sample-app/  scripts/   # SDK sources + frozen contract + build tooling
tests/skill.test.mjs                                    # the skill's own tests (npm test)
test-harness/event-harness/                             # multi-page test package: one button per event
```

The **data-layer surface** the connector implements is frozen in `contract/connector.d.ts` (`EverLoopConnector`:
`getContext`/`getWallet`/`getInventory`/`getState` + `setState`/`earn`/`purchase`/`logEvent` + `onReady`/`isReady`/`isPreview`).
The package decides game rules and coin amounts; EverLoop stores and guards. `contract/contractHash.txt` is sha256 over
the four contract files; `check`/`pack` verify the vendored copy against it and fail loudly on drift (same as `rulesHash`).

## For the Edu team — install once

```
/plugin marketplace add Everloop-AG/everloop-connector
/plugin install everloop@everloop-connector
```

Then in any app repo, tell Claude **"make this EverLoop ready"** (the skill auto-triggers on its
description), or run `/everloop:everloop-package`. Update later with `/plugin update`.

> Private repo auth uses your existing GitHub login (`gh auth login` or SSH). If a teammate can
> `git clone` the repo, they can add the marketplace.

## For EverLoop engineers — edit & release

```
npm install          # once (installs esbuild)
npm run build        # minify connector (~8 KB) + re-inject into the skill, sample and test package
npm test             # the skill's tests: check, connect and pack against small apps (no extra installs)
npm run demo         # check + pack the sample app end-to-end (sanity check)
npm run pack:tester  # pack test-harness/event-harness into the zip you upload to try a deployment
```

### What the skill guarantees

`pack` is the only thing that makes a zip. It finds the folder that is the website (the app folder, `public/`,
or a built project's `dist/` / `build/`), keeps only web files, repairs what is safe to repair **in the zip only**
(paths starting with `/`, wrong capitals, single-file ES modules, font files, an old connector), then reads the
finished zip back and refuses to hand over one that would not load: `index.html` at the top, every link resolving
to a file in the zip, house rules clean. `check <zip>` gives the same verdict for a zip made any other way.

Why the repairs exist: a package runs in a sandboxed frame with an opaque origin under
`play.<domain>/packages/<id>/<version>/`. A path starting with `/` points at the top of the play domain, not at
the package. ES modules, font files and `fetch` of the package's own files are cross-origin requests from an opaque
origin and are blocked unless the play domain sends `Access-Control-Allow-Origin` (it does not today). All of this
was measured in Chrome; the backend repo's `docs/plug-n-play-feature/HANDOVER-AWS-PLAY-HEADERS.md` has the table.

To release a new version of the skill/connector/rules:
1. Edit the canonical sources (`connector/`, `shared/`, `plugins/.../SKILL.md` or `plugins/.../scripts/`).
2. `npm run build` (re-vendors the generated files), then `npm test`.
   A change in `contract/` needs `npm run contract:stamp` instead, and the five contract files copied to both CMS repos.
3. Bump `plugins/everloop/.claude-plugin/plugin.json` `"version"`.
4. Commit + push. Edu teams get it via `/plugin update`.

**What the server checks today:** the upload scan (backend `safe_unzip.service.ts`) rejects unsafe zips (size, file
count, path tricks, symlinks) and two things that make a safe zip unplayable: `index.html` not at the top of the
zip, and a page that loads a file through a path starting with `/`. It does **not** run the house rules yet; the
backend only vendors `shared/everloop-rules.json` + `shared/rules-engine.mjs` for that future step, and `pack`
already stamps `sha256(everloop-rules.json)` into `manifest.rulesHash` for it. Until then the rules are enforced by
this skill, and the play domain's response headers are what stop a package reaching the internet.

See the full design in the backend repo: `docs/everloop-plug-and-play-plan.md`.
