#!/usr/bin/env node
/**
 * pack.mjs — turn an app folder into the zip EverLoop accepts, and prove the zip loads.
 * Pure Node (no dependencies): works the same on Windows, macOS and Linux.
 *
 *   node pack.mjs <app-folder> [--root <folder-with-index.html>] [--version X.Y.Z]
 *
 * <app-folder> may be the website itself or the project around it; pack finds the
 * folder that holds index.html (a built project's dist/ or build/, or public/).
 *
 * What it does, in order:
 *   1. finds the website folder and keeps only web files;
 *   2. checks every link and the house rules — stops if anything must be fixed;
 *   3. repairs what is safe to repair, IN THE ZIP ONLY (paths that start with "/",
 *      wrong capital letters, ES modules, font files, an outdated connector);
 *   4. writes manifest.json (creating a first one if there is none) and the zip, with
 *      index.html at the very top and no wrapping folder;
 *   5. reads the finished zip back, the way EverLoop will, and refuses to hand over a
 *      zip that would not load.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as engine from "./rules-engine.mjs";
import {
  analyze, writeZip, verifyZip, prepareBuffers, findingsFor, validateManifest, manifestIds,
  slugify, formatBytes, scanHtml, RULES_PATH, LIMITS,
} from "./package-lib.mjs";

function die(msg, fix) {
  console.error("✗ " + msg + (fix ? "\n  Fix: " + fix : ""));
  process.exit(1);
}
function bumpPatch(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v || "");
  return m ? `${m[1]}.${m[2]}.${+m[3] + 1}` : "1.0.0";
}
function pageTitle(html) {
  const t = scanHtml(html).find((x) => x.name === "title" && !x.closing);
  return t ? html.slice(t.contentStart, t.contentEnd).replace(/\s+/g, " ").trim().slice(0, 80) : "";
}

function main() {
  const args = process.argv.slice(2);
  const appDir = args.find((a, i) => !a.startsWith("--") && !["--root", "--version"].includes(args[i - 1]));
  if (!appDir || !fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory())
    die("Usage: node pack.mjs <app-folder> [--root <folder>] [--version X.Y.Z]");
  const opt = (name) => (args.indexOf(name) > -1 ? args[args.indexOf(name) + 1] : undefined);
  const forcedVersion = opt("--version");

  // 1–3: find the website, check it, repair what is safe (in memory)
  const a = analyze(appDir, engine, { root: opt("--root") });
  if (a.fatal) die(a.fatal.problem, a.fatal.fix);
  if (!a.result.passed) {
    console.error(engine.formatReport(a.result));
    die("Not packed — fix the MUST FIX items above, then run pack again.");
  }

  // 4a: manifest (lives beside the app, survives rebuilds; a copy goes into the zip)
  const manifestPath = [path.join(appDir, "manifest.json"), path.join(a.root, "manifest.json")].find((p) => {
    if (!fs.existsSync(p)) return false;
    try { return !!JSON.parse(fs.readFileSync(p, "utf8")).packageId; } catch { return false; }
  }) || path.join(appDir, "manifest.json");
  let manifest;
  let createdManifest = false;
  if (fs.existsSync(manifestPath)) {
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch (e) { die("manifest.json is not valid JSON: " + e.message); }
  }
  if (!manifest || !manifest.packageId) {
    const slug = slugify(path.basename(path.resolve(appDir)));
    manifest = {
      packageId: slug.length >= 3 ? slug : "everloop-package",
      title: pageTitle(a.out.get("index.html").toString("utf8")) || path.basename(path.resolve(appDir)),
      entry: "index.html",
      activities: [],
      achievements: [],
    };
    createdManifest = true;
  }
  const bad = validateManifest(manifest, a.out);
  if (bad.length) die("manifest.json needs fixing:\n  • " + bad.join("\n  • "));

  manifest.entry = "index.html";
  manifest.rulesHash = crypto.createHash("sha256").update(fs.readFileSync(RULES_PATH)).digest("hex");
  manifest.contractHash = a.contractHash;
  manifest.connector = { version: a.connectorVersion };
  manifest.schemaVersion = a.rulesDoc.schemaVersion;
  manifest.version = forcedVersion || bumpPatch(manifest.version);
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) die(`version "${manifest.version}" must look like 1.2.3.`);

  // id-map: ids are permanent across versions; warn when one disappears
  const ids = manifestIds(manifest);
  const idMapDir = path.join(appDir, ".everloop");
  const idMapPath = path.join(idMapDir, "id-map.json");
  let idMap = { ids: {} };
  if (fs.existsSync(idMapPath)) { try { idMap = JSON.parse(fs.readFileSync(idMapPath, "utf8")); } catch {} }
  idMap.ids = idMap.ids || {};
  for (const [id, kind] of ids) if (!idMap.ids[id]) idMap.ids[id] = { kind, firstVersion: manifest.version };
  const missing = Object.keys(idMap.ids).filter((id) => !ids.has(id));

  // 4b: the zip — index.html first, no wrapping folder, only what was checked
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const names = [...a.out.keys()].sort((x, y) => (x === "index.html" ? -1 : y === "index.html" ? 1 : x < y ? -1 : 1));
  const entries = names.map((name) => ({ name, data: a.out.get(name) }));
  entries.push({ name: "manifest.json", data: manifestBytes });
  const zipBuf = writeZip(entries);

  // 5: read it back the way EverLoop will
  const v = verifyZip(zipBuf);
  const again = v.problems.length ? null : prepareBuffers(v.files);
  const recheck = again ? findingsFor(again.out, again.problems, engine, a.rulesDoc) : null;
  const selfProblems = [
    ...v.problems,
    ...(again ? again.fixes.map((f) => "still needs repair after packing: " + f) : []),
    ...(recheck ? recheck.findings.filter((f) => f.severity === "error").map((f) => `${f.file}: ${f.message}`) : []),
  ];
  if (v.count !== entries.length) selfProblems.push(`the zip holds ${v.count} files but ${entries.length} were written`);
  if (selfProblems.length)
    die("The finished zip failed its own check and was NOT written:\n  • " + selfProblems.join("\n  • "), "This is a bug in the packer, not in your app — report it with the lines above.");

  // write: manifest + id-map beside the app, zip beside the app
  fs.writeFileSync(manifestPath, manifestBytes);
  fs.mkdirSync(idMapDir, { recursive: true });
  fs.writeFileSync(idMapPath, JSON.stringify(idMap, null, 2) + "\n");
  const zipName = `${manifest.packageId}-${manifest.version}.zip`;
  const zipPath = path.join(appDir, zipName);
  fs.writeFileSync(zipPath, zipBuf);

  // summary (plain words: this is read by people who do not write code)
  const rel = (p) => { const r = path.relative(process.cwd(), p) || "."; return r.startsWith("..") ? path.resolve(p) : r; };
  const list = (title, items) => { if (items.length) { console.log(title); for (const i of items) console.log("    • " + i); } };
  console.log(`✓ Package ready: ${rel(zipPath)}   (${v.count} files, ${formatBytes(zipBuf.length)})\n`);
  console.log(`  Name in manifest : ${manifest.title || manifest.packageId}  (id ${manifest.packageId}, version ${manifest.version})`);
  console.log(`  Package folder   : ${rel(a.root)}`);
  for (const n of a.notes) console.log(`                     ${n}`);
  console.log(`  Top of the zip   : ${v.top.slice(0, 10).join("  ")}${v.top.length > 10 ? "  …" : ""}`);
  if (createdManifest) console.log(`  manifest.json    : created for you at ${rel(manifestPath)} — check the title.`);
  list("\n  Repaired in the zip (your own files were not changed):", a.fixes);
  list("\n  Left out (not part of a website):", a.left.slice(0, 12).map((l) => `${l.rel} — ${l.why}`).concat(a.left.length > 12 ? [`…and ${a.left.length - 12} more`] : []));
  const warns = a.result.findings.filter((f) => f.severity === "warn");
  list("\n  Worth a look (did not stop the pack):", [...new Set(warns.map((w) => `${w.file}${w.line ? ":" + w.line : ""} — ${w.message}`))].slice(0, 8));
  if (missing.length) list("\n  These ids existed in an earlier version and are gone now (renamed or dropped?):", missing);
  console.log(`\n  Checked: index.html is at the top · every link points to a file in the zip · ${v.count} of ${LIMITS.maxFiles} files · ${formatBytes(zipBuf.length)} of ${formatBytes(LIMITS.maxZipBytes)}`);
  console.log(`\nNext: upload ${zipName} on EverLoop → Packages, wait for "Ready to publish", then open Preview and click through every page.`);
}

main();
