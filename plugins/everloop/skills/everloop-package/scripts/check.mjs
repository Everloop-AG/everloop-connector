#!/usr/bin/env node
/**
 * check.mjs — run EverLoop's house rules over an app directory and print a report.
 * Uses the SAME everloop-rules.json + rules-engine the EverLoop server uses on upload,
 * so a clean local check means these rules pass on upload too.
 *
 *   node ./scripts/check.mjs <app-dir>
 *
 * Before scanning the app it verifies the FROZEN contract vendored beside this skill:
 * it recomputes sha256 over the four contract files (LC_ALL=C filename order, LF bytes,
 * no separator) and compares it to contract/contractHash.txt. A mismatch means the
 * vendored contract drifted from canonical — same fail-loud mechanism as rulesHash.
 *
 * Exit code 0 = passes (no blocking errors), 1 = blocked, 2 = bad invocation.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { scanPackage, formatReport, fileKind } from "./rules-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RULES_PATH = path.join(__dirname, "..", "everloop-rules.json");
const CONTRACT_DIR = path.join(__dirname, "..", "contract");
// LC_ALL=C filename order; hashed with LF bytes, no trailing separator.
const CONTRACT_FILES = ["connector.d.ts", "http.d.ts", "message_protocol.schema.json", "messages.d.ts"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".everloop", ".claude", "dist-zip"]);
const TEXT_EXT = new Set([".html", ".htm", ".css", ".js", ".mjs", ".jsx", ".ts", ".tsx"]);

function walk(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walk(full, base, out);
    else out.push({ full, rel: path.relative(base, full).split(path.sep).join("/") });
  }
  return out;
}

/** Recompute the vendored contract hash and fail loudly on drift from contractHash.txt. */
function verifyContractHash() {
  const stampPath = path.join(CONTRACT_DIR, "contractHash.txt");
  if (!fs.existsSync(stampPath)) {
    console.error(`✗ contract/contractHash.txt is missing beside the skill — re-vendor the contract.`);
    process.exit(1);
  }
  const bufs = [];
  for (const name of CONTRACT_FILES) {
    const p = path.join(CONTRACT_DIR, name);
    if (!fs.existsSync(p)) {
      console.error(`✗ contract/${name} is missing beside the skill — re-vendor the contract.`);
      process.exit(1);
    }
    // normalize to LF bytes so the hash is platform-independent
    bufs.push(Buffer.from(fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n"), "utf8"));
  }
  const actual = crypto.createHash("sha256").update(Buffer.concat(bufs)).digest("hex");
  const expected = fs.readFileSync(stampPath, "utf8").trim();
  if (actual !== expected) {
    console.error("✗ Contract hash mismatch — the vendored contract has drifted from canonical.");
    console.error(`    expected ${expected}`);
    console.error(`    actual   ${actual}`);
    console.error("    Re-vendor the contract (npm run build) and re-pack. Never edit a vendored copy.");
    process.exit(1);
  }
  console.log(`✓ contract hash ${actual.slice(0, 12)}… matches contractHash.txt`);
}

function main() {
  const appDir = process.argv[2];
  if (!appDir) {
    console.error("Usage: node check.mjs <app-dir>");
    process.exit(2);
  }
  if (!fs.existsSync(appDir)) {
    console.error(`No such directory: ${appDir}`);
    process.exit(2);
  }

  verifyContractHash();

  const rulesDoc = JSON.parse(fs.readFileSync(RULES_PATH, "utf8"));

  const all = walk(appDir);
  const textFiles = all
    .filter((f) => TEXT_EXT.has(path.extname(f.rel).toLowerCase()))
    .map((f) => ({ path: f.rel, text: fs.readFileSync(f.full, "utf8") }));

  const hasIndexHtml = all.some((f) => f.rel === "index.html");
  const hasConnector = all.some((f) => /(^|\/)everloop-connector\.js$/.test(f.rel));

  const result = scanPackage(rulesDoc, textFiles, { hasIndexHtml, hasConnector });

  console.log(`EverLoop check — rules v${rulesDoc.rulesVersion} — ${textFiles.length} file(s) scanned\n`);
  console.log(formatReport(result));
  process.exit(result.passed ? 0 : 1);
}

main();
