// videos.test.mjs: checks on the generated Videos section. Run by `npm test`
// (node --test tools/videos.test.mjs). Node built-ins only.
//
// The check that matters most: no withheld (unpublished) episode is named
// anywhere under videos/, by number, slug or title. The slugs and titles are
// not written in this public repository; content/videos.json carries their
// SHA-256 hashes and tools/videos-guard.mjs compares word windows against them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { findWithheld, tokens, phraseHash } from './videos-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const data = JSON.parse(read('content/videos.json'));
const cfg = JSON.parse(read('content/videos.config.json'));
const DRAFTS = ['10', '31', '32'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const videoFiles = walk(join(ROOT, 'videos')).map((p) => relative(ROOT, p).split('\\').join('/'));
const pages = videoFiles.filter((p) => p.endsWith('.html'));
const released = data.episodes.map((e) => e.num);

test('the withheld list names 10, 31 and 32 and carries slug and title hashes', () => {
  for (const n of DRAFTS) assert.ok(data.withheld.numbers.includes(n), `withheld.numbers lacks ${n}`);
  assert.ok(data.withheld.phrases.length >= 6, 'expected slug and title hashes for every withheld episode');
  for (const p of data.withheld.phrases) assert.match(p.sha256, /^[0-9a-f]{64}$/);
});

test('the guard itself can fail: it catches a number, a slug-style file name and a hashed phrase', () => {
  const w = { numbers: ['10'], phrases: [{ n: 3, sha256: phraseHash(tokens('An Example Title')) }] };
  assert.equal(findWithheld('<a href="/videos/11/">x</a> in 10 minutes, 1:10, T1110', w).length, 0);
  assert.ok(findWithheld('<a href="/videos/10/">x</a>', w).length);
  assert.ok(findWithheld('see episode 10 for more', w).length);
  assert.ok(findWithheld('src="https://h.example/videos/10-some-slug.mp4"', w).length);
  assert.ok(findWithheld('<span class="vid-num">10</span>', w).length);
  assert.ok(findWithheld('<p>read an example: title here</p>', w).length);
  assert.ok(findWithheld('<a href="/an-example-title/">x</a>', w).length);
});

test('no withheld episode (10, 31, 32) appears by number, slug or title in any generated videos page', () => {
  assert.ok(pages.length >= 3);
  const hits = [];
  for (const p of pages) findWithheld(read(p), data.withheld).forEach((h) => hits.push(`${p}: ${h}`));
  assert.deepEqual(hits, []);
});

test('no withheld episode in the data, the file names under videos/, the manifest block or the sitemap', () => {
  for (const n of data.withheld.numbers) assert.ok(!released.includes(n), `episode ${n} is in the released data`);
  const body = JSON.stringify({ tracks: data.tracks, episodes: data.episodes, credits: data.credits });
  assert.deepEqual(findWithheld(body, data.withheld), []);
  for (const f of videoFiles) {
    const m = /^videos\/(?:thumbs\/)?(\d\d)(?:[/.]|$)/.exec(f);
    if (m) assert.ok(released.includes(m[1]), `${f} does not belong to a released episode`);
    assert.deepEqual(findWithheld(f, data.withheld), [], f);
  }
  for (const n of data.withheld.numbers) {
    assert.ok(!new RegExp(`videos/${n}(?![0-9])`).test(read('_nav/pages.txt')), `pages.txt names videos/${n}`);
    assert.ok(!new RegExp(`videos/${n}(?![0-9])`).test(read('sitemap.xml')), `sitemap.xml names videos/${n}`);
  }
});

test('one page per released episode, and the index links every one of them and nothing else', () => {
  for (const n of released) assert.ok(existsSync(join(ROOT, 'videos', n, 'index.html')), `videos/${n}/index.html`);
  const dirs = readdirSync(join(ROOT, 'videos')).filter((d) => /^\d\d$/.test(d)).sort();
  assert.deepEqual(dirs, [...released].sort());
  const linked = [...new Set([...read('videos/index.html').matchAll(/href="\/videos\/(\d\d)\/"/g)].map((m) => m[1]))].sort();
  assert.deepEqual(linked, [...released].sort());
});

test('the MITRE ATT&CK notice is on episodes 01, 13 and 33, in the source wording, and on no other', () => {
  const must = [
    'MITRE ATT&amp;CK® and ATT&amp;CK® are registered trademarks of The MITRE Corporation.',
    '© 2026 The MITRE Corporation. This work is reproduced and distributed with the permission of The MITRE Corporation.',
    'The MITRE Corporation (MITRE) hereby grants you a non-exclusive, royalty-free license to use ATT&amp;CK® for research, development, and commercial purposes. Any copy you make for such purposes is authorized provided that you reproduce MITRE\'s copyright designation and this license in any such copy.',
    'not affiliated with, sponsored by or endorsed by MITRE',
  ];
  for (const n of ['01', '13', '33']) {
    const html = read(`videos/${n}/index.html`);
    assert.ok(html.includes('id="attack-notice"'), `episode ${n} has no notice section`);
    for (const m of must) assert.ok(html.includes(m), `episode ${n} notice lacks: ${m.slice(0, 50)}`);
  }
  for (const n of released.filter((x) => !['01', '13', '33'].includes(x))) {
    assert.ok(!read(`videos/${n}/index.html`).includes('id="attack-notice"'), `episode ${n} carries the notice`);
  }
  const credits = read('videos/credits/index.html');
  for (const m of must) assert.ok(credits.includes(m), `credits page lacks: ${m.slice(0, 50)}`);
});

test('every videos page carries the licence line, a transcript where it is an episode, and one h1', () => {
  for (const p of pages) {
    const html = read(p);
    assert.ok(html.includes('Video © 2026 Rob Knowles. <a href="/videos/credits/">CC BY-NC-ND 4.0</a>'), `${p}: licence line`);
    assert.ok(/<footer class="footer">[\s\S]*Product and organisation names and marks shown in these videos belong to their owners\. No affiliation or endorsement is implied\.[\s\S]*<\/footer>/.test(html), `${p}: names-and-marks line in the footer`);
    assert.equal(html.split('<h1').length - 1, 1, `${p}: exactly one h1`);
    assert.ok(/<html lang="en">/.test(html), `${p}: lang`);
    assert.ok(html.includes('class="skip-link"') && html.includes('id="main-content"'), `${p}: skip link`);
    assert.ok(html.includes('id="theme-btn"') && html.includes('localStorage.getItem("ita-theme")'), `${p}: dark mode`);
    const nav = /<nav class="site-nav"[\s\S]*?<\/nav>/.exec(html);
    assert.ok(nav && nav[0].includes('<a href="/framework">Framework</a>'), `${p}: site nav`);
    assert.equal(/href="\/videos\/"/.test(nav[0]), cfg.advertised, `${p}: the Videos nav link must follow the advertised switch`);
    const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    levels.forEach((l, i) => assert.ok(i === 0 || l <= levels[i - 1] + 1, `${p}: heading level jumps from h${levels[i - 1]} to h${l}`));
    for (const m of html.matchAll(/<img\b[^>]*>/g)) assert.ok(/\balt="/.test(m[0]), `${p}: img without alt`);
  }
  for (const e of data.episodes) {
    const html = read(`videos/${e.num}/index.html`);
    assert.ok(html.includes('id="transcript"') && html.includes('class="vid-transcript"'), `${e.num}: transcript`);
    assert.ok(/<video controls[^>]*aria-label="Video: /.test(html), `${e.num}: labelled video with controls`);
    assert.ok(html.includes('id="sources"'), `${e.num}: sources`);
    assert.ok(!/autoplay/.test(html), `${e.num}: no autoplay`);
  }
});

test('the credits page is written for a public reader and never mentions 10, 31 or 32', () => {
  const html = read('videos/credits/index.html');
  const main = /<main[\s\S]*<\/main>/.exec(html)[0];
  const text = main.replace(/<[^>]*>/g, ' ');
  for (const n of DRAFTS) assert.ok(!new RegExp(`(?<![0-9.])${n}(?![0-9])`).test(text), `credits page mentions ${n}`);
  assert.deepEqual(findWithheld(html, data.withheld), []);
  for (const w of [/TODO/i, /\bdrafts?\b/i, /unpublished/i, /withheld/i, /\btests?\b/i, /repositor/i, /\.py\b/, /\.md\b/, /\.json\b/, /sha256/i, /owner's ruling/i, /not verified/i]) {
    assert.ok(!w.test(text), `credits page carries internal wording: ${w}`);
  }
  for (const must of ['© 2026 Rob Knowles', 'CC BY-NC-ND 4.0', 'SIL Open Font License 1.1', 'DejaVu Sans Mono', 'Bitstream Vera', 'Arev', 'Kokoro-82M', 'Apache License 2.0']) {
    assert.ok(text.includes(must), `credits page lacks ${must}`);
  }
  assert.ok(text.includes('Product and organisation names and marks shown in these videos belong to their owners. No affiliation or endorsement is implied.'), 'credits page lacks the names-and-marks line');
  const links = [...main.matchAll(/href="(https?:[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, ['https://creativecommons.org/licenses/by-nc-nd/4.0/']);
  assert.ok(main.includes('>https://creativecommons.org/licenses/by-nc-nd/4.0/</a>'), 'the licence URL is shown as a plain link');
});

test('the names-and-marks line is on videos pages only', () => {
  for (const p of ['index.html', 'about.html', 'papers/index.html']) assert.ok(!read(p).includes('names and marks shown in these videos'), `${p} carries the videos line`);
});

test('while unadvertised, no page outside videos/ links to /videos (nav, homepage, footers, anywhere)', () => {
  const skip = new Set(['.git', 'node_modules', 'videos', 'pagefind']);
  const all = [];
  (function scan(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (!skip.has(name)) scan(p); } else if (/\.html?$/.test(name)) all.push(relative(ROOT, p).split('\\').join('/'));
    }
  }(ROOT));
  assert.ok(all.length >= 20, 'expected the site pages');
  const linking = all.filter((p) => /href="(?:https?:\/\/(?:www\.)?insiderthreatanalyst\.com)?\/?(?:\.\.\/)*videos(?:[\/"#?])/i.test(read(p)));
  if (cfg.advertised) assert.ok(linking.length > 0, 'advertised, but no page links to /videos');
  else assert.deepEqual(linking, [], 'these pages link to /videos while it is unadvertised');
  assert.equal(read('_nav/nav.html').includes('href="/videos/"'), cfg.advertised, '_nav/nav.html must follow the advertised switch');
});

test('videos come only from the one configured host, never pages.dev, and that host is on the CSP media-src line', () => {
  const origin = new URL(cfg.video_url.replace(/\{[a-z]+\}/g, 'x')).origin;
  assert.ok(!/pages\.dev/i.test(cfg.video_url));
  assert.ok(new RegExp(`\\["media-src", \\[[^\\]]*"${origin.replace(/[.]/g, '\\.')}"`).test(read('tools/csp.mjs')), `${origin} is not in tools/csp.mjs media-src`);
  for (const p of pages) {
    const html = read(p);
    assert.ok(!/pages\.dev/i.test(html), `${p}: pages.dev`);
    for (const m of html.matchAll(/<(?:source|video|track)\b[^>]*\bsrc="([^"]+)"/g)) assert.ok(m[1].startsWith(origin + '/'), `${p}: media from ${m[1]}`);
    for (const m of html.matchAll(/<(?:script|img|link)\b[^>]*\b(?:src|href)="(https?:[^"]+)"/g)) {
      assert.ok(/^https:\/\/(stats\.knowles\.family\/script\.js|insiderthreatanalyst\.com\/)/.test(m[1]), `${p}: unexpected third-party load ${m[1]}`);
    }
  }
});

test('the media host: every episode page plays from https://media.insiderthreatanalyst.com/videos/ and the printed CSP allows exactly that for media', () => {
  const HOST = 'https://media.insiderthreatanalyst.com';
  assert.equal(cfg.video_url, `${HOST}/videos/{file}`);
  const byNum = new Map(data.episodes.map((e) => [e.num, e]));
  let sources = 0;
  for (const p of pages) {
    const m = p.match(/^videos\/(\d\d)\/index\.html$/);
    if (!m) continue;
    const srcs = [...read(p).matchAll(/<source\b[^>]*\bsrc="([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(srcs, [`${HOST}/videos/${byNum.get(m[1]).file}`], `${p}: video source`);
    sources++;
  }
  assert.equal(sources, data.episodes.length, 'one source per released episode');
  const policy = execFileSync(process.execPath, [join(ROOT, 'tools', 'csp.mjs'), '--policy'], { encoding: 'utf8' });
  const dir = (name) => (policy.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' ')) || '').split(/\s+/).slice(1);
  assert.deepEqual(dir('media-src'), ["'self'", 'data:', HOST]);
  assert.deepEqual(dir('img-src'), ["'self'", 'data:'], 'posters and thumbnails are same-origin; img-src must not widen');
  const nginx = execFileSync(process.execPath, [join(ROOT, 'tools', 'csp.mjs'), '--nginx'], { encoding: 'utf8' });
  assert.ok(nginx.includes(`media-src 'self' data: ${HOST};`), 'nginx line carries the media host on media-src');
});

test('the advertised switch: while false the pages are noindex and absent from manifest, sitemap and homepage', () => {
  const manifest = read('_nav/pages.txt').split('\n').filter((l) => /^(page|exclude)\s/.test(l));
  const sitemap = read('sitemap.xml');
  const home = read('index.html');
  assert.equal(home.includes('VIDEOS-HOME'), cfg.advertised, 'index.html carries the videos block only when advertised');
  for (const p of pages) {
    const html = read(p);
    const noindex = html.includes('<meta name="robots" content="noindex">');
    if (cfg.advertised) {
      assert.ok(!noindex, `${p}: still noindex`);
      assert.ok(manifest.includes(`page ${p}`), `${p}: not in _nav/pages.txt`);
    } else {
      assert.ok(noindex, `${p}: must be noindex while unadvertised`);
      assert.ok(html.includes('<!-- NAV:NONE: '), `${p}: must exclude itself from the manifest`);
      assert.ok(!manifest.some((l) => l.includes(p)), `${p}: must not be in _nav/pages.txt`);
    }
  }
  if (!cfg.advertised) {
    assert.ok(!/\/videos/.test(sitemap), 'sitemap.xml must not list the videos while unadvertised');
    assert.ok(!/href="\/?videos/.test(home.replace(/<!-- NAV:BEGIN -->[\s\S]*?<!-- NAV:END -->/, '')), 'the homepage body must not link the videos while unadvertised');
  }
});

// No visible episode number. The listing order (by track, then by number) made
// the numbers jump around, so the pages show titles only; the numbers stay in
// URLs, file names, ids and data- attributes, which a visitor does not read.
// numberHits(html, num) returns every place a page shows episode number `num`:
//   - any element whose class list holds "vid-num" (the old badge), any number;
//   - a <p class="vid-meta"> holding anything but one <time> duration;
//   - `num` as a standalone token (not inside a longer run of digits, so the
//     "101" in "Analyst tech 101" does not count), or "#N" / "episode N" / "ep. N",
//     in the <title>, the description and og: meta tags, every h1/h2/h3, every
//     aria-label and alt attribute, and the breadcrumb line. (The vid-meta line
//     is held to the duration alone above, so its seconds are not scanned.)
function numberHits(html, num) {
  const hits = [];
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) if (m[1].split(/\s+/).includes('vid-num')) hits.push(`badge: ${m[0]}`);
  for (const m of html.matchAll(/<p class="vid-meta">([\s\S]*?)<\/p>/g)) {
    if (!/^<time datetime="PT\d+M\d+S">\d+ min \d\d s<\/time>$/.test(m[1])) hits.push(`vid-meta holds more than the duration: ${m[1]}`);
  }
  const n = String(Number(num));
  const tok = new RegExp(`(?<![0-9])0?${n}(?![0-9])|#\\s*0?${n}(?![0-9])|\\b(?:episode|ep\\.?)\\s*0?${n}(?![0-9])`, 'i');
  const spots = [
    ...[...html.matchAll(/<title>([\s\S]*?)<\/title>/g)].map((m) => ['title', m[1]]),
    ...[...html.matchAll(/<meta (?:name|property)="(?:description|og:title|og:description)" content="([^"]*)"/g)].map((m) => ['meta', m[1]]),
    ...[...html.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => [`h${m[1]}`, m[2].replace(/<[^>]*>/g, '')]),
    ...[...html.matchAll(/\b(aria-label|alt)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
    ...[...html.matchAll(/<p class="vid-crumb">([\s\S]*?)<\/p>/g)].map((m) => ['crumb', m[1].replace(/<[^>]*>/g, '')]),
  ];
  for (const [where, text] of spots) if (tok.test(text)) hits.push(`${where}: ${text.trim().slice(0, 80)}`);
  return hits;
}

test('no visible episode number: the check can fail, and no index card or episode page shows one', () => {
  const old = '<title>Logs (video)</title><h3><a href="/videos/23/">Logs</a></h3><p class="vid-meta"><span class="vid-num">23</span> <time datetime="PT3M5S">3 min 05 s</time></p>';
  assert.ok(numberHits(old, '23').length >= 2, 'the check must flag the old badge');
  assert.ok(numberHits('<h3>Episode 23: Logs</h3>', '23').length, 'the check must flag a number in a heading');
  assert.ok(numberHits('<video aria-label="Video: #23 Logs">', '23').length, 'the check must flag a number in an aria-label');
  assert.deepEqual(numberHits('<title>Analyst tech 101: Logs (video)</title><p class="vid-meta"><time datetime="PT3M5S">3 min 05 s</time></p>', '01'), [], 'a number inside a title word is not an episode number');
  const hits = [];
  const index = read('videos/index.html');
  const cards = [...index.matchAll(/<li class="vid-card" id="ep-(\d\d)">([\s\S]*?)<\/li>/g)];
  assert.equal(cards.length, data.episodes.length, 'one card per episode');
  for (const [, num, body] of cards) numberHits(body, num).forEach((h) => hits.push(`index card ${num}: ${h}`));
  numberHits(index, '00').forEach((h) => hits.push(`index: ${h}`));
  for (const e of data.episodes) numberHits(read(`videos/${e.num}/index.html`), e.num).forEach((h) => hits.push(`videos/${e.num}/: ${h}`));
  assert.deepEqual(hits, []);
});
