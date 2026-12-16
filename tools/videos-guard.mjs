// videos-guard.mjs: shared check that a withheld (unpublished) explainer episode
// is not named anywhere in the Videos section.
//
// This repository is public, so the withheld episodes' slugs and titles are NOT
// written here. content/videos.json carries their numbers plus SHA-256 hashes of
// their slug and title word sequences ("phrases"); this module slides a window
// of the same length over a text and compares hashes.
//
// Node built-ins only. No dependencies.
import { createHash } from 'node:crypto';

export const tokens = (s) => String(s).toLowerCase().replace(/&[a-z#0-9]+;/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);

export const phraseHash = (words) => createHash('sha256').update(words.join(' '), 'utf8').digest('hex');

// Every way a page in this section can point at an episode by number.
export function numberPatterns(num) {
  const n = String(num).replace(/[^0-9]/g, '');
  return [
    new RegExp(`(?:videos/|thumbs/|ep-|#)${n}(?![0-9])`, 'i'),
    new RegExp(`episodes?[\\s-]*${n}(?![0-9])`, 'i'),
    new RegExp(`(?<![0-9a-z])${n}-[a-z0-9-]+\\.(?:mp4|webm|jpg|png|vtt|srt)`, 'i'),
    new RegExp(`class="vid-num">${n}<`, 'i'),
    new RegExp(`data-episode="${n}"`, 'i'),
  ];
}

// Returns a list of human-readable hits; empty means clean. Never echoes the
// matched phrase itself (the hit names only the hash prefix and word count).
export function findWithheld(text, withheld) {
  const hits = [];
  const raw = String(text);
  for (const num of withheld.numbers || []) {
    for (const re of numberPatterns(num)) {
      if (re.test(raw)) hits.push(`withheld episode number ${num} (pattern ${re.source})`);
    }
  }
  const words = tokens(raw.replace(/<[^>]*>/g, (tag) => ' ' + tag.replace(/[<>]/g, ' ') + ' '));
  const byLen = new Map();
  for (const p of withheld.phrases || []) {
    if (!byLen.has(p.n)) byLen.set(p.n, new Set());
    byLen.get(p.n).add(p.sha256);
  }
  for (const [n, set] of byLen) {
    for (let i = 0; i + n <= words.length; i++) {
      const h = phraseHash(words.slice(i, i + n));
      if (set.has(h)) hits.push(`withheld slug or title phrase (${n} words, sha256 ${h.slice(0, 12)})`);
    }
  }
  return [...new Set(hits)];
}
