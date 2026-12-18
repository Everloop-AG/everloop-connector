// Tests for the everloop-package skill's check/pack. Run: npm test  (node --test, no deps).
// Each test builds a small app in a temp folder, runs the real CLI, and reads the zip back.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyZip, writeZip, scanHtml } from "../plugins/everloop/skills/everloop-package/scripts/package-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, "..", "plugins", "everloop", "skills", "everloop-package", "scripts");
const CONNECTOR = fs.readFileSync(path.join(SCRIPTS, "..", "everloop-connector.js"));

function makeApp(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everloop-skill-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}
const run = (script, ...args) => {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};
const zipOf = (dir) => {
  const name = fs.readdirSync(dir).find((n) => n.endsWith(".zip"));
  assert.ok(name, "a zip was written");
  return verifyZip(fs.readFileSync(path.join(dir, name)));
};
const page = (body, head = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Test App</title>${head}<script src="./everloop-connector.js"></script></head><body>${body}</body></html>`;

test("a plain static app packs with index.html at the top of the zip", () => {
  const dir = makeApp({
    "index.html": page('<img src="./assets/a.png"><script src="./app.js"></script>', '<link rel="stylesheet" href="./style.css">'),
    "style.css": "body{margin:0}",
    "app.js": "window.EverLoop.onReady(function(){});",
    "assets/a.png": Buffer.from([1, 2, 3]),
    "everloop-connector.js": CONNECTOR,
    "notes.md": "not a web file",
    ".env": "SECRET=1",
  });
  const r = run("pack.mjs", dir);
  assert.equal(r.code, 0, r.out);
  const z = zipOf(dir);
  assert.deepEqual(z.problems, []);
  assert.equal(z.top[0], "index.html");
  assert.ok(z.files.has("assets/a.png") && z.files.has("manifest.json"));
  assert.ok(!z.files.has("notes.md") && !z.files.has(".env"));
  const manifest = JSON.parse(z.files.get("manifest.json").toString());
  assert.equal(manifest.title, "Test App"); // created from <title>
  assert.equal(manifest.version, "1.0.0");
  assert.match(manifest.connector.version, /^\d+\.\d+\.\d+$/);
});

test("the starter-project shape: website in public/, server and source left out, '/paths' repaired", () => {
  const dir = makeApp({
    "package.json": JSON.stringify({ name: "starter-project", scripts: { start: "node server.js" } }),
    "server.js": 'const express = require("express"); express().listen(3000);',
    "src/logic.js": "module.exports = {};",
    "tests/a.test.js": "test();",
    "README.md": "# hi",
    "public/index.html": page('<h1>Hi</h1><a href="/pages/about.html">About</a><script src="/app.js"></script>', '<link rel="stylesheet" href="/styles.css">'),
    "public/pages/about.html": page('<a href="/">Home</a><img src="/img/logo.png">').replace("./everloop-connector.js", "../everloop-connector.js"),
    "public/styles.css": 'body{background:url("/img/logo.png")}',
    "public/app.js": "console.log('app')",
    "public/img/logo.png": Buffer.from([1]),
    "public/everloop-connector.js": CONNECTOR,
  });
  const r = run("pack.mjs", dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Using public\//);
  const z = zipOf(dir);
  assert.deepEqual(z.problems, []);
  assert.equal(z.top[0], "index.html");
  for (const gone of ["server.js", "package.json", "src/logic.js", "public/index.html"]) assert.ok(!z.files.has(gone), gone + " must not be in the zip");
  const index = z.files.get("index.html").toString();
  assert.ok(index.includes('href="./styles.css"') && index.includes('src="./app.js"') && index.includes('href="./pages/about.html"'), index);
  const about = z.files.get("pages/about.html").toString();
  assert.ok(about.includes('href="../index.html"') && about.includes('src="../img/logo.png"'), about);
  assert.ok(z.files.get("styles.css").toString().includes('url("./img/logo.png")'));
  // the author's own files are untouched
  assert.ok(fs.readFileSync(path.join(dir, "public/index.html"), "utf8").includes('href="/styles.css"'));
});

test("a project that needs building is refused until it is built, and a stale build is refused", () => {
  const dir = makeApp({
    "package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "^5" } }),
    "vite.config.js": "export default {}",
    "index.html": '<!doctype html><script type="module" src="/src/main.ts"></script>',
    "src/main.ts": "console.log(1)",
  });
  let r = run("pack.mjs", dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /has to be built first/);

  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "dist/index.html"), page('<script src="./app.js"></script>'));
  fs.writeFileSync(path.join(dir, "dist/app.js"), "1");
  fs.writeFileSync(path.join(dir, "dist/everloop-connector.js"), CONNECTOR);
  r = run("pack.mjs", dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Using the built website in dist\//);
  assert.ok(!zipOf(dir).files.has("src/main.ts"));

  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(dir, "src/main.ts"), later, later);
  r = run("check.mjs", dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /out of date/);
});

test("a built ES-module app becomes ordinary scripts; crossorigin is removed; fonts are embedded", () => {
  const dir = makeApp({
    "index.html": page(
      '<div id="app"></div><script type="module" crossorigin src="./assets/index-abc.js"></script><script type="module">document.title = "inline ran";</script>',
      '<link rel="modulepreload" crossorigin href="./assets/vendor.js"><link rel="stylesheet" crossorigin href="./assets/index.css">',
    ),
    "assets/index-abc.js": 'const logo = new URL("logo.png", import.meta.url).href; document.getElementById("app").textContent = logo;',
    "assets/vendor.js": "1",
    "assets/index.css": '@font-face{font-family:X;src:url("./font.woff2") format("woff2")} body{font-family:X}',
    "assets/font.woff2": Buffer.from("FONTBYTES"),
    "assets/logo.png": Buffer.from([1]),
    "everloop-connector.js": CONNECTOR,
  });
  const r = run("pack.mjs", dir);
  assert.equal(r.code, 0, r.out);
  const z = zipOf(dir);
  const index = z.files.get("index.html").toString();
  assert.ok(!/type="module"|crossorigin|modulepreload/.test(index), index);
  assert.match(index, /<script defer src="\.\/assets\/index-abc\.js">/);
  const inline = scanHtml(index).find((t) => t.name === "script" && /everloop-inline-1\.js/.test(index.slice(t.start, t.end)));
  assert.ok(inline && z.files.has("everloop-inline-1.js"));
  const js = z.files.get("assets/index-abc.js").toString();
  assert.ok(js.startsWith("(function(){") && js.includes("__everloopScriptUrl") && !js.includes("import.meta"));
  assert.ok(z.files.get("assets/index.css").toString().includes("data:font/woff2;base64," + Buffer.from("FONTBYTES").toString("base64")));
});

test("a module split over several files is a MUST FIX with the rebuild instruction", () => {
  const dir = makeApp({
    "index.html": page('<script type="module" src="./main.js"></script>'),
    "main.js": 'import { a } from "./a.js"; console.log(a);',
    "a.js": "export const a = 1;",
    "everloop-connector.js": CONNECTOR,
  });
  const r = run("check.mjs", dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /module-script/);
  assert.match(r.out, /ONE JavaScript file/);
});

test("broken links, wrong capitals, folder links and '/' paths inside JavaScript", () => {
  const dir = makeApp({
    "index.html": page('\n<img src="./Images/Logo.PNG">\n<a href="./levels/">Levels</a>\n<img src="./missing.png">\n<script src="./app.js"></script>'),
    "images/logo.png": Buffer.from([1]),
    "levels/index.html": page("x").replace("./everloop-connector.js", "../everloop-connector.js"),
    "app.js": 'var img = new Image(); img.src = "/images/logo.png";',
    "everloop-connector.js": CONNECTOR,
  });
  const r = run("check.mjs", dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /broken-link[\s\S]*missing\.png/);
  assert.match(r.out, /absolute-path-in-script[\s\S]*\/images\/logo\.png/);
  assert.match(r.out, /Fixed capital letters/);
  assert.match(r.out, /levels\/index\.html/);
  assert.doesNotMatch(r.out, /broken-link[^\n]*\n[^\n]*Logo\.PNG/);
});

test("house rules: forms, storage, network, workers are MUST FIX; a missing connector is too", () => {
  const dir = makeApp({
    "index.html": '<!doctype html><title>x</title><form id="f"><button>Send</button></form><script src="./app.js"></script>',
    "app.js": 'localStorage.setItem("a","b"); fetch("/api/ask"); new Worker("w.js");',
  });
  const r = run("check.mjs", dir);
  assert.equal(r.code, 1);
  for (const id of ["no-form-submit", "no-browser-storage", "no-network-apis", "no-workers", "connector-required"]) assert.match(r.out, new RegExp("\\[" + id + "\\]"), id);
  assert.equal(run("pack.mjs", dir).code, 1);
  assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith(".zip")), "no zip is written when something must be fixed");
});

test("a page that never loads the connector is caught", () => {
  const dir = makeApp({ "index.html": "<!doctype html><title>x</title><p>hi</p>", "everloop-connector.js": CONNECTOR });
  const r = run("check.mjs", dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /connector-not-loaded/);
});

test("check <zip>: a hand-made zip with a wrapping folder is refused with the reason", () => {
  const dir = makeApp({});
  const bad = writeZip([
    { name: "starter-project/package.json", data: Buffer.from("{}") },
    { name: "starter-project/public/index.html", data: Buffer.from("<p>hi</p>") },
  ]);
  fs.writeFileSync(path.join(dir, "starter-project.zip"), bad);
  const r = run("check.mjs", path.join(dir, "starter-project.zip"));
  assert.equal(r.code, 1);
  assert.match(r.out, /index\.html is not at the top of the zip — it is inside "starter-project\/public\/"/);

  const slash = writeZip([
    { name: "index.html", data: Buffer.from(page('<link rel="stylesheet" href="/styles.css">')) },
    { name: "styles.css", data: Buffer.from("a{}") },
    { name: "everloop-connector.js", data: CONNECTOR },
  ]);
  fs.writeFileSync(path.join(dir, "slash.zip"), slash);
  const r2 = run("check.mjs", path.join(dir, "slash.zip"));
  assert.equal(r2.code, 1);
  assert.match(r2.out, /started with "\/"/);
});

test("two folders with an index.html: asks which one instead of guessing", () => {
  const dir = makeApp({ "site/index.html": "<p>a</p>", "web/index.html": "<p>b</p>" });
  const r = run("pack.mjs", dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /--root/);
  assert.equal(run("check.mjs", dir, "--root", "site").out.includes("More than one folder"), false);
});

test("packing twice gives the same bytes for the same input and bumps the version", () => {
  const files = { "index.html": page("<p>hi</p>"), "everloop-connector.js": CONNECTOR };
  const a = makeApp(files);
  const b = makeApp(files);
  for (const d of [a, b]) fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify({ packageId: "same-app", title: "Same" }));
  assert.equal(run("pack.mjs", a).code, 0);
  assert.equal(run("pack.mjs", b).code, 0);
  assert.ok(fs.readFileSync(path.join(a, "same-app-1.0.0.zip")).equals(fs.readFileSync(path.join(b, "same-app-1.0.0.zip"))));
  assert.equal(run("pack.mjs", a).code, 0);
  assert.ok(fs.existsSync(path.join(a, "same-app-1.0.1.zip")));
});

// ── connect.mjs ───────────────────────────────────────────────────────────────
const plain = (body, head = "") => `<!doctype html>\n<html>\n<head>\n  <meta charset="utf-8">\n  <title>Plain</title>${head}\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");

test("connect: adds the connector file and its tag to every page, before the page's own scripts", () => {
  const dir = makeApp({
    "public/index.html": plain('  <h1>Hi</h1>\n  <script src="/app.js"></script>'),
    "public/pages/shop.html": plain('  <script src="../shop.js"></script>'),
    "public/pages/deep/help.html": plain("  <p>No scripts here</p>"),
    "public/snippet.html": "<div>loaded into a page by script</div>",
    "public/app.js": "1",
    "public/shop.js": "1",
    "package.json": JSON.stringify({ name: "x", scripts: { start: "node server.js" } }),
  });
  const r = run("connect.mjs", dir);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.readFileSync(path.join(dir, "public/everloop-connector.js")).equals(CONNECTOR));
  // right relative path for each page's own folder
  assert.match(read(dir, "public/index.html"), /  <script src="\.\/everloop-connector\.js"><\/script>\n  <script src="\/app\.js">/);
  assert.match(read(dir, "public/pages/shop.html"), /<script src="\.\.\/everloop-connector\.js"><\/script>\n  <script src="\.\.\/shop\.js">/);
  assert.match(read(dir, "public/pages/deep/help.html"), /<script src="\.\.\/\.\.\/everloop-connector\.js"><\/script>\n<\/head>/);
  assert.equal(read(dir, "public/snippet.html"), "<div>loaded into a page by script</div>");
  assert.match(r.out, /Left alone \(a snippet, not a whole page\): public\/snippet\.html/);
  // every page now loads it before any other script
  for (const rel of ["public/index.html", "public/pages/shop.html"]) {
    const scripts = scanHtml(read(dir, rel)).filter((t) => t.name === "script" && !t.closing);
    assert.match(scripts[0].attrs.find((a) => a.name === "src").value, /everloop-connector\.js$/);
  }

  // running it again changes nothing
  const before = read(dir, "public/index.html");
  const again = run("connect.mjs", dir);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Already connected/);
  assert.equal(read(dir, "public/index.html"), before);

  // and the result packs, with the connector at the top of the zip beside index.html
  const packed = run("pack.mjs", dir);
  assert.equal(packed.code, 0, packed.out);
  const z = zipOf(dir);
  assert.deepEqual(z.problems, []);
  assert.ok(z.files.has("everloop-connector.js") && z.files.has("pages/deep/help.html"));
});

test("connect: replaces an outdated connector and keeps Windows line endings", () => {
  const dir = makeApp({
    "index.html": "<!doctype html>\r\n<html>\r\n<head>\r\n<title>W</title>\r\n</head>\r\n<body>\r\n<script src=\"js/everloop-connector.js\"></script>\r\n<script src=\"app.js\"></script>\r\n</body>\r\n</html>\r\n",
    "other.html": "<!doctype html>\r\n<html>\r\n<head>\r\n<title>O</title>\r\n</head>\r\n<body>\r\n<script src=\"app.js\"></script>\r\n</body>\r\n</html>\r\n",
    "js/everloop-connector.js": '/* EverLoop connector */ var LIB_VERSION = "1.0.0";',
    "app.js": "1",
  });
  const r = run("connect.mjs", dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Replaced an older everloop-connector\.js/);
  assert.ok(fs.readFileSync(path.join(dir, "js/everloop-connector.js")).equals(CONNECTOR), "kept where the app already had it");
  assert.ok(!fs.existsSync(path.join(dir, "everloop-connector.js")), "no second copy");
  assert.match(read(dir, "other.html"), /<script src="\.\/js\/everloop-connector\.js"><\/script>\r\n<script src="app\.js">/);
  assert.ok(!/[^\r]\n/.test(read(dir, "other.html")), "line endings unchanged");
});

test("connect: a Vite project gets the connector in public/ and the tag in the index.html template", () => {
  const dir = makeApp({
    "package.json": JSON.stringify({ name: "v", scripts: { build: "vite build" }, devDependencies: { vite: "^5.0.0" } }),
    "vite.config.js": "export default {}",
    "index.html": '<!doctype html>\n<html>\n  <head>\n    <title>V</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.jsx"></script>\n  </body>\n</html>\n',
    "src/main.jsx": "console.log(1)",
  });
  const r = run("connect.mjs", dir);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.readFileSync(path.join(dir, "public/everloop-connector.js")).equals(CONNECTOR));
  assert.match(read(dir, "index.html"), /    <script src="\/everloop-connector\.js"><\/script>\n    <script type="module" src="\/src\/main\.jsx">/);
  assert.match(r.out, /build the project again/);
});

test("connect: a Create React App project uses %PUBLIC_URL%", () => {
  const dir = makeApp({
    "package.json": JSON.stringify({ name: "c", scripts: { build: "react-scripts build" }, dependencies: { "react-scripts": "5.0.1" } }),
    "public/index.html": '<!doctype html>\n<html>\n  <head>\n    <link rel="icon" href="%PUBLIC_URL%/favicon.ico" />\n    <title>C</title>\n  </head>\n  <body>\n    <div id="root"></div>\n  </body>\n</html>\n',
    "src/index.js": "console.log(1)",
  });
  const r = run("connect.mjs", dir);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(dir, "public/everloop-connector.js")));
  assert.match(read(dir, "public/index.html"), /<script src="%PUBLIC_URL%\/everloop-connector\.js"><\/script>\n  <\/head>/);
});

test("connect: an unknown build setup is not guessed at; it says what to do by hand", () => {
  const dir = makeApp({
    "package.json": JSON.stringify({ name: "a", scripts: { build: "ng build" }, devDependencies: { "@angular/cli": "^17.0.0" } }),
    "angular.json": "{}",
    "src/index.html": "<!doctype html><html><head><title>A</title></head><body><app-root></app-root></body></html>",
  });
  const before = read(dir, "src/index.html");
  const r = run("connect.mjs", dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot be added automatically/);
  assert.match(r.out, /Fix: Copy .*everloop-connector\.js/);
  assert.equal(read(dir, "src/index.html"), before);
});
