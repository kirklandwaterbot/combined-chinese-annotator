#!/usr/bin/env node
"use strict";

/*
 * Keeps README.md, TERMS.md, and PRIVACY.md (the GitHub Pages site) in step
 * with the code. Run `npm run docs:sync` to rewrite, `npm run docs:check` to
 * fail when anything is stale. The GitHub Action runs this on every push.
 *
 * Auto-filled regions in the Markdown:
 *   inline:  <!--@key-->value<!--/@-->   (or <!--@key-->`value`<!--/@--> for code)
 *            Never put a marker inside backticks: it would show on the site.
 *   block:   <!--@@key-->
 *            ...generated lines...
 *            <!--/@@-->
 *
 * Policy pages (TERMS.md, PRIVACY.md) also carry a hidden
 *   <!-- policy-hash: ... -->
 * line. When the wording outside the auto-filled regions changes, the hash no
 * longer matches, so the policy date is moved to today and the hash renewed.
 * Version bumps alone never change a policy date.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const CHECK = process.argv.includes("--check");
const TIME_ZONE = "America/New_York";

const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const readJson = (file) => JSON.parse(read(file));
const fail = (message) => { console.error("sync-docs: " + message); process.exit(1); };

function match(file, pattern, label) {
  const found = read(file).match(pattern);
  if (!found) fail("could not find " + label + " in " + file);
  return found[1];
}

function formatDate(date) {
  return new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, dateStyle: "long" }).format(date);
}

/* ---------- facts, read from the project itself ---------- */

function collectValues() {
  const pkg = readJson("package.json");
  const chrome = readJson("manifest.json");
  const firefox = readJson("manifest.firefox.json");
  const lock = readJson("package-lock.json");
  const strokes = readJson("stroke-data/metadata.json");
  const lexicon = readJson("lexicon-data/metadata.json");

  if (pkg.version !== chrome.version || pkg.version !== firefox.version) {
    fail("version mismatch: package.json " + pkg.version + ", manifest.json " + chrome.version + ", manifest.firefox.json " + firefox.version);
  }
  if (!pkg.engines || !pkg.engines.node || !pkg.engines.npm) fail("package.json needs engines.node and engines.npm");

  const webExt = lock.packages && lock.packages["node_modules/web-ext"];
  if (!webExt) fail("web-ext is missing from package-lock.json");

  const maxBytes = Number(match("tests/package-size.test.js", /maximumBytes\s*=\s*([\d_]+)/, "maximumBytes").replace(/_/g, ""));
  const voice = (locale) => match("core.js", new RegExp('"' + locale + '":\\s*"([^"]+Neural)"'), "Azure voice for " + locale);

  return {
    version: pkg.version,
    "firefox-zip": "web-ext-artifacts/combined_chinese_annotator-" + pkg.version + "-firefox.zip",
    node: pkg.engines.node,
    npm: pkg.engines.npm,
    "node-download": "https://nodejs.org/download/release/v" + pkg.engines.node + "/",
    "web-ext": webExt.version,
    "stroke-characters": strokes.characters.toLocaleString("en-US"),
    "stroke-shards": String(strokes.shards),
    "cedict-date": formatDate(new Date(lexicon.sourceDate)),
    "cedict-entries": lexicon.sourceEntries.toLocaleString("en-US"),
    "max-package-bytes": maxBytes.toLocaleString("en-US"),
    "voice-en": voice("en-US"),
    "voice-zh-cn": voice("zh-CN"),
    "voice-zh-hk": voice("zh-HK"),
    "diagnostics-revision": match("content.js", /SELECTION_LOGO_DIAGNOSTICS_REVISION\s*=\s*"([^"]+)"/, "diagnostics revision")
  };
}

function collectBlocks(values) {
  const changelog = read("CHANGELOG.md").replace(/\r\n/g, "\n");
  const section = changelog.match(/^## (\S+)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!section) fail("CHANGELOG.md has no release section");
  if (section[1] !== values.version) {
    fail("CHANGELOG.md's newest section is " + section[1] + " but the version is " + values.version + "; add a changelog entry first");
  }
  return {
    "whats-new": "## What is new in " + values.version + "\n\n" + section[2].trim()
  };
}

/* ---------- rewriting ---------- */

const INLINE = /<!--@([\w-]+)-->([\s\S]*?)<!--\/@-->/g;
const BLOCK = /<!--@@([\w-]+)-->\n([\s\S]*?)\n?<!--\/@@-->/g;
const HASH_LINE = /^<!-- policy-hash: [0-9a-f]* -->\n?/m;

function fill(text, file, values, blocks) {
  text = text.replace(BLOCK, (_, key) => {
    if (!(key in blocks)) fail("unknown block @@" + key + " in " + file);
    return "<!--@@" + key + "-->\n" + blocks[key] + "\n<!--/@@-->";
  });
  return text.replace(INLINE, (whole, key, current) => {
    if (key === "policy-date") return whole; // handled separately
    if (!(key in values)) fail("unknown value @" + key + " in " + file);
    const tick = /^`[^`]*`$/.test(current) ? "`" : ""; // keep code formatting
    return "<!--@" + key + "-->" + tick + values[key] + tick + "<!--/@-->";
  });
}

function policyHash(text) {
  const body = text
    .replace(HASH_LINE, "")
    .replace(BLOCK, "<!--@@$1--><!--/@@-->")
    .replace(INLINE, "<!--@$1--><!--/@-->")
    .trimEnd();
  return crypto.createHash("sha256").update(body).digest("hex").slice(0, 16);
}

function updatePolicy(text, file) {
  if (!/<!--@policy-date-->/.test(text)) fail(file + " needs a <!--@policy-date-->...<!--/@--> marker");
  const hash = policyHash(text);
  const stored = (text.match(HASH_LINE) || [])[0];
  const storedHash = stored && stored.match(/policy-hash: ([0-9a-f]*)/)[1];
  if (storedHash === hash) return text;

  if (storedHash) {
    // Wording changed since the last sync: the policy takes effect today.
    const today = formatDate(new Date());
    text = text.replace(/<!--@policy-date-->[\s\S]*?<!--\/@-->/, "<!--@policy-date-->" + today + "<!--/@-->");
    console.log("sync-docs: " + file + " wording changed; date set to " + today);
  }
  const line = "<!-- policy-hash: " + hash + " -->\n";
  return stored ? text.replace(HASH_LINE, line) : text.replace(/\n*$/, "\n\n" + line);
}

function checkPrivacyCoversPermissions() {
  const privacy = read("PRIVACY.md");
  const missing = new Set();
  for (const file of ["manifest.json", "manifest.firefox.json"]) {
    const manifest = readJson(file);
    for (const key of ["permissions", "host_permissions", "optional_permissions", "optional_host_permissions"]) {
      for (const permission of manifest[key] || []) {
        if (!privacy.includes("`" + permission + "`")) missing.add(permission);
      }
    }
  }
  if (missing.size) {
    fail("PRIVACY.md does not explain these manifest permissions: " + [...missing].join(", ") +
      ". Describe each one (in `backticks`) under Permissions; the policy date will then update itself.");
  }
}

/* ---------- main ---------- */

const values = collectValues();
const blocks = collectBlocks(values);
checkPrivacyCoversPermissions();

const stale = [];
for (const file of ["README.md", "TERMS.md", "PRIVACY.md"]) {
  const original = read(file);
  const crlf = original.includes("\r\n");
  let text = original.replace(/\r\n/g, "\n");
  text = fill(text, file, values, blocks);
  if (file !== "README.md") text = updatePolicy(text, file);
  if (crlf) text = text.replace(/\n/g, "\r\n");
  if (text !== original) {
    stale.push(file);
    if (!CHECK) fs.writeFileSync(path.join(ROOT, file), text);
  }
}

if (!stale.length) console.log("sync-docs: README, terms, and privacy policy are up to date.");
else if (CHECK) fail("out of date: " + stale.join(", ") + ". Run `npm run docs:sync`.");
else console.log("sync-docs: updated " + stale.join(", "));
