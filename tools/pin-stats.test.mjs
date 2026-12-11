// Tests for tools/pin-stats.mjs. Node built-ins only: node --test tools/pin-stats.test.mjs
// Every test works on a throwaway copy of fixture pages in the OS temp dir and an
// injected fetch, so nothing here touches the network or the real pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { run, pinText, findTags, sri, EXIT } from "./pin-stats.mjs";

const URL_ = "https://stats.knowles.family/script.js";
const ORIGINS = ["https://site.example", "https://www.site.example"];
const LIVE = Buffer.from("(function(){/* umami v2 fixture */})();\n");
const LIVE_SRI = "sha384-" + createHash("sha384").update(LIVE).digest("base64");
const OLD_SRI = "sha384-" + createHash("sha384").update("old umami").digest("base64");

// Fixture pages. CRLF, a non-UTF-8 byte and an unrelated SRI script check that
// bytes outside the stats tag survive.
const PAGES = {
  "index.html": `<!doctype html>\n<html><head>\n<script defer src="${URL_}" data-website-id="abc"></script>\n</head><body><p>café</p></body></html>\n`,
  "sub/two.html": `<html>\r\n<script src="${URL_}" defer></script>\r\n<p>between</p>\r\n<script defer src="${URL_}" data-website-id="x" />\r\n</html>\r\n`,
  "stale.html": `<html>\n<script defer src='${URL_}' integrity='${OLD_SRI}' crossorigin='anonymous' data-website-id="abc"></script>\n<script src="https://cdn.example/lib.js" integrity="sha384-keepme" crossorigin="anonymous"></script>\n</html>\n`,
  "creds.html": `<html><script src="${URL_}" crossorigin="use-credentials"></script></html>`,
  "none.html": `<html><script src="https://stats.knowles.family/other.js"></script><p>no stats tag</p></html>`,
};

function site({ gate = "off" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pin-stats-"));
  mkdirSync(join(root, "tools"));
  mkdirSync(join(root, "sub"));
  for (const [p, t] of Object.entries(PAGES)) writeFileSync(join(root, p), t, "latin1");
  writeFileSync(join(root, "raw.html"), Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x3c, 0x2f, 0x70, 0x3e, 0x0a])); // invalid UTF-8, no tag
  const configPath = join(root, "tools", "stats-pin.json");
  writeFileSync(configPath, `{\n  "scriptUrl": "${URL_}",\n  "origins": ${JSON.stringify(ORIGINS)},\n  "gate": "${gate}"\n}\n`);
  return { root, configPath, done: () => rmSync(root, { recursive: true, force: true }) };
}

function snapshot(root) {
  const out = {};
  for (const p of [...Object.keys(PAGES), "raw.html", "tools/stats-pin.json"]) out[p] = readFileSync(join(root, p));
  return out;
}

// A fake fetch. Default: 200, JS, ACAO "*", the LIVE body. Override per test.
function fakeFetch(opts = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = (opts.route && opts.route(url, init)) || {};
    const status = r.status ?? opts.status ?? 200;
    const headers = { "content-type": "application/javascript; charset=utf-8", "access-control-allow-origin": "*", ...(opts.headers || {}), ...(r.headers || {}) };
    if (opts.acao === null) delete headers["access-control-allow-origin"];
    else if (opts.acao === "reflect") headers["access-control-allow-origin"] = init.headers.Origin;
    else if (opts.acao !== undefined) headers["access-control-allow-origin"] = opts.acao;
    const body = r.body ?? opts.body ?? LIVE;
    return {
      status,
      headers: { get: (n) => (headers[n.toLowerCase()] ?? null) },
      arrayBuffer: async () => Buffer.from(body),
    };
  };
  fn.calls = calls;
  return fn;
}

async function go(mode, s, fetchImpl) {
  const lines = [];
  const code = await run(mode, { root: s.root, configPath: s.configPath, fetchImpl, log: (l) => lines.push(l) });
  return { code, out: lines.join("\n") };
}

test("sri() is sha384 base64 of the raw bytes", () => {
  assert.equal(sri(LIVE), LIVE_SRI);
});

test("a tag without integrity gets integrity and crossorigin=anonymous", async () => {
  const s = site();
  try {
    const r = await go("update", s, fakeFetch());
    assert.equal(r.code, EXIT.OK, r.out);
    const t = readFileSync(join(s.root, "index.html"), "latin1");
    assert.ok(t.includes(`<script defer src="${URL_}" data-website-id="abc" integrity="${LIVE_SRI}" crossorigin="anonymous"></script>`), t);
    assert.match(r.out, /index\.html/);
    assert.equal((await go("check", s, fakeFetch())).code, EXIT.OK);
  } finally { s.done(); }
});

test("check detects a stale hash, names both 12-char prefixes, and writes nothing", async () => {
  const s = site();
  try {
    await go("update", s, fakeFetch({ body: Buffer.from("old umami") }));
    const before = snapshot(s.root);
    const r = await go("check", s, fakeFetch());
    assert.equal(r.code, EXIT.STALE);
    assert.ok(r.out.includes("old " + OLD_SRI.slice(0, 7 + 12) + "..."), r.out);
    assert.ok(r.out.includes("new " + LIVE_SRI.slice(0, 7 + 12) + "..."), r.out);
    assert.ok(!r.out.includes(LIVE_SRI) && !r.out.includes(OLD_SRI), "full hashes must not be printed");
    assert.deepEqual(snapshot(s.root), before);
    const u = await go("update", s, fakeFetch());
    assert.equal(u.code, EXIT.OK);
    assert.equal((await go("check", s, fakeFetch())).code, EXIT.OK);
  } finally { s.done(); }
});

test("missing CORS header: both modes refuse with exit 2, print what they saw, leave pages untouched", async () => {
  const s = site();
  try {
    const before = snapshot(s.root);
    for (const mode of ["check", "update", "enable-gate"]) {
      const r = await go(mode, s, fakeFetch({ acao: null }));
      assert.equal(r.code, EXIT.REFUSED, mode);
      assert.match(r.out, /Access-Control-Allow-Origin \(absent\)/);
      assert.deepEqual(snapshot(s.root), before, mode);
    }
  } finally { s.done(); }
});

test("CORS header for another origin refuses and quotes the header", async () => {
  const s = site();
  try {
    const before = snapshot(s.root);
    const r = await go("update", s, fakeFetch({ acao: "https://evil.example" }));
    assert.equal(r.code, EXIT.REFUSED);
    assert.match(r.out, /saw Access-Control-Allow-Origin "https:\/\/evil\.example"/);
    assert.deepEqual(snapshot(s.root), before);
  } finally { s.done(); }
});

test("CORS header that covers only the apex refuses when www is also a page origin", async () => {
  const s = site();
  try {
    const r = await go("update", s, fakeFetch({ acao: ORIGINS[0] }));
    assert.equal(r.code, EXIT.REFUSED);
    assert.match(r.out, /does not cover https:\/\/www\.site\.example/);
  } finally { s.done(); }
});

test("a reflected origin is accepted, and the Origin header is sent per origin", async () => {
  const s = site();
  try {
    const f = fakeFetch({ acao: "reflect" });
    const r = await go("update", s, f);
    assert.equal(r.code, EXIT.OK, r.out);
    assert.deepEqual(f.calls.map((c) => c.init.headers.Origin), ORIGINS);
    assert.ok(f.calls.every((c) => c.init.redirect === "manual"));
  } finally { s.done(); }
});

test("a redirect to another host refuses and touches nothing", async () => {
  const s = site();
  try {
    const before = snapshot(s.root);
    const f = fakeFetch({ route: (u) => (u === URL_ ? { status: 302, headers: { location: "https://cdn.evil.example/script.js" } } : null) });
    const r = await go("update", s, f);
    assert.equal(r.code, EXIT.REFUSED);
    assert.match(r.out, /redirect to another host refused/);
    assert.deepEqual(snapshot(s.root), before);
  } finally { s.done(); }
});

test("a same-host https redirect is followed; a downgrade to http is refused", async () => {
  const s = site();
  try {
    const ok = fakeFetch({ route: (u) => (u === URL_ ? { status: 301, headers: { location: "/script.js?v=2" } } : null) });
    assert.equal((await go("update", s, ok)).code, EXIT.OK);
    const down = fakeFetch({ route: (u) => (u === URL_ ? { status: 301, headers: { location: "http://stats.knowles.family/script.js" } } : null) });
    assert.equal((await go("check", s, down)).code, EXIT.REFUSED);
  } finally { s.done(); }
});

test("non-200, empty body, non-JavaScript content type, and a network error all refuse", async () => {
  const s = site();
  try {
    const before = snapshot(s.root);
    const cases = [
      [fakeFetch({ status: 404 }), /HTTP 404/],
      [fakeFetch({ body: Buffer.alloc(0) }), /empty body/],
      [fakeFetch({ headers: { "content-type": "text/html; charset=utf-8" } }), /not JavaScript: Content-Type "text\/html; charset=utf-8"/],
      [fakeFetch({ headers: { "content-type": "" } }), /not JavaScript/],
      [async () => { throw new Error("ENOTFOUND"); }, /could not fetch .*ENOTFOUND/],
    ];
    for (const [f, re] of cases) {
      const r = await go("update", s, f);
      assert.equal(r.code, EXIT.REFUSED, r.out);
      assert.match(r.out, re);
    }
    assert.deepEqual(snapshot(s.root), before);
  } finally { s.done(); }
});

test("a script that differs by origin refuses", async () => {
  const s = site();
  try {
    const f = fakeFetch({ route: (u, init) => (init.headers.Origin === ORIGINS[1] ? { body: Buffer.from("different") } : null) });
    const r = await go("update", s, f);
    assert.equal(r.code, EXIT.REFUSED);
    assert.match(r.out, /differs by origin/);
  } finally { s.done(); }
});

test("update is idempotent: a second run changes no file and no byte", async () => {
  const s = site();
  try {
    await go("update", s, fakeFetch());
    const once = snapshot(s.root);
    const r = await go("update", s, fakeFetch());
    assert.equal(r.code, EXIT.OK);
    assert.match(r.out, /0 file\(s\) changed/);
    assert.deepEqual(snapshot(s.root), once);
  } finally { s.done(); }
});

test("a page with two tags gets both pinned (self-closing form kept)", async () => {
  const s = site();
  try {
    await go("update", s, fakeFetch());
    const t = readFileSync(join(s.root, "sub/two.html"), "latin1");
    assert.equal(findTags(t, URL_).length, 2);
    assert.ok(t.includes(`<script src="${URL_}" defer integrity="${LIVE_SRI}" crossorigin="anonymous"></script>`), t);
    assert.ok(t.includes(`<script defer src="${URL_}" data-website-id="x" integrity="${LIVE_SRI}" crossorigin="anonymous" />`), t);
  } finally { s.done(); }
});

test("nothing outside the stats tags changes, byte for byte", async () => {
  const s = site();
  try {
    const before = snapshot(s.root);
    await go("update", s, fakeFetch());
    const after = snapshot(s.root);
    // Cut every stats opening tag out of both versions; the rest must be identical.
    const strip = (buf) => {
      const t = buf.toString("latin1");
      let out = "", at = 0;
      for (const tag of findTags(t, URL_)) { out += t.slice(at, tag.index) + "<TAG>"; at = tag.index + tag.length; }
      return out + t.slice(at);
    };
    for (const p of Object.keys(before)) assert.equal(strip(after[p]), strip(before[p]), p);
    assert.deepEqual(after["raw.html"], before["raw.html"]);
    assert.deepEqual(after["none.html"], before["none.html"]);
    assert.deepEqual(after["tools/stats-pin.json"], before["tools/stats-pin.json"]);
    const stale = after["stale.html"].toString("latin1");
    assert.ok(stale.includes(`integrity="sha384-keepme"`), "the other SRI script is untouched");
    assert.ok(stale.includes(`integrity='${LIVE_SRI}'`), "quote style kept");
    assert.ok(after["sub/two.html"].toString("latin1").includes("\r\n<p>between</p>\r\n"), "CRLF kept");
  } finally { s.done(); }
});

test("crossorigin=use-credentials fails check and is set to anonymous by update", async () => {
  const s = site();
  try {
    const t = PAGES["creds.html"];
    const pinned = pinText(t, URL_, LIVE_SRI);
    assert.equal(pinned, `<html><script src="${URL_}" crossorigin="anonymous" integrity="${LIVE_SRI}"></script></html>`);
    await go("update", s, fakeFetch());
    writeFileSync(join(s.root, "creds.html"), `<html><script src="${URL_}" crossorigin="use-credentials" integrity="${LIVE_SRI}"></script></html>`);
    const r = await go("check", s, fakeFetch());
    assert.equal(r.code, EXIT.STALE);
    assert.match(r.out, /creds\.html:1: crossorigin "use-credentials"/);
  } finally { s.done(); }
});

test("gate is a no-op when off (no fetch), and checks when on", async () => {
  const off = site({ gate: "off" });
  try {
    const f = fakeFetch();
    const r = await go("gate", off, f);
    assert.equal(r.code, EXIT.OK);
    assert.equal(f.calls.length, 0);
    assert.match(r.out, /OFF/);
  } finally { off.done(); }
  const on = site({ gate: "on" });
  try {
    assert.equal((await go("gate", on, fakeFetch())).code, EXIT.STALE, "unpinned pages fail the gate");
    assert.equal((await go("gate", on, fakeFetch({ acao: null }))).code, EXIT.REFUSED);
    await go("update", on, fakeFetch());
    assert.equal((await go("gate", on, fakeFetch())).code, EXIT.OK);
  } finally { on.done(); }
});

test("enable-gate refuses on unpinned pages, then flips only the gate value", async () => {
  const s = site();
  try {
    const cfgBefore = readFileSync(s.configPath, "utf8");
    assert.equal((await go("enable-gate", s, fakeFetch())).code, EXIT.STALE);
    assert.equal(readFileSync(s.configPath, "utf8"), cfgBefore);
    await go("update", s, fakeFetch());
    assert.equal((await go("enable-gate", s, fakeFetch())).code, EXIT.OK);
    assert.equal(readFileSync(s.configPath, "utf8"), cfgBefore.replace('"gate": "off"', '"gate": "on"'));
  } finally { s.done(); }
});

test("a config error is exit 1, not a pass", async () => {
  const s = site();
  try {
    writeFileSync(s.configPath, `{"scriptUrl": "${URL_}", "origins": ["https://site.example/"], "gate": "off"}`);
    assert.equal((await go("gate", s, fakeFetch())).code, EXIT.STALE);
  } finally { s.done(); }
});
