# My Atlas — «اطلس سفرهای من»

> Every pin is a story. Every journey is a chapter.

A private-by-default personal travel archive inside LifeOS. This document covers what is built,
how data and privacy work, and how to set up the Cloudflare resources.

## Status

| Phase | Scope | State |
|---|---|---|
| 1 — Core | D1 schema + migration, trip/memory/media/wishlist CRUD, privacy + share links, R2 media, statistics/globe/passport/achievement APIs, owner panel, export/import, tests | **done** |
| 2 — Visual | public `/atlas` site (separate bundle), 3D globe, 2D map, boarding-pass cards, trip story, gallery, timeline, memory page, Take Me Back, EN/FA, dark/light | **done** |
| 3 — Personal | passport UI + stamping, full statistics dashboard + heatmap, wishlist page, achievements UI, On This Day page | **done** |
| 4 — Advanced | replay, postcards, EXIF smart import, offline drafts (IndexedDB), voice notes | planned |

## Files

| File | Role |
|---|---|
| `cloudflare/migrations/0001_atlas_init.sql` | schema v1 (14 `atlas_*` tables, additive) |
| `cloudflare/lib/atlas.js` | API (`handleAtlas`), media server (`handleAtlasMedia`), privacy rules, statistics |
| `cloudflare/lib/atlas-countries.js` | country dataset (generated, see below) |
| `cloudflare/worker.js` | routes `/api/atlas*`, `/api/admin/atlas*`, `/atlas-media/*`, `/admin/atlas` → panel |
| `src/today/src/atlas-admin.jsx` + `.css` | owner panel (`/?page=atlas-admin`, admin only; «دیدن سایت» opens `/atlas`) |
| `src/today/src/atlas-card.jsx` | today-page card «اطلس سفرها» (admin only): counts, on-this-day memories, latest/next trips |
| `src/atlas/` + `vite.atlas.config.mjs` | public site → `public/atlas-app/` (gitignored; `npm run build:atlas`, part of `build:today`/deploy) |
| `src/atlas/globe.jsx` / `map.jsx` | globe.gl (three) globe and MapLibre map, both lazy chunks |
| `src/atlas/rtl-plugin.js` | MapLibre RTL plugin (bundled ICU wasm) for Persian labels |
| `src/atlas/passport.jsx` / `stats.jsx` / `extras.jsx` | phase 3 pages (lazy): passport + SVG stamps, statistics + heatmap + achievements, wishlist + on this day |
| `src/atlas/globe-stubs.js` | aliases for three-globe's unused WebGPU/H3 layers (−1.5 MB) |
| `scripts/build-atlas-countries.mjs` | regenerates the country dataset |
| `test/atlas-smoke.js`, `test/atlas-fakes.js` | tests (real SQLite via `node:sqlite` + in-memory R2) |

## Data model

D1 database `pdmaz-db` (binding `DB`; a separate `ATLAS_DB` binding is honoured if ever added).
The existing `kv` table is never touched. Tables: `atlas_settings`, `atlas_trips`, `atlas_destinations`,
`atlas_trip_destinations`, `atlas_transport_segments`, `atlas_memories`, `atlas_media`, `atlas_tags`,
`atlas_memory_tags`, `atlas_companions`, `atlas_trip_companions`, `atlas_wishlist`, `atlas_achievements`,
`atlas_share_links`.

- ids: random UUIDs · local calendar days: `YYYY-MM-DD` (the traveller's day) · instants: UTC ISO strings
  (`atlas_memories.occurred_at` is computed from local date + time + IANA zone, DST-aware) · coordinates: WGS84
  decimal degrees · soft delete: `deleted_at`.
- A trip has many destinations, many transport segments, many companions; a memory has many media and tags.
- Media bytes live in R2, never in D1.

### Country dataset
`world-countries` 5.1.0 (mledoze/countries, **ODbL 1.0**), 250 entries with Persian names, continent and
centroid. «Percentage of the world explored» uses **195** countries: 193 UN members + 2 UN observer states
(Holy See, Palestine). Regenerate: `npm pack world-countries@5.1.0 && tar xzf world-countries-5.1.0.tgz &&
node scripts/build-atlas-countries.mjs package/countries.json`.

## Privacy (enforced on the server)

- Owner = the site admin (`isAdmin`) who first writes to the atlas; stored in `atlas_settings.owner_id`.
  Other accounts get 403 on every admin route.
- **Everything is private by default** (trips start as private drafts). Three levels: `private`, `unlisted`, `public`.
- **Master switch:** `atlas_settings.public_enabled` (default off). While off, visitors see nothing, even public trips.
- `public` trip: visible when not draft, not archived, and the switch is on.
- `unlisted`: only with a share link `?share=<64-hex>`; the token is shown once, stored as SHA-256, revocable, optional expiry.
- A memory is never more visible than its trip (public memory in a private trip = hidden).
- Never sent to visitors: private notes, flight numbers, booking refs, accommodation (unless allowed), companions
  (unless allowed), original files, R2 keys, photo GPS/time metadata, storage sizes. `hide_coords` rounds to ~11 km
  and drops memory coordinates; `hide_dates` reduces dates to the year and removes those trips from the activity heatmap
  and On This Day.
- Statistics, globe, passport, random memory, On This Day and search use only what the viewer may see.
- Caching: owner/share responses `private, no-store`; anonymous `public, max-age=60` (+ `Vary: Cookie`).
- Writes: session cookie (SameSite=Lax) + cross-origin `Origin` refused; uploads rate-limited.

### Media
- Upload `POST /api/admin/atlas/media?trip_id|memory_id=…` with the raw file body. Type is checked by file
  signature (JPEG, PNG, GIF, WebP, AVIF, HEIC, MP4/MOV, WebM, MP3, M4A, OGG, WAV). Limits: image 40 MB,
  video 95 MB (Worker request limit), audio 40 MB.
- The browser then makes `display` (2048 px) and `thumb` (480 px) by re-encoding on a canvas → WebP/JPEG with no
  EXIF; the server **rejects** a derivative that still contains Exif/XMP. Originals stay private.
- Keys: `atlas/{trips|memories}/{id}/{originals|display|thumbnails}/{mediaId}.{ext}`.
- Served only through `/atlas-media/{id}/{thumb|display|original}` after the same access check (Range supported).
  Image originals are owner-only; a video/audio original is public only if the owner sets `public_original`.

## API

Public (GET; owner sees everything, visitors see accessible data; `?share=` for unlisted):
`/api/atlas` (overview) · `/api/atlas/trips` (filters `q, year, country, continent, city, type, status,
favorite, companion, from, to, page, limit`) · `/api/atlas/trips/:slug` · `/api/atlas/memories` (`trip, q, mood,
kind, tag, year, favorite, page, limit`) · `/api/atlas/memories/random?exclude=…` · `/api/atlas/memories/on-this-day?date=`
· `/api/atlas/memories/:id` (+ prev/next in the trip) · `/api/atlas/media` (gallery: `trip, year, country, kind, page, limit`)
· `/api/atlas/statistics` · `/api/atlas/achievements` · `/api/atlas/globe` · `/api/atlas/passport` · `/api/atlas/wishlist`.

Owner (`/api/admin/atlas/…`): `overview` · `trips` POST · `trips/:id` PATCH/DELETE · `trips/:id/duplicate` ·
`{trips|memories|wishlist|media}/:id/restore` · `memories` POST (idempotent with `client_key`) · `memories/:id`
PATCH/DELETE · `memories/reorder` · `media` POST · `media/:id/{display|thumb}` PUT · `media/:id` PATCH/DELETE ·
`media/reorder` · `wishlist` POST · `wishlist/:id` PATCH/DELETE · `wishlist/:id/convert` · `share-links` GET/POST ·
`share-links/:id` DELETE · `settings` GET/PUT · `export` · `import` · `import-legacy` (old «سفر» entries → private
drafts, once) · `trash` GET/DELETE (empty = permanent, removes R2 files).

Errors: `{ "error": "<Persian message>", "code": "validation|not_found|forbidden|…" }`.

Statistics notes: distances are great-circle (Haversine, R = 6371.0088 km) between recorded segment endpoints and
are always labelled *estimated*; overlapping trips never count a day twice (merged intervals); nights abroad need
the home country in settings; achievements replay the archive chronologically, so each badge carries the date its
threshold was crossed.

## Cloudflare setup (once, with your approval)

1. **R2 bucket** (private; never enable public access):
   ```bash
   npx wrangler r2 bucket create pdmaz-atlas-media
   ```
   `wrangler.jsonc` already binds it as `ATLAS_MEDIA`. Deploy fails until it exists; without it the API still runs and
   only uploads answer 503.
2. **D1 migration** (additive; nothing is dropped or rewritten):
   ```bash
   npx wrangler d1 migrations apply pdmaz-db --remote
   ```
   Until applied, atlas routes answer 503 `not_migrated`; the rest of the site is unaffected.
3. **Deploy:** `npm run deploy`.
4. Open `/?page=atlas-admin` → Settings: set home country/city, then switch the public atlas on when ready.

No new secrets are needed. Map tiles: OpenFreeMap (`tiles.openfreemap.org`, no key, © OpenMapTiles / OpenStreetMap);
a custom MapLibre style URL in Settings replaces it, and its origin is added to the `/atlas` CSP automatically
(styles whose tiles/fonts live on yet another host also need that host in `security.js`).

## Public site (`/atlas…`)

Routes: `/atlas` (landing) · `/atlas/globe|map|gallery|timeline` (explorer; filters in the URL: `q, year, country,
continent, type, favorite, city`) · `/atlas/trip/:slug` · `/atlas/memory/:id` · `/atlas/passport` (`?p=` page,
`?continent=`) · `/atlas/statistics` (heatmap: Jalali year in FA, Gregorian in EN; achievements) · `/atlas/wishlist` ·
`/atlas/on-this-day` (`?date=`). On-this-day matches the Persian day in FA (`cal=jalali` on `/api/atlas` and
`/api/atlas/memories/on-this-day`; Esfand 30 shows on Esfand 29 in years without it), the Gregorian month-day in EN. `?lang=en|fa` (saved in
`localStorage['atlas-lang']`), theme shares `lifeos-mode` with LifeOS. `?share=<token>` is kept for the tab
(sessionStorage) and sent with every API call.

- Worker: every `/atlas…` path serves `public/atlas-app/index.html` (no login); `/atlas-app/*` is public and never
  falls back to the LifeOS SPA. The atlas page CSP adds the tile host, `worker-src blob:` and `'wasm-unsafe-eval'`
  (only there). `sw.js` never caches `/atlas…` or `/api/atlas…`.
- QR code: only on a trip a visitor can see without a link (public), never with a share token.
- Bundles: shell ≈ 85 KB gzip; globe chunk ≈ 355 KB; map chunk ≈ 305 KB + worker; both load only where used.
- Visual details: animated coordinates, flight path, parallax cover, floating cards, count-up, view transitions,
  geographic grid, giant city type, progress ring, boarding passes, polaroids, viewer, plane loader, scroll reveal,
  compass, globe atmosphere, first-trip empty state, bottom sheet — all transform/opacity, off on reduced motion.
- Inside LifeOS (admin only): menu «زندگی» → «سایت اطلس» (`/atlas`) and «مدیریت اطلس» (`/?page=atlas-admin`);
  today page card `atlas` (reads `/api/atlas` as owner; can be moved with «چیدمان کارت‌ها»).

## Local development

```bash
npm ci
npm run build:today         # also builds the public atlas (build:atlas)
npm run atlas:migrate        # applies migrations to the local wrangler D1
npm start                    # wrangler dev (local D1 + local R2 simulation) on :3000
PORT=3000 DB_PATH=/tmp/db.json node test/worker-host.js   # or: Node host, atlas in SQLite next to DB_PATH
node test/atlas-smoke.js
```

## Known limitations
- Location picking in the panel is by coordinates/country centroid (map picker: later phase).
- Headless/old browsers without WebGL get a message and a link to the 2D map instead of the globe.
- No server-side image processing: HEIC/very large images without a browser-made derivative stay owner-only.
- Videos up to 95 MB per file (Worker request limit); larger files would need direct R2 uploads with S3 credentials.
- Rate limits are per Worker isolate (in-memory), like the rest of the site.

## Earth imagery (cinematic globe)
- Far view of `/atlas/globe` (MapLibre) uses self-hosted NASA Blue Marble raster tiles (`/atlas-app/earth/tiles/{z}/{x}/{y}.webp`, 512 px, z0–3) that fade into the OpenFreeMap vector style from zoom ~4.5 to 7.5.
- The landing 3D globe (`globe.jsx` + `cinematic.js`) uses `day-4k/2k`, `bump-2k`, `water-2k` (shiny oceans) and `clouds-2k`, plus a generated star field. Device tier from `quality.js` picks resolution, clouds and star count.
- Source files live in `src/atlas/earth-assets/` (committed, ~2.8 MB) and are copied to `public/atlas-app/earth/` by `vite.atlas.config.mjs`.
- Rebuild them with `python3 scripts/atlas-earth-assets.py <fair_clouds_4k.png>` (sources: `node_modules/three-globe/example/img/` — NASA imagery; clouds from turban/webgl-earth).
