/**
 * package-lib.mjs — everything `check` and `pack` share, so "check passes" and
 * "pack produces a zip that loads" are the same statement. Pure Node, no dependencies.
 *
 * An EverLoop package is a folder of STATIC web files with index.html at the top.
 * EverLoop unzips it as-is and shows index.html inside a locked-down frame
 * (sandbox="allow-scripts", no network). That frame has rules ordinary web pages
 * don't, and every one below was measured in a real browser:
 *
 *   - Files are served under /packages/<id>/<version>/, so a path that starts with "/"
 *     points outside the package and fails. Paths must be relative.
 *   - File names are case-sensitive (Logo.PNG is not logo.png).
 *   - The frame has no origin of its own, so anything the browser loads "with CORS"
 *     is refused: ES modules (<script type="module">), font files, crossorigin=…,
 *     fetch(). Ordinary <script src>, <link rel="stylesheet">, <img> all work.
 *   - Forms cannot be submitted (the submit event never fires), alert/confirm/prompt
 *     do nothing, browser storage and workers throw.
 *
 * So this library: finds the real static folder, leaves out everything that is not a
 * web file, checks every link, repairs what can be repaired safely IN THE ZIP ONLY
 * (the author's files are never edited), and reads the finished zip back to prove it.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import vm from "node:vm";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_DIR = path.join(__dirname, "..");
export const RULES_PATH = path.join(SKILL_DIR, "everloop-rules.json");
export const CONNECTOR_PATH = path.join(SKILL_DIR, "everloop-connector.js");
export const CONTRACT_DIR = path.join(SKILL_DIR, "contract");
export const CONNECTOR_NAME = "everloop-connector.js";
// LC_ALL=C filename order; hashed with LF bytes, no trailing separator.
const CONTRACT_FILES = ["connector.d.ts", "http.d.ts", "message_protocol.schema.json", "messages.d.ts"];

// Same caps the EverLoop backend enforces when it unzips (PKG_MAX_* defaults).
export const LIMITS = { maxZipBytes: 50 * 1024 * 1024, maxFiles: 2000, maxUncompressedBytes: 250 * 1024 * 1024 };

// The file types EverLoop serves with a proper content type. Anything else is left out.
export const WEB_EXT = new Set([
  "html", "htm", "js", "mjs", "css", "json", "txt",
  "png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "ico",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "wav", "ogg", "m4a", "mp4", "webm",
]);
const FONT_MIME = { woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", eot: "application/vnd.ms-fontobject" };
const TEXT_EXT = new Set(["html", "htm", "css", "js", "mjs"]);
const STORED_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "woff", "woff2", "mp3", "ogg", "m4a", "mp4", "webm"]);
const ID_RE = /^[a-z0-9-]{3,64}$/;

const ext = (p) => (p.includes(".") ? p.split(".").pop().toLowerCase() : "");
const posix = (p) => p.split(path.sep).join("/");
const exists = (p) => fs.existsSync(p);
const isDir = (p) => exists(p) && fs.statSync(p).isDirectory();
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };

// ──────────────────────────────────────────────────────────────────────────────
// 1. Find the folder that is the package (the one whose index.html students open)
// ──────────────────────────────────────────────────────────────────────────────
const BUILD_OUT = ["dist", "build", "out", "www", "_site", ".output/public"];
const STATIC_DIRS = ["public", "static", "site", "web", "client", "app", "src"];
const BUNDLER_CONFIG = /^(?:vite|webpack|rollup|next|nuxt|svelte|astro|remix|gatsby|parcel|esbuild|rspack)[.-]config\.[cm]?[jt]s$|^angular\.json$|^\.parcelrc$/;
const BUILD_TOOL_DEP = /^(?:vite|webpack|parcel|rollup|esbuild|snowpack|react-scripts|next|nuxt|astro|gatsby|@angular\/cli|@vue\/cli-service|@sveltejs\/kit|@rspack\/cli|@remix-run\/dev)$/;
const UNBUILT_ENTRY = /<script\b[^>]*\bsrc\s*=\s*["'][^"']+\.(?:tsx?|jsx|vue|svelte)(?:[?#][^"']*)?["']|%PUBLIC_URL%|<%[=-]/i;

const hasIndex = (dir) => exists(path.join(dir, "index.html"));
const indexLooksUnbuilt = (dir) => UNBUILT_ENTRY.test(fs.readFileSync(path.join(dir, "index.html"), "utf8"));

function newestSourceMtime(dir, skip) {
  let newest = 0;
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      if (name === "node_modules" || name === ".git" || name === ".everloop" || name === "manifest.json" || /\.zip$/i.test(name)) continue;
      const full = path.join(d, name);
      if (skip.some((s) => full === s)) continue;
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  };
  walk(dir);
  return newest;
}

/**
 * `built` = the folder is a build tool's output (edit the source, not this folder).
 * `needsBuild` = a build tool project whose output is missing or out of date.
 * @returns {{ok:true, root:string, notes:string[], built?:boolean} | {ok:false, problem:string, fix:string, needsBuild?:boolean}}
 */
export function resolvePackageRoot(appDir, forcedRoot) {
  const notes = [];
  if (forcedRoot) {
    const root = path.resolve(appDir, forcedRoot);
    if (!isDir(root) || !hasIndex(root))
      return { ok: false, problem: `--root ${forcedRoot} has no index.html.`, fix: "Point --root at the folder that contains index.html." };
    return { ok: true, root, notes };
  }

  const pkg = readJson(path.join(appDir, "package.json"));
  const entries = fs.readdirSync(appDir);
  const bundler = entries.find((n) => BUNDLER_CONFIG.test(n)) || null;
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const framework = Object.keys(deps).find((d) => BUILD_TOOL_DEP.test(d)) || null;
  const rootHasIndex = hasIndex(appDir);
  const rootUnbuilt = rootHasIndex && indexLooksUnbuilt(appDir);
  // A bundler/framework or an index.html that points at source files means: must be built.
  const mustBuild = !!bundler || !!framework || rootUnbuilt;

  // Angular puts its build in dist/<project>[/browser]
  const buildOuts = BUILD_OUT.map((d) => path.join(appDir, d)).filter((d) => isDir(d));
  const distDir = path.join(appDir, "dist");
  if (isDir(distDir) && !hasIndex(distDir))
    for (const name of fs.readdirSync(distDir)) {
      for (const sub of [path.join(distDir, name, "browser"), path.join(distDir, name)])
        if (isDir(sub) && hasIndex(sub)) buildOuts.unshift(sub);
    }
  const built = buildOuts.find(hasIndex) || null;

  if (mustBuild || (built && pkg?.scripts?.build)) {
    if (!built)
      return {
        ok: false,
        needsBuild: true,
        problem: `This is a project that has to be built first (found ${bundler || framework || "an index.html that loads source files"}). An EverLoop package is the BUILT website, not the source code.`,
        fix: "Run the project's build (usually: npm install, then npm run build), then run this again.",
      };
    const builtAt = fs.statSync(path.join(built, "index.html")).mtimeMs;
    const newest = newestSourceMtime(appDir, buildOuts);
    if (newest > builtAt + 2000)
      return {
        ok: false,
        needsBuild: true,
        problem: `The built files in ${posix(path.relative(appDir, built))}/ are older than the source — the build is out of date.`,
        fix: "Run the build again (usually: npm run build), then run this again.",
      };
    notes.push(`Using the built website in ${posix(path.relative(appDir, built))}/ (this project's source code is not part of the package).`);
    return { ok: true, built: true, root: built, notes };
  }

  if (rootHasIndex) return { ok: true, root: appDir, notes };

  const candidates = [];
  for (const name of [...STATIC_DIRS, ...entries.filter((n) => !STATIC_DIRS.includes(n))]) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const d = path.join(appDir, name);
    if (isDir(d) && hasIndex(d) && !indexLooksUnbuilt(d) && !candidates.includes(d)) candidates.push(d);
  }
  if (candidates.length === 1) {
    notes.push(`Using ${posix(path.relative(appDir, candidates[0]))}/ — that is where index.html is. Nothing outside it goes into the package.`);
    return { ok: true, root: candidates[0], notes };
  }
  if (candidates.length > 1)
    return {
      ok: false,
      problem: `More than one folder here has an index.html: ${candidates.map((c) => posix(path.relative(appDir, c)) + "/").join(", ")}.`,
      fix: "Say which one is the app: add  --root <folder>  to the command.",
    };
  return {
    ok: false,
    problem: "No index.html found. An EverLoop package must have index.html as its first page.",
    fix: "Point this at the folder that contains your app's index.html (or build the project first).",
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// 2. Collect the web files; leave everything else out (and say what and why)
// ──────────────────────────────────────────────────────────────────────────────
const PROJECT_FILE = /^(?:package(?:-lock)?\.json|tsconfig.*\.json|jsconfig\.json|composer\.json|.*\.config\.[cm]?js|.*\.(?:test|spec)\.[cm]?js)$/i;
// Server code = starts a server or pulls in a server framework, AND no page loads it.
const NODE_SERVER = /\brequire\(\s*["'](?:node:)?(?:express|koa|fastify|@hapi\/hapi|http|https|net)["']\s*\)|\bfrom\s*["'](?:node:)?(?:express|koa|fastify|@hapi\/hapi|http|https|net)["']|\bcreateServer\s*\(|\b(?:app|server)\.listen\s*\(/;
const SCRIPT_SRC = /<script\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)/gi;

/**
 * @returns {{files: Map<string,{abs:string,size:number}>, left: Array<{rel:string,why:string}>}}
 */
export function collectFiles(root) {
  const files = new Map();
  const left = [];
  // Scripts that some page loads are browser code, whatever they contain.
  const loadedByPage = new Set();
  const findPages = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) findPages(full);
      else if (/\.html?$/i.test(name) && st.size < 5 * 1024 * 1024) {
        const htmlDir = posix(path.relative(root, dir));
        let m;
        SCRIPT_SRC.lastIndex = 0;
        const html = fs.readFileSync(full, "utf8");
        while ((m = SCRIPT_SRC.exec(html))) {
          const src = m[1].split(/[?#]/)[0];
          if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) continue;
          loadedByPage.add(path.posix.normalize(src.startsWith("/") ? src.slice(1) : path.posix.join(htmlDir, src)).toLowerCase());
        }
      }
    }
  };
  findPages(root);
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = posix(path.relative(root, full));
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        if (name === "node_modules") left.push({ rel: rel + "/", why: "installed libraries (not part of a built website)" });
        else if (name.startsWith(".") || name === "__MACOSX") { /* hidden: skip quietly */ }
        else walk(full);
        continue;
      }
      if (name.startsWith(".") || name === "Thumbs.db") continue; // hidden / OS junk
      const e = ext(name);
      if (e === "zip") continue; // earlier packs
      if (e === "map") { left.push({ rel, why: "source map (not needed to run)" }); continue; }
      if (!WEB_EXT.has(e)) { left.push({ rel, why: e ? `.${e} is not a web file EverLoop serves` : "no file extension" }); continue; }
      if (rel === "manifest.json") continue; // EverLoop's manifest is written into the zip by pack
      if (PROJECT_FILE.test(name)) { left.push({ rel, why: "project/tooling file" }); continue; }
      if ((e === "js" || e === "mjs") && !loadedByPage.has(rel.toLowerCase()) && st.size < 2 * 1024 * 1024 && NODE_SERVER.test(fs.readFileSync(full, "utf8"))) {
        left.push({ rel, why: "server-side code (a package cannot run a server)" });
        continue;
      }
      files.set(rel, { abs: full, size: st.size });
    }
  };
  walk(root);
  return { files, left };
}

// ──────────────────────────────────────────────────────────────────────────────
// 3. Tiny HTML / CSS readers (enough to find tags, attributes and url(...)s)
// ──────────────────────────────────────────────────────────────────────────────
const RAW_TEXT = new Set(["script", "style", "textarea", "title"]);

/** Start tags with attribute positions; raw-text elements carry their content range. */
export function scanHtml(html) {
  const tags = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) { const e = html.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") { const e = html.indexOf(">", lt); i = e < 0 ? n : e + 1; continue; }
    const m = /^<(\/?)([A-Za-z][^\s/>]*)/.exec(html.slice(lt, lt + 64));
    if (!m) { i = lt + 1; continue; }
    const name = m[2].toLowerCase();
    const closing = !!m[1];
    let j = lt + m[0].length;
    const attrs = [];
    while (j < n) {
      while (j < n && /[\s/]/.test(html[j])) j++;
      if (j >= n || html[j] === ">") break;
      const aStart = j;
      while (j < n && !/[\s=>/]/.test(html[j])) j++;
      const aName = html.slice(aStart, j).toLowerCase();
      let k = j;
      while (k < n && /\s/.test(html[k])) k++;
      let value = null, vStart = -1, vEnd = -1;
      if (html[k] === "=") {
        k++;
        while (k < n && /\s/.test(html[k])) k++;
        if (html[k] === '"' || html[k] === "'") {
          const q = html[k];
          vStart = k + 1;
          vEnd = html.indexOf(q, vStart);
          if (vEnd < 0) vEnd = n;
          j = Math.min(n, vEnd + 1);
        } else {
          vStart = k;
          while (k < n && !/[\s>]/.test(html[k])) k++;
          vEnd = k;
          j = k;
        }
        value = html.slice(vStart, vEnd);
      }
      if (aName) attrs.push({ name: aName, value, start: aStart, end: j, vStart, vEnd });
      else j++;
    }
    const end = j < n ? j + 1 : n;
    const tag = { name, closing, attrs, start: lt, end };
    if (!closing && RAW_TEXT.has(name)) {
      const re = new RegExp("</" + name + "\\s*>", "ig");
      re.lastIndex = end;
      const cm = re.exec(html);
      tag.contentStart = end;
      tag.contentEnd = cm ? cm.index : n;
      tags.push(tag);
      i = cm ? cm.index + cm[0].length : n;
      continue;
    }
    tags.push(tag);
    i = end;
  }
  return tags;
}

const attr = (tag, name) => tag.attrs.find((a) => a.name === name) || null;
const attrVal = (tag, name) => { const a = attr(tag, name); return a && a.value != null ? a.value : null; };

function applyEdits(text, edits) {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** What kind of address is this? */
export function classifyUrl(raw) {
  const u = (raw || "").trim();
  if (!u) return { kind: "skip" };
  if (u.startsWith("#")) return { kind: "skip" };
  if (/^(?:data|blob|about|mailto|tel|sms):/i.test(u)) return { kind: "skip" };
  if (/^javascript:/i.test(u)) return { kind: "skip" };
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(u) || /^[a-z][a-z0-9+.-]*:/i.test(u)) return { kind: "external" };
  const cut = u.search(/[?#]/);
  const p = cut < 0 ? u : u.slice(0, cut);
  const tail = cut < 0 ? "" : u.slice(cut);
  return { kind: u.startsWith("/") ? "root" : "relative", path: p, tail };
}

const decode = (p) => { try { return decodeURIComponent(p); } catch { return p; } };
const relFrom = (fromDir, target) => {
  const r = path.posix.relative(fromDir || ".", target);
  return r.startsWith(".") ? r : "./" + r;
};

// ──────────────────────────────────────────────────────────────────────────────
// 4. Prepare: check every link, repair what is safe, convert what the frame can't load
// ──────────────────────────────────────────────────────────────────────────────
/**
 * @param {Map<string,{abs:string,size:number}>} files  from collectFiles
 * @param {{left?:Array<{rel:string,why:string}>}} ctx
 * @returns {{out: Map<string,Buffer>, problems: Problem[], fixes: string[]}}
 *   out = the exact bytes that go into the zip, keyed by path inside the zip.
 */
export function preparePackage(files, ctx = {}) {
  const buffers = new Map();
  for (const [rel, f] of files) buffers.set(rel, fs.readFileSync(f.abs));
  return prepareBuffers(buffers, ctx);
}

/** Same as preparePackage, for files already in memory (for example read back from a zip). */
export function prepareBuffers(buffers, ctx = {}) {
  const out = new Map(buffers);
  const text = new Map(); // rel -> string, for files we may rewrite
  for (const [rel, buf] of out) if (TEXT_EXT.has(ext(rel))) text.set(rel, buf.toString("utf8"));
  const original = new Map(text); // only files we actually changed are re-written
  const lower = new Map([...out.keys()].map((k) => [k.toLowerCase(), k]));
  const leftOut = new Map((ctx.left || []).map((l) => [l.rel, l.why]));
  const problems = [];
  const fixes = new Map(); // kind -> one plain sentence
  const fix = (kind, sentence) => { if (!fixes.has(kind)) fixes.set(kind, sentence); };
  const converted = new Set(); // module files already rewritten as classic scripts

  const problem = (id, file, index, message, fix) => {
    const src = text.get(file);
    const line = src != null && index >= 0 ? lineOf(src, index) : 0;
    const excerpt = src != null && index >= 0 ? (src.split("\n")[line - 1] || "").trim().slice(0, 160) : "";
    problems.push({ ruleId: id, severity: "error", file, line, column: 0, excerpt, message, fix });
  };

  /**
   * Resolve one local address from `fromFile`. Returns the (possibly repaired) text to
   * write back, or null when it is fine as written / not ours to judge.
   */
  const resolveRef = (fromFile, raw, index, what, opts = {}) => {
    const c = classifyUrl(raw);
    if (c.kind === "skip" || c.kind === "external") return null; // external addresses are a house rule (rules-engine)
    const fromDir = path.posix.dirname(fromFile) === "." ? "" : path.posix.dirname(fromFile);
    const wanted = decode(c.path);
    let target = c.kind === "root" ? path.posix.normalize(wanted.replace(/^\/+/, "")) : path.posix.normalize(path.posix.join(fromDir, wanted));
    if (target === "." || target === "") target = "";
    if (target.startsWith("..")) {
      problem("link-outside-package", fromFile, index, `${what} points outside the package: ${raw}`, "Keep every file inside the app folder and link to it with a relative path.");
      return null;
    }
    let found = out.has(target) ? target : null;
    let repaired = c.kind === "root";
    if (!found && (wanted.endsWith("/") || target === "" || [...out.keys()].some((k) => k.startsWith(target + "/")))) {
      const idx = (target ? target.replace(/\/$/, "") + "/" : "") + "index.html";
      if (out.has(idx)) { found = idx; repaired = true; fix("folder", `Links to a folder now name the page inside it (for example ${idx}) — EverLoop does not open "index.html" for a folder automatically.`); }
    }
    if (!found && lower.has(target.toLowerCase())) {
      found = lower.get(target.toLowerCase());
      repaired = true;
      fix("case", `Fixed capital letters in links (for example "${raw}" → the file is named ${found}). Names must match exactly on EverLoop.`);
    }
    if (!found) {
      if (opts.optional) return null;
      const why = leftOut.get(target);
      problem(
        "broken-link",
        fromFile,
        index,
        why
          ? `${what} needs ${raw}, but that file cannot be part of a package: ${why}.`
          : `${what} needs ${raw}, but there is no such file in the package${c.kind === "root" ? " (looked for " + target + ")" : ""}.`,
        why
          ? "Use a web file instead (built JavaScript, an image, a stylesheet). If this is source code, build the project first."
          : "Add the missing file to the app folder, or correct the path. If the project has a build step, run the build first.",
      );
      return null;
    }
    if (c.kind === "root") fix("slash", `Paths that started with "/" were made relative (for example "${raw}" → "${relFrom(fromDir, found)}"). On EverLoop a leading "/" points outside the package.`);
    return repaired ? { text: relFrom(fromDir, found) + c.tail, target: found } : { text: null, target: found };
  };

  // ---- CSS (files, <style> blocks, style="" attributes) --------------------
  const URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  const IMPORT_RE = /@import\s+(?:url\(\s*)?["']([^"']+)["']/gi;
  const rewriteCss = (css, fromFile, baseIndex, label) => {
    const edits = [];
    let m;
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(css))) {
      const raw = m[1] ?? m[2] ?? m[3] ?? "";
      const r = resolveRef(fromFile, raw, baseIndex + m.index, label);
      if (!r) continue;
      const fontMime = FONT_MIME[ext(r.target)];
      if (fontMime) {
        // Font files are fetched "with CORS", which the frame refuses. Embedding them works.
        edits.push({ start: m.index, end: m.index + m[0].length, text: `url("data:${fontMime};base64,${out.get(r.target).toString("base64")}")` });
        fix("font", `Font files were embedded into the stylesheet (for example ${r.target}) — fonts cannot be downloaded inside the EverLoop frame.`);
      } else if (r.text != null) edits.push({ start: m.index, end: m.index + m[0].length, text: `url("${r.text}")` });
    }
    IMPORT_RE.lastIndex = 0;
    while ((m = IMPORT_RE.exec(css))) {
      const r = resolveRef(fromFile, m[1], baseIndex + m.index, label);
      if (r && r.text != null) {
        const at = m.index + m[0].lastIndexOf(m[1]);
        edits.push({ start: at, end: at + m[1].length, text: r.text });
      }
    }
    return edits.length ? applyEdits(css, edits) : css;
  };
  for (const rel of [...text.keys()].filter((k) => ext(k) === "css")) text.set(rel, rewriteCss(text.get(rel), rel, 0, "A stylesheet"));

  // ---- JavaScript: module → ordinary script ---------------------------------
  const toClassic = (code) => {
    if (/\bimport\s*\(/.test(code)) return { ok: false, why: "it loads more code on demand (import(...))" };
    const body = code.replace(/\bimport\.meta\.url\b/g, "__everloopScriptUrl");
    if (/\bimport\.meta\b/.test(body)) return { ok: false, why: "it uses import.meta" };
    const wrapped =
      '(function(){"use strict";var __everloopScriptUrl=(document.currentScript&&document.currentScript.src)||location.href;\n' +
      body +
      "\n})();\n";
    try { new vm.Script(wrapped); } catch (e) {
      return { ok: false, why: /import|export/i.test(String(e.message)) ? "it is split over several files that import each other" : `it does not parse as an ordinary script (${e.message})` };
    }
    return { ok: true, code: wrapped };
  };
  const MODULE_FIX =
    "Build the app as ONE JavaScript file. Vite: in vite.config set  base: './',  build: { modulePreload: false, rollupOptions: { output: { inlineDynamicImports: true } } }  — then build and pack again. Hand-written modules: join them into one file loaded with a normal <script src>.";

  // ---- HTML -----------------------------------------------------------------
  const URL_ATTRS = ["src", "href", "poster", "xlink:href"];
  let inlineSeq = 0;
  for (const rel of [...text.keys()].filter((k) => ext(k) === "html" || ext(k) === "htm")) {
    const html = text.get(rel);
    const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
    const edits = [];
    for (const tag of scanHtml(html)) {
      if (tag.closing) continue;
      const relAttr = (attrVal(tag, "rel") || "").toLowerCase();
      const type = (attrVal(tag, "type") || "").toLowerCase();
      const isModule = tag.name === "script" && type === "module";

      if (tag.name === "base" && attr(tag, "href")) {
        problem("no-base-tag", rel, tag.start, "<base href> changes where every link points and is blocked inside EverLoop.", "Remove the <base> tag and use relative paths.");
        continue;
      }
      // Preloads for things the frame fetches differently: drop the hint, keep the page.
      if (tag.name === "link" && (relAttr === "modulepreload" || (relAttr === "preload" && ["font", "fetch"].includes((attrVal(tag, "as") || "").toLowerCase())))) {
        edits.push({ start: tag.start, end: tag.end, text: "" });
        continue;
      }
      const skipLink = tag.name === "link" && /\b(?:canonical|alternate|dns-prefetch|preconnect)\b/.test(relAttr);

      for (const name of URL_ATTRS) {
        const a = attr(tag, name);
        if (!a || a.value == null || skipLink) continue;
        const optional = tag.name === "link" && /\b(?:icon|apple-touch-icon|manifest)\b/.test(relAttr);
        const r = resolveRef(rel, a.value, tag.start, `<${tag.name} ${name}>`, { optional });
        if (r && r.text != null) edits.push({ start: a.vStart, end: a.vEnd, text: r.text });
      }
      const srcset = attr(tag, "srcset");
      if (srcset && srcset.value) {
        const parts = srcset.value.split(",").map((part) => {
          const bits = part.trim().split(/\s+/);
          const r = bits[0] ? resolveRef(rel, bits[0], tag.start, `<${tag.name} srcset>`) : null;
          if (r && r.text != null) bits[0] = r.text;
          return bits.join(" ");
        });
        if (parts.join(", ") !== srcset.value) edits.push({ start: srcset.vStart, end: srcset.vEnd, text: parts.join(", ") });
      }
      const style = attr(tag, "style");
      if (style && style.value && /url\(/i.test(style.value)) {
        const css = rewriteCss(style.value, rel, tag.start, "An inline style");
        if (css !== style.value) edits.push({ start: style.vStart, end: style.vEnd, text: css });
      }
      if (tag.name === "style" && tag.contentEnd > tag.contentStart) {
        const css = html.slice(tag.contentStart, tag.contentEnd);
        const fixed = rewriteCss(css, rel, tag.contentStart, "A <style> block");
        if (fixed !== css) edits.push({ start: tag.contentStart, end: tag.contentEnd, text: fixed });
      }

      // crossorigin / integrity force a CORS fetch (refused) or would no longer match.
      for (const name of ["crossorigin", "integrity"]) {
        const a = attr(tag, name);
        if (a && ["script", "link", "img", "audio", "video", "source"].includes(tag.name)) {
          let s = a.start;
          while (s > tag.start && /\s/.test(html[s - 1])) s--;
          edits.push({ start: s, end: a.end, text: "" });
          fix(name, `Removed ${name}= from tags (it makes the browser refuse the file inside the EverLoop frame).`);
        }
      }

      if (isModule) {
        const srcA = attr(tag, "src");
        const typeA = attr(tag, "type");
        const keepAsync = !!attr(tag, "async");
        let file = null;
        if (srcA && srcA.value) {
          const c = classifyUrl(srcA.value);
          if (c.kind === "root" || c.kind === "relative") {
            const wanted = decode(c.path);
            const t = c.kind === "root" ? path.posix.normalize(wanted.replace(/^\/+/, "")) : path.posix.normalize(path.posix.join(dir, wanted));
            file = out.has(t) ? t : lower.get(t.toLowerCase()) || null;
          }
          if (!file) continue; // already reported as a broken link
          if (!converted.has(file)) {
            const res = toClassic(text.get(file) ?? out.get(file).toString("utf8"));
            if (!res.ok) {
              problem("module-script", rel, tag.start, `${file} is an ES module and cannot be made into an ordinary script automatically: ${res.why}. The EverLoop frame cannot load ES modules.`, MODULE_FIX);
              continue;
            }
            text.set(file, res.code);
            converted.add(file);
          }
          edits.push({ start: typeA.start, end: typeA.end, text: keepAsync ? "" : "defer" });
        } else if (tag.contentEnd > tag.contentStart) {
          const res = toClassic(html.slice(tag.contentStart, tag.contentEnd));
          if (!res.ok) {
            problem("module-script", rel, tag.start, `An inline <script type="module"> cannot be made into an ordinary script automatically: ${res.why}. The EverLoop frame cannot load ES modules.`, MODULE_FIX);
            continue;
          }
          // Module scripts run after the page is read; an inline ordinary script would
          // run too early, so it becomes a deferred file next to the page.
          let name;
          do { name = (dir ? dir + "/" : "") + `everloop-inline-${++inlineSeq}.js`; } while (out.has(name));
          out.set(name, Buffer.from(res.code, "utf8"));
          text.set(name, res.code);
          lower.set(name.toLowerCase(), name);
          edits.push({ start: tag.contentStart, end: tag.contentEnd, text: "" });
          edits.push({ start: typeA.start, end: typeA.end, text: `defer src="./${path.posix.basename(name)}"` });
        }
        fix("module", 'ES modules (<script type="module">) were turned into ordinary scripts — the EverLoop frame cannot load modules.');
      }
    }
    if (edits.length) text.set(rel, applyEdits(html, edits));
  }

  // ---- JavaScript: paths that start with "/" cannot be repaired safely -------
  const JS_ABS = /(["'`])(\/(?!\/)[^"'`\s?#]+\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|m?js|json|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|otf|html?))(?:[?#][^"'`]*)?\1/gi;
  for (const rel of [...text.keys()].filter((k) => ext(k) === "js" || ext(k) === "mjs")) {
    const js = text.get(rel);
    let m;
    JS_ABS.lastIndex = 0;
    const seen = new Set();
    while ((m = JS_ABS.exec(js))) {
      const target = decode(m[2]).replace(/^\/+/, "");
      if (!(out.has(target) || lower.has(target.toLowerCase())) || seen.has(m[2])) continue;
      seen.add(m[2]);
      problem(
        "absolute-path-in-script",
        rel,
        m.index,
        `JavaScript uses the path "${m[2]}". On EverLoop a path that starts with "/" points outside the package, so this file will not load.`,
        `Remove the leading "/" so it is relative to the page (for example "${target}"). If this file was built by a tool, set a relative base and rebuild (Vite: base: './'; Create React App: "homepage": "." in package.json).`,
      );
    }
  }

  for (const [rel, s] of text) if (s !== original.get(rel)) out.set(rel, Buffer.from(s, "utf8"));
  return { out, problems, fixes: [...fixes.values()] };
}

/** Text files (after repair) in the shape the rules engine wants. */
export const textFilesOf = (out) =>
  [...out.entries()].filter(([rel]) => TEXT_EXT.has(ext(rel))).map(([rel, buf]) => ({ path: rel, text: buf.toString("utf8") }));

/** Does a page load the connector with an ordinary <script src>? */
export function pagesMissingConnector(out) {
  const missing = [];
  for (const [rel, buf] of out) {
    if (ext(rel) !== "html" && ext(rel) !== "htm") continue;
    const html = buf.toString("utf8");
    const tags = scanHtml(html);
    const loads = tags.some((t) => t.name === "script" && !t.closing && /(^|\/)everloop-connector\.js(?:[?#].*)?$/.test(attrVal(t, "src") || ""));
    if (loads) continue;
    const usesInline = tags.some((t) => t.name === "script" && t.contentEnd > t.contentStart && /\bEverLoop\s*\./.test(html.slice(t.contentStart, t.contentEnd)));
    if (rel === "index.html" || usesInline) missing.push(rel);
  }
  return missing;
}

// ──────────────────────────────────────────────────────────────────────────────
// 5. Contract hash (unchanged mechanism)
// ──────────────────────────────────────────────────────────────────────────────
export function verifiedContractHash() {
  const stampPath = path.join(CONTRACT_DIR, "contractHash.txt");
  if (!exists(stampPath)) return { ok: false, message: "contract/contractHash.txt is missing beside the skill — update the EverLoop plugin." };
  const bufs = [];
  for (const name of CONTRACT_FILES) {
    const p = path.join(CONTRACT_DIR, name);
    if (!exists(p)) return { ok: false, message: `contract/${name} is missing beside the skill — update the EverLoop plugin.` };
    bufs.push(Buffer.from(fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n"), "utf8"));
  }
  const actual = crypto.createHash("sha256").update(Buffer.concat(bufs)).digest("hex");
  const expected = fs.readFileSync(stampPath, "utf8").trim();
  if (actual !== expected) return { ok: false, message: `Contract hash mismatch (expected ${expected}, got ${actual}) — update the EverLoop plugin; never edit its contract/ files.` };
  return { ok: true, hash: actual };
}

// ──────────────────────────────────────────────────────────────────────────────
// 6. Manifest
// ──────────────────────────────────────────────────────────────────────────────
export const slugify = (s) => (s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);

/** @returns {string[]} problems (empty = valid) */
export function validateManifest(manifest, out) {
  const bad = [];
  if (!manifest || typeof manifest !== "object") return ["manifest.json is not a JSON object."];
  if (!manifest.packageId || !ID_RE.test(manifest.packageId)) bad.push('manifest "packageId" must be 3–64 characters of a–z, 0–9 and "-".');
  if (manifest.entry && manifest.entry !== "index.html") bad.push('manifest "entry" must be "index.html".');
  const ids = new Map();
  const checkId = (item, kind) => {
    if (!ID_RE.test(item?.id || "")) bad.push(`${kind} id "${item?.id}" must be 3–64 characters of a–z, 0–9 and "-".`);
    else if (ids.has(item.id)) bad.push(`Duplicate id "${item.id}" — ids must be unique within the package.`);
    else ids.set(item.id, kind);
  };
  for (const a of manifest.activities || []) {
    checkId(a, "activity");
    if (a.type && !["activity", "quiz"].includes(a.type)) bad.push(`activity "${a.id}" type must be "activity" or "quiz".`);
  }
  for (const ac of manifest.achievements || []) {
    checkId(ac, "achievement");
    if (ac.kind && !["badge", "tiered", "counter"].includes(ac.kind)) bad.push(`achievement "${ac.id}" kind must be badge, tiered or counter.`);
    if (ac.checkedBy && !["app", "everloop"].includes(ac.checkedBy)) bad.push(`achievement "${ac.id}" checkedBy must be "app" or "everloop".`);
    if (ac.icon && out && !out.has(path.posix.normalize(ac.icon))) bad.push(`achievement "${ac.id}" icon "${ac.icon}" is not in the package.`);
  }
  return bad;
}
export const manifestIds = (manifest) => {
  const ids = new Map();
  for (const a of manifest.activities || []) ids.set(a.id, "activity");
  for (const a of manifest.achievements || []) ids.set(a.id, "achievement");
  return ids;
};

// ──────────────────────────────────────────────────────────────────────────────
// 7. Zip: write (deterministic) and read back
// ──────────────────────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const DOS_TIME = 0;
const DOS_DATE = 0x21; // 1980-01-01: same input → same zip, byte for byte

/** @param {Array<{name:string,data:Buffer}>} entries  names use "/" and are relative */
export function writeZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    let method = 0;
    let body = e.data;
    if (!STORED_EXT.has(ext(e.name)) && e.data.length > 64) {
      const deflated = zlib.deflateRawSync(e.data, { level: 9 });
      if (deflated.length < e.data.length) { method = 8; body = deflated; }
    }
    const flags = 0x0800; // UTF-8 names
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(0, 30); // extra + comment lengths
    ch.writeUInt32LE(0, 34); // disk + internal attrs
    ch.writeUInt32LE(0, 38); // external attrs (plain file — never a symlink)
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + body.length;
  }
  const localPart = Buffer.concat(locals);
  const centralPart = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, eocd]);
}

/** Read any ordinary zip (store/deflate). @returns {Array<{name:string,size:number,isDir:boolean,isSymlink:boolean,read:()=>Buffer}>} */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This is not a zip file (no end-of-archive record).");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error("This zip is in the 'zip64' format (too big for an EverLoop package).");
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("The zip's file list is damaged.");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString("utf8");
    p += 46 + nlen + xlen + clen;
    entries.push({
      name,
      size: usize,
      isDir: name.endsWith("/"),
      isSymlink: ((external >>> 16) & 0xf000) === 0xa000,
      encrypted: !!(flags & 1),
      read() {
        const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
        const raw = buf.slice(start, start + csize);
        const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
        if (!data) throw new Error(`${name} uses a compression method EverLoop cannot read.`);
        if (crc32(data) !== crc) throw new Error(`${name} is corrupted inside the zip.`);
        return data;
      },
    });
  }
  return entries;
}

const JUNK = (name) => /(^|\/)\.DS_Store$/.test(name) || /(^|\/)Thumbs\.db$/.test(name) || /(^|\/)__MACOSX\//.test(name);

/**
 * Read a finished zip the way EverLoop will and say whether it can load.
 * @returns {{problems:string[], files:Map<string,Buffer>, top:string[], count:number, bytes:number}}
 */
export function verifyZip(buf) {
  const problems = [];
  const files = new Map();
  let entries;
  try { entries = readZip(buf); } catch (e) { return { problems: [e.message], files, top: [], count: 0, bytes: 0 }; }
  if (buf.length > LIMITS.maxZipBytes) problems.push(`The zip is ${(buf.length / 1048576).toFixed(1)} MB; EverLoop accepts at most ${LIMITS.maxZipBytes / 1048576} MB.`);
  let bytes = 0;
  for (const e of entries) {
    if (e.isDir || JUNK(e.name)) continue;
    if (e.name.includes("\\")) { problems.push(`"${e.name}" uses "\\" in its path (the zip was made in a way EverLoop rejects).`); continue; }
    if (e.name.startsWith("/") || /^[A-Za-z]:/.test(e.name) || e.name.split("/").includes("..")) { problems.push(`"${e.name}" is an unsafe path.`); continue; }
    if (e.isSymlink) { problems.push(`"${e.name}" is a shortcut/symlink, which EverLoop rejects.`); continue; }
    if (e.encrypted) { problems.push(`"${e.name}" is password-protected.`); continue; }
    bytes += e.size;
    try { files.set(e.name, e.read()); } catch (err) { problems.push(err.message); }
  }
  const count = files.size;
  if (count > LIMITS.maxFiles) problems.push(`The zip has ${count} files; EverLoop accepts at most ${LIMITS.maxFiles}.`);
  if (bytes > LIMITS.maxUncompressedBytes) problems.push(`Unzipped, the package is ${(bytes / 1048576).toFixed(0)} MB; EverLoop accepts at most ${LIMITS.maxUncompressedBytes / 1048576} MB.`);
  const top = [...new Set([...files.keys()].map((n) => (n.includes("/") ? n.split("/")[0] + "/" : n)))].sort((a, b) => (a === "index.html" ? -1 : b === "index.html" ? 1 : a.localeCompare(b)));
  if (!files.has("index.html")) {
    const nested = [...files.keys()].filter((n) => /(^|\/)index\.html$/.test(n)).sort((a, b) => a.length - b.length)[0];
    problems.push(
      nested
        ? `index.html is not at the top of the zip — it is inside "${path.posix.dirname(nested)}/". EverLoop opens the index.html at the top level only. Zip the CONTENTS of that folder, not the folder itself.`
        : "There is no index.html in the zip. EverLoop opens index.html at the top level as the first page.",
    );
  }
  for (const bad of ["package.json", "node_modules/", ".env"]) {
    if ([...files.keys()].some((n) => n === bad || n.startsWith(bad))) problems.push(`The zip contains ${bad} — this looks like a project's source code, not a built website.`);
  }
  return { problems, files, top, count, bytes };
}

// ──────────────────────────────────────────────────────────────────────────────
// 8. The one pipeline `check` and `pack` both run
// ──────────────────────────────────────────────────────────────────────────────
const isConnector = (rel) => /(^|\/)everloop-connector\.js$/.test(rel);
const connectorVersionOf = (src) => (/LIB_VERSION\s*=\s*"([^"]+)"/.exec(src) || [])[1] || (/\bv(\d+\.\d+\.\d+)\b/.exec(src.slice(0, 400)) || [])[1] || "unknown";

/**
 * Rule + structure findings for a set of prepared files (shared by folder and zip checks).
 * @param {{scanPackage:Function}} engine  rules-engine.mjs
 */
export function findingsFor(out, structural, engine, rulesDoc) {
  const texts = textFilesOf(out).filter((f) => !isConnector(f.path));
  const hasConnector = [...out.keys()].some(isConnector);
  const scan = engine.scanPackage(rulesDoc, texts, { hasIndexHtml: out.has("index.html"), hasConnector });
  const findings = [...structural, ...scan.findings];
  if (hasConnector)
    for (const page of pagesMissingConnector(out))
      findings.push({
        ruleId: "connector-not-loaded",
        severity: "error",
        file: page,
        line: 0,
        column: 0,
        excerpt: "",
        message: `${page} does not load the EverLoop connector, so it cannot talk to EverLoop.`,
        fix: `Add  <script src="${relFrom(path.posix.dirname(page) === "." ? "" : path.posix.dirname(page), [...out.keys()].find(isConnector))}"></script>  to ${page}, before the app's own scripts.`,
      });
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  return { findings, errors, warnings, passed: errors === 0 };
}

/**
 * @returns {{fatal?:{problem:string,fix:string}, root?:string, notes:string[], left:Array, out?:Map<string,Buffer>,
 *            fixes:string[], result?:{findings:Array,errors:number,warnings:number,passed:boolean}, connectorVersion?:string, contractHash?:string, rulesDoc?:object}}
 */
export function analyze(appDir, engine, opts = {}) {
  const contract = verifiedContractHash();
  if (!contract.ok) return { fatal: { problem: contract.message, fix: "Update the EverLoop plugin (/plugin update), then run this again." }, notes: [], left: [], fixes: [] };
  const where = resolvePackageRoot(appDir, opts.root);
  if (!where.ok) return { fatal: { problem: where.problem, fix: where.fix }, notes: [], left: [], fixes: [] };

  const { files, left } = collectFiles(where.root);
  const { out, problems, fixes } = preparePackage(files, { left });
  const rulesDoc = JSON.parse(fs.readFileSync(RULES_PATH, "utf8"));

  // The connector is EverLoop's own file: always ship the current one.
  const bundled = fs.readFileSync(CONNECTOR_PATH);
  const connectorVersion = connectorVersionOf(bundled.toString("utf8"));
  for (const rel of [...out.keys()].filter(isConnector)) {
    if (!out.get(rel).equals(bundled)) {
      const had = connectorVersionOf(out.get(rel).toString("utf8"));
      out.set(rel, bundled);
      if (had !== connectorVersion) fixes.push(`The EverLoop connector in the package (v${had}) was replaced with the current one (v${connectorVersion}).`);
    }
  }

  const result = findingsFor(out, problems, engine, rulesDoc);
  const bytes = [...out.values()].reduce((n, b) => n + b.length, 0);
  const limit = (message) => result.findings.push({ ruleId: "too-big", severity: "error", file: "(package)", line: 0, column: 0, excerpt: "", message, fix: "Remove files the app does not use, or make images/audio smaller." });
  if (out.size > LIMITS.maxFiles) limit(`The package has ${out.size} files; EverLoop accepts at most ${LIMITS.maxFiles}.`);
  if (bytes > LIMITS.maxUncompressedBytes) limit(`The package is ${formatBytes(bytes)}; EverLoop accepts at most ${formatBytes(LIMITS.maxUncompressedBytes)}.`);
  result.errors = result.findings.filter((f) => f.severity === "error").length;
  result.passed = result.errors === 0;

  return { root: where.root, notes: where.notes, left, out, fixes, result, connectorVersion, contractHash: contract.hash, rulesDoc, bytes };
}

export const formatBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? (n / 1024).toFixed(0) + " KB" : n + " B");
export { ext as fileExt, ID_RE, isConnector, connectorVersionOf, indexLooksUnbuilt, hasIndex };
