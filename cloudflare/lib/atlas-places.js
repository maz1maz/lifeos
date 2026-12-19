// My Atlas — famous places of a city, from open data only (no API keys):
//   list:   OpenStreetMap via Overpass (tourism / historic / natural / worship / park features around the city),
//           ranked by how well known they are: tag signals, then Wikidata sitelinks (how many Wikipedias cover it).
//   search: Photon (komoot, OSM-based geocoder) biased to the city, so any named place can be found and added.
// Data © OpenStreetMap contributors (ODbL); Wikidata CC0. Called only from owner-only admin routes in atlas.js.

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const UA = 'LifeOS-MyAtlas/1.0 (personal travel archive)';
export const PLACE_KINDS = ['museum', 'gallery', 'attraction', 'viewpoint', 'zoo', 'theme_park', 'aquarium', 'castle', 'palace', 'fort', 'monument', 'memorial', 'ruins', 'archaeological', 'religious', 'park', 'beach', 'waterfall', 'volcano', 'peak', 'tower', 'market', 'other'];
const LIMIT = 15;

async function get(url, opts = {}, ms = 15000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal, headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) } }); }
  finally { clearTimeout(t); }
}

export function kindOf(tags) {
  const t = tags || {}, h = t.historic, to = t.tourism, n = t.natural;
  if (to === 'museum') return 'museum';
  if (to === 'gallery') return 'gallery';
  if (to === 'zoo') return 'zoo';
  if (to === 'theme_park') return 'theme_park';
  if (to === 'aquarium') return 'aquarium';
  if (to === 'viewpoint') return 'viewpoint';
  if (h === 'castle') return t.castle_type === 'palace' || t.castle_type === 'stately' ? 'palace' : 'castle';
  if (h === 'palace' || t.building === 'palace') return 'palace';
  if (h === 'fort') return 'fort';
  if (h === 'monument') return 'monument';
  if (h === 'memorial') return 'memorial';
  if (h === 'ruins') return 'ruins';
  if (h === 'archaeological_site') return 'archaeological';
  if (t.amenity === 'place_of_worship' || ['church', 'mosque', 'temple', 'shrine', 'monastery', 'cathedral'].includes(h) || ['church', 'mosque', 'temple', 'cathedral', 'shrine'].includes(t.building)) return 'religious';
  if (h === 'tower' || t.man_made === 'tower') return 'tower';
  if (t.amenity === 'marketplace' || t.shop === 'mall') return 'market';
  if (n === 'beach') return 'beach';
  if (n === 'waterfall' || t.waterway === 'waterfall') return 'waterfall';
  if (n === 'volcano') return 'volcano';
  if (n === 'peak') return 'peak';
  if (t.leisure === 'park' || t.leisure === 'garden') return 'park';
  if (to === 'attraction' || h) return 'attraction';
  return 'other';
}

// how well known a place looks from its tags alone (more language names ≈ more famous)
function tagScore(tags) {
  let s = 0;
  if (tags.wikidata) s += 10;
  if (tags.wikipedia) s += 8;
  if (tags.heritage || tags['heritage:operator']) s += 6;
  if (tags.tourism === 'attraction' || tags.tourism === 'museum') s += 4;
  if (tags.historic) s += 3;
  s += Math.min(20, Object.keys(tags).filter(k => /^name:[a-z]{2,3}$/.test(k)).length * 0.6);
  return s;
}

const norm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const ok = x => Number.isFinite(x);

export function overpassQuery(lat, lng, r = 15000) {
  const a = `(around:${r},${lat.toFixed(5)},${lng.toFixed(5)})`;
  return `[out:json][timeout:25];(` +
    `nwr${a}["tourism"~"^(attraction|museum|viewpoint|gallery|zoo|theme_park|aquarium)$"]["name"];` +
    `nwr${a}["historic"~"^(castle|palace|fort|monument|memorial|ruins|archaeological_site|city_gate|tower|church|mosque|temple|monastery)$"]["name"]["wikidata"];` +
    `nwr${a}["amenity"="place_of_worship"]["name"]["wikidata"];` +
    `nwr${a}["natural"~"^(beach|waterfall|volcano|peak)$"]["name"]["wikidata"];` +
    `nwr${a}["leisure"~"^(park|garden)$"]["name"]["wikidata"];` +
    `nwr${a}["amenity"="marketplace"]["name"]["wikidata"];` +
    `);out center tags 500;`;
}

export function parseOverpass(json) {
  const best = new Map();
  for (const e of (json && json.elements) || []) {
    const tags = e.tags || {}, lat = e.lat ?? e.center?.lat, lng = e.lon ?? e.center?.lon;
    if (!tags.name || !ok(lat) || !ok(lng)) continue;
    const p = { ref: `osm:${e.type[0]}${e.id}`, name: String(tags.name).slice(0, 160), name_fa: tags['name:fa'] ? String(tags['name:fa']).slice(0, 160) : null, name_en: tags['name:en'] ? String(tags['name:en']).slice(0, 160) : null,
      kind: kindOf(tags), lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, wikidata: /^Q\d+$/.test(tags.wikidata || '') ? tags.wikidata : null, score: tagScore(tags) };
    const key = p.wikidata || norm(p.name_en || p.name);
    const prev = best.get(key);
    if (!prev || p.score > prev.score) best.set(key, p);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

// Wikidata: sitelinks count (fame) and the Persian label, 50 ids per call; failures leave the tag ranking as is
async function enrich(list) {
  const ids = list.filter(p => p.wikidata).map(p => p.wikidata).slice(0, 100);
  for (let k = 0; k < ids.length; k += 50) {
    try {
      const r = await get('https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=sitelinks%7Clabels&languages=fa%7Cen&ids=' + ids.slice(k, k + 50).join('%7C'), {}, 10000);
      if (!r.ok) break;
      const ents = (await r.json()).entities || {};
      for (const p of list) {
        const en = p.wikidata && ents[p.wikidata]; if (!en || en.missing !== undefined) continue;
        const links = Object.keys(en.sitelinks || {}).filter(s => /wiki$/.test(s) && !/(commons|species|wikidata)wiki$/.test(s)).length;
        p.score += links * 1.5;
        if (!p.name_fa && en.labels?.fa?.value) p.name_fa = String(en.labels.fa.value).slice(0, 160);
        if (!p.name_en && en.labels?.en?.value) p.name_en = String(en.labels.en.value).slice(0, 160);
      }
    } catch (e) { break; }
  }
  return list.sort((a, b) => b.score - a.score);
}

// the 10–15 best-known places around a city; throws when OpenStreetMap could not be reached
export async function fetchFamous(lat, lng) {
  let json = null, last = null;
  for (const u of OVERPASS) {
    try {
      const r = await get(u, { method: 'POST', body: 'data=' + encodeURIComponent(overpassQuery(lat, lng)), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 28000);
      if (r.ok) { json = await r.json(); break; }
      last = 'HTTP ' + r.status;
    } catch (e) { last = e.name === 'AbortError' ? 'timeout' : e.message; }
  }
  if (!json) throw new Error('overpass: ' + last);
  const list = parseOverpass(json);
  // keep the obviously notable ones first, then let Wikidata reorder them
  const ranked = await enrich(list.slice(0, 80));
  return ranked.slice(0, LIMIT);
}

// sights only: no hotels, shops, streets or bus stops in the search results
const SIGHT = {
  tourism: v => !['hotel', 'guest_house', 'hostel', 'motel', 'apartment', 'chalet', 'camp_site', 'caravan_site', 'information', 'picnic_site'].includes(v),
  historic: () => true,
  natural: v => ['beach', 'waterfall', 'volcano', 'peak', 'cave_entrance', 'bay', 'cape', 'hot_spring', 'spring', 'cliff', 'glacier'].includes(v),
  leisure: v => ['park', 'garden', 'nature_reserve', 'water_park', 'marina', 'stadium'].includes(v),
  amenity: v => ['place_of_worship', 'marketplace', 'theatre', 'arts_centre', 'library', 'fountain', 'planetarium'].includes(v),
  man_made: v => ['tower', 'lighthouse', 'bridge', 'windmill', 'observatory'].includes(v),
  building: v => ['cathedral', 'church', 'mosque', 'temple', 'shrine', 'palace', 'castle'].includes(v),
  shop: v => v === 'mall', waterway: v => v === 'waterfall', bridge: () => true,
};
const sight = (k, v) => !!(SIGHT[k] && SIGHT[k](v));

// free-text search for any named place near the city (Photon); results are suggestions, nothing is stored here
export async function searchNear(lat, lng, q) {
  const box = [lng - 0.45, lat - 0.35, lng + 0.45, lat + 0.35].map(x => x.toFixed(4)).join(',');
  const u = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}&limit=20&bbox=${box}`;
  const r = await get(u, {}, 10000);
  if (!r.ok) throw new Error('photon: HTTP ' + r.status);
  const out = [], seen = new Set();
  for (const f of (await r.json()).features || []) {
    const p = f.properties || {}, c = f.geometry && f.geometry.coordinates;
    if (!p.name || !c || !ok(c[0]) || !ok(c[1]) || !p.osm_type || !p.osm_id) continue;
    if (!sight(p.osm_key, p.osm_value)) continue;
    const ref = `osm:${String(p.osm_type).toLowerCase()[0]}${p.osm_id}`;
    if (seen.has(ref)) continue; seen.add(ref);
    out.push({ ref, name: String(p.name).slice(0, 160), kind: kindOf({ [p.osm_key]: p.osm_value }), lat: Math.round(c[1] * 1e6) / 1e6, lng: Math.round(c[0] * 1e6) / 1e6, area: [p.street, p.district, p.city].filter(Boolean).join('، ').slice(0, 120) });
  }
  return out.slice(0, 15);
}
