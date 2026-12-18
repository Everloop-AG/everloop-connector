#!/usr/bin/env node
/**
 * check.mjs — would this app load inside EverLoop? Changes nothing.
 *
 *   node check.mjs <app-folder> [--root <folder-with-index.html>]
 *   node check.mjs <package.zip>          (checks a finished zip, however it was made)
 *
 * It finds the folder that is the website, follows every link, and applies EverLoop's
 * house rules (everloop-rules.json — the same file the EverLoop server vendors).
 * Things `pack` repairs by itself are listed as "will be repaired", not as problems.
 *
 * Exit code 0 = ready to pack, 1 = something must be fixed, 2 = bad command.
 */
import fs from "node:fs";
import path from "node:path";
import * as engine from "./rules-engine.mjs";
import { analyze, verifyZip, prepareBuffers, findingsFor, formatBytes, RULES_PATH } from "./package-lib.mjs";

function usage() {
  console.error("Usage: node check.mjs <app-folder> [--root <folder>]   or   node check.mjs <package.zip>");
  process.exit(2);
}

function printList(title, items) {
  if (!items.length) return;
  console.log(title);
  for (const i of items) console.log("  • " + i);
  console.log("");
}

function checkZip(zipPath) {
  const v = verifyZip(fs.readFileSync(zipPath));
  console.log(`EverLoop check — ${path.basename(zipPath)} (${formatBytes(fs.statSync(zipPath).size)}, ${v.count} files)\n`);
  if (v.top.length) console.log("Top of the zip: " + v.top.slice(0, 12).join("  ") + (v.top.length > 12 ? "  …" : "") + "\n");
  if (v.problems.length) {
    printList("✗ This zip will NOT load on EverLoop:", v.problems);
    console.log("Fix: make the zip with  node pack.mjs <app-folder>  instead of zipping by hand.");
    process.exit(1);
  }
  const rulesDoc = JSON.parse(fs.readFileSync(RULES_PATH, "utf8"));
  const { out, problems, fixes } = prepareBuffers(v.files);
  const result = findingsFor(out, problems, engine, rulesDoc);
  if (fixes.length) {
    // In a finished zip nothing can be repaired any more: these are real problems.
    printList("✗ These would break inside EverLoop (pack repairs them automatically — this zip was not made by pack):", fixes);
    result.passed = false;
  }
  console.log(result.findings.length ? engine.formatReport(result) : "✓ No issues found. This zip is ready to upload.");
  process.exit(result.passed ? 0 : 1);
}

function main() {
  const args = process.argv.slice(2);
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) usage();
  if (!fs.existsSync(target)) { console.error(`No such file or folder: ${target}`); process.exit(2); }
  if (fs.statSync(target).isFile()) {
    if (!/\.zip$/i.test(target)) usage();
    return checkZip(target);
  }
  const rootIdx = args.indexOf("--root");
  const a = analyze(target, engine, { root: rootIdx > -1 ? args[rootIdx + 1] : undefined });
  if (a.fatal) {
    console.error("✗ " + a.fatal.problem + "\n  Fix: " + a.fatal.fix);
    process.exit(1);
  }
  console.log(`EverLoop check — rules v${a.rulesDoc.rulesVersion} — ${a.out.size} files, ${formatBytes(a.bytes)}\n`);
  const shown = path.relative(process.cwd(), a.root) || ".";
  printList("Package folder:", [shown.startsWith("..") ? path.resolve(a.root) : shown, ...a.notes]);
  printList("Will be repaired automatically when you pack (your own files are not changed):", a.fixes);
  printList("Left out of the package (not part of a website):", a.left.slice(0, 15).map((l) => `${l.rel} — ${l.why}`).concat(a.left.length > 15 ? [`…and ${a.left.length - 15} more`] : []));
  console.log(engine.formatReport(a.result));
  process.exit(a.result.passed ? 0 : 1);
}

main();
