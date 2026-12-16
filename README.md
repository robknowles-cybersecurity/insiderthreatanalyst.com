# Insider Threat Analyst Career Framework

A community-built competency framework for insider threat practitioners — the
knowledge, skills, and abilities that define the roles in this field, mapped
across concentrations, clusters, and maturity levels.

Live site: **https://insiderthreatanalyst.com**

## Contributing

Suggestions and corrections are welcome through any of:

- the site's [Suggest page](https://insiderthreatanalyst.com/suggest.html)
- email: **hello@insiderthreatanalyst.com**
- pull requests against this repository

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for details.

## Licensing

This project is split across two licenses:

- **Code** (HTML/CSS/JS) — MIT, see [`LICENSE`](LICENSE)
- **Content** (framework text, KSA data, written material) — CC BY 4.0, see
  [`LICENSE-CONTENT.md`](LICENSE-CONTENT.md)

## Search index

On-site search is powered by [Pagefind](https://pagefind.app) 1.5.2, pinned in
`package.json`. The index itself is a generated build artifact: it is produced at
deploy time under `/pagefind/` and is **not committed to this repository**, so the
`/pagefind/` paths referenced by `assets/search.js` will not resolve here. The
tooling that generates it is not mirrored either. The build scripts published here are
`tools/build-nav.sh` (site nav), `tools/build-high-risk-roles.mjs` (the High-Risk Roles
register, generated from `content/high-risk-roles.json`) and `tools/build-videos.mjs`
(the Videos section, see below). The site's page list lives in one
file, `_nav/pages.txt`; add a new page there and nowhere else.

## Videos section (`/videos/`)

The explainer videos get an index (`/videos/`), one page per released episode
(`/videos/NN/`, the address printed on each video's end card) and a credits page
(`/videos/credits/`). All of it is generated; nothing under `videos/` is edited by hand.

- **Data:** `content/videos.json`, written by `node tools/import-videos.mjs <checkout>`
  from a local checkout of the explainer series source (a private repository, so the
  import is run by someone who has it). The import decides which episodes are released:
  a finished, narrated, rendered episode that is not a draft and not on the withheld
  list. It also copies the thumbnails into `videos/thumbs/`.
- **Pages:** `node tools/build-videos.mjs` (`--check` verifies and changes nothing).
- **Settings:** `content/videos.config.json`, two values.
  - `video_url`: the one place that says where the video files are served. The pages
    embed them from that host; no video file is in this repository. The same origin
    must be on the `media-src` line of `tools/csp.mjs`.
  - `advertised`: the one switch. While `false`, every videos page carries
    `<meta name="robots" content="noindex">`, excludes itself from `_nav/pages.txt`
    (so it is in no sitemap, search index or anchor check), the homepage does not
    mention it, and the site nav has no Videos link, so no page links to `/videos/`.
    The pages are still reachable by their address. To lift it: set `true`, run `node tools/build-videos.mjs`, then
    `bash tools/build-nav.sh`, then the sitemap build, and commit. The script writes
    the `page` lines into the marked block of `_nav/pages.txt`, one line into the
    marked block of `index.html`, and the Videos link into `_nav/nav.html` (after
    Papers), which `tools/build-nav.sh` then carries to every page.
- **Withheld episodes:** unpublished episodes must never be named here, by number, slug
  or title. Because this repository is public, their slugs and titles are stored only
  as SHA-256 hashes in `content/videos.json`; `tools/videos-guard.mjs` compares word
  windows against them. The import, the build and `npm test`
  (`tools/videos.test.mjs`) all fail if one appears. A source row that
  cross-references a withheld episode is dropped by the import and reported.
- **Nav:** changing `_nav/nav.html` makes `node tools/build-videos.mjs --check` fail
  until the videos pages are rebuilt, so run both builders after a nav edit.
- **Captions:** the source has no subtitle files, so the pages carry no `<track>`.
  Captions are drawn into the picture and each page has the full transcript.
- **Licence:** the videos and their scripts are CC BY-NC-ND 4.0, not CC BY 4.0. See
  `LICENSE-CONTENT.md`.

## Stats script pin (Subresource Integrity)

Every page loads the self-hosted Umami tracker from
`https://stats.knowles.family/script.js`. The CSP allow-list (`tools/csp.mjs`)
says where script may come from. The pin says which bytes: the tag carries
`integrity="sha384-..." crossorigin="anonymous"`, and a browser refuses any
script.js whose bytes differ.

- **Protects against:** a compromised or tampered stats host (or anything in
  its path) serving a different script.js to visitors.
- **Honest limit:** the pin trusts whatever the stats host serves at the moment
  `update` runs. Anyone who runs `update` and commits without reading the diff
  defeats it. It also needs the stats host to send
  `Access-Control-Allow-Origin` (`*` or this site's origin) on script.js; the
  tool refuses to pin without it, because the browser would block the script.
- **Tool:** `tools/pin-stats.mjs` (no dependencies), settings in
  `tools/stats-pin.json`. Run from a machine that can reach the stats host.
  - `node tools/pin-stats.mjs check`: exit 0 if every tag carries the live
    hash, 1 if any is missing or stale (prints 12-character prefixes), 2 if it
    refused (bad status, redirect off-host, not JavaScript, empty, no CORS).
  - `node tools/pin-stats.mjs update`: rewrites only the integrity and
    crossorigin attributes on the stats tags and lists the files changed.
- **Deploy gate:** `npm test` runs `node tools/pin-stats.mjs gate`, which does
  nothing while `"gate": "off"` in `tools/stats-pin.json`. After the first
  pinned commit, `node tools/pin-stats.mjs enable-gate` runs `check` and, only
  if it passes, flips the switch to `"on"`; commit that one-line change. From
  then on a stale or missing pin fails `npm test` loudly.
- **Upgrade routine (Umami upgraded, `check` fails):** run `update`, read the
  diff (it must be only the integrity value on the stats tags), commit, deploy.
- **Rollback:** remove the `integrity` and `crossorigin` attributes from the
  stats tags and set `"gate": "off"`. Stats then load unpinned, still limited
  by the CSP allow-list.

## Credits

Contributor credits are maintained on the site at
[`/contributors.html`](https://insiderthreatanalyst.com/contributors.html).

## History

This repository begins at a clean public baseline (v1.2.1). The full release
history is published on the site at
[`/changelog.html`](https://insiderthreatanalyst.com/changelog.html).
