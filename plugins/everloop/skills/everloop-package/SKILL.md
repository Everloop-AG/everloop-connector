---
name: everloop-package
description: Turn a web app (a quiz, game or activity) into a zip that EverLoop accepts and can play. Use when someone says "make this EverLoop ready", "package this for EverLoop", "zip this for EverLoop", "upload this to EverLoop", "add EverLoop coins/wallet/inventory", "wire up the connector", or when an EverLoop upload failed or the uploaded game shows up blank or broken. It finds the real website folder, adds the EverLoop connector, checks the house rules, repairs what can be repaired, and writes a zip with index.html at the top that it has proved will load.
---

# EverLoop Package skill

You are helping someone, often not a programmer, get their web app onto EverLoop. Do the steps in order: **check, connect, wire, pack, hand over**. Explain what you find in plain words, and say what you changed.

`<skill>` below means this skill's own folder (the "Base directory" shown when the skill loads). `<app>` means the user's app folder. Put both in quotes in commands. Everything needs Node.js 18 or newer: run `node --version` first; if it is missing, tell the user to install the LTS version from nodejs.org and stop.

## Rules you never break

1. **Never make the zip yourself.** No `zip`, `Compress-Archive`, `tar`, 7-Zip or "Send to compressed folder". The only zip that goes to EverLoop is the one `pack.mjs` writes. A hand-made zip is the usual reason an upload "works" and then shows a blank or unstyled page.
2. **Never upload a zip that `pack.mjs` refused to write**, and never edit files inside a finished zip.
3. **Never weaken or work around a house rule to make a check pass.** If something cannot be fixed, say so and stop.
4. **Ask before changing the app's own logic** (where coins are awarded, what is saved). Adding the connector file and its script tag needs no permission.
5. Someone already has a zip? Check it: `node "<skill>/scripts/check.mjs" "<the.zip>"`. It says exactly why the zip would not load.

## What a package is

A package is a small website: `index.html` plus the files it loads (other pages, scripts, styles, images, sounds). EverLoop unpacks the zip and opens `index.html` inside a locked frame on its own play address. Inside that frame the app has **no internet, no browser storage, no pop-ups and no server of its own**. Its one line to EverLoop is the **connector**, a script that gives the page a `window.EverLoop` object.

The app decides its own game rules and how many coins something is worth. EverLoop stores and guards: it never decides a score or an amount.

## Step 1: check

```
node "<skill>/scripts/check.mjs" "<app>"
```

This changes nothing. It finds the folder that is the website (the app folder itself, a `public/` folder, or a built project's `dist/` or `build/`), follows every link, and applies the house rules. Read its report to the user:

- **Package folder**: where it found `index.html`. If it found more than one candidate it asks; add `--root <folder>`.
- **Will be repaired automatically when you pack**: nothing for you to do.
- **Left out of the package**: files that are not part of a website (server code, source, notes).
- **MUST FIX**: blocking. Fix each one (see "Fixing MUST FIX items"), then run check again.
- **review**: advice. Read it; it does not block.

If it says the project **has to be built first**, go to "Projects with a build step", then come back.

## Step 2: connect

```
node "<skill>/scripts/connect.mjs" "<app>"
```

Copies `everloop-connector.js` into the app and adds its `<script>` tag to **every** page, before the page's own scripts. Safe to run again. For a Vite or Create React App project it edits the source (`public/` and the `index.html` template) and tells you to build again. If it says it cannot do this automatically, follow the instruction it prints.

Every package needs the connector, even one that never uses coins: EverLoop waits for the connector's hello and shows the student an error if it never comes.

## Step 3: wire the app to EverLoop (only what the app needs)

Find the moments below in the app's code. **Show the user each change and get a yes before editing.**

| The app wants to… | Call | Notes |
|---|---|---|
| know who is playing | `await EverLoop.getContext()` | `{ studentName, level, picture, subject, academicYear, currentLessonWeek }` |
| show the coin balance | `await EverLoop.getWallet(subject)` | `{ subject, balance, lifetime_earned }` |
| award coins | `await EverLoop.earn({ subject, amount, source, event_id })` | whole number 0 to 1,000,000. While coins are switched off the answer is `credited: 0, suppressed: true`: treat that as success |
| sell an item | `await EverLoop.purchase({ subject, item_key, price, event_id })` | rejects with `insufficient_funds`: keep the item locked |
| list bought items | `await EverLoop.getInventory(subject)` | array of `{ item_key, price, acquired_at }` |
| save progress | `await EverLoop.setState(slot, data)` | any JSON, up to about 16 KB per slot |
| load progress | `await EverLoop.getState(slot)` | the saved data, or `null` |
| record that something happened | `await EverLoop.logEvent({ type, subject, data, event_id })` | the app decides what the event means |

How to write the calls:

- Start with `EverLoop.onReady(function () { … })` and make the first calls inside it.
- `subject` comes from `getContext()`. Do not hard-code it.
- `event_id` is `crypto.randomUUID()`, a new one for every write. Reuse an id only when retrying the very same write: EverLoop then answers the same and never charges twice.
- A write that EverLoop refuses rejects its promise. Use `try/catch` and keep the app usable.
- **Show what EverLoop says, not a number the app keeps.** After `earn` or `purchase`, use the balance in the answer or call `getWallet` again.
- Replace `localStorage`, `sessionStorage`, cookies and IndexedDB with `setState` / `getState`.
- A multi-page app works: each page loads the connector and connects again by itself. To carry something from one page to the next, save it with `setState` and read it with `getState` on the next page.

To try it on the user's computer, open `index.html` in a browser. With no EverLoop around, the connector switches to a practice mode after about a second: 100 pretend coins, nothing saved.

## Step 4: pack

```
node "<skill>/scripts/pack.mjs" "<app>"            (add --version 1.2.0 to choose the version)
```

It runs the check again, repairs what is safe to repair **inside the zip only** (the user's files stay as they are), writes `manifest.json` if there is none, writes `<name>-<version>.zip` into the app folder, then reads the zip back the way EverLoop will and refuses to hand over one that would not load.

Tell the user, from its output: the zip's full path, the "Top of the zip" line (it must start with `index.html`), and anything listed under "Repaired in the zip".

If pack stops, fix what it names and run it again. Do not reach for another way to zip.

What pack repairs by itself:

| Found in the app | In the zip |
|---|---|
| paths that start with `/` (`/app.js`, `/img/a.png`) | made relative |
| a link to a folder (`pages/`) | points at that folder's `index.html` |
| wrong capital letters in a file name (`Logo.PNG` vs `logo.png`) | link corrected |
| a `<script type="module">` that is one file; `crossorigin`, `integrity`, module preloads | turned into an ordinary script; the attributes removed |
| font files used from CSS | embedded in the CSS |
| an old connector file | replaced with the current one |
| server code, source files, `node_modules`, notes, hidden files | left out |

## Step 5: hand over and prove it on EverLoop

Give the user the zip and these steps:

1. EverLoop Admin, **Packages**, **Upload Package**: type a name, pick the subject, choose the zip. (For an app that is already there: open it and use **Upload New Version**.)
2. Wait until the version shows **Ready to publish**. If it shows **Scan failed**, the reason is written under it: see "If the upload fails".
3. Press **Preview**. The app should look exactly as it does on their computer. Under it, **EverLoop received** lists every message the app sends, with EverLoop's answer. The first line should say the game connected. Click through the app: each earn, purchase, save and log should appear as **Accepted**. Preview is a test mode: a pretend student with 100 pretend coins, nothing saved or paid.
4. Only **Publish** makes it visible to students.

## Fixing MUST FIX items

| Report says | What to do |
|---|---|
| external resource, remote font, analytics | download the file into the app and link to the local copy; remove trackers |
| network call (`fetch`, `XMLHttpRequest`, `WebSocket`) | remove it. Data to save or read goes through `EverLoop.*`. A data file the app fetches (JSON): put it in a `.js` file as a variable and load that with a script tag. **If the app needs its own server or API to work, it cannot run on EverLoop as it is. Say so plainly and stop.** |
| browser storage | use `EverLoop.setState` / `getState` |
| `<form>` | forms cannot be submitted inside EverLoop. Use a `<div>`, a `<button type="button">` and a click handler |
| pop-up, `window.open`, reaching the parent page | remove it; show the content inside the page |
| web worker, service worker, `import()` on demand | remove it, or build as one file (see below) |
| login or password field | remove it; the student is already signed in to EverLoop |
| broken link, file outside the package | fix the path or add the missing file |
| connector missing or not loaded | run step 2 |

## Projects with a build step

A project with a `package.json` build (Vite, React, Vue, Svelte, Angular, webpack) must be **built**; the package is the built website, not the source. Run step 2 first so the build includes the connector, then:

```
npm install
npm run build
```

Then run check and pack on the **project folder**; they find `dist/` or `build/` by themselves, and they refuse a build that is older than the source.

The build must produce one script file, because the EverLoop frame cannot load code on demand. If check reports an ES module that "cannot be made into an ordinary script automatically", or a network call that comes from the build tool:

- **Vite**, in `vite.config.js`: `base: "./"` and `build: { modulePreload: false, rollupOptions: { output: { inlineDynamicImports: true } } }`
- **Create React App**, in `package.json`: `"homepage": "."`. Replace `React.lazy` / `import()` with ordinary imports.
- **Others**: switch off code splitting and lazy loading, and use relative asset paths.

Ask before changing a build setting, then build again.

## If the upload fails

| EverLoop says | Cause | Do |
|---|---|---|
| index.html is inside a folder / no index.html | the project folder was zipped by hand | run pack and upload its zip |
| a page loads a path that starts with "/" | zipped by hand | run pack and upload its zip |
| zip too large, too many files | over 50 MB, 2000 files or 250 MB unpacked | remove unused files, shrink images and audio |
| blank or unstyled page in Preview | zipped by hand, or files missing | `node "<skill>/scripts/check.mjs" "<the.zip>"` and fix what it lists |
| "The game has not contacted EverLoop" in Preview | the connector is not loaded | run step 2, then pack again |

## Good to know

- `manifest.json` is written by pack from the folder name and the page title. Edit the title if the user wants; never change an id that has already been uploaded. The id EverLoop itself uses comes from the name typed on the upload screen, not from the manifest.
- Files beside this skill: `everloop-connector.js` (the connector), `everloop-rules.json` (the house rules), `contract/` (the exact message shapes; `connector.d.ts` lists every call). The scripts verify these against a stamp and stop if the skill is out of date: update the plugin and run again.
- The scripts need no installation and no internet, and work the same on Windows, macOS and Linux.
