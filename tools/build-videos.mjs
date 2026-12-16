#!/usr/bin/env node
//
// build-videos.mjs: generate the Videos section from content/videos.json:
//   videos/index.html          the index, grouped by track
//   videos/NN/index.html       one page per released episode (URL /videos/NN/,
//                              the address printed on each video's end card)
//   videos/credits/index.html  credits and licences (public wording written here;
//                              only the MITRE ATT&CK notice comes from the data)
//
// Same contract as tools/build-nav.sh and tools/build-high-risk-roles.mjs:
//   IDEMPOTENT   running it twice yields byte-identical output.
//   FAIL CLOSED  bad settings, bad data, or a withheld episode named anywhere in
//                the output is a hard ERROR. Nothing is written.
//
// Usage:  node tools/build-videos.mjs          regenerate
//         node tools/build-videos.mjs --check  verify up to date, change nothing (exit 1 if stale)
//
// SETTINGS: content/videos.config.json, two values.
//   "video_url"   where the video files are served. ONE place; {file} is the
//                 file name (NN-slug.mp4), {num} and {slug} also work. The
//                 origin must also be on the media-src line of tools/csp.mjs.
//   "advertised"  THE SWITCH. false (now): every videos page carries
//                 <meta name="robots" content="noindex">, is left out of the page
//                 manifest (so the sitemap, the search index and the anchor check
//                 never see it) and the homepage does not mention it. true: the
//                 noindex goes, the pages join _nav/pages.txt, and the homepage
//                 gets one line. The "Videos" link in _nav/nav.html follows the
//                 same switch: this script removes it while false and puts it
//                 back (after Papers) when true, so no page of the site links
//                 to /videos/ until then. After changing it run this script,
//                 then tools/build-nav.sh, then the sitemap build.
//
// HOW THE NAV GETS IN: while unadvertised, a videos page declares itself out of
// the manifest with a NAV:NONE marker (the documented way to keep a page out of
// the one page list) and this script inlines the nav from _nav/nav.html itself,
// byte for byte what tools/build-nav.sh would write. Once advertised, the pages
// carry the normal NAV:BEGIN / NAV:END markers and tools/build-nav.sh owns them
// like any other page. Either way a change to _nav/nav.html makes --check fail
// until this script is re-run.
//
// The theme scripts and the stats tag are copied from about.html at build time,
// so the inline-script hashes in the CSP and the stats pin stay the same as the
// rest of the site.
//
// Node built-ins only. No dependencies.

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findWithheld } from './videos-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = 'content/videos.json';
const CONFIG = 'content/videos.config.json';
const NAV_SRC = '_nav/nav.html';
const MANIFEST = '_nav/pages.txt';
const HOME = 'index.html';
const SHELL = 'about.html';
const SITE = 'https://insiderthreatanalyst.com';
const CHECK = process.argv.includes('--check');

const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function fail(list) {
  list.forEach((p) => console.error(`ERROR: ${p}`));
  console.error('\nRefusing to build the Videos section. Nothing was written.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Load and validate. Collect every problem before stopping.
// ---------------------------------------------------------------------------
let data; let cfg;
try { data = JSON.parse(read(DATA)); } catch (e) { fail([`${DATA}: ${e.message}`]); }
try { cfg = JSON.parse(read(CONFIG)); } catch (e) { fail([`${CONFIG}: ${e.message}`]); }

const problems = [];
if (typeof cfg.advertised !== 'boolean') problems.push(`${CONFIG}: "advertised" must be true or false`);
if (typeof cfg.video_url !== 'string' || !/^https:\/\/[^/]+\/.*\{(file|num|slug)\}/.test(cfg.video_url)) {
  problems.push(`${CONFIG}: "video_url" must be an https URL containing {file} (or {num} / {slug})`);
} else if (/\.pages\.dev(\/|$)/i.test(new URL(cfg.video_url.replace(/\{[a-z]+\}/g, 'x')).host + '/')) {
  problems.push(`${CONFIG}: "video_url" must not point at a pages.dev host`);
}
const ADVERTISED = cfg.advertised === true;
const nums = new Set();
(data.episodes || []).forEach((e, i) => {
  const where = `episode ${e.num || '#' + i}`;
  ['num', 'slug', 'title', 'track', 'summary', 'seconds', 'file', 'transcript', 'sources'].forEach((k) => {
    if (e[k] === undefined || e[k] === null || e[k] === '') problems.push(`${where}: missing "${k}"`);
  });
  if (!/^\d\d$/.test(e.num || '')) problems.push(`${where}: num must be two digits`);
  if (nums.has(e.num)) problems.push(`${where}: duplicate num`);
  nums.add(e.num);
  if ((data.withheld?.numbers || []).includes(e.num)) problems.push(`${where}: is on the withheld list`);
  if (!(data.tracks || []).includes(e.track)) problems.push(`${where}: unknown track "${e.track}"`);
  if (!existsSync(join(ROOT, 'videos', 'thumbs', `${e.num}.jpg`))) problems.push(`${where}: videos/thumbs/${e.num}.jpg is missing`);
  (e.sources || []).forEach((s) => { if (s.url && !/^https:\/\//.test(s.url)) problems.push(`${where}: source url must be https: ${s.url}`); });
  (e.related || []).forEach((n) => { if (!(data.episodes || []).some((x) => x.num === n)) problems.push(`${where}: related ${n} is not a released episode`); });
});
if (!data.episodes?.length) problems.push(`${DATA}: no episodes`);
if (!data.withheld?.numbers?.length) problems.push(`${DATA}: the withheld list is missing`);
if (!data.credits?.attack_notice?.length) problems.push(`${DATA}: the MITRE ATT&CK notice is missing from credits`);
if (problems.length) fail(problems);

const videoUrl = (e) => cfg.video_url.replace(/\{file\}/g, e.file).replace(/\{num\}/g, e.num).replace(/\{slug\}/g, e.slug);

// ---------------------------------------------------------------------------
// Pieces borrowed from the rest of the site, so they stay identical to it.
// ---------------------------------------------------------------------------
const shell = read(SHELL);
const pick = (re, what) => { const m = re.exec(shell); if (!m) fail([`${SHELL}: could not find ${what}`]); return m[0]; };
const HEAD_SCRIPT = pick(/<script>try\{document\.documentElement\.setAttribute\("data-theme"[\s\S]*?<\/script>/, 'the theme script in <head>');
const FAVICON = pick(/<link rel="icon"[^>]*>/, 'the favicon link');
const STATS_TAG = pick(/<script defer src="https:\/\/stats\.knowles\.family\/script\.js"[^>]*><\/script>/, 'the stats tag');
const FOOT_SCRIPT = pick(/<script>\s*requestAnimationFrame\([\s\S]*?<\/script>/, 'the theme script before </body>');
const THEME_BTN = pick(/<button class="theme-toggle"[^>]*>[^<]*<\/button>/, 'the theme button');

// Canonical nav = _nav/nav.html from its first <nav line onward (what build-nav.sh does).
// The "Videos" nav link follows the switch: absent while unadvertised, placed
// after Papers once advertised. tools/build-nav.sh then carries it to every page.
const NAV_LINK = '<a href="/videos/">Videos</a>\n';
const NAV_ANCHOR = '<a href="/papers/">Papers</a>\n';
let navSrc = read(NAV_SRC).split(NAV_LINK).join('');
if (ADVERTISED) {
  if (navSrc.split(NAV_ANCHOR).length !== 2) fail([`${NAV_SRC}: expected exactly one Papers link to place the Videos link after`]);
  navSrc = navSrc.replace(NAV_ANCHOR, NAV_ANCHOR + NAV_LINK);
}
const navLines = navSrc.split('\n');
const navStart = navLines.findIndex((l) => l.includes('<nav '));
if (navStart < 0) fail([`${NAV_SRC}: no <nav> found`]);
const CANON = navLines.slice(navStart).join('\n').replace(/\n*$/, '\n');
const canonicalUrl = (p) => (p === 'index.html' ? '/' : p.endsWith('/index.html') ? '/' + p.slice(0, -'index.html'.length) : '/' + p.replace(/\.html$/, ''));
function navFor(pagePath) {
  const url = canonicalUrl(pagePath);
  const body = CANON.split('\n').map((l) => l.replace(`href="${url}"`, `href="${url}" class="nav-active"`)).join('\n');
  if (ADVERTISED) {
    return '<!-- NAV:BEGIN -->\n'
      + '<!-- GENERATED by tools/build-nav.sh from _nav/nav.html — DO NOT HAND-EDIT.\n'
      + '     Edit _nav/nav.html and re-run tools/build-nav.sh; changes here are overwritten. -->\n'
      + body + '<!-- NAV:END -->\n';
  }
  return '<!-- NAV:NONE: unadvertised videos page, kept out of the page manifest (sitemap, search index) until content/videos.config.json sets advertised to true; tools/build-videos.mjs inlines the site nav below -->\n'
    + '<!-- GENERATED by tools/build-videos.mjs from _nav/nav.html. DO NOT HAND-EDIT. -->\n'
    + body;
}

// ---------------------------------------------------------------------------
// Small renderers.
// ---------------------------------------------------------------------------
const ext = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener">${text}</a>`;
// Plain text with bare https URLs and `code` spans, as the source's markdown writes them.
function inline(s) {
  return String(s).split(/(`[^`]*`)/).map((part) => {
    if (/^`[^`]*`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
    return part.split(/(https:\/\/[^\s<>"]+)/).map((bit) => {
      if (!/^https:\/\//.test(bit)) return esc(bit);
      const tail = /[).,;:]+$/.exec(bit);
      const url = tail && !(tail[0].startsWith(')') && bit.includes('(')) ? bit.slice(0, -tail[0].length) : bit;
      return ext(url, esc(url)) + esc(bit.slice(url.length));
    }).join('');
  }).join('');
}
const dur = (sec) => `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, '0')} s`;
const isoDur = (sec) => `PT${Math.floor(sec / 60)}M${sec % 60}S`;
const fullTitle = (e) => e.title;

const MARKS_LINE = 'Product and organisation names and marks shown in these videos belong to their owners. No affiliation or endorsement is implied.';
const VIDEO_LICENCE = '<p class="vid-licence">Video © 2026 Rob Knowles. <a href="/videos/credits/">CC BY-NC-ND 4.0</a></p>';

function page({ path, title, description, h1, main }) {
  const canonical = SITE + canonicalUrl(path);
  const pageTitle = `${title} — Insider Threat Analyst Career Framework`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
${HEAD_SCRIPT}
${FAVICON}
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${ADVERTISED ? '' : '<meta name="robots" content="noindex">\n'}<meta property="og:image" content="${SITE}/ogimage.png">
<meta property="og:title" content="${esc(pageTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta name="description" content="${esc(description)}">
<title>${esc(pageTitle)}</title>
<link rel="canonical" href="${canonical}">
<link rel="stylesheet" href="/assets/ita.css">
<link rel="stylesheet" href="/assets/videos.css">
${STATS_TAG}
</head>
<body>
<!-- GENERATED by tools/build-videos.mjs from content/videos.json. DO NOT HAND-EDIT.
     Edit the settings in content/videos.config.json or re-import the data, then re-run the script. -->
<a href="#main-content" class="skip-link">Skip to main content</a>

<header class="header"><div class="header-inner">
<h1>${h1}</h1>
<div class="header-right">
${THEME_BTN}
</div>
</div></header>

<div class="accent-stripe"></div>
${navFor(path)}
<main class="main vid-main" id="main-content"${ADVERTISED ? '' : ' data-pagefind-ignore'}>
${main}
</main>

<footer class="footer">
${VIDEO_LICENCE}
<p class="vid-marks">${MARKS_LINE}</p>
<p><a href="/about">About</a> &middot; <a href="/start">Start here</a> &middot; <a href="/references">References</a> &middot; <a href="/contributors">Contributors</a> &middot; <a href="/changelog">Changelog</a> &middot; <a href="/suggest?from=videos">Suggest</a></p>
<p style="margin-top:0.4rem">Maintained by Rob Knowles &middot; <a href="https://www.linkedin.com/in/robknowles-cybersecurity" target="_blank" rel="noopener">LinkedIn&#8599;</a> &middot; <a href="https://github.com/robknowles-cybersecurity/insiderthreatanalyst.com" target="_blank" rel="noopener">Source on GitHub&#8599;</a> &middot; Site content is <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>, except the videos and their scripts, which are <a href="/videos/credits/">CC BY-NC-ND 4.0</a></p>
<p style="margin-top:0.25rem">Vibe-coded with Claude&#8482; &middot; <a href="mailto:hello@insiderthreatanalyst.com">hello@insiderthreatanalyst.com</a></p>
</footer>
${FOOT_SCRIPT}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Pages.
// ---------------------------------------------------------------------------
const byNum = Object.fromEntries(data.episodes.map((e) => [e.num, e]));
const tracks = data.tracks.map((t) => [t, data.episodes.filter((e) => e.track === t)]).filter(([, eps]) => eps.length);
const trackId = (t) => 'track-' + t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const total = data.episodes.reduce((a, e) => a + e.seconds, 0);

function card(e) {
  return `<li class="vid-card" id="ep-${e.num}">
<div class="vid-thumb"><img src="/videos/thumbs/${e.num}.jpg" alt="" width="640" height="360" loading="lazy"></div>
<div class="vid-card-body">
<h3><a href="/videos/${e.num}/">${esc(fullTitle(e))}</a></h3>
<p class="vid-summary">${esc(e.summary)}</p>
<p class="vid-meta"><span class="vid-num">${e.num}</span> <time datetime="${isoDur(e.seconds)}">${dur(e.seconds)}</time></p>
</div>
</li>`;
}

function indexPage() {
  const out = [];
  out.push('<div class="hero">');
  out.push('<h2>Explainer videos</h2>');
  out.push(`<p>${data.episodes.length} short animated explainers for insider threat practitioners, about ${Math.round(total / 60)} minutes in all. Each has narration, on-screen captions, a full transcript and its sources.</p>`);
  out.push('</div>');
  out.push('<nav class="vid-toc" aria-label="Video tracks"><ul>');
  tracks.forEach(([t, eps]) => out.push(`<li><a href="#${trackId(t)}">${esc(t)}</a> <span class="vid-count">${eps.length}</span></li>`));
  out.push('</ul></nav>');
  tracks.forEach(([t, eps]) => {
    out.push(`<section class="vid-track" aria-labelledby="${trackId(t)}">`);
    out.push(`<h2 id="${trackId(t)}">${esc(t)}</h2>`);
    out.push('<ul class="vid-list">');
    eps.forEach((e) => out.push(card(e)));
    out.push('</ul>');
    out.push('</section>');
  });
  out.push('<p class="vid-note">The videos and their scripts are © 2026 Rob Knowles, licensed <a href="/videos/credits/">CC BY-NC-ND 4.0</a>: share with credit, no commercial use, no edited versions. <a href="/videos/credits/">Credits and licences</a>.</p>');
  return page({
    path: 'videos/index.html',
    title: 'Videos',
    description: 'Short animated explainer videos for insider threat practitioners, each with a transcript and sources.',
    h1: 'Videos · <a href="/">Career Framework</a>',
    main: out.join('\n'),
  });
}

function episodePage(e) {
  const src = videoUrl(e);
  const out = [];
  out.push(`<p class="vid-crumb"><a href="/videos/">All videos</a> · <a href="/videos/#${trackId(e.track)}">${esc(e.track)}</a></p>`);
  out.push(`<p class="vid-lede">${esc(e.summary)}</p>`);
  out.push(`<p class="vid-meta"><span class="vid-num">${e.num}</span> <time datetime="${isoDur(e.seconds)}">${dur(e.seconds)}</time></p>`);
  out.push('<figure class="vid-player">');
  out.push(`<video controls playsinline preload="none" width="1920" height="1080" poster="/videos/thumbs/${e.num}.jpg" aria-label="Video: ${esc(fullTitle(e))}" aria-describedby="vid-caption" data-episode="${e.num}">`);
  out.push(`<source src="${esc(src)}" type="video/mp4">`);
  out.push(`<p>Your browser cannot play this video here. <a href="${esc(src)}">Open the video file</a>.</p>`);
  out.push('</video>');
  out.push('<figcaption id="vid-caption">The captions are drawn into the picture, so the video can be followed with the sound off. Everything said and shown is written out in the <a href="#transcript">transcript</a> below.</figcaption>');
  out.push('</figure>');

  out.push('<section aria-labelledby="transcript">');
  out.push('<h2 id="transcript">Transcript</h2>');
  out.push('<div class="vid-transcript">');
  e.transcript.filter((t) => t.spoken).forEach((t) => out.push(`<p>${esc(t.spoken)}</p>`));
  out.push('</div>');
  out.push('<details class="vid-onscreen">');
  out.push('<summary>On-screen text, scene by scene</summary>');
  out.push('<ol>');
  e.transcript.filter((t) => t.on_screen).forEach((t) => out.push(`<li>${esc(t.on_screen)}</li>`));
  out.push('</ol>');
  out.push('</details>');
  out.push('</section>');

  out.push('<section aria-labelledby="sources">');
  out.push('<h2 id="sources">Sources</h2>');
  const groups = [];
  e.sources.forEach((s) => {
    let g = groups.find((x) => x.title === s.title && x.url === s.url);
    if (!g) { g = { title: s.title, url: s.url, claims: [] }; groups.push(g); }
    if (!g.claims.includes(s.claim)) g.claims.push(s.claim);
  });
  if (!groups.length) {
    out.push('<p>No outside sources are listed for this episode.</p>');
  } else {
    out.push('<p class="vid-note">Each source is listed with the on-screen claims it supports.</p>');
    out.push('<ol class="vid-sources">');
    groups.forEach((g) => {
      out.push('<li>');
      out.push(`<p class="vid-src-title">${g.url ? ext(g.url, esc(g.title)) : esc(g.title)}</p>`);
      out.push('<ul>' + g.claims.map((c) => `<li>${esc(c)}</li>`).join('') + '</ul>');
      out.push('</li>');
    });
    out.push('</ol>');
  }
  out.push('</section>');

  if (e.attack_notice?.length) {
    out.push('<section class="vid-notice" aria-labelledby="attack-notice">');
    out.push('<h2 id="attack-notice">MITRE ATT&amp;CK notice</h2>');
    e.attack_notice.forEach((p) => out.push(`<p>${inline(p)}</p>`));
    out.push('</section>');
  }

  if (e.related?.length) {
    out.push('<section aria-labelledby="related">');
    out.push('<h2 id="related">Related videos</h2>');
    out.push('<ul class="vid-related">');
    e.related.forEach((n) => out.push(`<li><a href="/videos/${n}/">${esc(fullTitle(byNum[n]))}</a> <span class="vid-meta">${dur(byNum[n].seconds)}</span></li>`));
    out.push('</ul>');
    out.push('</section>');
  }
  return page({
    path: `videos/${e.num}/index.html`,
    title: `${fullTitle(e)} (video)`,
    description: `${fullTitle(e)}. ${e.summary} A short explainer video with a transcript and sources.`,
    h1: `${esc(fullTitle(e))} · <a href="/videos/">Videos</a>`,
    main: out.join('\n'),
  });
}

function creditsPage() {
  const cc = 'https://creativecommons.org/licenses/by-nc-nd/4.0/';
  const out = [];
  out.push('<p class="vid-crumb"><a href="/videos/">All videos</a></p>');
  out.push('<div class="vid-credits">');
  out.push('<h2 id="licence">Video licence</h2>');
  out.push('<p>The explainer videos and their scripts (the spoken and on-screen text) are © 2026 Rob Knowles, licensed under Creative Commons Attribution-NonCommercial-NoDerivatives 4.0 International (CC BY-NC-ND 4.0).</p>');
  out.push('<p>In plain words: share with credit, no commercial use, no edited versions.</p>');
  out.push(`<p>Licence: ${ext(cc, cc)}</p>`);
  out.push('<p>This licence covers the videos and their scripts only. The fonts, the narration voice model and the MITRE ATT&amp;CK material named below keep their own terms.</p>');
  out.push('<h2 id="fonts">Fonts</h2>');
  out.push('<ul>');
  out.push('<li>Inter, © The Inter Project Authors. SIL Open Font License 1.1. "Inter" is a Reserved Font Name.</li>');
  out.push('<li>DejaVu Sans Mono. Bitstream Vera Fonts copyright (Bitstream, Inc.) and Arev Fonts copyright (Tavmjong Bah), under their licence terms; the DejaVu changes are public domain.</li>');
  out.push('</ul>');
  out.push('<h2 id="narration">Narration voice</h2>');
  out.push('<p>The narration is a synthetic voice, made with Kokoro-82M by hexgrad. Apache License 2.0.</p>');
  out.push('<h2 id="music">Music</h2>');
  out.push('<p>The music is generated by the project\'s own code. No samples and no third-party audio.</p>');
  out.push('<h2 id="marks">Names and marks</h2>');
  out.push(`<p>${MARKS_LINE}</p>`);
  out.push('<h2 id="attack">MITRE ATT&amp;CK</h2>');
  data.credits.attack_notice.forEach((p) => out.push(`<p>${inline(p)}</p>`));
  out.push('</div>');
  return page({
    path: 'videos/credits/index.html',
    title: 'Video credits and licences',
    description: 'Credits and licences for the explainer videos: the video licence, fonts, narration voice, music and the MITRE ATT&CK notice.',
    h1: 'Video credits and licences · <a href="/videos/">Videos</a>',
    main: out.join('\n'),
  });
}

const files = new Map();
files.set(NAV_SRC, navSrc);
files.set('videos/index.html', indexPage());
data.episodes.forEach((e) => files.set(`videos/${e.num}/index.html`, episodePage(e)));
files.set('videos/credits/index.html', creditsPage());

// ---------------------------------------------------------------------------
// Managed outside videos/: the block in the page manifest (empty while
// unadvertised) and the homepage line.
// ---------------------------------------------------------------------------
function splice(path, begin, end, inner) {
  const src = read(path);
  const b = src.split(begin).length - 1;
  const e = src.split(end).length - 1;
  if (b !== 1 || e !== 1) fail([`${path}: expected exactly 1 "${begin}" and 1 "${end}", found ${b} and ${e}`]);
  const i = src.indexOf(begin) + begin.length;
  const j = src.indexOf(end);
  if (j < i) fail([`${path}: "${end}" comes before "${begin}"`]);
  return src.slice(0, i) + '\n' + inner + src.slice(j);
}
const M_BEGIN = '# VIDEOS:BEGIN (managed by tools/build-videos.mjs; empty while content/videos.config.json has advertised false)';
const M_END = '# VIDEOS:END';
files.set(MANIFEST, splice(MANIFEST, M_BEGIN, M_END, ADVERTISED ? [...files.keys()].filter((p) => p.startsWith('videos/')).map((p) => `page ${p}\n`).join('') : ''));
// Homepage: no trace while unadvertised (index.html stays byte-identical to what
// it was). When advertised, one marked paragraph goes in after the paragraph
// that ends the "What else is here?" companion-resource sentence.
const H_BEGIN = '<!-- VIDEOS-HOME:BEGIN (managed by tools/build-videos.mjs) -->';
const H_END = '<!-- VIDEOS-HOME:END -->';
const H_ANCHOR = 'a companion slide deck.</p>\n';
{
  let home = read(HOME);
  const i = home.indexOf(H_BEGIN);
  const j = home.indexOf(H_END);
  if ((i < 0) !== (j < 0) || j < i) fail([`${HOME}: the VIDEOS-HOME markers are damaged`]);
  if (i >= 0) home = home.slice(0, i) + home.slice(j + H_END.length + 1);
  if (ADVERTISED) {
    if (home.split(H_ANCHOR).length !== 2) fail([`${HOME}: could not find the one place for the videos line (the paragraph ending "a companion slide deck.")`]);
    home = home.replace(H_ANCHOR, `${H_ANCHOR}${H_BEGIN}\n<p>There are also ${data.episodes.length} short <a href="videos/">explainer videos</a>, each with a transcript and its sources.</p>\n${H_END}\n`);
  }
  files.set(HOME, home);
}

// ---------------------------------------------------------------------------
// Guard: no withheld episode anywhere in what is about to be written.
// ---------------------------------------------------------------------------
const hits = [];
for (const [p, html] of files) {
  if (!p.startsWith('videos/')) continue;
  findWithheld(html, data.withheld).forEach((h) => hits.push(`${p}: ${h}`));
}
if (hits.length) fail(hits);

// Generated pages that no longer belong (an episode pulled from the data).
const orphans = [];
const vdir = join(ROOT, 'videos');
if (existsSync(vdir)) {
  for (const name of readdirSync(vdir)) {
    const p = join(vdir, name);
    if (statSync(p).isDirectory() && /^\d\d$/.test(name) && !files.has(`videos/${name}/index.html`)) orphans.push(`videos/${name}`);
  }
}

const stale = [...files].filter(([p, c]) => !existsSync(join(ROOT, p)) || read(p) !== c).map(([p]) => p);
if (CHECK) {
  if (stale.length || orphans.length) {
    console.error('STALE: the Videos section does not match content/videos.json, content/videos.config.json and _nav/nav.html:');
    [...stale, ...orphans.map((o) => `${o} (no longer in the data)`)].forEach((p) => console.error(`  ${p}`));
    console.error('Run: node tools/build-videos.mjs');
    process.exit(1);
  }
  console.log(`OK: videos/ (${data.episodes.length} episodes, ${ADVERTISED ? 'advertised' : 'unadvertised: noindex, not in the manifest'}) matches ${DATA}`);
  process.exit(0);
}
orphans.forEach((o) => rmSync(join(ROOT, o), { recursive: true }));
stale.forEach((p) => { mkdirSync(dirname(join(ROOT, p)), { recursive: true }); writeFileSync(join(ROOT, p), files.get(p)); });
console.log(`videos built from ${DATA}`);
console.log(`  episodes:   ${data.episodes.length} (${data.episodes.map((e) => e.num).join(' ')})`);
console.log(`  advertised: ${ADVERTISED}`);
console.log(`  video_url:  ${cfg.video_url}`);
console.log(`  changed:    ${stale.length}${orphans.length ? `, removed ${orphans.join(' ')}` : ''}`);
if (ADVERTISED) console.log('Now run: bash tools/build-nav.sh   (and the sitemap build)');
