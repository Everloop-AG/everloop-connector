#!/usr/bin/env node
/**
 * connect.mjs — put the EverLoop connector into an app.
 * Pure Node (no dependencies): works the same on Windows, macOS and Linux.
 *
 *   node connect.mjs <app-folder> [--root <folder-with-index.html>]
 *
 * It copies everloop-connector.js next to the app's pages and adds
 *   <script src="…/everloop-connector.js"></script>
 * to EVERY page, before the page's own scripts. Nothing else in the app is changed.
 * Safe to run again: a page that already loads the connector is left alone, and an
 * old connector file is replaced by the current one.
 *
 * For a project with a build step (Vite, Create React App) it edits the SOURCE
 * (public/ + the index.html template), because the build output is recreated on
 * every build. Build again afterwards.
 *
 * Exit code 0 = done (or already done), 1 = could not do it (it says why), 2 = bad command.
 */
import fs from "node:fs";
import path from "node:path";
import {
  resolvePackageRoot, collectFiles, scanHtml, CONNECTOR_PATH, CONNECTOR_NAME,
  isConnector, connectorVersionOf, indexLooksUnbuilt, hasIndex,
} from "./package-lib.mjs";

const posix = (p) => p.split(path.sep).join("/");
const CONNECTOR_SRC = /(^|\/)everloop-connector\.js(?:[?#].*)?$/;

function stop(msg, fix) {
  console.error("✗ " + msg + (fix ? "\n  Fix: " + fix : ""));
  process.exit(1);
}

/** Does this page already load the connector? Is it a whole page (not a snippet)? */
function inspect(html) {
  const tags = scanHtml(html);
  const src = (t) => (t.attrs.find((a) => a.name === "src") || {}).value || "";
  return {
    tags,
    loads: tags.some((t) => t.name === "script" && !t.closing && CONNECTOR_SRC.test(src(t))),
    wholePage: /<!doctype html/i.test(html.slice(0, 2000)) || tags.some((t) => !t.closing && (t.name === "html" || t.name === "head" || t.name === "body")),
  };
}

/** Insert the tag before the page's first <script>; else at the end of <head>; else at the end of <body>. */
function withTag(html, tags, src) {
  const firstScript = tags.find((t) => t.name === "script" && !t.closing);
  const endOf = (name) => tags.find((t) => t.closing && t.name === name);
  const anchor = firstScript || endOf("head") || endOf("body");
  const at = anchor ? anchor.start : html.length;
  const lineStart = html.lastIndexOf("\n", at - 1) + 1;
  const before = html.slice(lineStart, at);
  const eol = html.includes("\r\n") ? "\r\n" : "\n";
  const tag = `<script src="${src}"></script>`;
  // Keep the page's own indentation when the anchor starts its line.
  if (/^[ \t]*$/.test(before)) {
    const indent = firstScript ? before : before + "  ";
    return html.slice(0, lineStart) + indent + tag + eol + html.slice(lineStart);
  }
  return html.slice(0, at) + tag + eol + html.slice(at);
}

/** Copy the bundled connector to `dest` unless it is already identical. */
function placeConnector(dest, report) {
  const bundled = fs.readFileSync(CONNECTOR_PATH);
  const version = connectorVersionOf(bundled.toString("utf8"));
  if (fs.existsSync(dest)) {
    const have = fs.readFileSync(dest);
    // A readable (un-minified) copy of the same version is fine: pack ships the current file anyway.
    if (have.equals(bundled) || connectorVersionOf(have.toString("utf8")) === version) return version;
    fs.writeFileSync(dest, bundled);
    report.push(`Replaced an older ${CONNECTOR_NAME} with the current one (v${version}).`);
    return version;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bundled);
  report.push(`Added ${CONNECTOR_NAME} (v${version}).`);
  return version;
}

function connectPages(pages, srcFor, shown) {
  const added = [], already = [], skipped = [];
  for (const abs of pages) {
    const html = fs.readFileSync(abs, "utf8");
    const info = inspect(html);
    if (info.loads) { already.push(shown(abs)); continue; }
    if (!info.wholePage) { skipped.push(shown(abs)); continue; }
    fs.writeFileSync(abs, withTag(html, info.tags, srcFor(abs)));
    added.push(shown(abs));
  }
  return { added, already, skipped };
}

function main() {
  const args = process.argv.slice(2);
  const appDir = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--root");
  if (!appDir || !fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    console.error("Usage: node connect.mjs <app-folder> [--root <folder>]");
    process.exit(2);
  }
  const rootIdx = args.indexOf("--root");
  const where = resolvePackageRoot(appDir, rootIdx > -1 ? args[rootIdx + 1] : undefined);
  const shown = (abs) => posix(path.relative(appDir, abs)) || ".";
  const report = [];
  let result, version, rebuild = false;

  if (where.ok && !where.built) {
    // A plain website: the files in this folder are what gets packed.
    const site = where.root;
    const existing = [...collectFiles(site).files.keys()].find(isConnector);
    const connectorRel = existing || CONNECTOR_NAME;
    version = placeConnector(path.join(site, connectorRel), report);
    const pages = [...collectFiles(site).files.entries()].filter(([rel]) => /\.html?$/i.test(rel)).map(([, f]) => f.abs);
    result = connectPages(pages, (abs) => {
      const rel = path.posix.relative(path.posix.dirname(posix(path.relative(site, abs))), connectorRel);
      return rel.startsWith(".") ? rel : "./" + rel;
    }, shown);
  } else if (where.ok || where.needsBuild) {
    // A project with a build step: put it in the source so every build includes it.
    rebuild = true;
    const publicDir = path.join(appDir, "public");
    const viteStyle = hasIndex(appDir) && indexLooksUnbuilt(appDir);
    const craStyle = !viteStyle && hasIndex(publicDir) && /%PUBLIC_URL%/.test(fs.readFileSync(path.join(publicDir, "index.html"), "utf8"));
    if (!viteStyle && !craStyle)
      stop(
        "This project has a build step, and its page template is not where Vite or Create React App keep it, so the connector cannot be added automatically.",
        `Copy ${CONNECTOR_PATH} into the folder the build copies as it is (often public/ or static/), add <script src="everloop-connector.js"></script> to the HTML template before the app's own scripts, then build.`
      );
    version = placeConnector(path.join(publicDir, CONNECTOR_NAME), report);
    const pages = viteStyle
      ? fs.readdirSync(appDir).filter((n) => /\.html?$/i.test(n)).map((n) => path.join(appDir, n))
      : [path.join(publicDir, "index.html")];
    result = connectPages(pages, () => (viteStyle ? "/" : "%PUBLIC_URL%/") + CONNECTOR_NAME, shown);
  } else {
    stop(where.problem, where.fix);
  }

  if (result.added.length) report.push(`Added the connector's <script> tag to: ${result.added.join(", ")}`);
  if (result.already.length) report.push(`Already loading the connector: ${result.already.join(", ")}`);
  if (result.skipped.length) report.push(`Left alone (a snippet, not a whole page): ${result.skipped.join(", ")}`);
  const changed = report.some((r) => /^(Added|Replaced)/.test(r));
  console.log(changed ? `✓ Connected to EverLoop (connector v${version}).\n` : `✓ Already connected (connector v${version}). Nothing was changed.\n`);
  for (const line of report) console.log("  • " + line);
  console.log("");
  if (rebuild) console.log("  Next: build the project again (usually: npm run build), so the build includes the connector.");
  console.log("  The app can now call window.EverLoop (earn, purchase, setState, getState, logEvent, getContext, getWallet, getInventory).");
}

main();
