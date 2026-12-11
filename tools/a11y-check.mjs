#!/usr/bin/env node
//
// a11y-check.mjs: automated WCAG 2.2 A/AA regression check for every page in
// _nav/pages.txt (PE-536).
//
// Two layers:
//   STATIC    always runs. Reads the HTML and CSS: lang, unique titles, skip
//             link and its target, one h1, heading order, img alt, iframe
//             title, svg role=img names, form labels, positive tabindex,
//             duplicate ids, empty spacer paragraphs, zoom-blocking viewport,
//             endless animations, the new-tab hint rule, and theme token
//             contrast (text 4.5:1, input boundary 3:1) in both themes.
//   RENDERED  runs when a Chrome or Chromium binary is found. Serves the repo
//             on 127.0.0.1, blocks every other host, and drives the browser
//             over the DevTools protocol (Node's built-in WebSocket, no
//             packages) at 1280px and 320px in light and dark, with reduced
//             motion. Checks text contrast from computed colours, target size
//             (2.5.8, with the spacing and inline exceptions), reflow at 320px,
//             a visible change on focus for every tabbable element, focus not
//             hidden under sticky or fixed bars (2.4.11), focusable things
//             that are invisible, accessible names, required ARIA states,
//             the "opens in a new tab" hint on target=_blank links, and text
//             spacing (1.4.12) at 320px.
//
// Usage:  node tools/a11y-check.mjs                 static + rendered (if a browser is found)
//         node tools/a11y-check.mjs --static        static only
//         node tools/a11y-check.mjs --require-browser   fail if no browser is found
//         node tools/a11y-check.mjs --root DIR      check another checkout (e.g. an old commit)
//         node tools/a11y-check.mjs --page FILE     limit to one page (repeatable)
//         CHROME=/path/to/chrome node tools/a11y-check.mjs
//
// Exit 0 when nothing fails, 1 when anything does. Every failure names the
// page, the configuration and the element.
//
// Node built-ins only (Node 22 or later for the global WebSocket). No
// dependencies, nothing installed, nothing fetched. Not wired into any deploy.

import { readFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, join, resolve, extname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };
const ROOT = resolve(opt('--root') || join(dirname(fileURLToPath(import.meta.url)), '..'));
const STATIC_ONLY = argv.includes('--static');
const REQUIRE_BROWSER = argv.includes('--require-browser');
const ONLY = argv.flatMap((a, i) => (a === '--page' ? [argv[i + 1]] : []));

const failures = [];
const fail = (page, cfg, rule, msg) => failures.push({ page, cfg, rule, msg });

// Known, deliberate exceptions. Each one is printed as KNOWN on every run so
// it stays visible; it does not fail the check. Keep this list short, specific
// and explained. Anything not on it fails.
const KNOWN = [
  { rule: '1.4.11', msg: /^a "\u221e": contrast/, why: 'footer easter-egg link (opacity 0.3) on index and framework; left for Rob to decide (PE-536)' },
  { rule: '1.4.11', msg: /^span "\u25a0": contrast/, why: 'program.html colour-key swatches: they must match the tile colours they key, so a fix is a palette decision (PE-536)' },
];

// ---------------------------------------------------------------------------
// Page list: the same manifest tools/build-nav.sh reads.
// ---------------------------------------------------------------------------
function loadPages() {
  const txt = readFileSync(join(ROOT, '_nav/pages.txt'), 'utf8');
  const pages = [];
  for (const raw of txt.split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const [kind, path] = line.split(/\s+/);
    if (kind === 'page') pages.push(path);
  }
  return ONLY.length ? pages.filter((p) => ONLY.includes(p)) : pages;
}

// ---------------------------------------------------------------------------
// Colour maths (WCAG 2.x relative luminance).
// ---------------------------------------------------------------------------
function parseHex(h) {
  h = h.trim().replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function lum([r, g, b]) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function ratio(a, b) {
  const A = lum(a), B = lum(b);
  return (Math.max(A, B) + 0.05) / (Math.min(A, B) + 0.05);
}

// ---------------------------------------------------------------------------
// STATIC layer
// ---------------------------------------------------------------------------
const stripScripts = (s) => s
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<script\b[\s\S]*?<\/script>/gi, '')
  .replace(/<style\b[\s\S]*?<\/style>/gi, '');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : null;
};

function themeTokens(css) {
  const out = { light: {}, dark: {} };
  for (const theme of ['light', 'dark']) {
    const re = new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`, 'g');
    let m;
    while ((m = re.exec(css))) {
      for (const decl of m[1].split(';')) {
        const d = decl.match(/^\s*(--[\w-]+)\s*:\s*(.+?)\s*$/);
        if (d) out[theme][d[1]] = d[2];
      }
    }
  }
  return out;
}

function staticChecks(pages) {
  const sharedCss = readFileSync(join(ROOT, 'assets/ita.css'), 'utf8');
  const base = themeTokens(sharedCss);
  const titles = new Map();

  // The new-tab hint is one shared rule; if it goes, every page loses it.
  if (!/a\[target="_blank"\]::after\s*\{[^}]*content:\s*""\s*\/\s*"[^"]*new tab[^"]*"/.test(sharedCss))
    fail('assets/ita.css', 'static', '2.4.4', 'the a[target="_blank"]::after "opens in a new tab" rule is missing');
  if (!/prefers-reduced-motion:\s*reduce/.test(sharedCss))
    fail('assets/ita.css', 'static', '2.3.3', 'no prefers-reduced-motion rule');

  for (const page of pages) {
    const file = join(ROOT, page);
    if (!existsSync(file)) { fail(page, 'static', 'manifest', 'listed in _nav/pages.txt but missing'); continue; }
    const raw = readFileSync(file, 'utf8');
    const html = stripScripts(raw);
    const css = [...raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');

    // 3.1.1 language of page
    const htmlTag = html.match(/<html\b[^>]*>/i);
    if (!htmlTag || !(attr(htmlTag[0], 'lang') || '').trim()) fail(page, 'static', '3.1.1', '<html> has no lang');

    // 2.4.2 page titled, and unique across the site
    const t = (raw.match(/<title>([\s\S]*?)<\/title>/i) || [])[1];
    if (!t || !t.trim()) fail(page, 'static', '2.4.2', 'missing or empty <title>');
    else if (titles.has(t.trim())) fail(page, 'static', '2.4.2', `same <title> as ${titles.get(t.trim())}`);
    else titles.set(t.trim(), page);

    // 1.4.4 resize text: zoom must not be blocked
    const vp = html.match(/<meta\s+name="viewport"[^>]*>/i);
    if (vp && /user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*(0?\.\d+|1(\.0+)?)\b/i.test(vp[0]))
      fail(page, 'static', '1.4.4', 'viewport meta blocks zoom');

    // 2.4.1 bypass blocks: first link in <body> is a skip link to an id that exists
    const body = html.slice(html.search(/<body\b/i));
    const firstFocusable = body.match(/<(a\s[^>]*href|button|input|select|textarea)\b[^>]*>/i);
    const skip = firstFocusable && attr(firstFocusable[0], 'href');
    if (!skip || !skip.startsWith('#')) fail(page, 'static', '2.4.1', 'first focusable element is not a skip link');
    else if (!new RegExp(`\\sid="${skip.slice(1)}"`).test(html)) fail(page, 'static', '2.4.1', `skip link target ${skip} not found`);
    if (!/<main\b/i.test(html)) fail(page, 'static', '1.3.1', 'no <main> landmark');

    // 1.3.1 / 2.4.6 headings: one h1, no skipped levels in the static markup
    const heads = [...html.matchAll(/<h([1-6])\b/gi)].map((m) => +m[1]);
    const h1s = heads.filter((h) => h === 1).length;
    if (h1s !== 1) fail(page, 'static', '1.3.1', `expected one <h1>, found ${h1s}`);
    for (let i = 1; i < heads.length; i++)
      if (heads[i] > heads[i - 1] + 1) { fail(page, 'static', '1.3.1', `heading level skips from h${heads[i - 1]} to h${heads[i]}`); break; }

    // 1.1.1 text alternatives
    for (const m of html.matchAll(/<img\b[^>]*>/gi)) if (attr(m[0], 'alt') === null) fail(page, 'static', '1.1.1', `<img> without alt: ${m[0].slice(0, 80)}`);
    for (const m of html.matchAll(/<iframe\b[^>]*>/gi)) if (!(attr(m[0], 'title') || '').trim()) fail(page, 'static', '4.1.2', 'iframe without title');
    for (const m of html.matchAll(/<svg\b[^>]*>/gi))
      if (attr(m[0], 'role') === 'img' && !attr(m[0], 'aria-label') && !attr(m[0], 'aria-labelledby')) fail(page, 'static', '1.1.1', 'svg role=img without a name');

    // 2.4.3 focus order: no positive tabindex
    for (const m of html.matchAll(/\stabindex\s*=\s*"?(\d+)/gi)) if (+m[1] > 0) fail(page, 'static', '2.4.3', `tabindex="${m[1]}"`);

    // 4.1.1-era hygiene that still breaks label and aria references: duplicate ids
    const ids = new Map();
    for (const m of html.matchAll(/\sid="([^"]+)"/g)) ids.set(m[1], (ids.get(m[1]) || 0) + 1);
    for (const [id, n] of ids) if (n > 1) fail(page, 'static', '1.3.1', `id="${id}" used ${n} times`);

    // 1.3.1 / 3.3.2 every form control has a label
    const labelFor = new Set([...html.matchAll(/<label\b[^>]*\sfor="([^"]+)"/gi)].map((m) => m[1]));
    let depth = 0;
    for (const m of html.matchAll(/<(\/?)(label|input|select|textarea)\b[^>]*>/gi)) {
      const [tag, close, name] = m;
      if (name.toLowerCase() === 'label') { depth += close ? -1 : 1; continue; }
      if (close) continue;
      const type = (attr(tag, 'type') || '').toLowerCase();
      if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
      if (attr(tag, 'aria-hidden') === 'true' && attr(tag, 'tabindex') === '-1') continue; // honeypot
      const id = attr(tag, 'id');
      if (depth > 0 || (id && labelFor.has(id)) || attr(tag, 'aria-label') || attr(tag, 'aria-labelledby')) continue;
      fail(page, 'static', '3.3.2', `<${name}${id ? ' id=' + id : ''}> has no label`);
    }

    // Spacing done with empty paragraphs
    const empties = (html.match(/<p\b[^>]*>\s*(&nbsp;|\u00a0)?\s*<\/p>/gi) || []).length;
    if (empties) fail(page, 'static', '1.3.1', `${empties} empty <p> used for spacing`);

    // 2.2.2 pause, stop, hide: nothing loops forever on its own
    for (const m of css.matchAll(/animation\s*:[^;}]*\binfinite\b/gi)) fail(page, 'static', '2.2.2', `endless animation: ${m[0]}`);

    // Token contrast, both themes, with this page's palette overrides applied
    const own = themeTokens(css);
    for (const theme of ['light', 'dark']) {
      const tok = { ...base[theme], ...own[theme] };
      const hex = (k) => (tok[k] && parseHex(tok[k])) || null;
      const grounds = ['--bg', '--bg2', '--bg3'].filter(hex);
      for (const fg of ['--fg', '--fg2', '--fg3', '--fg4', '--accent']) {
        if (!hex(fg)) continue;
        for (const bg of grounds) {
          const r = ratio(hex(fg), hex(bg));
          if (r < 4.5) fail(page, theme, '1.4.3', `token ${fg} ${tok[fg]} on ${bg} ${tok[bg]} is ${r.toFixed(2)}:1`);
        }
      }
      if (hex('--border-ui')) for (const bg of ['--bg', '--bg2']) {
        if (!hex(bg)) continue;
        const r = ratio(hex('--border-ui'), hex(bg));
        if (r < 3) fail(page, theme, '1.4.11', `--border-ui ${tok['--border-ui']} on ${bg} is ${r.toFixed(2)}:1`);
      } else fail(page, theme, '1.4.11', '--border-ui token not defined');
    }
  }
  const sharedAnim = sharedCss.match(/animation\s*:[^;}]*\binfinite\b/gi);
  if (sharedAnim) fail('assets/ita.css', 'static', '2.2.2', `endless animation: ${sharedAnim[0]}`);
}

// ---------------------------------------------------------------------------
// RENDERED layer
// ---------------------------------------------------------------------------
function findChrome() {
  const cands = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'];
  return cands.find((c) => c && existsSync(c)) || null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.pdf': 'application/pdf', '.txt': 'text/plain', '.xml': 'application/xml' };

// Static server with the site's clean URLs (/framework -> framework.html).
function serve() {
  return new Promise((ok) => {
    const srv = createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let f = resolve(join(ROOT, p));
      if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
      if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
      else if (!existsSync(f) && existsSync(f + '.html')) f += '.html';
      if (!existsSync(f) || f.includes(sep + '.git' + sep)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': MIME[extname(f)] || 'application/octet-stream' });
      res.end(readFileSync(f));
    });
    srv.listen(0, '127.0.0.1', () => ok(srv));
  });
}

async function launch(chrome) {
  const profile = mkdtempSync(join(tmpdir(), 'ita-a11y-'));
  const proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-extensions',
    '--disable-sync', '--hide-scrollbars', '--mute-audio', `--user-data-dir=${profile}`,
    // Only the local server resolves: the analytics, feedback and form hosts
    // (and anything else off-site) fail fast, so nothing leaves this machine.
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((ok, bad) => {
    let buf = '';
    const t = setTimeout(() => bad(new Error('browser did not start')), 20000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(t); ok(m[1]); }
    });
    proc.on('exit', () => bad(new Error('browser exited at start')));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let seq = 0;
  const waits = new Map(), listeners = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && waits.has(msg.id)) {
      const { ok, bad } = waits.get(msg.id); waits.delete(msg.id);
      msg.error ? bad(new Error(msg.error.message)) : ok(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, bad) => {
    const id = ++seq; waits.set(id, { ok, bad });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const once = (method, sessionId, ms = 30000) => new Promise((ok) => {
    const t = setTimeout(() => ok(null), ms);
    const l = (m) => { if (m.method === method && m.sessionId === sessionId) { clearTimeout(t); listeners.splice(listeners.indexOf(l), 1); ok(m); } };
    listeners.push(l);
  });
  const close = () => { try { ws.close(); } catch { } proc.kill('SIGKILL'); try { rmSync(profile, { recursive: true, force: true }); } catch { } };
  return { send, once, close };
}

// Runs inside the page. Returns a list of [rule, message] pairs.
// Kept self-contained: it is serialised and evaluated by the browser.
function inPageAudit(width) {
  // Reduced motion sets a 0.01ms transition on every property, so a style
  // change (focus, hover) reads its old value until a frame passes. Switch
  // transitions off for the audit so every computed style is the settled one.
  const still = document.createElement('style');
  still.textContent = '*,*::before,*::after{transition:none!important}';
  document.head.appendChild(still);
  const out = [];
  const add = (rule, el, msg) => out.push([rule, `${describe(el)}: ${msg}`]);
  function describe(el) {
    if (!el || !el.tagName) return String(el);
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) s += '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.');
    const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return txt ? `${s} "${txt}"` : s;
  }
  const parse = (c) => {
    const m = c && c.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/);
    if (!m) return null;
    let a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4];
    return [+m[1], +m[2], +m[3], a];
  };
  const blend = (top, under) => { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1); };
  const L = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const cr = (a, b) => { const A = L(a), B = L(b); return (Math.max(A, B) + 0.05) / (Math.min(A, B) + 0.05); };
  const visible = (el) => el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : !!el.getClientRects().length;
  const vhidden = (el) => { for (let e = el; e && e !== document.body; e = e.parentElement) { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); if ((r.width <= 1 && r.height <= 1) || cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)') return true; } return false; };

  // Effective background: walk up compositing translucent grounds. A
  // background image or gradient on the way makes the answer unknown.
  function ground(el) {
    const stack = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parse(cs.backgroundColor);
      if (c && c[3] > 0) { stack.push(c); if (c[3] >= 1) break; }
    }
    let g = [255, 255, 255, 1];
    for (let i = stack.length - 1; i >= 0; i--) g = blend(stack[i], g);
    return g;
  }
  const opacityOf = (el) => { let o = 1; for (let e = el; e; e = e.parentElement) o *= parseFloat(getComputedStyle(e).opacity); return o; };

  // --- 1.4.3 text contrast ---------------------------------------------------
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue.trim()) continue;
    if (/^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\s]+$/u.test(n.nodeValue)) continue; // emoji glyphs carry their own colours
    const el = n.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    if (el.closest('script,style,noscript,.ita-search-overlay,[aria-hidden="true"] kbd')) continue;
    if (!visible(el) || vhidden(el)) continue;
    if (el.closest('button[disabled],input[disabled],select[disabled],textarea[disabled]')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color); if (!fg) continue;
    const g = ground(el); if (!g) continue;
    const op = opacityOf(el);
    const shown = blend([fg[0], fg[1], fg[2], fg[3] * op], g);
    const ratio = cr(shown, g);
    const px = parseFloat(cs.fontSize), bold = parseInt(cs.fontWeight, 10) >= 700;
    // A run of symbols with no letters or digits (stars, swatches, arrows) is
    // a graphic, held to the 3:1 of 1.4.11; words are text, 4.5:1 or 3:1 large.
    const glyph = !/[\p{L}\p{N}]/u.test(el.textContent);
    const need = (glyph || px >= 24 || (bold && px >= 18.66)) ? 3 : 4.5;
    if (ratio < need - 0.005) add(glyph ? '1.4.11' : '1.4.3', el, `contrast ${ratio.toFixed(2)}:1, needs ${need}:1`);
  }

  // Interactive targets
  const TARGET = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=switch],[role=tab],[role=checkbox],[tabindex]:not([tabindex="-1"])';
  const targets = [...document.querySelectorAll(TARGET)].filter((e) => visible(e) && !vhidden(e) && e.getClientRects().length);

  // --- 2.5.8 target size (minimum) ----------------------------------------
  const rects = targets.map((e) => e.getBoundingClientRect());
  const inline = (e) => {
    if (getComputedStyle(e).display !== 'inline') return false;
    const p = e.parentElement; if (!p) return false;
    return (p.innerText || '').trim().length > (e.innerText || '').trim().length + 1;
  };
  targets.forEach((e, i) => {
    const r = rects[i];
    if (r.width >= 24 && r.height >= 24) return;
    if (inline(e)) return;
    if (e.closest('.ita-search-overlay')) return;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const small = (j) => rects[j].width < 24 || rects[j].height < 24;
    for (let j = 0; j < targets.length; j++) {
      if (j === i || targets[j].contains(e) || e.contains(targets[j])) continue;
      const q = rects[j];
      // distance from this target's centre to the other target's box, or to its circle
      const dx = Math.max(q.left - cx, 0, cx - q.right), dy = Math.max(q.top - cy, 0, cy - q.bottom);
      const qx = q.left + q.width / 2, qy = q.top + q.height / 2;
      const hitBox = Math.hypot(dx, dy) < 12;
      const hitCircle = small(j) && !inline(targets[j]) && Math.hypot(qx - cx, qy - cy) < 24;
      if (hitBox || hitCircle) { add('2.5.8', e, `${r.width.toFixed(1)}x${r.height.toFixed(1)}px target crowded by ${describe(targets[j])}`); return; }
    }
  });

  // --- 1.4.10 reflow ---------------------------------------------------------
  if (width <= 320 && document.documentElement.scrollWidth > window.innerWidth + 1)
    add('1.4.10', document.documentElement, `page scrolls sideways at ${width}px (scrollWidth ${document.documentElement.scrollWidth})`);

  // --- 4.1.2 name, role, value ------------------------------------------------
  const nameOf = (e) => {
    const lb = e.getAttribute('aria-labelledby');
    if (lb) return lb.split(/\s+/).map((id) => (document.getElementById(id) || {}).textContent || '').join(' ').trim();
    if (e.getAttribute('aria-label')) return e.getAttribute('aria-label').trim();
    if (e.labels && e.labels.length) return [...e.labels].map((l) => l.textContent).join(' ').trim();
    if (e.tagName === 'INPUT' && ['submit', 'button'].includes(e.type)) return e.value;
    return (e.textContent || '').trim() || (e.getAttribute('title') || '').trim() || (e.querySelector('img[alt]') || {}).alt || '';
  };
  for (const e of targets) if (!nameOf(e)) add('4.1.2', e, 'no accessible name');
  // 2.5.3 label in name: an aria-label must contain the words a sighted user sees
  const norm = (t) => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  for (const e of targets) {
    const al = e.getAttribute('aria-label');
    const seen = norm(e.innerText);
    if (al && seen && !norm(al).includes(seen)) add('2.5.3', e, `aria-label "${al}" does not contain the visible label "${e.innerText.trim()}"`);
  }
  for (const e of document.querySelectorAll('[role=switch],[role=checkbox]')) if (!e.hasAttribute('aria-checked')) add('4.1.2', e, `role=${e.getAttribute('role')} without aria-checked`);
  for (const e of document.querySelectorAll('[role=tab]')) if (!e.hasAttribute('aria-selected')) add('4.1.2', e, 'role=tab without aria-selected');
  for (const e of document.querySelectorAll('[aria-labelledby],[aria-describedby],[aria-controls]'))
    for (const a of ['aria-labelledby', 'aria-describedby', 'aria-controls'])
      for (const id of (e.getAttribute(a) || '').split(/\s+/).filter(Boolean))
        if (!document.getElementById(id)) add('4.1.2', e, `${a} points at missing id "${id}"`);
  for (const e of document.querySelectorAll('[aria-hidden="true"]'))
    for (const f of e.querySelectorAll('a[href],button,input,select,textarea,[tabindex]'))
      if (f.tabIndex >= 0 && visible(f)) add('4.1.2', f, 'focusable inside aria-hidden="true"');

  // --- 2.4.4 new-tab links say so --------------------------------------------
  for (const a of document.querySelectorAll('a[target="_blank"]')) {
    if (!visible(a)) continue;
    const after = getComputedStyle(a, '::after').content || '';
    const label = (a.getAttribute('aria-label') || '') + ' ' + (a.textContent || '');
    if (!/new tab|new window/i.test(after + ' ' + label)) add('2.4.4', a, 'opens a new tab without saying so');
  }

  // --- 2.4.7 focus visible, 2.4.11 focus not obscured -------------------------
  const tabbable = [...document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]')]
    .filter((e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length && !e.closest('[inert]'));
  const snap = (e) => { const c = getComputedStyle(e); return [c.outlineStyle + c.outlineWidth + c.outlineColor, c.boxShadow, c.borderColor, c.backgroundColor, c.color, c.textDecorationLine].join('|'); };
  for (const e of tabbable) {
    const before = snap(e);
    e.focus();
    if (document.activeElement !== e) continue; // not actually focusable (hidden, inert)
    if (!visible(e)) { add('2.4.7', e, 'takes focus while invisible'); e.blur(); continue; }
    if (snap(e) === before) add('2.4.7', e, 'no visible change on focus');
    const r = e.getBoundingClientRect();
    if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) {
      const pts = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 2, r.top + 2], [r.right - 2, r.top + 2], [r.left + 2, r.bottom - 2], [r.right - 2, r.bottom - 2]];
      let shown = 0, by = null;
      for (const [x, y] of pts) {
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
        const h = document.elementFromPoint(x, y);
        if (h && (h === e || e.contains(h) || h.contains(e))) shown++; else if (h) by = h;
      }
      if (!shown && by) add('2.4.11', e, `focused but hidden under ${describe(by)}`);
    }
    e.blur();
  }
  still.remove();
  return out;
}

// 1.4.12 text spacing: apply the user stylesheet the criterion names and look
// for text that is cut off or a page that now scrolls sideways.
async function spacingAudit() {
  const st = document.createElement('style');
  st.textContent = '*{line-height:1.5!important;letter-spacing:0.12em!important;word-spacing:0.16em!important}p{margin-bottom:2em!important}';
  document.head.appendChild(st);
  // Under reduced motion every property still "transitions" over 0.01ms, so
  // computed styles read the old values until a frame has passed.
  await new Promise((r) => setTimeout(r, 150));
  const out = [];
  for (const e of document.querySelectorAll('body *')) {
    if (!e.getClientRects().length || !e.textContent.trim() || e.closest('.ita-search-overlay')) continue;
    const cs = getComputedStyle(e);
    const cut = (v) => v === 'hidden' || v === 'clip';
    const y = cut(cs.overflowY) && e.clientHeight > 2 && e.scrollHeight > e.clientHeight + 2;
    const x = cut(cs.overflowX) && e.clientWidth > 2 && e.scrollWidth > e.clientWidth + 2 && cs.textOverflow !== 'ellipsis';
    if (x || y) out.push(['1.4.12', `${e.tagName.toLowerCase()}${e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/)[0] : ''} "${e.textContent.trim().slice(0, 40)}": text cut off with text spacing applied`]);
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 1)
    out.push(['1.4.12', `page scrolls sideways with text spacing applied (scrollWidth ${document.documentElement.scrollWidth})`]);
  st.remove();
  return out;
}

async function renderedChecks(pages, chrome) {
  const srv = await serve();
  const port = srv.address().port;
  const b = await launch(chrome);
  try {
    const { targetId } = await b.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await b.send('Target.attachToTarget', { targetId, flatten: true });
    const s = (m, p) => b.send(m, p, sessionId);
    await s('Page.enable');
    await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    let themeScript = null;
    for (const theme of ['light', 'dark']) {
      if (themeScript) await s('Page.removeScriptToEvaluateOnNewDocument', { identifier: themeScript });
      ({ identifier: themeScript } = await s('Page.addScriptToEvaluateOnNewDocument',
        { source: `try{localStorage.setItem('ita-theme',${JSON.stringify(theme)})}catch(e){}` }));
      for (const width of [1280, 320]) {
        await s('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
        for (const page of pages) {
          const url = `http://127.0.0.1:${port}/${page}`;
          const loaded = b.once('Page.loadEventFired', sessionId);
          await s('Page.navigate', { url });
          await loaded;
          await new Promise((r) => setTimeout(r, 300)); // let deferred scripts and client-rendered sections paint
          const res = await s('Runtime.evaluate', { expression: `(${inPageAudit.toString()})(${width})`, returnByValue: true });
          if (res.exceptionDetails) { fail(page, `${theme} ${width}px`, 'harness', res.exceptionDetails.exception?.description || res.exceptionDetails.text); continue; }
          for (const [rule, msg] of res.result.value) fail(page, `${theme} ${width}px`, rule, msg);
          if (theme === 'light' && width === 320) {
            const sp = await s('Runtime.evaluate', { expression: `(${spacingAudit.toString()})()`, returnByValue: true, awaitPromise: true });
            if (sp.exceptionDetails) fail(page, 'text spacing', 'harness', sp.exceptionDetails.text);
            else for (const [rule, msg] of sp.result.value) fail(page, 'light 320px text spacing', rule, msg);
          }
        }
      }
    }
  } finally {
    b.close();
    srv.close();
  }
}

// ---------------------------------------------------------------------------
const pages = loadPages();
staticChecks(pages);
let rendered = 'skipped (--static)';
if (!STATIC_ONLY) {
  const chrome = findChrome();
  if (!chrome) {
    rendered = 'SKIPPED: no Chrome or Chromium found (set CHROME=/path)';
    if (REQUIRE_BROWSER) fail('-', '-', 'harness', 'no browser found and --require-browser was given');
  } else if (typeof WebSocket === 'undefined') {
    rendered = 'SKIPPED: this Node has no global WebSocket (needs Node 22+)';
    if (REQUIRE_BROWSER) fail('-', '-', 'harness', 'no WebSocket in this Node');
  } else {
    await renderedChecks(pages, chrome);
    rendered = `ran with ${chrome}`;
  }
}

// Collapse the same finding seen in several configurations.
const merged = new Map();
for (const f of failures) {
  const k = `${f.page}\u0000${f.rule}\u0000${f.msg}`;
  if (!merged.has(k)) merged.set(k, { ...f, cfgs: [] });
  merged.get(k).cfgs.push(f.cfg);
}
let known = 0;
for (const [k, f] of [...merged]) {
  const why = KNOWN.find((x) => x.rule === f.rule && x.msg.test(f.msg));
  if (!why) continue;
  console.log(`KNOWN ${f.page} [${f.rule}] ${f.msg} -- ${why.why}`);
  merged.delete(k); known++;
}
for (const f of merged.values()) console.log(`FAIL ${f.page} [${f.rule}] (${[...new Set(f.cfgs)].join(', ')}) ${f.msg}`);
console.log(`a11y-check: ${pages.length} pages; static ran; rendered ${rendered}; ${known} known exception(s).`);
if (merged.size) { console.log(`a11y-check: ${merged.size} problem(s).`); process.exit(1); }
console.log('a11y-check: OK');
