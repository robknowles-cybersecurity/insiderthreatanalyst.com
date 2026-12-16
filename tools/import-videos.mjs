#!/usr/bin/env node
//
// import-videos.mjs: refresh content/videos.json (and videos/thumbs/) from a local
// checkout of the explainer series source. The source repository is private, so
// this is run by hand by someone who has it; the result is committed and
// tools/build-videos.mjs turns it into the /videos/ pages.
//
// Usage:  node tools/import-videos.mjs /path/to/explainer-series-checkout
//         node tools/import-videos.mjs /path/to/checkout --dry-run   (print the released list, write nothing)
//
// RELEASED SET, derived here and nowhere else:
//   a two-digit row of the source's SERIES.md Episodes table
//   whose status does not contain DRAFT,
//   that has a rendered video, a duration in the preview metadata, a thumbnail
//   and a narration script,
//   and whose number is not in WITHHELD below (belt and braces: the owner's
//   ruling of 2026-12-16 names these numbers; a DRAFT status alone also excludes).
//
// FAIL CLOSED: if anything that would be written still names a withheld episode
// (by number, slug or title) the import stops and writes nothing. A source row
// that cross-references a withheld episode is dropped and reported.
//
// This repository is public. The withheld episodes' slugs and titles are never
// written: content/videos.json carries their numbers and SHA-256 hashes only.
//
// Node built-ins only. No dependencies.

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { tokens, phraseHash, findWithheld } from './videos-guard.mjs';

const WITHHELD = ['10', '31', '32'];

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'content', 'videos.json');
const THUMBS = join(ROOT, 'videos', 'thumbs');
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const SRC = args.find((a) => !a.startsWith('--'));
if (!SRC || !existsSync(join(SRC, 'SERIES.md'))) {
  console.error('ERROR: give the path of an explainer series checkout (the folder that holds SERIES.md)');
  process.exit(2);
}
const read = (...p) => readFileSync(join(SRC, ...p), 'utf8');
const die = (list) => { list.forEach((p) => console.error(`ERROR: ${p}`)); console.error('\nRefusing to import. Nothing was written.'); process.exit(1); };

// ---------------------------------------------------------------------------
// Track order and aliases: read from the source's own site builder, so the
// grouping here is the grouping there.
// ---------------------------------------------------------------------------
const builder = read('tools', 'build_preview_site.py');
const orderSrc = /TRACK_ORDER\s*=\s*\[([\s\S]*?)\]/.exec(builder);
const aliasSrc = /TRACK_ALIAS\s*=\s*\{([\s\S]*?)\}/.exec(builder);
if (!orderSrc || !aliasSrc) die(['could not read TRACK_ORDER / TRACK_ALIAS from tools/build_preview_site.py']);
const TRACK_ORDER = [...orderSrc[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const TRACK_ALIAS = Object.fromEntries([...aliasSrc[1].matchAll(/"([^"]+)"\s*:\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]));

// ---------------------------------------------------------------------------
// SERIES.md Episodes table (same reading as the source's parse_series()).
// ---------------------------------------------------------------------------
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
const rows = [];
let inTable = false;
for (const line of read('SERIES.md').split('\n')) {
  if (line.startsWith('## ')) { inTable = line.trim() === '## Episodes'; continue; }
  if (!inTable || !line.startsWith('|')) continue;
  const c = cellsOf(line);
  if (c.length < 5 || !/^\d\d$/.test(c[0])) continue;
  let track = c[2].split('/')[0].trim();
  track = TRACK_ALIAS[track] || track;
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(c[1]);
  rows.push({
    num: c[0], fullTitle: c[1], title: m ? m[1] : c[1], sub: m ? m[2] : '', track,
    draft: /DRAFT/i.test(c[3]), related: c[4].match(/\b\d\d\b/g) || [],
  });
}
if (!rows.length) die(['no episode rows found in SERIES.md']);

const meta = JSON.parse(read('preview-site', 'meta.json'));
const videoFiles = readdirSync(join(SRC, 'videos')).filter((f) => f.endsWith('.mp4'));
const epDirs = readdirSync(join(SRC, 'episodes'));
const stemOf = (num) => (videoFiles.find((f) => f.startsWith(num + '-')) || '').replace(/\.mp4$/, '');
const dirOf = (num) => epDirs.find((d) => d.startsWith(num + '-')) || '';

const released = [];
const skipped = [];
for (const r of rows) {
  const dir = dirOf(r.num);
  const why = [];
  if (WITHHELD.includes(r.num)) why.push('withheld');
  if (r.draft) why.push('DRAFT');
  if (!stemOf(r.num)) why.push('no video');
  if (!meta[r.num]) why.push('no duration');
  if (!dir || !existsSync(join(SRC, 'episodes', dir, 'narration', 'narration.json'))
    || !existsSync(join(SRC, 'episodes', dir, 'narration', 'script.md'))) why.push('not narrated');
  if (!existsSync(join(SRC, 'preview-site', 'thumbs', `${r.num}.jpg`))) why.push('no thumbnail');
  if (why.length) skipped.push([r.num, why.join(', ')]); else released.push(r);
}
const loose = rows.filter((r) => r.draft && !WITHHELD.includes(r.num)).map((r) => r.num);
if (loose.length) console.error(`NOTE: DRAFT in SERIES.md but not in WITHHELD (still excluded): ${loose.join(', ')}`);
const leaked = released.filter((r) => WITHHELD.includes(r.num) || r.draft);
if (leaked.length) die([`a withheld or draft episode reached the released set: ${leaked.map((r) => r.num).join(', ')}`]);

// ---------------------------------------------------------------------------
// Withheld fingerprints: numbers in clear, slugs and titles as hashes only.
// ---------------------------------------------------------------------------
const readmeTitles = {};
for (const line of read('README.md').split('\n')) {
  const c = line.startsWith('|') ? cellsOf(line) : [];
  if (c.length >= 3 && /^\d\d$/.test(c[0])) readmeTitles[c[0]] = c[1];
}
const phraseSet = new Map();
const addPhrase = (s) => {
  const w = tokens(s);
  if (!w.length) return;
  const h = phraseHash(w);
  phraseSet.set(h, { n: w.length, sha256: h });
};
for (const r of rows.filter((x) => WITHHELD.includes(x.num) || x.draft)) {
  const stem = stemOf(r.num) || dirOf(r.num);
  if (stem) { addPhrase(stem); addPhrase(stem.replace(/^\d\d-/, '')); }
  for (const t of [r.fullTitle, r.title, readmeTitles[r.num] || '']) {
    if (!t) continue;
    addPhrase(t);
    addPhrase(t.replace(/\s*\([^()]*\)\s*$/, ''));
    const head = t.split(':')[0];
    if (tokens(head).length >= 2 || /^[A-Z0-9-]{3,}$/.test(head.trim())) addPhrase(head);
  }
}
const withheld = {
  numbers: [...new Set([...WITHHELD, ...rows.filter((r) => r.draft).map((r) => r.num)])].sort(),
  phrases: [...phraseSet.values()].sort((a, b) => a.sha256.localeCompare(b.sha256)),
};

// ---------------------------------------------------------------------------
// Per-episode content.
// ---------------------------------------------------------------------------
const releasedNums = new Set(released.map((r) => r.num));
const dropped = [];
const NOTICE_H = '## MITRE ATT&CK notice';

function scriptRows(dir) {
  const out = [];
  for (const line of read('episodes', dir, 'narration', 'script.md').split('\n')) {
    if (!line.startsWith('|')) continue;
    const c = cellsOf(line);
    if (c.length < 4 || !/^\d\d_/.test(c[0])) continue;
    out.push({ scene: c[0], on_screen: c[2], spoken: c[3] || '' });
  }
  return out;
}

// "What an investigator needs to know about ..." lines for the tech 101 track,
// from the source's own table (| A1 | 21 | What an investigator ... |).
const longTitles = {};
for (const line of read('SERIES.md').split('\n')) {
  const c = line.startsWith('|') ? cellsOf(line) : [];
  if (c.length === 3 && /^A\d+$/.test(c[0]) && /^\d\d$/.test(c[1])) longTitles[c[1]] = c[2];
}

// One line per episode: the title card's second sentence (its first repeats the
// title), or the long title above, or the parenthetical from SERIES.md.
function summaryOf(r, script) {
  let s = longTitles[r.num] || '';
  if (!s) {
    const sentences = ((script[0] || {}).on_screen || '').split(/(?<=[.?!])\s+/);
    s = sentences.length > 1 ? sentences.slice(1).join(' ') : '';
  }
  s = s.trim() || r.sub;
  if (s && !/[.?!]$/.test(s)) s += '.';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const episodes = released.map((r) => {
  const dir = dirOf(r.num);
  const script = scriptRows(dir);
  if (!script.length) die([`episode ${r.num}: narration/script.md has no scene rows`]);
  let sources = [];
  const sj = join(SRC, 'episodes', dir, 'sources.json');
  if (existsSync(sj)) sources = JSON.parse(readFileSync(sj, 'utf8'));
  sources = sources.filter((s) => {
    const text = `${s.claim} ${s.title} ${s.url}`;
    if (findWithheld(text, withheld).length) { dropped.push(`episode ${r.num}, scene ${s.scene}: a source row that cross-references a withheld episode`); return false; }
    return true;
  }).map((s) => ({ scene: s.scene, claim: s.claim, title: s.title, url: s.url || '' }));
  const bad = sources.filter((s) => s.url && !/^https:\/\//.test(s.url));
  if (bad.length) die([`episode ${r.num}: source url is not https: ${bad.map((s) => s.url).join(', ')}`]);
  let notice = [];
  const sm = join(SRC, 'episodes', dir, 'SOURCES.md');
  if (existsSync(sm)) {
    const md = readFileSync(sm, 'utf8');
    const at = md.indexOf(NOTICE_H);
    if (at >= 0) {
      const rest = md.slice(at + NOTICE_H.length);
      const end = rest.search(/\n## /);
      notice = (end >= 0 ? rest.slice(0, end) : rest).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    }
  }
  return {
    num: r.num,
    slug: stemOf(r.num),
    title: r.title,
    sub: r.sub,
    track: r.track,
    summary: summaryOf(r, script),
    seconds: meta[r.num].seconds,
    file: `${stemOf(r.num)}.mp4`,
    related: r.related.filter((n) => releasedNums.has(n) && n !== r.num),
    transcript: script,
    sources,
    attack_notice: notice,
  };
});

// ---------------------------------------------------------------------------
// Credits: the public parts of the source's CREDITS.md, as simple blocks.
// Left out: the note about where the on-screen wording lives, the "Used by" and
// "Licence text" table columns (internal file paths), TODO lines, and the
// "On-screen credits" and "Owed" sections (internal work lists).
// ---------------------------------------------------------------------------
const KEEP = new Set(['', 'Fonts', 'Narration voice', 'Music', 'MITRE ATT&CK']);
const DROP_COLS = new Set(['Used by', 'Licence text']);
function creditsBlocks(md) {
  const blocks = [];
  let section = '';
  let para = [];
  let list = null;
  let table = null;
  const flush = () => {
    if (para.length) { blocks.push({ type: 'p', text: para.join(' ') }); para = []; }
    if (list) { blocks.push({ type: 'ul', items: list }); list = null; }
    if (table) { blocks.push(table); table = null; }
  };
  for (const line of md.split('\n')) {
    if (line.startsWith('# ')) continue;
    if (line.startsWith('## ')) { flush(); section = line.slice(3).trim(); if (KEEP.has(section)) blocks.push({ type: 'h2', text: section }); continue; }
    if (!KEEP.has(section)) continue;
    if (!line.trim()) { flush(); continue; }
    if (line.startsWith('|')) {
      if (para.length || list) flush();
      const c = cellsOf(line);
      if (c.every((x) => /^:?-+:?$/.test(x))) continue;
      if (!table) table = { type: 'table', head: c, rows: [] }; else table.rows.push(c);
      continue;
    }
    if (/^- /.test(line)) { if (para.length || table) flush(); (list = list || []).push(line.slice(2).trim()); continue; }
    if (/^\s+\S/.test(line) && list) { list[list.length - 1] += ' ' + line.trim(); continue; }
    if (list || table) flush();
    para.push(line.trim());
  }
  flush();
  return blocks.map((b) => {
    if (b.type === 'table') {
      const keep = b.head.map((h, i) => (DROP_COLS.has(h) ? -1 : i)).filter((i) => i >= 0);
      return { type: 'table', head: keep.map((i) => b.head[i]), rows: b.rows.map((r) => keep.map((i) => r[i] || '')) };
    }
    if (b.type === 'ul') return { type: 'ul', items: b.items.filter((x) => !/^TODO\b/.test(x) && !/tools\/narration\//.test(x)) };
    return b;
  }).filter((b) => !(b.type === 'ul' && !b.items.length)
    && !(b.type === 'p' && /lib\/credits\.py|tests\/test_credits\.py/.test(b.text)));
}
const credits = creditsBlocks(read('CREDITS.md'));
if (!credits.some((b) => b.type === 'p' && /CC BY-NC-ND 4\.0/.test(b.text))) die(['CREDITS.md: the video licence line was not found']);

// ---------------------------------------------------------------------------
// Checks, then write.
// ---------------------------------------------------------------------------
let commit = '';
try { commit = execFileSync('git', ['-C', SRC, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }

const data = {
  _comment: 'GENERATED by tools/import-videos.mjs from the explainer series source. DO NOT HAND-EDIT. Settings live in content/videos.config.json.',
  source_commit: commit,
  licence: 'Videos and their scripts: (c) 2026 Rob Knowles, CC BY-NC-ND 4.0. Not CC BY 4.0; see LICENSE-CONTENT.md.',
  withheld,
  tracks: TRACK_ORDER,
  episodes,
  credits,
};

const problems = [];
const body = JSON.stringify({ tracks: data.tracks, episodes, credits });
findWithheld(body, withheld).forEach((h) => problems.push(`the data to write still contains a ${h}`));
episodes.forEach((e) => {
  if (!TRACK_ORDER.includes(e.track)) problems.push(`episode ${e.num}: track "${e.track}" is not in the source's TRACK_ORDER`);
  if (!e.summary) problems.push(`episode ${e.num}: no summary`);
  if (!e.transcript.some((t) => t.spoken)) problems.push(`episode ${e.num}: no spoken lines`);
});
if (problems.length) die(problems);

console.log(`released: ${episodes.length} episodes: ${episodes.map((e) => e.num).join(' ')}`);
console.log(`skipped:  ${skipped.map(([n, w]) => `${n} (${w})`).join('; ') || 'none'}`);
console.log(`with ATT&CK notice: ${episodes.filter((e) => e.attack_notice.length).map((e) => e.num).join(' ') || 'none'}`);
dropped.forEach((d) => console.log(`dropped:  ${d}`));
if (DRY) { console.log('dry run: nothing written'); process.exit(0); }

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(data, null, 1) + '\n');
mkdirSync(THUMBS, { recursive: true });
for (const f of readdirSync(THUMBS)) if (f.endsWith('.jpg') && !releasedNums.has(f.slice(0, -4))) rmSync(join(THUMBS, f));
for (const e of episodes) copyFileSync(join(SRC, 'preview-site', 'thumbs', `${e.num}.jpg`), join(THUMBS, `${e.num}.jpg`));
console.log(`wrote content/videos.json and ${episodes.length} thumbnails in videos/thumbs/`);
console.log('next: node tools/build-videos.mjs');
