// Tests for the ?from= handling on suggest.html. Node built-ins only:
//   node --test tools/suggest-source.test.mjs
// Runs the page's own inline script against a small stand-in for the DOM.
// Text set with textContent is kept apart from markup set as HTML, so a value
// from the address bar that reaches the page as markup is caught.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = readFileSync(join(ROOT, "suggest.html"), "utf8");

// The one inline block that reads the address bar: from its comment to its end.
const block = page.match(/\/\/ Source page tracking via URL param\r?\n(\(function\(\)\{[\s\S]*?\r?\n\}\(\)\);)/);

function load(search) {
  const markup = [];
  class El {
    constructor() { this.style = {}; this.kids = []; this.value = ""; }
    set innerHTML(v) { markup.push(String(v)); }
    set outerHTML(v) { markup.push(String(v)); }
    insertAdjacentHTML(_where, v) { markup.push(String(v)); }
    setAttribute(k, v) { this[k] = v; }
    set textContent(v) { this.kids = [String(v)]; }
    get textContent() { return this.kids.map((k) => (typeof k === "string" ? k : k.textContent)).join(""); }
    append(...k) { this.kids.push(...k); }
    appendChild(k) { this.kids.push(k); return k; }
  }
  const ids = {};
  const document = {
    getElementById: (id) => (ids[id] ??= new El()),
    createElement: () => new El(),
    write: (v) => markup.push(String(v)),
  };
  vm.runInNewContext(block[1], { window: { location: { search } }, document, URLSearchParams });
  return { sent: document.getElementById("source-field").value, shown: document.getElementById("source-display").textContent, markup, ids };
}

// Every ?from= value the site's own links use, read from the pages.
function linkedNames(dir = ROOT, out = new Set()) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if ([".git", "node_modules", "pagefind"].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) linkedNames(p, out);
    else if (e.name.endsWith(".html")) {
      for (const m of readFileSync(p, "utf8").matchAll(/suggest(?:\.html)?\?from=([^"'&#\s]+)/g)) out.add(decodeURIComponent(m[1]));
    }
  }
  return out;
}

test("the address-bar script is found in suggest.html", () => {
  assert.ok(block, "block not found: update the marker in this test");
});

test("markup in ?from= is dropped: not shown, not sent, never set as HTML", () => {
  for (const bad of ["<b>x</b>", "<img src=x>", '"><i>x</i>', "framework<b>x</b>"]) {
    const r = load("?from=" + encodeURIComponent(bad));
    assert.deepEqual(r.markup, [], bad);
    assert.equal(r.sent, "direct", bad);
    assert.equal(r.shown, "", bad);
  }
});

test("an unknown or built-in object name counts as direct", () => {
  for (const s of ["", "?from=", "?from=direct", "?from=nope", "?from=Framework", "?from=constructor", "?from=__proto__", "?from=toString"]) {
    const r = load(s);
    assert.equal(r.sent, "direct", s);
    assert.equal(r.shown, "", s);
  }
});

test("a known page name is sent as is and shown with its label", () => {
  const r = load("?from=matrix");
  assert.equal(r.sent, "matrix");
  assert.equal(r.shown, "Referring page: KSA Matrix");
  assert.deepEqual(r.markup, []);
});

test("every ?from= name used by a link on the site is a known name", () => {
  const names = linkedNames();
  assert.ok(names.size > 0, "no ?from= links found");
  for (const n of names) assert.equal(load("?from=" + encodeURIComponent(n)).sent, n, `add '${n}' to sourceNames in suggest.html`);
});

test("the after-submit message still shows", () => {
  const r = load("?submitted=true");
  assert.equal(r.ids["form-container"].style.display, "none");
  assert.equal(r.ids["success-msg"].style.display, "block");
});
