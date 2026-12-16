#!/usr/bin/env node
/*
 * tools/csp.mjs: the site's Content-Security-Policy, kept in the repo and checked
 * against the pages. No dependencies (Node built-ins only).
 *
 * Why this exists (2026-12-09): every page loads the self-hosted Umami tracker
 * from stats.knowles.family. The policy below names every origin the pages use
 * and nothing else, and it limits where a page (or a hostile copy of the
 * tracker) can send data.
 *
 * What it does NOT do: it cannot stop a compromised stats.knowles.family from
 * serving hostile script. That job belongs to the integrity pin on the tracker
 * tag (Rob's ruling 2026-12-09 18:14 ET: keep this allow-list AND pin), kept
 * current by tools/pin-stats.mjs. The integrity and crossorigin attributes do
 * not change this policy or the nginx line it prints.
 *
 * Response headers are set in nginx on the serving box, not in this repo. This
 * tool prints the exact nginx lines; it never edits nginx.
 *
 * Usage (from the repo root or the webroot checkout):
 *   node tools/csp.mjs            check: every page's script, style, font,
 *                                  image, media, frame, form and fetch target is
 *                                  on the allow-list, and every inline script and
 *                                  inline event handler can be hashed. Exit 1 on
 *                                  any problem.
 *   node tools/csp.mjs --nginx    print the nginx add_header lines (Report-Only)
 *   node tools/csp.mjs --nginx --enforce
 *                                  the same lines with the enforcing header name
 *   node tools/csp.mjs --policy   print the policy value only
 *
 * The inline-script hashes are computed from the HTML files found under the
 * directory it runs in, so run --nginx in the checkout that is actually served
 * (it then also covers pages that are not in this public repo).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- site config
const SITE = {
  // The hosts this vhost answers for; 'self' covers these.
  hosts: ["insiderthreatanalyst.com", "www.insiderthreatanalyst.com"],
  // pagefind/ is generated at deploy time and has no HTML; it is still scanned for fetch targets.
  skipDirs: [".git", "node_modules"],
  // Every origin below is used by a page in this repo (see the PR for where).
  // Add an origin here, and nowhere else, when a page starts using one.
  policy: [
    ["default-src", ["'none'"]],
    // 'wasm-unsafe-eval': the vendored Pagefind search runs WebAssembly. It does not allow eval().
    // Paths are exact files, so nothing else on those hosts can load as script.
    // Inline scripts and onclick-style handlers are allowed by hash ('unsafe-hashes' + sha256 list, added by this tool), not 'unsafe-inline'.
    ["script-src", ["'self'", "'wasm-unsafe-eval'", "https://stats.knowles.family/script.js", "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"]],
    // Styles keep 'unsafe-inline': the pages carry several hundred style="" attributes.
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:"]],
    ["font-src", ["'self'"]],
    // The explainer videos on /videos/NN/ are served from the explainers host (the origin in content/videos.config.json "video_url").
    ["media-src", ["'self'", "data:", "https://explainers.insiderthreatanalyst.com"]],
    // Umami beacon, the feedback widget, and the Formspree fetch on framework.html. 'self' is Pagefind's index.
    ["connect-src", ["'self'", "https://stats.knowles.family/api/send", "https://feedback.insiderthreatanalyst.com/api/feedback", "https://formspree.io/f/mnjggonj"]],
    ["frame-src", ["'self'"]],
    ["worker-src", ["'self'"]],
    ["manifest-src", ["'self'"]],
    ["form-action", ["'self'", "https://formspree.io/f/mnjggonj"]],
    ["base-uri", ["'none'"]],
    ["object-src", ["'none'"]],
    ["frame-ancestors", ["'none'"]],
  ],
};

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const args = new Set(process.argv.slice(2));

// ------------------------------------------------------------------- helpers
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      if (!SITE.skipDirs.includes(name)) walk(p, out);
    } else if (/\.(html?|m?js)$/i.test(name)) {
      out.push(p);
    }
  }
  return out;
}

const sha256 = (s) => "'sha256-" + createHash("sha256").update(s, "utf8").digest("base64") + "'";

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (m, e) => {
    const l = e.toLowerCase();
    if (l === "amp") return "&";
    if (l === "lt") return "<";
    if (l === "gt") return ">";
    if (l === "quot") return '"';
    if (l === "apos" || l === "#39") return "'";
    if (l.startsWith("#x")) return String.fromCodePoint(parseInt(l.slice(2), 16));
    if (l.startsWith("#")) return String.fromCodePoint(parseInt(l.slice(1), 10));
    return m;
  });
}

function parseAttrs(s) {
  const attrs = [];
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(s))) {
    const v = m[2] ?? m[3] ?? m[4];
    attrs.push([m[1].toLowerCase(), v === undefined ? null : decodeEntities(v)]);
  }
  return attrs;
}

const JS_TYPES = new Set(["", "text/javascript", "application/javascript", "module", "text/ecmascript", "application/ecmascript"]);

// Map an element + attribute to the CSP directive that governs the fetch.
function directiveFor(tag, attr, attrs) {
  const get = (n) => (attrs.find(([k]) => k === n) || [])[1];
  if (tag === "script" && attr === "src") return "script-src";
  if (tag === "link" && attr === "href") {
    const rel = (get("rel") || "").toLowerCase().split(/\s+/);
    if (rel.includes("stylesheet")) return "style-src";
    if (rel.includes("icon") || rel.includes("apple-touch-icon")) return "img-src";
    if (rel.includes("manifest")) return "manifest-src";
    if (rel.includes("modulepreload")) return "script-src";
    if (rel.includes("preload")) {
      const as = (get("as") || "").toLowerCase();
      return { script: "script-src", style: "style-src", font: "font-src", image: "img-src", fetch: "connect-src" }[as] || null;
    }
    return null; // canonical, preconnect, dns-prefetch, alternate: not fetched as subresources
  }
  if (tag === "img" && (attr === "src" || attr === "srcset")) return "img-src";
  if ((tag === "video" || tag === "audio" || tag === "source" || tag === "track") && attr === "src") return "media-src";
  if (tag === "video" && attr === "poster") return "img-src";
  if ((tag === "iframe" || tag === "frame") && attr === "src") return "frame-src";
  if ((tag === "object" && attr === "data") || (tag === "embed" && attr === "src")) return "object-src";
  if (tag === "form" && attr === "action") return "form-action";
  if (tag === "base" && attr === "href") return "base-uri";
  return null;
}

function sourcesFor(policy, directive) {
  const d = policy.find(([k]) => k === directive) || policy.find(([k]) => k === "default-src");
  return d ? d[1] : [];
}

// Does one URL match one CSP source list? Relative URLs and the site's own
// hosts match 'self'. A source with a path matches that exact file (or a
// directory prefix when it ends in "/").
function allowed(url, sources) {
  url = url.trim();
  if (url === "" || url.startsWith("#")) return true;
  if (/^data:/i.test(url)) return sources.includes("data:");
  if (/^blob:/i.test(url)) return sources.includes("blob:");
  if (/^(mailto|tel|javascript):/i.test(url)) return false;
  let u;
  try { u = new URL(url, "https://" + SITE.hosts[0] + "/"); } catch { return false; }
  if (SITE.hosts.includes(u.host) && u.protocol === "https:") {
    if (sources.includes("'self'")) return true;
  }
  for (const s of sources) {
    if (!/^https:\/\//.test(s)) continue;
    const su = new URL(s);
    if (su.host !== u.host || u.protocol !== "https:") continue;
    if (su.pathname === "/") return true; // origin-only source
    if (su.pathname.endsWith("/") ? u.pathname.startsWith(su.pathname) : u.pathname === su.pathname) return true;
  }
  return false;
}

// Absolute URLs that script hands to fetch-type APIs.
function scriptTargets(code) {
  const out = [];
  const re = /\b(fetch|sendBeacon|import|EventSource|WebSocket)\s*\(\s*(["'`])([^"'`]+)\2/g;
  let m;
  while ((m = re.exec(code))) {
    const fn = m[1];
    out.push([fn === "import" ? "script-src" : "connect-src", m[3], fn]);
  }
  return out;
}

// ------------------------------------------------------------------- scanner
function scan() {
  const files = walk(ROOT);
  const hashes = new Map(); // hash -> first place seen
  const problems = [];
  const seen = []; // [directive, url, where]
  let pages = 0, inlineScripts = 0, handlers = 0;

  for (const f of files) {
    const rel = relative(ROOT, f).split(sep).join("/");
    const text = readFileSync(f, "utf8");
    if (/\.m?js$/i.test(f)) {
      for (const [d, url, fn] of scriptTargets(text)) seen.push([d, url, `${rel} (${fn})`]);
      continue;
    }
    pages++;
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    let m;
    while ((m = scriptRe.exec(text))) {
      const attrs = parseAttrs(m[1]);
      const type = ((attrs.find(([k]) => k === "type") || [])[1] || "").trim().toLowerCase();
      const src = (attrs.find(([k]) => k === "src") || [])[1];
      if (!JS_TYPES.has(type)) continue; // data blocks (ld+json) never run
      const line = text.slice(0, m.index).split("\n").length;
      if (src != null) { seen.push(["script-src", src, `${rel}:${line}`]); continue; }
      const body = m[2];
      inlineScripts++;
      const h = sha256(body);
      if (!hashes.has(h)) hashes.set(h, `${rel}:${line}`);
      for (const [d, url, fn] of scriptTargets(body)) seen.push([d, url, `${rel}:${line} (${fn})`]);
      // A <script> written by document.write into a popup inherits this page's
      // policy, so it needs its own hash. Only a plain template body can be
      // hashed from source.
      const nested = /<script>([\s\S]*?)<\\\/script>/g;
      let n;
      while ((n = nested.exec(body))) {
        const nline = line + body.slice(0, n.index).split("\n").length - 1;
        if (/\\|\$\{/.test(n[1])) {
          problems.push(`${rel}:${nline}: script written at run time contains an escape or \${...}; its hash cannot be computed from source`);
          continue;
        }
        inlineScripts++;
        const nh = sha256(n[1]);
        if (!hashes.has(nh)) hashes.set(nh, `${rel}:${nline} (written into a popup)`);
      }
    }
    // Markup outside script blocks, with comments removed.
    const markup = text.replace(scriptRe, (all, a) => `<script${a}></script>`).replace(/<!--[\s\S]*?-->/g, "");
    const tagRe = /<([a-zA-Z][\w-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/g;
    while ((m = tagRe.exec(markup))) {
      const tag = m[1].toLowerCase();
      const attrs = parseAttrs(m[2] || "");
      for (const [k, v] of attrs) {
        if (v == null) continue;
        if (/^on[a-z]+$/.test(k)) {
          handlers++;
          const h = sha256(v);
          if (!hashes.has(h)) hashes.set(h, `${rel} ${k}="${v.slice(0, 40)}"`);
          continue;
        }
        if ((k === "href" || k === "src" || k === "action" || k === "formaction") && /^\s*javascript:/i.test(v)) {
          problems.push(`${rel}: <${tag} ${k}="javascript:..."> is blocked by this policy`);
          continue;
        }
        if (tag === "script") continue; // script src was checked above
        const d = directiveFor(tag, k, attrs);
        if (!d) continue;
        const urls = k === "srcset" ? v.split(",").map((s) => s.trim().split(/\s+/)[0]) : [v];
        for (const u of urls) seen.push([d, u, `${rel} <${tag} ${k}>`]);
      }
    }
  }

  for (const [d, url, where] of seen) {
    if (!allowed(url, sourcesFor(SITE.policy, d))) problems.push(`${where}: ${d} does not allow ${url.slice(0, 100)}`);
  }
  return { files, pages, inlineScripts, handlers, hashes, problems, seen };
}

function policyString(hashes) {
  return SITE.policy
    .map(([d, src]) => {
      let s = src.slice();
      if (d === "script-src" && hashes.size) s = s.concat(["'unsafe-hashes'"], [...hashes.keys()].sort());
      return [d, ...s].join(" ");
    })
    .join("; ");
}

// ---------------------------------------------------------------------- main
const r = scan();
if (args.has("--policy")) {
  console.log(policyString(r.hashes));
} else if (args.has("--nginx")) {
  const name = args.has("--enforce") ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only";
  console.log(`add_header ${name} "${policyString(r.hashes)}" always;`);
} else {
  const externals = [...new Set(r.seen.filter(([, u]) => /^https?:\/\//i.test(u.trim())).map(([d, u]) => `${d} ${new URL(u.trim()).origin}${new URL(u.trim()).pathname}`))].sort();
  console.log(`csp check: ${r.pages} pages, ${r.inlineScripts} inline scripts, ${r.handlers} inline handlers, ${r.hashes.size} distinct script hashes`);
  console.log("external fetch targets found in the pages:");
  for (const e of externals) console.log("  " + e);
  if (r.problems.length) {
    console.log(`FAIL: ${r.problems.length} problem(s)`);
    for (const p of r.problems) console.log("  " + p);
    process.exit(1);
  }
  console.log("PASS: every target is on the allow-list and every inline script is hashable");
}
