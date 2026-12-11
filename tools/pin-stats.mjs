#!/usr/bin/env node
/*
 * tools/pin-stats.mjs: keeps a Subresource Integrity (SRI) pin on the Umami
 * stats script tag in every page. No dependencies (Node built-ins only).
 *
 * Why (Rob's ruling, 2026-12-09 18:14 ET): the CSP allow-list in tools/csp.mjs
 * says WHERE script may load from; it cannot stop a compromised stats host from
 * serving a different script.js. An integrity="sha384-..." attribute makes the
 * browser refuse any script.js whose bytes differ from the ones pinned here. An
 * Umami upgrade then shows up as a one-line hash change in git for Rob to read
 * and commit, instead of silently breaking stats.
 *
 * Settings live in tools/stats-pin.json:
 *   scriptUrl  the stats script the pages load
 *   origins    every origin the pages are served from (the CORS check uses them)
 *   gate       "off" or "on": whether `gate` (run by the pre-deploy tests) checks
 *
 * Usage (from the repo root or the served checkout; needs network to scriptUrl):
 *   node tools/pin-stats.mjs check        compare the live script's sha384 with
 *                                         every tag's integrity. Never writes.
 *   node tools/pin-stats.mjs update       pin every tag to the live script's
 *                                         sha384 (adds integrity and
 *                                         crossorigin="anonymous" where missing)
 *                                         and list the files changed.
 *   node tools/pin-stats.mjs gate         `check` when stats-pin.json says
 *                                         "gate": "on"; a no-op when "off".
 *   node tools/pin-stats.mjs enable-gate  run `check`; only if it passes, set
 *                                         "gate": "on" in stats-pin.json.
 *
 * Exit codes: 0 ok; 1 pin missing or stale (or a usage/config error);
 * 2 refused: the fetched script failed a precondition, and nothing was written.
 *
 * Preconditions (both modes; any failure is exit 2 and touches no file):
 *   - HTTPS 200 with a non-empty body and a JavaScript content type;
 *   - no redirect to another host (same-host https redirects are followed, max 3);
 *   - an Access-Control-Allow-Origin header of "*" or exactly the page origin,
 *     for every origin in stats-pin.json. With integrity + crossorigin the
 *     browser fetches the script in CORS mode; without that header it blocks the
 *     script and stats stop. The tool prints the header exactly as it saw it.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT = { OK: 0, STALE: 1, REFUSED: 2 };
const SKIP_DIRS = [".git", "node_modules"];
const JS_TYPE = /^\s*(?:text|application)\/(?:x-)?(?:javascript|ecmascript)\s*(?:;|$)/i;

export class Refusal extends Error {}

// Printable, bounded copy of a header value for messages.
function shown(v) {
  if (v == null) return "(absent)";
  const s = String(v).replace(/[^\x20-\x7e]/g, "?");
  return JSON.stringify(s.length > 200 ? s.slice(0, 200) + "..." : s);
}

export function sri(bytes) {
  return "sha384-" + createHash("sha384").update(bytes).digest("base64");
}

// First 12 characters of the digest, for messages.
export function prefix(integrity) {
  if (!integrity) return "(none)";
  const m = /^(sha\d+-)(.*)$/.exec(integrity);
  return m ? m[1] + m[2].slice(0, 12) + "..." : integrity.slice(0, 12) + "...";
}

/*
 * Fetch the script as a browser would for one page origin and enforce every
 * precondition. fetchImpl has the WHATWG fetch shape: (url, init) -> Response
 * with .status, .headers.get(name), .arrayBuffer(). Tests pass their own.
 */
export async function fetchScript(scriptUrl, origin, fetchImpl = globalThis.fetch) {
  const first = new URL(scriptUrl);
  if (first.protocol !== "https:") throw new Refusal(`scriptUrl must be https: ${scriptUrl}`);
  let url = first;
  for (let hop = 0; ; hop++) {
    let res;
    try {
      res = await fetchImpl(url.href, { redirect: "manual", headers: { Origin: origin } });
    } catch (e) {
      throw new Refusal(`could not fetch ${url.href}: ${e && e.message ? e.message : e}`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) throw new Refusal(`HTTP ${res.status} redirect from ${url.href} with no Location header`);
      const next = new URL(loc, url);
      if (next.protocol !== "https:" || next.host !== first.host) {
        throw new Refusal(`redirect to another host refused: ${url.href} -> ${shown(next.href)}`);
      }
      if (hop >= 3) throw new Refusal(`more than 3 redirects from ${scriptUrl}`);
      url = next;
      continue;
    }
    if (res.status !== 200) throw new Refusal(`HTTP ${res.status} from ${url.href} (need 200)`);
    const ctype = res.headers.get("content-type");
    if (!ctype || !JS_TYPE.test(ctype)) throw new Refusal(`content type is not JavaScript: Content-Type ${shown(ctype)}`);
    const acao = res.headers.get("access-control-allow-origin");
    const a = acao == null ? null : acao.trim();
    if (a !== "*" && a !== origin) {
      throw new Refusal(
        `CORS header does not cover ${origin}: saw Access-Control-Allow-Origin ${shown(acao)}. ` +
          `A pinned cross-origin script needs "*" or "${origin}" there, or browsers block it and stats stop. ` +
          `Fix the stats host's response headers first; nothing was pinned.`
      );
    }
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length === 0) throw new Refusal(`empty body from ${url.href}`);
    return { body, integrity: sri(body), acao, contentType: ctype, finalUrl: url.href };
  }
}

// Fetch once per page origin; every origin must pass and see the same bytes.
export async function liveIntegrity(cfg, fetchImpl, log = () => {}) {
  let seen = null;
  for (const origin of cfg.origins) {
    const r = await fetchScript(cfg.scriptUrl, origin, fetchImpl);
    log(`fetched ${r.finalUrl} for ${origin}: ${r.body.length} bytes, Access-Control-Allow-Origin ${shown(r.acao)}, ${prefix(r.integrity)}`);
    if (seen && seen !== r.integrity) {
      throw new Refusal(`the script differs by origin (${prefix(seen)} vs ${prefix(r.integrity)}); refusing to pin`);
    }
    seen = r.integrity;
  }
  return seen;
}

// ---------------------------------------------------------------- page edits
// Pages are read and written as latin1 so every byte outside the tag survives
// unchanged, whatever the file's encoding. Tags themselves are ASCII.
const OPEN_SCRIPT = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const ATTR = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function attrsOf(s) {
  const out = [];
  let m;
  ATTR.lastIndex = 0;
  while ((m = ATTR.exec(s))) {
    out.push({ name: m[1].toLowerCase(), value: m[2] ?? m[3] ?? m[4] ?? null, start: m.index, end: m.index + m[0].length, quote: m[2] != null ? '"' : m[3] != null ? "'" : "" });
  }
  return out;
}

// Every opening <script> tag whose src is the stats script.
export function findTags(text, scriptUrl) {
  const tags = [];
  let m;
  OPEN_SCRIPT.lastIndex = 0;
  while ((m = OPEN_SCRIPT.exec(text))) {
    const attrs = attrsOf(m[1]);
    const src = attrs.find((a) => a.name === "src");
    if (!src || src.value == null || src.value.trim() !== scriptUrl) continue;
    const integ = attrs.find((a) => a.name === "integrity");
    const co = attrs.find((a) => a.name === "crossorigin");
    tags.push({
      index: m.index,
      length: m[0].length,
      attrsStart: m.index + "<script".length,
      attrs,
      integrity: integ ? (integ.value ?? "").trim() : null,
      crossorigin: co ? (co.value ?? "").trim().toLowerCase() : null,
      line: text.slice(0, m.index).split("\n").length,
    });
  }
  return tags;
}

// A tag is pinned when integrity is exactly the live value and crossorigin is anonymous.
const anonymous = (c) => c === "" || c === "anonymous";
export const tagOk = (t, integrity) => t.integrity === integrity && t.crossorigin != null && anonymous(t.crossorigin);

// Rewrite one opening tag: set integrity, ensure crossorigin="anonymous".
function rewriteTag(tagText, tag, integrity) {
  const inner = tagText.slice("<script".length, tagText.length - 1);
  const edits = []; // [start, end, replacement] within inner
  const integ = tag.attrs.find((a) => a.name === "integrity");
  const co = tag.attrs.find((a) => a.name === "crossorigin");
  const adds = [];
  if (integ) {
    const q = integ.quote || '"';
    edits.push([integ.start, integ.end, `${inner.slice(integ.start, integ.start + integ.name.length)}=${q}${integrity}${q}`]);
  } else adds.push(`integrity="${integrity}"`);
  if (co) {
    if (!anonymous((co.value ?? "").trim().toLowerCase())) {
      const q = co.quote || '"';
      edits.push([co.start, co.end, `${inner.slice(co.start, co.start + co.name.length)}=${q}anonymous${q}`]);
    }
  } else adds.push('crossorigin="anonymous"');
  let out = inner;
  for (const [s, e, r] of edits.sort((x, y) => y[0] - x[0])) out = out.slice(0, s) + r + out.slice(e);
  if (adds.length) {
    // Insert after the last attribute, before any trailing space or "/".
    const tail = /(?:\s+\/)?\s*$/.exec(out)[0];
    out = out.slice(0, out.length - tail.length) + " " + adds.join(" ") + tail;
  }
  return "<script" + out + ">";
}

export function pinText(text, scriptUrl, integrity) {
  const tags = findTags(text, scriptUrl);
  let out = text;
  for (const t of [...tags].reverse()) {
    if (tagOk(t, integrity)) continue;
    const tagText = out.slice(t.index, t.index + t.length);
    out = out.slice(0, t.index) + rewriteTag(tagText, t, integrity) + out.slice(t.index + t.length);
  }
  return out;
}

export function pages(root) {
  const out = [];
  (function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.includes(name)) walk(p); }
      else if (/\.html?$/i.test(name)) out.push(p);
    }
  })(root);
  return out;
}

// --------------------------------------------------------------------- modes
export function loadConfig(path) {
  const raw = readFileSync(path, "utf8");
  const cfg = JSON.parse(raw);
  if (typeof cfg.scriptUrl !== "string" || !Array.isArray(cfg.origins) || cfg.origins.length === 0) {
    throw new Error(`${path}: needs "scriptUrl" and a non-empty "origins" list`);
  }
  for (const o of cfg.origins) if (new URL(o).origin !== o) throw new Error(`${path}: origin ${o} must be scheme://host with no path`);
  if (cfg.gate !== "on" && cfg.gate !== "off") throw new Error(`${path}: "gate" must be "on" or "off"`);
  return { ...cfg, raw };
}

export async function run(mode, { root, configPath, fetchImpl = globalThis.fetch, log = console.log }) {
  let cfg;
  try { cfg = loadConfig(configPath); } catch (e) { log(`stats pin: config error: ${e.message}`); return EXIT.STALE; }
  const rel = (f) => relative(root, f).split(sep).join("/");

  if (mode === "gate" && cfg.gate === "off") {
    log(`stats pin gate: OFF ("gate": "off" in ${rel(configPath)}); not checking. Turn on with: node tools/pin-stats.mjs enable-gate`);
    return EXIT.OK;
  }
  if (!["check", "update", "gate", "enable-gate"].includes(mode)) {
    log("usage: node tools/pin-stats.mjs check|update|gate|enable-gate");
    return EXIT.STALE;
  }

  let live;
  try { live = await liveIntegrity(cfg, fetchImpl, log); }
  catch (e) {
    if (!(e instanceof Refusal)) throw e;
    log(`stats pin: REFUSED (no file changed): ${e.message}`);
    return EXIT.REFUSED;
  }

  const files = pages(root);
  if (mode === "update") {
    const changed = [];
    let total = 0;
    for (const f of files) {
      const text = readFileSync(f, "latin1");
      total += findTags(text, cfg.scriptUrl).length;
      const next = pinText(text, cfg.scriptUrl, live);
      if (next !== text) { writeFileSync(f, next, "latin1"); changed.push(rel(f)); }
    }
    if (total === 0) { log(`stats pin: no <script src="${cfg.scriptUrl}"> tags found under ${root}`); return EXIT.STALE; }
    log(`stats pin: ${total} tag(s) pinned to ${prefix(live)}; ${changed.length} file(s) changed`);
    for (const c of changed) log("  " + c);
    return EXIT.OK;
  }

  // check, gate (on), enable-gate
  const bad = [];
  let total = 0;
  for (const f of files) {
    const text = readFileSync(f, "latin1");
    for (const t of findTags(text, cfg.scriptUrl)) {
      total++;
      if (!tagOk(t, live)) bad.push({ file: rel(f), line: t.line, old: t.integrity, co: t.crossorigin });
    }
  }
  if (total === 0) { log(`stats pin: FAIL: no <script src="${cfg.scriptUrl}"> tags found under ${root}`); return EXIT.STALE; }
  if (bad.length) {
    log(`stats pin: FAIL: ${bad.length} of ${total} tag(s) not pinned to the live script (new ${prefix(live)})`);
    for (const b of bad) {
      const why = b.old !== live ? `old ${prefix(b.old)}` : `crossorigin ${b.co == null ? "(missing)" : JSON.stringify(b.co)}`;
      log(`  ${b.file}:${b.line}: ${why}`);
    }
    log("  If this is an Umami upgrade: node tools/pin-stats.mjs update, read the diff, commit.");
    return EXIT.STALE;
  }
  log(`stats pin: PASS: ${total} tag(s) pinned to ${prefix(live)}`);
  if (mode === "enable-gate") {
    if (cfg.gate === "on") { log("stats pin gate: already on"); return EXIT.OK; }
    const next = cfg.raw.replace(/("gate"\s*:\s*)"off"/, '$1"on"');
    writeFileSync(configPath, next, "utf8");
    log(`stats pin gate: ON in ${rel(configPath)}; commit that one-line change`);
  }
  return EXIT.OK;
}

// ---------------------------------------------------------------------- main
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const root = join(here, "..");
  const code = await run(process.argv[2] || "", { root, configPath: join(here, "stats-pin.json") });
  process.exit(code);
}
