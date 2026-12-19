// My Atlas («اطلس سفرهای من») — the personal travel archive's API and private media server.
//   Public reads:   /api/atlas, /api/atlas/{trips,trips/:slug,memories,memories/random,memories/on-this-day,
//                   statistics,globe,passport,wishlist,achievements}
//   Owner writes:   /api/admin/atlas/*  (trips, memories, media, wishlist, share-links, settings, export, import, trash)
//   Media:          /atlas-media/:id/:variant   (variant = thumb | display | original)
//   Places:         /api/admin/atlas/places[/search|/:id]  famous places per city (OpenStreetMap + Wikidata), seen / liked marks;
//                   the globe shows the owner every kept place and visitors only places marked seen on accessible trips.
// Data lives in the atlas_* tables (cloudflare/migrations/0001_atlas_init.sql) of the existing D1 database
// (binding ATLAS_DB if present, else DB); files live in the private R2 bucket bound as ATLAS_MEDIA.
//
// Privacy model (enforced here, never only in the UI):
//  - Everything is private by default. The atlas owner is the site admin who first writes to it (atlas_settings).
//  - Anonymous visitors see only trips with visibility=public, not draft, not archived, and only while the owner
//    has switched the public atlas on (atlas_settings.public_enabled). Unlisted trips/memories open only with a
//    revocable share token (?share=…, stored hashed). A memory is never more visible than its trip.
//  - Non-owner responses never carry private notes, accommodation (unless allowed), flight numbers, booking refs,
//    hidden companions, exact coordinates/dates when hidden, original media, storage keys or photo metadata.
//  - Public image derivatives are re-encoded in the browser and rejected here if they still carry EXIF/XMP.
import { makeHelpers } from './helpers.js';
import { ATLAS_WORLD_TOTAL, ATLAS_CONTINENTS, countryRow } from './atlas-countries.js';
import { fetchFamous, searchNear, PLACE_KINDS } from './atlas-places.js';

export const VISIBILITY = ['private', 'unlisted', 'public'];
export const TRAVEL_TYPES = ['leisure', 'business', 'family', 'solo', 'friends', 'romantic', 'adventure', 'study', 'pilgrimage', 'road-trip', 'other'];
export const STATUSES = ['dreaming', 'planning', 'booked', 'traveling', 'completed', 'cancelled'];
export const MEMORY_KINDS = ['attraction', 'restaurant', 'hotel', 'airport', 'beach', 'nature', 'shopping', 'adventure', 'food', 'people', 'transportation', 'moment', 'other'];
export const MOODS = ['happy', 'excited', 'peaceful', 'emotional', 'nostalgic', 'surprised', 'adventurous', 'relaxed'];
export const SEGMENT_KINDS = ['flight', 'train', 'car', 'bus', 'ship', 'other'];
const VISITED = new Set(['traveling', 'completed']);

const LIMITS = { image: 40 * 1024 * 1024, video: 95 * 1024 * 1024, audio: 40 * 1024 * 1024, display: 6 * 1024 * 1024, thumb: 1024 * 1024, json: 2 * 1024 * 1024, import: 20 * 1024 * 1024 };

class HttpError extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code || 'error'; } }

// ───────────────────────── small utilities ─────────────────────────
const adb = env => env.ATLAS_DB || env.DB;
const nowIso = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const nn = v => (v === undefined ? null : v);
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const str = (v, max) => (v == null ? '' : String(v).replace(CTRL, '').trim().slice(0, max));
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
const tzOk = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch (e) { return false; } };
const normFa = s => String(s || '').toLowerCase().replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[\u064B-\u065F\u0670\u200c]/g, '').replace(/\s+/g, ' ').trim();
const dayNum = d => Math.round(Date.parse(d + 'T00:00:00Z') / 864e5);
const dayStr = n => new Date(n * 864e5).toISOString().slice(0, 10);
export function localToday(tz) { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch (e) { return nowIso().slice(0, 10); } }
const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

// great-circle distance in km (Haversine, mean Earth radius 6371.0088 km) — always labelled "estimated" in the UI
export function haversineKm(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some(x => typeof x !== 'number' || !Number.isFinite(x))) return 0;
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLng = (lng2 - lng1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// UTC instant of a local wall-clock time in an IANA zone (two-pass offset correction handles DST edges)
export function zonedToUtc(date, time, tz) {
  if (!isDate(date)) return null;
  const [y, m, d] = date.split('-').map(Number), [hh, mm] = (time && /^\d{2}:\d{2}$/.test(time) ? time : '12:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  if (!tz || !tzOk(tz)) return new Date(guess).toISOString();
  const offset = t => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map(x => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - t; };
  let t = guess - offset(guess); t = guess - offset(t);
  return new Date(t).toISOString();
}

// deterministic 32-bit FNV-1a: stamp shapes/rotations/ink colours stay the same on every visit
export function fnv(s) { let h = 0x811c9dc5; for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; }

export function slugify(s) {
  const out = String(s || '').normalize('NFKC').toLowerCase().replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return out || 'trip';
}

async function sha256Hex(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
function randomToken() { const b = new Uint8Array(32); crypto.getRandomValues(b); return [...b].map(x => x.toString(16).padStart(2, '0')).join(''); }

// ───────────────────────── validation ─────────────────────────
// spec: field → [type, ...args]. Only keys present in the input are validated/returned (so PATCH is partial).
function clean(spec, d, errors) {
  const out = {};
  for (const [k, [type, a, b]] of Object.entries(spec)) {
    if (!d || !Object.prototype.hasOwnProperty.call(d, k)) continue;
    let v = d[k];
    const empty = v === null || v === undefined || v === '';
    const bad = () => errors.push(k);
    switch (type) {
      case 'str': out[k] = str(v, a); break;
      case 'text': out[k] = v == null ? '' : String(v).replace(CTRL, '').slice(0, a); break;
      case 'date': if (empty) out[k] = null; else if (isDate(v)) out[k] = v; else bad(); break;
      case 'time': if (empty) out[k] = null; else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) out[k] = v; else bad(); break;
      case 'tz': if (empty) out[k] = null; else if (typeof v === 'string' && v.length < 64 && tzOk(v)) out[k] = v; else bad(); break;
      case 'lat': case 'lng': case 'num': {
        if (empty) { out[k] = null; break; }
        const lo = type === 'lat' ? -90 : type === 'lng' ? -180 : a, hi = type === 'lat' ? 90 : type === 'lng' ? 180 : b, n = Number(v);
        if (Number.isFinite(n) && n >= lo && n <= hi) out[k] = Math.round(n * 1e6) / 1e6; else bad(); break;
      }
      case 'int': { if (empty) { out[k] = null; break; } const n = Number(v); if (Number.isInteger(n) && n >= a && n <= b) out[k] = n; else bad(); break; }
      case 'bool': out[k] = v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0; break;
      case 'tri': out[k] = empty ? null : (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0); break;
      case 'enum': if (empty && b === 'nullable') out[k] = null; else if (a.includes(v)) out[k] = v; else bad(); break;
      case 'country': if (empty) out[k] = null; else if (countryRow(v)) out[k] = String(v).toUpperCase(); else bad(); break;
      case 'code': if (empty) out[k] = null; else if (/^[A-Za-z0-9]{3,4}$/.test(v)) out[k] = String(v).toUpperCase(); else bad(); break;
      case 'id': if (empty) out[k] = null; else if (typeof v === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v)) out[k] = v; else bad(); break;
      case 'url': if (empty) out[k] = ''; else { try { const u = new URL(String(v)); if (u.protocol === 'https:' && String(v).length <= 500) out[k] = u.toString(); else bad(); } catch (e) { bad(); } } break;
      case 'slug': if (empty) out[k] = null; else { const s = slugify(v); if (s) out[k] = s; else bad(); } break;
      default: break;
    }
  }
  return out;
}
const TRIP_SPEC = {
  title: ['str', 140], slug: ['slug'], subtitle: ['str', 200], intro: ['text', 20000], conclusion: ['text', 10000],
  country_code: ['country'], city: ['str', 80], lat: ['lat'], lng: ['lng'], timezone: ['tz'], start_date: ['date'], end_date: ['date'],
  travel_type: ['enum', TRAVEL_TYPES], status: ['enum', STATUSES], visibility: ['enum', VISIBILITY], is_draft: ['bool'],
  hide_coords: ['bool'], hide_dates: ['bool'], hide_accommodation: ['bool'], hide_companions: ['bool'], rating: ['int', 1, 5], would_revisit: ['tri'],
  favorite: ['bool'], favorite_food: ['str', 300], favorite_memory: ['str', 500], soundtrack_url: ['url'], accommodation: ['str', 500],
  private_notes: ['text', 10000], cover_media_id: ['id'], sort_order: ['int', -1e6, 1e6],
};
const DEST_SPEC = { country_code: ['country'], city: ['str', 80], lat: ['lat'], lng: ['lng'], timezone: ['tz'], arrive_date: ['date'], depart_date: ['date'] };
const SEG_SPEC = {
  kind: ['enum', SEGMENT_KINDS], from_name: ['str', 120], from_code: ['code'], from_lat: ['lat'], from_lng: ['lng'], to_name: ['str', 120], to_code: ['code'],
  to_lat: ['lat'], to_lng: ['lng'], depart_date: ['date'], arrive_date: ['date'], carrier: ['str', 80], flight_number: ['str', 20], booking_ref: ['str', 40],
};
const MEMORY_SPEC = {
  trip_id: ['id'], client_key: ['str', 80], title: ['str', 140], body: ['text', 20000], kind: ['enum', MEMORY_KINDS], mood: ['enum', MOODS, 'nullable'],
  local_date: ['date'], local_time: ['time'], timezone: ['tz'], place_name: ['str', 140], lat: ['lat'], lng: ['lng'], country_code: ['country'],
  city: ['str', 80], address: ['str', 300], weather: ['str', 60], temperature: ['num', -90, 70], private_notes: ['text', 10000],
  favorite: ['bool'], visibility: ['enum', VISIBILITY], sort_order: ['int', -1e6, 1e6],
};
const WISH_SPEC = {
  country_code: ['country'], city: ['str', 80], lat: ['lat'], lng: ['lng'], target_year: ['int', 1900, 2200], priority: ['int', 1, 3],
  reason: ['text', 2000], notes: ['text', 5000], cover_media_id: ['id'], status: ['enum', STATUSES], visibility: ['enum', VISIBILITY],
};
const SETTINGS_SPEC = { home_country: ['country'], home_city: ['str', 80], home_lat: ['lat'], home_lng: ['lng'], timezone: ['tz'], map_style_url: ['url'], map_attribution: ['str', 300], public_enabled: ['bool'] };
const FIELD_FA = { title: 'عنوان', start_date: 'تاریخ رفت', end_date: 'تاریخ برگشت', country_code: 'کشور', lat: 'عرض جغرافیایی', lng: 'طول جغرافیایی', timezone: 'منطقهٔ زمانی', local_date: 'تاریخ', local_time: 'ساعت', rating: 'امتیاز', visibility: 'سطح دسترسی', status: 'وضعیت', travel_type: 'نوع سفر', kind: 'نوع', mood: 'حال', soundtrack_url: 'لینک موسیقی (فقط https)' };
function invalid(errors) { return new HttpError(400, 'مقدار نامعتبر: ' + [...new Set(errors)].map(k => FIELD_FA[k] || k).join('، '), 'validation'); }

function cleanList(arr, spec, max, errors, label) {
  if (arr === undefined) return undefined;
  if (!Array.isArray(arr)) { errors.push(label); return []; }
  return arr.slice(0, max).map(x => clean(spec, x || {}, errors));
}
function cleanNames(arr, max) {
  if (arr === undefined) return undefined;
  const list = Array.isArray(arr) ? arr : String(arr || '').split(/[,،\n]/);
  return [...new Set(list.map(x => str(x, 60)).filter(Boolean))].slice(0, max);
}

// ───────────────────────── responses ─────────────────────────
function jsonRes(status, data, { cache = 'private, no-store', vary = true } = {}) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache };
  if (vary) h.Vary = 'Cookie';
  return new Response(JSON.stringify(data), { status, headers: h });
}
const errRes = e => jsonRes(e.status || 500, { error: e.message || 'خطای داخلی', code: e.code || 'error' });

async function readJson(request, max = LIMITS.json) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) throw new HttpError(413, 'حجم درخواست زیاد است.', 'too_large');
  const t = await request.text();
  if (t.length > max) throw new HttpError(413, 'حجم درخواست زیاد است.', 'too_large');
  if (!t) return {};
  try { const v = JSON.parse(t); if (!v || typeof v !== 'object') throw 0; return v; } catch (e) { throw new HttpError(400, 'JSON نامعتبر است.', 'bad_json'); }
}

// ───────────────────────── viewer (who is asking) ─────────────────────────
async function getSettings(env) {
  try { return await adb(env).prepare('SELECT * FROM atlas_settings ORDER BY created_at LIMIT 1').first(); }
  catch (e) { throw new HttpError(503, 'جدول‌های اطلس هنوز ساخته نشده‌اند (migration را اجرا کنید).', 'not_migrated'); }
}

async function getViewer(request, env, url) {
  const settings = await getSettings(env);
  let user = null, admin = false;
  if (/(?:^|;\s*)sid=/.test(request.headers.get('cookie') || '')) {
    try { const H = makeHelpers(env); const db = await H.read(); user = H.me(request, db) || null; admin = !!user && H.isAdmin(db, user); } catch (e) { user = null; }
  }
  const isOwner = !!user && admin && (!settings || settings.owner_id === user.id);
  const v = { settings, user, admin, isOwner, ownerId: settings ? settings.owner_id : (isOwner ? user.id : null), publicEnabled: !!(settings && settings.public_enabled), share: null, shareToken: null, tz: (settings && settings.timezone) || 'Asia/Tehran' };
  const tok = url.searchParams.get('share');
  if (tok && !isOwner) {
    if (!/^[a-f0-9]{64}$/.test(tok)) throw new HttpError(404, 'لینک اشتراک معتبر نیست.', 'bad_share');
    const H = makeHelpers(env), rl = H.checkRateLimit('atlas-share:' + H.clientIp(request), 60, 10 * 60e3);
    if (!rl.ok) throw new HttpError(429, 'تلاش زیاد؛ کمی بعد دوباره امتحان کن.', 'rate_limited');
    const row = await adb(env).prepare('SELECT * FROM atlas_share_links WHERE token_hash=? AND revoked_at IS NULL').bind(await sha256Hex(tok)).first();
    if (!row || (row.expires_at && row.expires_at < nowIso()) || (v.ownerId && row.owner_id !== v.ownerId)) throw new HttpError(404, 'این لینک اشتراک منقضی یا لغو شده است.', 'bad_share');
    v.share = row; v.shareToken = tok;
  }
  return v;
}

async function requireOwner(request, env, url) {
  const v = await getViewer(request, env, url);
  if (!v.user) throw new HttpError(401, 'ابتدا وارد حساب شوید.', 'unauthenticated');
  if (!v.admin) throw new HttpError(403, 'مدیریت اطلس فقط برای صاحب سایت است.', 'forbidden');
  if (v.settings && v.settings.owner_id !== v.user.id) throw new HttpError(403, 'این اطلس متعلق به حساب دیگری است.', 'forbidden');
  // cross-site writes: the session cookie is SameSite=Lax, and a browser Origin from elsewhere is refused outright
  if (request.method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'درخواست از مبدأ دیگر پذیرفته نیست.', 'bad_origin');
  }
  if (!v.settings) {
    const t = nowIso();
    await adb(env).prepare('INSERT OR IGNORE INTO atlas_settings (owner_id, timezone, public_enabled, settings_json, created_at, updated_at) VALUES (?,?,?,?,?,?)').bind(v.user.id, 'Asia/Tehran', 0, '{}', t, t).run();
    v.settings = await getSettings(env); v.ownerId = v.user.id; v.isOwner = v.settings.owner_id === v.user.id;
    if (!v.isOwner) throw new HttpError(403, 'این اطلس متعلق به حساب دیگری است.', 'forbidden');
  }
  return v;
}

// ───────────────────────── snapshot + access control ─────────────────────────
async function loadSnapshot(env, ownerId, { deleted = false } = {}) {
  const A = adb(env), del = deleted ? 'IS NOT NULL' : 'IS NULL';
  if (!ownerId) return { trips: [], memories: [], media: [], wishlist: [] };
  const [trips, dests, segs, comps, memories, tags, media, wishlist] = (await A.batch([
    A.prepare(`SELECT * FROM atlas_trips WHERE owner_id=? AND deleted_at ${del} ORDER BY COALESCE(start_date,'9999-12-31'), sort_order, created_at`).bind(ownerId),
    A.prepare('SELECT td.trip_id, td.sort_order AS td_order, td.arrive_date, td.depart_date, d.id, d.country_code, d.city, d.lat, d.lng, d.timezone FROM atlas_trip_destinations td JOIN atlas_destinations d ON d.id=td.destination_id WHERE d.owner_id=? ORDER BY td.trip_id, td.sort_order').bind(ownerId),
    A.prepare('SELECT s.* FROM atlas_transport_segments s JOIN atlas_trips t ON t.id=s.trip_id WHERE t.owner_id=? ORDER BY s.trip_id, s.sort_order').bind(ownerId),
    A.prepare('SELECT tc.trip_id, c.name FROM atlas_trip_companions tc JOIN atlas_companions c ON c.id=tc.companion_id WHERE c.owner_id=? ORDER BY c.name').bind(ownerId),
    A.prepare(`SELECT * FROM atlas_memories WHERE owner_id=? AND deleted_at ${del} ORDER BY COALESCE(local_date,'9999-12-31'), sort_order, local_time, created_at`).bind(ownerId),
    A.prepare('SELECT mt.memory_id, t.name FROM atlas_memory_tags mt JOIN atlas_tags t ON t.id=mt.tag_id WHERE t.owner_id=? ORDER BY t.name').bind(ownerId),
    A.prepare(`SELECT * FROM atlas_media WHERE owner_id=? AND deleted_at ${del} ORDER BY sort_order, created_at`).bind(ownerId),
    A.prepare(`SELECT * FROM atlas_wishlist WHERE owner_id=? AND deleted_at ${del} ORDER BY priority, COALESCE(target_year, 9999), created_at`).bind(ownerId),
  ])).map(r => r.results || []);
  const group = (rows, key) => { const m = new Map(); for (const r of rows) { if (!m.has(r[key])) m.set(r[key], []); m.get(r[key]).push(r); } return m; };
  const dBy = group(dests, 'trip_id'), sBy = group(segs, 'trip_id'), cBy = group(comps, 'trip_id'), tBy = group(tags, 'memory_id');
  for (const t of trips) {
    t.destinations = (dBy.get(t.id) || []).map(d => ({ id: d.id, country_code: d.country_code, city: d.city, lat: d.lat, lng: d.lng, timezone: d.timezone, arrive_date: d.arrive_date, depart_date: d.depart_date, sort_order: d.td_order }));
    t.segments = sBy.get(t.id) || [];
    t.companions = (cBy.get(t.id) || []).map(c => c.name);
  }
  for (const m of memories) { m.tags = (tBy.get(m.id) || []).map(x => x.name); try { m.companions = JSON.parse(m.companions || '[]'); } catch (e) { m.companions = []; } }
  return { trips, memories, media, wishlist };
}

const RANK = { private: 0, unlisted: 1, public: 2 };
// level: 'owner' | 'public' | 'shared' | null
function tripLevel(t, v) {
  if (v.isOwner) return 'owner';
  if (!t || t.deleted_at || t.is_draft || t.archived_at) return null;
  if (v.share && v.share.target_type === 'trip' && v.share.target_id === t.id && RANK[t.visibility] >= 1) return 'shared';
  if (t.visibility === 'public' && v.publicEnabled) return 'public';
  return null;
}
function memoryLevel(m, tripById, v) {
  if (v.isOwner) return 'owner';
  if (!m || m.deleted_at) return null;
  const trip = m.trip_id ? tripById.get(m.trip_id) : null;
  if (m.trip_id && !trip) return null;
  if (trip) {
    const tl = tripLevel(trip, v);
    if (tl === 'shared' && RANK[m.visibility] >= 1) return 'shared';
    if (tl === 'public' && m.visibility === 'public') return 'public';
    // a memory's own share link: needs the memory unlisted/public and its trip not private/draft
    if (v.share && v.share.target_type === 'memory' && v.share.target_id === m.id && RANK[m.visibility] >= 1 && RANK[trip.visibility] >= 1 && !trip.is_draft && !trip.deleted_at) return 'shared';
    return null;
  }
  if (m.visibility === 'public' && v.publicEnabled) return 'public';
  if (v.share && v.share.target_type === 'memory' && v.share.target_id === m.id && RANK[m.visibility] >= 1) return 'shared';
  return null;
}

function accessible(snap, v) {
  const tripById = new Map(snap.trips.map(t => [t.id, t]));
  const trips = snap.trips.filter(t => tripLevel(t, v));
  const memories = snap.memories.filter(m => memoryLevel(m, tripById, v));
  const memIds = new Set(memories.map(m => m.id)), tripIds = new Set(trips.map(t => t.id));
  const media = snap.media.filter(x => v.isOwner || (x.memory_id ? memIds.has(x.memory_id) : x.trip_id ? tripIds.has(x.trip_id) : false));
  const wishlist = snap.wishlist.filter(w => v.isOwner || (w.visibility === 'public' && v.publicEnabled));
  return { trips, memories, media, wishlist, tripById, allTripById: tripById };
}

// ───────────────────────── serializers ─────────────────────────
const round1 = x => (typeof x === 'number' ? Math.round(x * 10) / 10 : x);
function country(code, lang) { const r = countryRow(code); return r ? { code: r[0], name: r[2], name_fa: r[3], continent: r[4] } : null; }
function mediaUrl(m, variant, v) { return `/atlas-media/${m.id}/${variant}` + (v.shareToken ? `?share=${v.shareToken}` : ''); }
function mediaOut(m, v, trip) {
  const owner = v.isOwner;
  const o = { id: m.id, kind: m.kind, width: m.width, height: m.height, duration: m.duration, caption: m.caption, trip_id: m.trip_id, memory_id: m.memory_id, sort_order: m.sort_order };
  if (m.kind === 'image') {
    o.thumb = m.thumb_key ? mediaUrl(m, 'thumb', v) : (owner ? mediaUrl(m, 'original', v) : null);
    o.display = m.display_key ? mediaUrl(m, 'display', v) : (owner ? mediaUrl(m, 'original', v) : null);
  } else o.src = owner || m.public_original ? mediaUrl(m, 'original', v) : null;
  if (owner) Object.assign(o, { mime: m.mime, bytes: m.bytes, derived_bytes: m.derived_bytes, original: mediaUrl(m, 'original', v), taken_at: m.taken_at, lat: m.lat, lng: m.lng, public_original: !!m.public_original, has_display: !!m.display_key, has_thumb: !!m.thumb_key, created_at: m.created_at });
  else if (trip && !trip.hide_dates && m.taken_at) o.taken_on = String(m.taken_at).slice(0, 10);
  return o;
}
function tripCore(t, v, extra = {}) {
  const owner = v.isOwner, hideC = !owner && t.hide_coords, hideD = !owner && t.hide_dates;
  const days = t.start_date && t.end_date ? dayNum(t.end_date) - dayNum(t.start_date) + 1 : null;
  const o = {
    id: t.id, slug: t.slug, title: t.title, subtitle: t.subtitle, country: country(t.country_code), city: t.city,
    lat: hideC ? round1(t.lat) : t.lat, lng: hideC ? round1(t.lng) : t.lng, coords_precision: hideC ? 'approximate' : 'exact',
    timezone: t.timezone, start_date: hideD ? (t.start_date || '').slice(0, 4) || null : t.start_date, end_date: hideD ? null : t.end_date,
    date_precision: hideD ? 'year' : 'day', days, nights: days != null ? days - 1 : null,
    travel_type: t.travel_type, status: t.status, rating: t.rating, would_revisit: t.would_revisit == null ? null : !!t.would_revisit, favorite: !!t.favorite,
    destinations: t.destinations.map(d => ({ country: country(d.country_code), city: d.city, lat: hideC ? round1(d.lat) : d.lat, lng: hideC ? round1(d.lng) : d.lng, timezone: d.timezone, arrive_date: hideD ? null : d.arrive_date, depart_date: hideD ? null : d.depart_date })),
    segments: t.segments.map(s => {
      const x = { kind: s.kind, from_name: s.from_name, from_code: s.from_code, from_lat: hideC ? round1(s.from_lat) : s.from_lat, from_lng: hideC ? round1(s.from_lng) : s.from_lng, to_name: s.to_name, to_code: s.to_code, to_lat: hideC ? round1(s.to_lat) : s.to_lat, to_lng: hideC ? round1(s.to_lng) : s.to_lng, depart_date: hideD ? null : s.depart_date, arrive_date: hideD ? null : s.arrive_date, carrier: s.carrier, distance_km: Math.round(haversineKm(s.from_lat, s.from_lng, s.to_lat, s.to_lng)) };
      if (owner) Object.assign(x, { id: s.id, flight_number: s.flight_number, booking_ref: s.booking_ref });
      return x;
    }),
    ...extra,
  };
  if (owner || !t.hide_companions) o.companions = t.companions;
  if (owner || !t.hide_accommodation) o.accommodation = t.accommodation;
  if (owner) Object.assign(o, { visibility: t.visibility, is_draft: !!t.is_draft, hide_coords: !!t.hide_coords, hide_dates: !!t.hide_dates, hide_accommodation: !!t.hide_accommodation, hide_companions: !!t.hide_companions, private_notes: t.private_notes, cover_media_id: t.cover_media_id, wishlist_id: t.wishlist_id, sort_order: t.sort_order, archived_at: t.archived_at, created_at: t.created_at, updated_at: t.updated_at, deleted_at: t.deleted_at, country_code: t.country_code });
  return o;
}
function memoryOut(m, v, trip, mediaList) {
  const owner = v.isOwner, hideC = !owner && trip && trip.hide_coords, hideD = !owner && trip && trip.hide_dates;
  const o = {
    id: m.id, trip_id: m.trip_id, trip_slug: trip ? trip.slug : null, trip_title: trip ? trip.title : null, title: m.title, body: m.body, kind: m.kind, mood: m.mood,
    local_date: hideD ? (m.local_date || '').slice(0, 4) || null : m.local_date, local_time: hideD ? null : m.local_time, timezone: m.timezone, date_precision: hideD ? 'year' : 'day',
    place_name: m.place_name, lat: hideC ? null : m.lat, lng: hideC ? null : m.lng, country: country(m.country_code), city: m.city,
    weather: m.weather, temperature: m.temperature, favorite: !!m.favorite, tags: m.tags, sort_order: m.sort_order,
    media: (mediaList || []).map(x => mediaOut(x, v, trip)),
  };
  if (owner || !(trip && trip.hide_companions)) o.companions = m.companions;
  if (owner || !(trip && trip.hide_accommodation)) o.address = hideC ? '' : m.address;
  if (owner) Object.assign(o, { visibility: m.visibility, private_notes: m.private_notes, occurred_at: m.occurred_at, client_key: m.client_key, created_at: m.created_at, updated_at: m.updated_at, deleted_at: m.deleted_at, country_code: m.country_code, address: m.address });
  return o;
}
function wishOut(w, v) {
  const o = { id: w.id, country: country(w.country_code), city: w.city, lat: w.lat, lng: w.lng, target_year: w.target_year, priority: w.priority, reason: w.reason, status: w.status, cover: w.cover_media_id ? `/atlas-media/${w.cover_media_id}/display` : null };
  if (v.isOwner) Object.assign(o, { notes: w.notes, visibility: w.visibility, cover_media_id: w.cover_media_id, trip_id: w.trip_id, created_at: w.created_at, updated_at: w.updated_at, deleted_at: w.deleted_at, country_code: w.country_code });
  return o;
}

// cover = chosen cover, else the trip's first accessible image
function coverOf(t, mediaByTrip, v) {
  const list = mediaByTrip.get(t.id) || [];
  const m = list.find(x => x.id === t.cover_media_id && x.kind === 'image') || list.find(x => x.kind === 'image');
  if (!m) return null;
  const o = mediaOut(m, v, t);
  return o.display || o.thumb ? { id: m.id, thumb: o.thumb, display: o.display, width: m.width, height: m.height } : null;
}

function indexes(acc) {
  const mediaByTrip = new Map(), mediaByMemory = new Map(), memByTrip = new Map();
  const memTrip = new Map(acc.memories.map(m => [m.id, m.trip_id]));
  for (const x of acc.media) {
    const tid = x.trip_id || memTrip.get(x.memory_id);
    if (tid) { if (!mediaByTrip.has(tid)) mediaByTrip.set(tid, []); mediaByTrip.get(tid).push(x); }
    if (x.memory_id) { if (!mediaByMemory.has(x.memory_id)) mediaByMemory.set(x.memory_id, []); mediaByMemory.get(x.memory_id).push(x); }
  }
  for (const m of acc.memories) if (m.trip_id) { if (!memByTrip.has(m.trip_id)) memByTrip.set(m.trip_id, []); memByTrip.get(m.trip_id).push(m); }
  return { mediaByTrip, mediaByMemory, memByTrip };
}

// the trip's arrival is the last outbound flight: on a round trip, the leg before the one that flies home
export function arrivalCode(flights) {
  if (!flights.length) return null;
  const home = flights[0].from_code, last = flights[flights.length - 1];
  const out = flights.length > 1 && home && last.to_code === home ? flights[flights.length - 2] : last;
  return out.to_code || null;
}
function tripCard(t, v, ix, n) {
  const media = ix.mediaByTrip.get(t.id) || [];
  const km = t.segments.reduce((a, s) => a + haversineKm(s.from_lat, s.from_lng, s.to_lat, s.to_lng), 0);
  const flights = t.segments.filter(s => s.kind === 'flight');
  return tripCore(t, v, {
    trip_number: n, cover: coverOf(t, ix.mediaByTrip, v), photo_count: media.filter(x => x.kind === 'image').length, video_count: media.filter(x => x.kind === 'video').length,
    memory_count: (ix.memByTrip.get(t.id) || []).length, distance_km: Math.round(km), distance_estimated: true,
    departure_code: flights[0] ? flights[0].from_code : null, arrival_code: arrivalCode(flights),
    intro_excerpt: String(t.intro || '').replace(/[#*_>`\[\]]/g, '').slice(0, 220),
  });
}

// trip numbers follow chronology of all accessible trips (oldest = 1)
function numbering(trips) { const m = new Map(); trips.slice().sort((a, b) => String(a.start_date || '9999').localeCompare(String(b.start_date || '9999')) || String(a.created_at).localeCompare(String(b.created_at))).forEach((t, i) => m.set(t.id, i + 1)); return m; }

// ───────────────────────── statistics ─────────────────────────
function tripCountries(t) { const s = new Set(t.destinations.map(d => d.country_code).filter(Boolean)); if (t.country_code) s.add(t.country_code); return s; }
function tripCities(t) {
  const s = new Map();
  for (const d of t.destinations) if (d.city) s.set(d.country_code + '|' + normFa(d.city), { country_code: d.country_code, city: d.city, lat: d.lat, lng: d.lng });
  if (t.city && t.country_code && !t.destinations.length) s.set(t.country_code + '|' + normFa(t.city), { country_code: t.country_code, city: t.city, lat: t.lat, lng: t.lng });
  return [...s.values()];
}
// merge [start,end] day intervals so overlapping trips never count a day twice
function mergeIntervals(list) {
  const iv = list.filter(x => x[0] != null && x[1] != null && x[1] >= x[0]).sort((a, b) => a[0] - b[0]), out = [];
  for (const x of iv) { const last = out[out.length - 1]; if (last && x[0] <= last[1] + 1) last[1] = Math.max(last[1], x[1]); else out.push([x[0], x[1]]); }
  return out;
}

export function computeStats(acc, v, today) {
  const home = v.settings || {}, homeCountry = home.home_country || null;
  const visited = acc.trips.filter(t => VISITED.has(t.status) && (!t.start_date || t.start_date <= today));
  const countries = new Map(), cities = new Map(), continents = new Set(), perYear = {}, countriesByYear = {}, distanceByYear = {}, continentCount = {};
  let flights = 0, km = 0, flightKm = 0;
  const ranking = new Map();
  for (const t of visited) {
    const y = (t.start_date || '').slice(0, 4) || 'unknown';
    perYear[y] = (perYear[y] || 0) + 1;
    for (const c of tripCountries(t)) {
      const prev = countries.get(c);
      countries.set(c, { code: c, visits: (prev ? prev.visits : 0) + 1, first: prev ? prev.first : t.start_date, last: t.start_date || (prev && prev.last) });
      const r = countryRow(c); if (r) { continents.add(r[4]); }
      (countriesByYear[y] ||= new Set()).add(c);
    }
    for (const c of tripCities(t)) { const k = c.country_code + '|' + normFa(c.city); const prev = cities.get(k); cities.set(k, { ...c, visits: (prev ? prev.visits : 0) + 1 }); }
    for (const s of t.segments) {
      const d = haversineKm(s.from_lat, s.from_lng, s.to_lat, s.to_lng);
      km += d; if (s.kind === 'flight') { flights++; flightKm += d; }
      const sy = (s.depart_date || t.start_date || '').slice(0, 4) || 'unknown';
      distanceByYear[sy] = (distanceByYear[sy] || 0) + d;
    }
    const key = t.country_code + '|' + normFa(t.city || '');
    const rk = ranking.get(key) || { country_code: t.country_code, city: t.city, visits: 0, ratingSum: 0, rated: 0, favorite: 0 };
    rk.visits++; if (t.rating) { rk.ratingSum += t.rating; rk.rated++; } if (t.favorite) rk.favorite++;
    ranking.set(key, rk);
  }
  for (const c of countries.keys()) { const r = countryRow(c); if (r) continentCount[r[4]] = (continentCount[r[4]] || 0) + 1; }
  const dated = visited.filter(t => t.start_date && t.end_date);
  const daysOf = t => dayNum(t.end_date) - dayNum(t.start_date) + 1;
  const merged = mergeIntervals(dated.map(t => [dayNum(t.start_date), dayNum(t.end_date)]));
  const travelDays = merged.reduce((a, [s, e]) => a + e - s + 1, 0);
  const abroadTrips = homeCountry ? dated.filter(t => [...tripCountries(t)].some(c => c !== homeCountry)) : [];
  const nightsAbroad = mergeIntervals(abroadTrips.map(t => [dayNum(t.start_date), dayNum(t.end_date)])).reduce((a, [s, e]) => a + e - s, 0);
  const byDays = dated.slice().sort((a, b) => daysOf(b) - daysOf(a));
  const chrono = visited.filter(t => t.start_date).sort((a, b) => a.start_date.localeCompare(b.start_date));
  const intl = homeCountry ? chrono.filter(t => [...tripCountries(t)].some(c => c !== homeCountry)) : [];
  let farthest = null;
  if (home.home_lat != null && home.home_lng != null) {
    for (const t of visited) for (const c of [...tripCities(t), ...t.destinations]) {
      const d = haversineKm(home.home_lat, home.home_lng, c.lat, c.lng);
      if (d && (!farthest || d > farthest.km)) farthest = { country: country(c.country_code), city: c.city, km: Math.round(d), trip_slug: t.slug };
    }
  }
  const pick = t => t ? { slug: t.slug, title: t.title, start_date: v.isOwner || !t.hide_dates ? t.start_date : (t.start_date || '').slice(0, 4), days: t.start_date && t.end_date ? daysOf(t) : null, country: country(t.country_code), city: t.city } : null;
  const most = (map) => { let best = null; for (const x of map.values()) if (!best || x.visits > best.visits) best = x; return best; };
  const mc = most(countries), mci = most(cities);
  const years = Object.keys(perYear).filter(y => y !== 'unknown').sort();
  const activeYear = years.reduce((b, y) => (!b || perYear[y] > perYear[b] ? y : b), null);
  const span = years.length ? Number(years[years.length - 1]) - Number(years[0]) + 1 : 0;
  // activity heatmap: one entry per travel day (+ memories that day); trips with hidden dates are left out for visitors
  const activity = {};
  for (const t of dated) { if (!v.isOwner && t.hide_dates) continue; for (let d = dayNum(t.start_date); d <= dayNum(t.end_date) && d - dayNum(t.start_date) < 400; d++) { const k = dayStr(d); activity[k] = activity[k] || { travel: 0, memories: 0 }; activity[k].travel = 1; } }
  for (const m of acc.memories) { const t = m.trip_id ? acc.tripById.get(m.trip_id) : null; if (!m.local_date || (!v.isOwner && t && t.hide_dates)) continue; const a = activity[m.local_date] || { travel: 0, memories: 0 }; a.memories++; activity[m.local_date] = a; }
  const counted = [...countries.keys()].filter(c => { const r = countryRow(c); return r && r[7]; }).length;
  return {
    countries: countries.size, cities: cities.size, continents: continents.size, trips: visited.length, flights,
    distance_km: Math.round(km), flight_distance_km: Math.round(flightKm), distance_estimated: true, distance_method: 'haversine',
    travel_days: travelDays, nights_abroad: homeCountry ? nightsAbroad : null, home_configured: !!homeCountry,
    photos: acc.media.filter(x => x.kind === 'image').length, videos: acc.media.filter(x => x.kind === 'video').length, memories: acc.memories.length,
    world: { visited: counted, total: ATLAS_WORLD_TOTAL, percent: Math.round((counted / ATLAS_WORLD_TOTAL) * 1000) / 10, dataset: 'UN member states (193) + observer states (2); world-countries 5.1.0 (ODbL)' },
    most_visited_country: mc ? { ...country(mc.code), visits: mc.visits } : null,
    most_visited_city: mci ? { country: country(mci.country_code), city: mci.city, visits: mci.visits } : null,
    longest_trip: pick(byDays[0]), shortest_trip: pick(byDays[byDays.length - 1]),
    first_international_trip: pick(intl[0]), first_trip: pick(chrono[0]), most_recent_trip: pick(chrono[chrono.length - 1]),
    farthest_destination: farthest, most_active_year: activeYear ? { year: activeYear, trips: perYear[activeYear] } : null,
    trips_per_year: perYear, countries_by_year: Object.fromEntries(Object.entries(countriesByYear).map(([y, s]) => [y, [...s]])),
    distance_by_year: Object.fromEntries(Object.entries(distanceByYear).map(([y, d]) => [y, Math.round(d)])),
    countries_by_continent: continentCount, continents_list: [...continents].map(c => ({ code: c, name: ATLAS_CONTINENTS[c][0], name_fa: ATLAS_CONTINENTS[c][1] })),
    trips_per_year_avg: span ? Math.round((visited.filter(t => t.start_date).length / span) * 10) / 10 : 0,
    favorite_destinations: [...ranking.values()].map(r => ({ country: country(r.country_code), city: r.city, visits: r.visits, rating: r.rated ? Math.round((r.ratingSum / r.rated) * 10) / 10 : null, favorite: r.favorite > 0 })).sort((a, b) => (b.favorite - a.favorite) || ((b.rating || 0) - (a.rating || 0)) || (b.visits - a.visits)).slice(0, 10),
    visited_countries: [...countries.values()].map(c => ({ ...country(c.code), visits: c.visits })),
    activity,
  };
}

// ───────────────────────── achievements ─────────────────────────
export const ACHIEVEMENTS = [
  { code: 'first_takeoff', en: 'First Takeoff', fa: 'اولین پرواز', desc_en: 'Complete the first international trip.', desc_fa: 'اولین سفر خارجی', metric: 'intl', goal: 1 },
  { code: 'explorer', en: 'Explorer', fa: 'کاشف', desc_en: 'Visit 5 countries.', desc_fa: 'دیدن ۵ کشور', metric: 'countries', goal: 5 },
  { code: 'world_wanderer', en: 'World Wanderer', fa: 'جهان‌گرد', desc_en: 'Visit 10 countries.', desc_fa: 'دیدن ۱۰ کشور', metric: 'countries', goal: 10 },
  { code: 'global_citizen', en: 'Global Citizen', fa: 'شهروند جهان', desc_en: 'Visit 25 countries.', desc_fa: 'دیدن ۲۵ کشور', metric: 'countries', goal: 25 },
  { code: 'century_club', en: 'Century Club', fa: 'باشگاه صدتایی', desc_en: 'Visit 100 countries.', desc_fa: 'دیدن ۱۰۰ کشور', metric: 'countries', goal: 100 },
  { code: 'continental', en: 'Continental Explorer', fa: 'کاشف قاره‌ها', desc_en: 'Visit 5 continents.', desc_fa: 'دیدن ۵ قاره', metric: 'continents', goal: 5 },
  { code: 'around_the_world', en: 'Around the World', fa: 'دور دنیا', desc_en: 'Travel an estimated 40,075 km.', desc_fa: 'پیمودن تخمینی ۴۰٬۰۷۵ کیلومتر', metric: 'km', goal: 40075 },
  { code: 'frequent_flyer', en: 'Frequent Flyer', fa: 'مسافر همیشگی', desc_en: 'Complete 50 recorded flights.', desc_fa: '۵۰ پرواز ثبت‌شده', metric: 'flights', goal: 50 },
  { code: 'solo_adventure', en: 'Solo Adventure', fa: 'ماجرای تنها', desc_en: 'Complete a solo trip.', desc_fa: 'یک سفر تنهایی', metric: 'solo', goal: 1 },
  { code: 'memory_collector', en: 'Memory Collector', fa: 'گردآورندهٔ خاطره', desc_en: 'Save 100 memories.', desc_fa: 'ثبت ۱۰۰ خاطره', metric: 'memories', goal: 100 },
  { code: 'photographer', en: 'Photographer', fa: 'عکاس', desc_en: 'Upload 500 photos.', desc_fa: 'بارگذاری ۵۰۰ عکس', metric: 'photos', goal: 500 },
];
// replays the archive chronologically, so each badge gets the date its threshold was actually crossed
export function computeAchievements(acc, v, today, stored = []) {
  const homeCountry = (v.settings || {}).home_country;
  const events = [];
  for (const t of acc.trips) {
    if (!VISITED.has(t.status) || !t.start_date || t.start_date > today) continue;
    events.push({ date: t.end_date && t.end_date <= today ? t.end_date : t.start_date, trip: t });
  }
  for (const m of acc.memories) events.push({ date: m.local_date || String(m.created_at).slice(0, 10), memory: m });
  for (const x of acc.media) if (x.kind === 'image') events.push({ date: String(x.taken_at || x.created_at).slice(0, 10), photo: x });
  events.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const val = { intl: 0, countries: 0, continents: 0, km: 0, flights: 0, solo: 0, memories: 0, photos: 0 }, seenC = new Set(), seenK = new Set(), unlocked = {};
  for (const e of events) {
    if (e.trip) {
      const cs = tripCountries(e.trip);
      if (homeCountry && [...cs].some(c => c !== homeCountry)) val.intl++;
      for (const c of cs) { seenC.add(c); const r = countryRow(c); if (r) seenK.add(r[4]); }
      val.countries = seenC.size; val.continents = seenK.size;
      for (const s of e.trip.segments) { val.km += haversineKm(s.from_lat, s.from_lng, s.to_lat, s.to_lng); if (s.kind === 'flight') val.flights++; }
      if (e.trip.travel_type === 'solo') val.solo++;
    } else if (e.memory) val.memories++;
    else if (e.photo) val.photos++;
    for (const a of ACHIEVEMENTS) if (!unlocked[a.code] && val[a.metric] >= a.goal) unlocked[a.code] = e.date;
  }
  const storedBy = new Map(stored.map(s => [s.code, s.unlocked_at]));
  return ACHIEVEMENTS.map(a => ({ code: a.code, name: a.en, name_fa: a.fa, description: a.desc_en, description_fa: a.desc_fa, goal: a.goal, progress: Math.round(Math.min(val[a.metric], a.goal) * 10) / 10, value: Math.round(val[a.metric]), unlocked: !!unlocked[a.code], unlocked_at: unlocked[a.code] ? (storedBy.get(a.code) && v.isOwner ? storedBy.get(a.code) : unlocked[a.code]) : null, requires_home: a.metric === 'intl' && !homeCountry }));
}

// ───────────────────────── public read endpoints ─────────────────────────
async function readContext(request, env, url) {
  const v = await getViewer(request, env, url);
  const snap = await loadSnapshot(env, v.ownerId);
  const acc = accessible(snap, v);
  return { v, acc, ix: indexes(acc), today: localToday(v.tz), nums: numbering(acc.trips) };
}
const cacheFor = v => (v.isOwner || v.share ? 'private, no-store' : 'public, max-age=60');
const page = (url, def = 20, max = 100) => { const p = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1), l = Math.min(max, Math.max(1, parseInt(url.searchParams.get('limit') || String(def), 10) || def)); return { page: p, limit: l, slice: a => a.slice((p - 1) * l, p * l) }; };

function filterTrips(trips, url, v, ix) {
  const q = normFa(url.searchParams.get('q')), year = url.searchParams.get('year'), cc = (url.searchParams.get('country') || '').toUpperCase(), cont = (url.searchParams.get('continent') || '').toUpperCase();
  const city = normFa(url.searchParams.get('city')), type = url.searchParams.get('type'), fav = url.searchParams.get('favorite'), comp = normFa(url.searchParams.get('companion'));
  const from = url.searchParams.get('from'), to = url.searchParams.get('to'), status = url.searchParams.get('status');
  return trips.filter(t => {
    if (year && (t.start_date || '').slice(0, 4) !== year) return false;
    const cs = tripCountries(t);
    if (cc && !cs.has(cc)) return false;
    if (cont && ![...cs].some(c => (countryRow(c) || [])[4] === cont)) return false;
    if (city && !tripCities(t).some(c => normFa(c.city).includes(city))) return false;
    if (type && t.travel_type !== type) return false;
    if (status && t.status !== status) return false;
    if (fav === '1' && !t.favorite) return false;
    if (comp && !((v.isOwner || !t.hide_companions) && t.companions.some(n => normFa(n).includes(comp)))) return false;
    if (from && isDate(from) && (!t.end_date || t.end_date < from) && (!t.start_date || t.start_date < from)) return false;
    if (to && isDate(to) && (!t.start_date || t.start_date > to)) return false;
    if (q) {
      const hay = normFa([t.title, t.subtitle, t.city, ...[...cs].flatMap(c => { const r = countryRow(c) || []; return [r[2], r[3]]; }), ...tripCities(t).map(c => c.city), v.isOwner ? t.intro : String(t.intro || '').slice(0, 2000)].join(' '));
      const memHit = (ix.memByTrip.get(t.id) || []).some(m => normFa(m.title + ' ' + m.place_name + ' ' + m.body).includes(q));
      if (!hay.includes(q) && !memHit) return false;
    }
    return true;
  });
}

async function routePublic(request, env, url, p) {
  const ctx = await readContext(request, env, url), { v, acc, ix, today, nums } = ctx;
  const H = makeHelpers(env), rl = H.checkRateLimit('atlas-read:' + H.clientIp(request), 240, 60e3);
  if (!rl.ok && !v.isOwner) throw new HttpError(429, 'درخواست زیاد؛ کمی صبر کن.', 'rate_limited');
  const cache = { cache: cacheFor(v) };
  const card = t => tripCard(t, v, ix, nums.get(t.id));

  if (p === '/api/atlas') {
    const stats = computeStats(acc, v, today);
    const recent = acc.trips.filter(t => t.start_date && t.start_date <= today).sort((a, b) => b.start_date.localeCompare(a.start_date)).slice(0, 6).map(card);
    const favMem = acc.memories.filter(m => m.favorite).slice(-6).reverse().map(m => memoryOut(m, v, acc.tripById.get(m.trip_id), ix.mediaByMemory.get(m.id)));
    return jsonRes(200, {
      owner: { is_owner: v.isOwner, public_enabled: v.publicEnabled, configured: !!v.settings },
      map: { style_url: (v.settings && v.settings.map_style_url) || null, attribution: (v.settings && v.settings.map_attribution) || null },
      stats: { countries: stats.countries, cities: stats.cities, continents: stats.continents, trips: stats.trips, flights: stats.flights, distance_km: stats.distance_km, distance_estimated: true, nights_abroad: stats.nights_abroad, travel_days: stats.travel_days, memories: stats.memories, photos: stats.photos, world: stats.world },
      recent_trips: recent, favorite_trips: acc.trips.filter(t => t.favorite).slice(-6).reverse().map(card), favorite_memories: favMem,
      on_this_day: onThisDay(acc, v, ix, today, url.searchParams.get('cal')).slice(0, 6), wishlist: acc.wishlist.slice(0, 8).map(w => wishOut(w, v)),
      upcoming: v.isOwner ? acc.trips.filter(t => t.start_date && t.start_date > today).slice(0, 4).map(card) : [],
    }, cache);
  }
  if (p === '/api/atlas/trips') {
    const list = filterTrips(acc.trips, url, v, ix).sort((a, b) => String(b.start_date || '').localeCompare(String(a.start_date || '')));
    const pg = page(url, 24);
    return jsonRes(200, { items: pg.slice(list).map(card), total: list.length, page: pg.page, limit: pg.limit }, cache);
  }
  let m;
  if ((m = /^\/api\/atlas\/trips\/([^/]+)$/.exec(p))) {
    const key = decodeURIComponent(m[1]);
    const t = acc.trips.find(x => x.slug === key || (v.isOwner && x.id === key));
    if (!t) throw new HttpError(404, 'سفر پیدا نشد.', 'not_found');
    const chrono = acc.trips.filter(x => x.start_date).sort((a, b) => a.start_date.localeCompare(b.start_date)), i = chrono.findIndex(x => x.id === t.id);
    const mems = (ix.memByTrip.get(t.id) || []).map(x => memoryOut(x, v, t, ix.mediaByMemory.get(x.id)));
    const media = (ix.mediaByTrip.get(t.id) || []).map(x => mediaOut(x, v, t));
    const nb = x => x ? { slug: x.slug, title: x.title, city: x.city, country: country(x.country_code), cover: coverOf(x, ix.mediaByTrip, v) } : null;
    return jsonRes(200, { trip: { ...card(t), intro: t.intro, conclusion: t.conclusion, favorite_food: t.favorite_food, favorite_memory: t.favorite_memory, soundtrack_url: t.soundtrack_url }, memories: mems, media, prev: i > 0 ? nb(chrono[i - 1]) : null, next: i >= 0 && i < chrono.length - 1 ? nb(chrono[i + 1]) : null }, cache);
  }
  if (p === '/api/atlas/memories') {
    const q = normFa(url.searchParams.get('q')), trip = url.searchParams.get('trip'), mood = url.searchParams.get('mood'), kind = url.searchParams.get('kind'), tag = normFa(url.searchParams.get('tag')), year = url.searchParams.get('year'), fav = url.searchParams.get('favorite');
    const tr = trip ? acc.trips.find(x => x.slug === trip || x.id === trip) : null;
    if (trip && !tr) throw new HttpError(404, 'سفر پیدا نشد.', 'not_found');
    let list = acc.memories.filter(x => (!tr || x.trip_id === tr.id) && (!mood || x.mood === mood) && (!kind || x.kind === kind) && (fav !== '1' || x.favorite) && (!year || (x.local_date || '').startsWith(year)) && (!tag || x.tags.some(n => normFa(n) === tag)) && (!q || normFa([x.title, x.body, x.place_name, x.city, ...x.tags].join(' ')).includes(q)));
    list = list.slice().sort((a, b) => String(b.local_date || '').localeCompare(String(a.local_date || '')) || (a.sort_order - b.sort_order));
    const pg = page(url, 30);
    return jsonRes(200, { items: pg.slice(list).map(x => memoryOut(x, v, acc.tripById.get(x.trip_id), ix.mediaByMemory.get(x.id))), total: list.length, page: pg.page, limit: pg.limit }, cache);
  }
  // gallery: every accessible photo/video, newest first, with the trip/memory it belongs to
  if (p === '/api/atlas/media') {
    const trip = url.searchParams.get('trip'), year = url.searchParams.get('year'), kind = url.searchParams.get('kind'), cc = (url.searchParams.get('country') || '').toUpperCase();
    const tr = trip ? acc.trips.find(x => x.slug === trip || (v.isOwner && x.id === trip)) : null;
    if (trip && !tr) throw new HttpError(404, 'سفر پیدا نشد.', 'not_found');
    const memById = new Map(acc.memories.map(x => [x.id, x]));
    const rows = [];
    for (const x of acc.media) {
      if (x.kind === 'audio' || (kind && x.kind !== kind)) continue;
      const mem = x.memory_id ? memById.get(x.memory_id) : null, t = acc.tripById.get(x.trip_id || (mem && mem.trip_id));
      if (!t || (tr && t.id !== tr.id) || (cc && !tripCountries(t).has(cc))) continue;
      const o = mediaOut(x, v, t);
      if (!(o.display || o.thumb || o.src)) continue; // a visitor never gets an original that was not made public
      const hideD = !v.isOwner && t.hide_dates, date = (mem && mem.local_date) || (x.taken_at && String(x.taken_at).slice(0, 10)) || t.start_date || '';
      if (year && !String(date).startsWith(year)) continue;
      rows.push({ ...o, date: hideD ? String(date).slice(0, 4) || null : date || null, date_precision: hideD ? 'year' : 'day', trip: { slug: t.slug, title: t.title, city: t.city, country: country(t.country_code) }, memory: mem ? { id: mem.id, title: mem.title, place_name: mem.place_name, mood: mem.mood } : null, _k: String(date) });
    }
    rows.sort((a, b) => b._k.localeCompare(a._k) || (a.sort_order - b.sort_order));
    const pg = page(url, 48, 120);
    return jsonRes(200, { items: pg.slice(rows).map(({ _k, ...r }) => r), total: rows.length, page: pg.page, limit: pg.limit }, cache);
  }
  if ((m = /^\/api\/atlas\/memories\/([0-9a-f-]{36})$/.exec(p))) {
    const mem = acc.memories.find(x => x.id === m[1]);
    if (!mem) throw new HttpError(404, 'خاطره پیدا نشد.', 'not_found');
    const t = acc.tripById.get(mem.trip_id) || null, sib = t ? (ix.memByTrip.get(t.id) || []).slice().sort((a, b) => String(a.local_date || '').localeCompare(String(b.local_date || '')) || (a.sort_order - b.sort_order)) : [];
    const i = sib.findIndex(x => x.id === mem.id), nb = x => x ? { id: x.id, title: x.title } : null;
    return jsonRes(200, { memory: memoryOut(mem, v, t, ix.mediaByMemory.get(mem.id)), trip: t ? { slug: t.slug, title: t.title, city: t.city, country: country(t.country_code), cover: coverOf(t, ix.mediaByTrip, v) } : null, prev: i > 0 ? nb(sib[i - 1]) : null, next: i >= 0 && i < sib.length - 1 ? nb(sib[i + 1]) : null }, cache);
  }
  if (p === '/api/atlas/memories/random') {
    const exclude = new Set(String(url.searchParams.get('exclude') || '').split(',').filter(Boolean).slice(0, 200));
    const pool = acc.memories.filter(x => x.local_date);
    const withPhoto = pool.filter(x => (ix.mediaByMemory.get(x.id) || []).some(y => y.kind === 'image'));
    let base = withPhoto.length ? withPhoto : pool, fresh = base.filter(x => !exclude.has(x.id));
    if (!fresh.length) fresh = base; // every memory shown: start a new round
    if (!fresh.length) return jsonRes(200, { memory: null }, { cache: 'private, no-store' });
    const pick = fresh[Math.floor(Math.random() * fresh.length)], trip = acc.tripById.get(pick.trip_id);
    const out = memoryOut(pick, v, trip, ix.mediaByMemory.get(pick.id));
    const exact = out.date_precision === 'day' && isDate(pick.local_date);
    return jsonRes(200, { memory: out, days_ago: exact ? dayNum(today) - dayNum(pick.local_date) : null, round_complete: !base.some(x => !exclude.has(x.id)) }, { cache: 'private, no-store' });
  }
  if (p === '/api/atlas/memories/on-this-day') {
    const d = url.searchParams.get('date');
    return jsonRes(200, { date: isDate(d) ? d : today, items: onThisDay(acc, v, ix, isDate(d) ? d : today, url.searchParams.get('cal')) }, cache);
  }
  if (p === '/api/atlas/statistics') {
    const stats = computeStats(acc, v, today);
    return jsonRes(200, { stats }, cache);
  }
  if (p === '/api/atlas/achievements') {
    let stored = [];
    if (v.isOwner) stored = (await adb(env).prepare('SELECT code, unlocked_at FROM atlas_achievements WHERE owner_id=?').bind(v.ownerId).all()).results || [];
    const items = computeAchievements(acc, v, today, stored);
    if (v.isOwner) { const fresh = items.filter(a => a.unlocked && !stored.some(s => s.code === a.code)); if (fresh.length) await adb(env).batch(fresh.map(a => adb(env).prepare('INSERT OR IGNORE INTO atlas_achievements (owner_id, code, unlocked_at) VALUES (?,?,?)').bind(v.ownerId, a.code, a.unlocked_at))); }
    return jsonRes(200, { items }, cache);
  }
  if (p === '/api/atlas/globe') { const g = globeData(acc, v, ix, today); g.places = await globePlaces(env, v, acc, g); g.can_mark = v.isOwner; return jsonRes(200, g, cache); }
  if (p === '/api/atlas/passport') return jsonRes(200, passportData(acc, v, ix, today, nums), cache);
  if (p === '/api/atlas/wishlist') return jsonRes(200, { items: acc.wishlist.map(w => wishOut(w, v)) }, cache);
  throw new HttpError(404, 'مسیر پیدا نشد.', 'not_found');
}

// Jalali (Solar Hijri) parts of a calendar date, via Intl (also used by helpers.js in production); cached per date
const PERSIAN_FMT = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
const JCACHE = new Map();
export function jalaliParts(iso) {
  let r = JCACHE.get(iso);
  if (!r) {
    const o = {}; for (const x of PERSIAN_FMT.formatToParts(new Date(iso + 'T00:00:00Z'))) o[x.type] = x.value;
    r = [parseInt(o.year, 10), parseInt(o.month, 10), parseInt(o.day, 10)];
    if (JCACHE.size > 5000) JCACHE.clear();
    JCACHE.set(iso, r);
  }
  return r;
}

// cal 'jalali' matches the Persian calendar day (Persian UI); default matches the Gregorian month-day
export function onThisDay(acc, v, ix, today, cal) {
  const jal = cal === 'jalali';
  const [y, mo, d] = today.split('-').map(Number), md = today.slice(5);
  const [jy, jm, jd] = jal ? jalaliParts(today) : [0, 0, 0];
  const wanted = new Set([jal ? jm + '-' + jd : md]);
  if (!jal && md === '02-28' && !isLeap(y)) wanted.add('02-29'); // Feb 29 memories surface on Feb 28 in non-leap years
  if (jal && jm === 12 && jd === 29 && jalaliParts(dayStr(dayNum(today) + 1))[1] === 1) wanted.add('12-30'); // Esfand 30 → Esfand 29 when the year has no 30th
  return acc.memories.filter(m => {
    if (!isDate(m.local_date)) return false;
    if (jal) { const p = jalaliParts(m.local_date); if (p[0] >= jy || !wanted.has(p[1] + '-' + p[2])) return false; }
    else if (Number(m.local_date.slice(0, 4)) >= y || !wanted.has(m.local_date.slice(5))) return false;
    const t = m.trip_id ? acc.tripById.get(m.trip_id) : null;
    return v.isOwner || !(t && t.hide_dates);
  }).sort((a, b) => b.local_date.localeCompare(a.local_date)).map(m => ({ ...memoryOut(m, v, acc.tripById.get(m.trip_id), ix.mediaByMemory.get(m.id)), years_ago: jal ? jy - jalaliParts(m.local_date)[0] : y - Number(m.local_date.slice(0, 4)) }));
}

// ───────────────────────── famous places ─────────────────────────
const cityKey = (cc, city) => String(cc || '').toUpperCase() + '|' + normFa(city);
function placeOut(r) { return { id: r.id, city_key: r.city_key, name: r.name, name_fa: r.name_fa, name_en: r.name_en, kind: r.kind, lat: r.lat, lng: r.lng, seen: !!r.seen_at, seen_at: r.seen_at, liked: !!r.liked, note: r.note || '', trip_id: r.trip_id, source: r.source, wikidata: r.wikidata }; }
// a database that has not run migration 0002 yet answers 503 not_migrated instead of crashing
async function placesTable(env, fn) {
  try { return await fn(); } catch (e) { if (/no such table/i.test(String(e && e.message))) throw new HttpError(503, 'جدول جاذبه‌ها هنوز ساخته نشده (migration 0002 را اجرا کنید).', 'not_migrated'); throw e; }
}
// owner: every kept place in the globe's cities; visitors: only places marked seen, in cities of trips they can see,
// never where a trip hides its exact coordinates, and never tied to a trip they cannot see
async function globePlaces(env, v, acc, g) {
  if (!v.ownerId || !g.cities.length) return [];
  let rows;
  try { rows = await placesTable(env, async () => (await adb(env).prepare('SELECT * FROM atlas_places WHERE owner_id=? AND hidden=0 ORDER BY score DESC').bind(v.ownerId).all()).results || []); }
  catch (e) { if (e.code === 'not_migrated') return []; throw e; }
  const open = new Map(g.cities.map(c => [c.key, c]));
  const tripIds = new Set(acc.trips.map(t => t.id));
  return rows.filter(r => {
    const c = open.get(r.city_key); if (!c) return false;
    if (v.isOwner) return true;
    return !!r.seen_at && !c.hide_coords && !c.planned && (!r.trip_id || tripIds.has(r.trip_id));
  }).map(r => { const o = placeOut(r); if (!v.isOwner) { delete o.note; delete o.trip_id; delete o.source; delete o.seen_at; } return o; });
}
function cityArgs(url, d = {}) {
  const get = k => (d[k] !== undefined ? d[k] : url.searchParams.get(k));
  const cc = String(get('cc') || '').toUpperCase(), city = str(get('city'), 120), lat = Number(get('lat')), lng = Number(get('lng'));
  if (!countryRow(cc) || !city) throw invalid(['city']);
  return { cc, city, key: cityKey(cc, city), lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null, lng: Number.isFinite(lng) && Math.abs(lng) <= 180 ? lng : null };
}
async function routePlaces(request, env, url, p, v, A) {
  const M = request.method, H = makeHelpers(env);
  const list = async key => (await A.prepare('SELECT * FROM atlas_places WHERE owner_id=? AND city_key=? AND hidden=0 ORDER BY score DESC, name').bind(v.ownerId, key).all()).results.map(placeOut);
  if (p === '/api/admin/atlas/places' && M === 'GET') {
    const c = cityArgs(url);
    const done = await placesTable(env, () => A.prepare('SELECT * FROM atlas_place_cities WHERE owner_id=? AND city_key=?').bind(v.ownerId, c.key).first());
    let error = !done && (c.lat == null || c.lng == null) ? 'برای این شهر مختصات ثبت نشده؛ اول شهر را با جست‌وجو انتخاب کن.' : null;
    if ((!done || url.searchParams.get('refresh') === '1') && c.lat != null && c.lng != null) {
      const rl = H.checkRateLimit('atlas-places:' + v.ownerId, 30, 10 * 60e3);
      if (!rl.ok) error = 'درخواست زیاد؛ چند دقیقهٔ دیگر دوباره امتحان کن.';
      else {
        try {
          const found = await fetchFamous(c.lat, c.lng), t = nowIso();
          const stmts = found.map(f => A.prepare('INSERT INTO atlas_places (id, owner_id, city_key, ref, name, name_fa, name_en, kind, lat, lng, wikidata, score, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id, city_key, ref) DO UPDATE SET name=excluded.name, name_fa=COALESCE(atlas_places.name_fa, excluded.name_fa), name_en=excluded.name_en, kind=excluded.kind, score=excluded.score, updated_at=excluded.updated_at')
            .bind(uuid(), v.ownerId, c.key, f.ref, f.name, f.name_fa, f.name_en, f.kind, f.lat, f.lng, f.wikidata, f.score, 'osm', t, t));
          stmts.push(A.prepare('INSERT INTO atlas_place_cities (owner_id, city_key, fetched_at, found) VALUES (?,?,?,?) ON CONFLICT(owner_id, city_key) DO UPDATE SET fetched_at=excluded.fetched_at, found=excluded.found').bind(v.ownerId, c.key, t, found.length));
          await A.batch(stmts);
        } catch (e) { console.error('atlas places fetch', c.key, e && e.message); error = 'فهرست جاذبه‌ها الان از OpenStreetMap دریافت نشد؛ کمی بعد دوباره امتحان کن.'; }
      }
    }
    return jsonRes(200, { city_key: c.key, fetched: !!done || !error, error, items: await list(c.key) });
  }
  if (p === '/api/admin/atlas/places/search' && M === 'GET') {
    const c = cityArgs(url), q = str(url.searchParams.get('q'), 80);
    if (!q || c.lat == null || c.lng == null) throw invalid(['q']);
    const rl = H.checkRateLimit('atlas-place-search:' + v.ownerId, 60, 60e3);
    if (!rl.ok) throw new HttpError(429, 'جست‌وجوی زیاد؛ کمی صبر کن.', 'rate_limited');
    let found;
    try { found = await searchNear(c.lat, c.lng, q); } catch (e) { console.error('atlas place search', e && e.message); throw new HttpError(502, 'جست‌وجو الان در دسترس نیست؛ کمی بعد امتحان کن.', 'upstream'); }
    const kept = new Set(await placesTable(env, async () => (await A.prepare('SELECT ref FROM atlas_places WHERE owner_id=? AND city_key=? AND hidden=0').bind(v.ownerId, c.key).all()).results.map(r => r.ref)) || []);
    return jsonRes(200, { items: found.map(f => ({ ...f, kept: kept.has(f.ref) })) });
  }
  if (p === '/api/admin/atlas/places' && M === 'POST') {
    const d = await readJson(request), c = cityArgs(url, d);
    const name = str(d.name, 160), lat = Number(d.place_lat), lng = Number(d.place_lng), kind = PLACE_KINDS.includes(d.kind) ? d.kind : 'other';
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw invalid(['place']);
    const ref = /^osm:[nwr]\d{1,15}$/.test(String(d.ref || '')) ? d.ref : 'custom:' + uuid(), t = nowIso(), id = uuid();
    const r = await placesTable(env, () => A.prepare('INSERT INTO atlas_places (id, owner_id, city_key, ref, name, kind, lat, lng, score, source, seen_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id, city_key, ref) DO UPDATE SET hidden=0, updated_at=excluded.updated_at')
      .bind(id, v.ownerId, c.key, ref, name, kind, lat, lng, 1, ref.startsWith('custom:') ? 'custom' : 'search', d.seen ? t : null, t, t).run());
    return jsonRes(201, { item: placeOut(await A.prepare('SELECT * FROM atlas_places WHERE owner_id=? AND city_key=? AND ref=?').bind(v.ownerId, c.key, ref).first()) });
  }
  const m = /^\/api\/admin\/atlas\/places\/([A-Za-z0-9-]{8,64})$/.exec(p);
  if (m && M === 'PATCH') {
    const row = await placesTable(env, () => A.prepare('SELECT * FROM atlas_places WHERE id=? AND owner_id=?').bind(m[1], v.ownerId).first());
    if (!row) throw new HttpError(404, 'این جا پیدا نشد.', 'not_found');
    const d = await readJson(request), f = {};
    if (d.seen !== undefined) f.seen_at = d.seen ? (row.seen_at || nowIso()) : null;
    if (d.liked !== undefined) f.liked = d.liked ? 1 : 0;
    if (d.hidden !== undefined) f.hidden = d.hidden ? 1 : 0;
    if (d.note !== undefined) f.note = str(d.note, 1000);
    if (d.name_fa !== undefined) f.name_fa = str(d.name_fa, 160) || null;
    if (d.trip_id !== undefined) {
      if (d.trip_id && !(await A.prepare('SELECT 1 FROM atlas_trips WHERE id=? AND owner_id=? AND deleted_at IS NULL').bind(String(d.trip_id), v.ownerId).first())) throw invalid(['trip_id']);
      f.trip_id = d.trip_id || null;
    }
    if (!Object.keys(f).length) throw invalid(['place']);
    f.updated_at = nowIso();
    const keys = Object.keys(f);
    await A.prepare(`UPDATE atlas_places SET ${keys.map(k => k + '=?').join(',')} WHERE id=? AND owner_id=?`).bind(...keys.map(k => f[k]), m[1], v.ownerId).run();
    return jsonRes(200, { item: placeOut(await A.prepare('SELECT * FROM atlas_places WHERE id=?').bind(m[1]).first()) });
  }
  return null;
}

function globeData(acc, v, ix, today) {
  const countries = new Map(), cities = new Map(), routes = [];
  for (const t of acc.trips) {
    const done = VISITED.has(t.status) && (!t.start_date || t.start_date <= today);
    const hideC = !v.isOwner && t.hide_coords, hideD = !v.isOwner && t.hide_dates;
    const date = hideD ? (t.start_date || '').slice(0, 4) : t.start_date;
    if (done) for (const c of tripCountries(t)) { const prev = countries.get(c) || { ...country(c), visits: 0, last_date: null }; prev.visits++; if (!prev.last_date || String(date) > String(prev.last_date)) prev.last_date = date; countries.set(c, prev); }
    for (const c of tripCities(t)) {
      if (c.lat == null || c.lng == null) continue;
      const k = cityKey(c.country_code, c.city), prev = cities.get(k);
      const o = prev || { key: k, hide_coords: false, country: country(c.country_code), city: c.city, lat: hideC ? round1(c.lat) : c.lat, lng: hideC ? round1(c.lng) : c.lng, visits: 0, trips: [], favorite: false, planned: !done };
      if (done) { o.visits++; o.planned = false; }
      o.favorite = o.favorite || !!t.favorite; o.hide_coords = o.hide_coords || hideC;
      o.trips.push({ slug: t.slug, title: t.title, date, cover: coverOf(t, ix.mediaByTrip, v) });
      o.first_date = o.first_date && o.first_date < date ? o.first_date : date; o.last_date = o.last_date && o.last_date > date ? o.last_date : date;
      cities.set(k, o);
    }
    // only routes actually recorded on a trip — never inferred between unrelated trips
    for (const s of t.segments) if (s.from_lat != null && s.to_lat != null) routes.push({ kind: s.kind, trip_slug: t.slug, from: { name: s.from_name, code: s.from_code, lat: hideC ? round1(s.from_lat) : s.from_lat, lng: hideC ? round1(s.from_lng) : s.from_lng }, to: { name: s.to_name, code: s.to_code, lat: hideC ? round1(s.to_lat) : s.to_lat, lng: hideC ? round1(s.to_lng) : s.to_lng }, date: hideD ? null : s.depart_date, distance_km: Math.round(haversineKm(s.from_lat, s.from_lng, s.to_lat, s.to_lng)), planned: !done });
  }
  for (const c of cities.values()) { c.cover = (c.trips.find(t => t.cover) || {}).cover || null; if (!c.hide_coords) delete c.hide_coords; }
  return { visited_countries: [...countries.values()], cities: [...cities.values()], routes, wishlist: acc.wishlist.filter(w => w.lat != null || w.country_code).map(w => wishOut(w, v)), wishlist_countries: [...new Set(acc.wishlist.map(w => w.country_code).filter(Boolean))].filter(c => !countries.has(c)) };
}

const INKS = ['#1f4e79', '#8b1e3f', '#2f6b3a', '#6b3fa0', '#a0522d', '#0f6e6e', '#7a5c00'];
const SHAPES = ['circle', 'rect', 'oval'];
function passportData(acc, v, ix, today, nums) {
  const stamps = [];
  const visited = acc.trips.filter(t => VISITED.has(t.status) && t.start_date && t.start_date <= today).sort((a, b) => a.start_date.localeCompare(b.start_date));
  for (const t of visited) {
    const hideD = !v.isOwner && t.hide_dates, flights = t.segments.filter(s => s.kind === 'flight');
    const dests = t.destinations.length ? t.destinations : [{ country_code: t.country_code, city: t.city, arrive_date: t.start_date }];
    const seen = new Set();
    for (const d of dests) {
      if (!d.country_code || seen.has(d.country_code)) continue; seen.add(d.country_code);
      const h = fnv(t.id + ':' + d.country_code), arr = flights.find(s => s.to_code && s.to_lat != null && d.lat != null && haversineKm(s.to_lat, s.to_lng, d.lat, d.lng) < 150) || flights[0];
      stamps.push({ id: t.id + ':' + d.country_code, trip_slug: t.slug, trip_number: nums.get(t.id), country: country(d.country_code), city: d.city || t.city, date: hideD ? t.start_date.slice(0, 4) : (d.arrive_date || t.start_date), airport_code: arr ? arr.to_code : null, shape: SHAPES[h % 3], rotation: ((h >>> 3) % 17) - 8, ink: INKS[(h >>> 8) % INKS.length], variant: (h >>> 12) % 4, created_at: v.isOwner ? t.updated_at : undefined });
    }
  }
  return { holder: { title: 'My Atlas', title_fa: 'اطلس سفرهای من', note: 'Decorative souvenir archive — not an identity or travel document.' }, stamps, countries: new Set(stamps.map(s => s.country && s.country.code)).size };
}

// ───────────────────────── owner writes ─────────────────────────
async function uniqueSlug(A, ownerId, base, exceptId) {
  let s = base, n = 1;
  while (await A.prepare('SELECT id FROM atlas_trips WHERE owner_id=? AND slug=? AND id<>?').bind(ownerId, s, exceptId || '').first()) s = `${base}-${++n}`;
  return s;
}

async function saveTripChildren(A, ownerId, tripId, { destinations, segments, companions }) {
  const st = [];
  if (destinations !== undefined) {
    st.push(A.prepare('DELETE FROM atlas_trip_destinations WHERE trip_id=?').bind(tripId));
    destinations.forEach((d, i) => {
      if (!d.country_code) return;
      const did = uuid();
      st.push(A.prepare('INSERT INTO atlas_destinations (id, owner_id, country_code, city, lat, lng, timezone, created_at) VALUES (?,?,?,?,?,?,?,?)').bind(did, ownerId, d.country_code, d.city || '', nn(d.lat), nn(d.lng), nn(d.timezone), nowIso()));
      st.push(A.prepare('INSERT INTO atlas_trip_destinations (trip_id, destination_id, sort_order, arrive_date, depart_date) VALUES (?,?,?,?,?)').bind(tripId, did, i, nn(d.arrive_date), nn(d.depart_date)));
    });
  }
  if (segments !== undefined) {
    st.push(A.prepare('DELETE FROM atlas_transport_segments WHERE trip_id=?').bind(tripId));
    segments.forEach((s, i) => st.push(A.prepare('INSERT INTO atlas_transport_segments (id, trip_id, kind, from_name, from_code, from_lat, from_lng, to_name, to_code, to_lat, to_lng, depart_date, arrive_date, carrier, flight_number, booking_ref, sort_order) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(uuid(), tripId, s.kind || 'flight', s.from_name || '', nn(s.from_code), nn(s.from_lat), nn(s.from_lng), s.to_name || '', nn(s.to_code), nn(s.to_lat), nn(s.to_lng), nn(s.depart_date), nn(s.arrive_date), s.carrier || '', s.flight_number || '', s.booking_ref || '', i)));
  }
  if (companions !== undefined) {
    st.push(A.prepare('DELETE FROM atlas_trip_companions WHERE trip_id=?').bind(tripId));
    for (const name of companions) {
      st.push(A.prepare('INSERT OR IGNORE INTO atlas_companions (id, owner_id, name) VALUES (?,?,?)').bind(uuid(), ownerId, name));
      st.push(A.prepare('INSERT OR IGNORE INTO atlas_trip_companions (trip_id, companion_id) SELECT ?, id FROM atlas_companions WHERE owner_id=? AND name=?').bind(tripId, ownerId, name));
    }
  }
  // destinations no trip uses any more
  st.push(A.prepare('DELETE FROM atlas_destinations WHERE owner_id=? AND id NOT IN (SELECT destination_id FROM atlas_trip_destinations)').bind(ownerId));
  if (st.length) await A.batch(st);
}

function tripInput(d, partial) {
  const errors = [];
  const f = clean(TRIP_SPEC, d, errors);
  const destinations = cleanList(d.destinations, DEST_SPEC, 30, errors, 'destinations');
  const segments = cleanList(d.segments, SEG_SPEC, 40, errors, 'segments');
  const companions = cleanNames(d.companions, 30);
  if (destinations) destinations.forEach((x, i) => { if (!x.country_code) errors.push('country_code'); });
  if (!partial && !f.title) errors.push('title');
  if (f.title === '') errors.push('title');
  if (errors.length) throw invalid(errors);
  return { f, destinations, segments, companions };
}

async function getOwned(A, table, id, ownerId, { deleted } = {}) {
  const row = await A.prepare(`SELECT * FROM ${table} WHERE id=? AND owner_id=?`).bind(id, ownerId).first();
  if (!row || (!deleted && row.deleted_at)) throw new HttpError(404, 'مورد پیدا نشد.', 'not_found');
  return row;
}

async function createTrip(A, v, d, { id = uuid() } = {}) {
  const { f, destinations, segments, companions } = tripInput(d, false);
  const t = nowIso();
  if (destinations && destinations.length && !f.country_code) Object.assign(f, { country_code: destinations[0].country_code, city: f.city || destinations[0].city, lat: f.lat ?? destinations[0].lat, lng: f.lng ?? destinations[0].lng, timezone: f.timezone ?? destinations[0].timezone });
  if (f.start_date && f.end_date && f.end_date < f.start_date) throw invalid(['end_date']);
  if (f.cover_media_id) await getOwned(A, 'atlas_media', f.cover_media_id, v.ownerId);
  const row = { visibility: 'private', is_draft: 1, status: 'completed', travel_type: 'leisure', hide_accommodation: 1, hide_companions: 1, ...f };
  if (d.visibility === undefined) row.visibility = 'private';
  row.slug = await uniqueSlug(A, v.ownerId, f.slug || slugify(f.title), id);
  Object.assign(row, { id, owner_id: v.ownerId, created_at: t, updated_at: t });
  if (d.wishlist_id && /^[A-Za-z0-9-]{8,64}$/.test(d.wishlist_id)) row.wishlist_id = d.wishlist_id;
  const keys = Object.keys(row);
  await A.prepare(`INSERT INTO atlas_trips (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...keys.map(k => nn(row[k]))).run();
  const dest = destinations !== undefined ? destinations : (f.country_code ? [{ country_code: f.country_code, city: f.city, lat: f.lat, lng: f.lng, timezone: f.timezone, arrive_date: f.start_date, depart_date: f.end_date }] : undefined);
  await saveTripChildren(A, v.ownerId, id, { destinations: dest, segments, companions });
  return id;
}

async function patchTrip(A, v, id, d) {
  const cur = await getOwned(A, 'atlas_trips', id, v.ownerId);
  const { f, destinations, segments, companions } = tripInput(d, true);
  if (f.slug) f.slug = await uniqueSlug(A, v.ownerId, f.slug, id);
  const sd = f.start_date !== undefined ? f.start_date : cur.start_date, ed = f.end_date !== undefined ? f.end_date : cur.end_date;
  if (sd && ed && ed < sd) throw invalid(['end_date']);
  if (f.cover_media_id) await getOwned(A, 'atlas_media', f.cover_media_id, v.ownerId);
  if (d.archived !== undefined) f.archived_at = d.archived ? (cur.archived_at || nowIso()) : null;
  f.updated_at = nowIso();
  const keys = Object.keys(f);
  await A.prepare(`UPDATE atlas_trips SET ${keys.map(k => k + '=?').join(',')} WHERE id=? AND owner_id=?`).bind(...keys.map(k => nn(f[k])), id, v.ownerId).run();
  await saveTripChildren(A, v.ownerId, id, { destinations, segments, companions });
}

async function setTags(A, ownerId, memoryId, tags) {
  if (tags === undefined) return;
  const st = [A.prepare('DELETE FROM atlas_memory_tags WHERE memory_id=?').bind(memoryId)];
  for (const name of tags) {
    st.push(A.prepare('INSERT OR IGNORE INTO atlas_tags (id, owner_id, name) VALUES (?,?,?)').bind(uuid(), ownerId, name));
    st.push(A.prepare('INSERT OR IGNORE INTO atlas_memory_tags (memory_id, tag_id) SELECT ?, id FROM atlas_tags WHERE owner_id=? AND name=?').bind(memoryId, ownerId, name));
  }
  await A.batch(st);
}

function memoryInput(d, partial) {
  const errors = [];
  const f = clean(MEMORY_SPEC, d, errors);
  const tags = cleanNames(d.tags, 20), companions = cleanNames(d.companions, 20);
  if (errors.length) throw invalid(errors);
  if (!partial && !f.title && !f.body && !d.allow_empty) throw new HttpError(400, 'عنوان یا متن خاطره لازم است.', 'validation');
  return { f, tags, companions };
}

async function createMemory(A, v, d) {
  const { f, tags, companions } = memoryInput(d, false);
  if (f.client_key) {
    const dup = await A.prepare('SELECT id FROM atlas_memories WHERE owner_id=? AND client_key=?').bind(v.ownerId, f.client_key).first();
    if (dup) return { id: dup.id, duplicate: true };
  }
  let trip = null;
  if (f.trip_id) trip = await getOwned(A, 'atlas_trips', f.trip_id, v.ownerId);
  const id = uuid(), t = nowIso();
  const row = { kind: 'moment', visibility: 'private', ...f, id, owner_id: v.ownerId, companions: JSON.stringify(companions || []), created_at: t, updated_at: t };
  if (d.visibility === undefined) row.visibility = 'private';
  if (!row.timezone && trip) row.timezone = trip.timezone;
  if (!row.country_code && trip) row.country_code = trip.country_code;
  row.occurred_at = row.local_date ? zonedToUtc(row.local_date, row.local_time, row.timezone || v.tz) : null;
  const keys = Object.keys(row);
  try { await A.prepare(`INSERT INTO atlas_memories (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...keys.map(k => nn(row[k]))).run(); }
  catch (e) {
    // a retry racing the first request: the unique client_key wins, return the stored memory
    if (f.client_key && /UNIQUE/i.test(String(e.message))) { const dup = await A.prepare('SELECT id FROM atlas_memories WHERE owner_id=? AND client_key=?').bind(v.ownerId, f.client_key).first(); if (dup) return { id: dup.id, duplicate: true }; }
    throw e;
  }
  await setTags(A, v.ownerId, id, tags);
  return { id, duplicate: false };
}

async function patchMemory(A, v, id, d) {
  const cur = await getOwned(A, 'atlas_memories', id, v.ownerId);
  const { f, tags, companions } = memoryInput(d, true);
  delete f.client_key;
  if (f.trip_id) await getOwned(A, 'atlas_trips', f.trip_id, v.ownerId);
  if (companions !== undefined) f.companions = JSON.stringify(companions);
  const merged = { ...cur, ...f };
  if (f.local_date !== undefined || f.local_time !== undefined || f.timezone !== undefined) f.occurred_at = merged.local_date ? zonedToUtc(merged.local_date, merged.local_time, merged.timezone || v.tz) : null;
  f.updated_at = nowIso();
  const keys = Object.keys(f);
  await A.prepare(`UPDATE atlas_memories SET ${keys.map(k => k + '=?').join(',')} WHERE id=? AND owner_id=?`).bind(...keys.map(k => nn(f[k])), id, v.ownerId).run();
  await setTags(A, v.ownerId, id, tags);
}

// ───────────────────────── media ─────────────────────────
// file signatures, so a renamed file of another type is refused whatever its declared MIME says
export function sniffMime(b) {
  const s = (o, n) => String.fromCharCode(...b.subarray(o, o + n));
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && s(1, 3) === 'PNG') return 'image/png';
  if (s(0, 4) === 'GIF8') return 'image/gif';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'image/webp';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WAVE') return 'audio/wav';
  if (s(4, 4) === 'ftyp') {
    const brand = s(8, 4);
    if (/^(avif|avis)$/.test(brand)) return 'image/avif';
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(brand)) return 'image/heic';
    if (/^(M4A |M4B )$/.test(brand)) return 'audio/mp4';
    if (/^qt  $/.test(brand)) return 'video/quicktime';
    return 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (s(0, 4) === 'OggS') return 'audio/ogg';
  if (s(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  return null;
}
const KIND_OF = m => (m.startsWith('image/') ? 'image' : m.startsWith('video/') ? 'video' : m.startsWith('audio/') ? 'audio' : null);
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };

// a public derivative must not carry photo metadata: no Exif/XMP in JPEG APPn segments or WebP chunks
export function hasPhotoMetadata(b, mime) {
  const s = (o, n) => String.fromCharCode(...b.subarray(o, o + n));
  if (mime === 'image/jpeg') {
    let i = 2;
    while (i + 4 < b.length && b[i] === 0xff) {
      const marker = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
      if (marker === 0xda) break; // start of scan: no more metadata segments
      if (marker === 0xe1) return true; // APP1 = Exif or XMP
      i += 2 + len;
    }
    return false;
  }
  if (mime === 'image/webp') {
    let i = 12;
    while (i + 8 <= b.length) { const id = s(i, 4), len = b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24); if (id === 'EXIF' || id === 'XMP ') return true; i += 8 + len + (len & 1); }
    return false;
  }
  return true;
}

function bucket(env) { if (!env.ATLAS_MEDIA) throw new HttpError(503, 'فضای ذخیرهٔ رسانهٔ اطلس (R2: ATLAS_MEDIA) هنوز وصل نشده است.', 'no_storage'); return env.ATLAS_MEDIA; }
function mediaKey(m, folder, ext) { const base = m.memory_id ? `atlas/memories/${m.memory_id}` : m.trip_id ? `atlas/trips/${m.trip_id}` : 'atlas/unsorted'; return `${base}/${folder}/${m.id}.${ext}`; }

async function readBody(request, max) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) throw new HttpError(413, `حجم فایل بیش از ${Math.round(max / 1048576)} مگابایت است.`, 'too_large');
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length > max) throw new HttpError(413, `حجم فایل بیش از ${Math.round(max / 1048576)} مگابایت است.`, 'too_large');
  if (!buf.length) throw new HttpError(400, 'فایل خالی است.', 'empty');
  return buf;
}

async function uploadMedia(request, env, A, v, url) {
  const R2 = bucket(env), H = makeHelpers(env);
  const rl = H.checkRateLimit('atlas-upload:' + v.ownerId, 600, 60 * 60e3);
  if (!rl.ok) throw new HttpError(429, 'تعداد بارگذاری زیاد است؛ کمی بعد ادامه بده.', 'rate_limited');
  const q = Object.fromEntries(url.searchParams);
  const errors = [];
  const f = clean({ trip_id: ['id'], memory_id: ['id'], width: ['int', 1, 20000], height: ['int', 1, 20000], duration: ['num', 0, 86400], lat: ['lat'], lng: ['lng'], caption: ['str', 300], sort_order: ['int', -1e6, 1e6] }, q, errors);
  if (q.taken_at && !isNaN(Date.parse(q.taken_at))) f.taken_at = new Date(q.taken_at).toISOString(); else if (q.taken_at) errors.push('taken_at');
  if (errors.length) throw invalid(errors);
  if (f.memory_id) { const mem = await getOwned(A, 'atlas_memories', f.memory_id, v.ownerId); if (!f.trip_id) f.trip_id = mem.trip_id; }
  if (f.trip_id) await getOwned(A, 'atlas_trips', f.trip_id, v.ownerId);
  const declared = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const kindHint = KIND_OF(declared);
  if (!kindHint) throw new HttpError(415, 'فقط عکس، ویدیو یا صدا پذیرفته می‌شود.', 'bad_type');
  const buf = await readBody(request, LIMITS[kindHint]);
  let mime = sniffMime(buf);
  if (mime === 'video/webm' && kindHint === 'audio') mime = 'audio/webm';
  if (mime === 'video/mp4' && kindHint === 'audio') mime = 'audio/mp4';
  if (!mime || KIND_OF(mime) !== kindHint) throw new HttpError(415, 'محتوای فایل با نوع اعلام‌شده نمی‌خواند یا پشتیبانی نمی‌شود.', 'bad_type');
  const id = uuid(), t = nowIso(), row = { id, owner_id: v.ownerId, kind: kindHint, mime, bytes: buf.length, ...f, created_at: t };
  row.original_key = mediaKey(row, 'originals', EXT[mime] || 'bin');
  await R2.put(row.original_key, buf, { httpMetadata: { contentType: mime }, customMetadata: { owner: v.ownerId } });
  const keys = Object.keys(row);
  await A.prepare(`INSERT INTO atlas_media (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...keys.map(k => nn(row[k]))).run();
  return row;
}

async function uploadDerivative(request, env, A, v, id, variant) {
  const R2 = bucket(env);
  const m = await getOwned(A, 'atlas_media', id, v.ownerId);
  if (m.kind !== 'image') throw new HttpError(400, 'نسخهٔ نمایشی فقط برای عکس ساخته می‌شود.', 'bad_variant');
  const buf = await readBody(request, LIMITS[variant]);
  const mime = sniffMime(buf);
  if (mime !== 'image/webp' && mime !== 'image/jpeg') throw new HttpError(415, 'نسخهٔ نمایشی باید WebP یا JPEG باشد.', 'bad_type');
  if (hasPhotoMetadata(buf, mime)) throw new HttpError(422, 'نسخهٔ عمومی نباید اطلاعات EXIF/مکان داشته باشد.', 'metadata_present');
  const col = variant === 'display' ? 'display_key' : 'thumb_key';
  const key = mediaKey(m, variant === 'display' ? 'display' : 'thumbnails', mime === 'image/webp' ? 'webp' : 'jpg');
  const old = m[col] ? await R2.head(m[col]).catch(() => null) : null;
  await R2.put(key, buf, { httpMetadata: { contentType: mime }, customMetadata: { owner: v.ownerId } });
  if (m[col] && m[col] !== key) await R2.delete(m[col]).catch(() => {});
  await A.prepare(`UPDATE atlas_media SET ${col}=?, derived_bytes=MAX(0, derived_bytes-?+?) WHERE id=?`).bind(key, old && old.size || 0, buf.length, id).run();
  return { id, variant, bytes: buf.length };
}

export async function handleAtlasMedia(request, env) {
  try {
    const url = new URL(request.url), m = /^\/atlas-media\/([A-Za-z0-9-]{8,64})\/(thumb|display|original)$/.exec(url.pathname);
    if (!m || (request.method !== 'GET' && request.method !== 'HEAD')) throw new HttpError(404, 'پیدا نشد.', 'not_found');
    const v = await getViewer(request, env, url);
    if (!v.ownerId) throw new HttpError(404, 'پیدا نشد.', 'not_found');
    const A = adb(env), media = await A.prepare('SELECT * FROM atlas_media WHERE id=? AND owner_id=? AND deleted_at IS NULL').bind(m[1], v.ownerId).first();
    if (!media) throw new HttpError(404, 'پیدا نشد.', 'not_found');
    const variant = m[2];
    let level = v.isOwner ? 'owner' : null;
    if (!level) {
      if (media.memory_id) {
        const mem = await A.prepare('SELECT * FROM atlas_memories WHERE id=?').bind(media.memory_id).first();
        const trip = mem && mem.trip_id ? await A.prepare('SELECT * FROM atlas_trips WHERE id=?').bind(mem.trip_id).first() : null;
        level = mem ? memoryLevel(mem, new Map(trip ? [[trip.id, trip]] : []), v) : null;
      } else if (media.trip_id) {
        const trip = await A.prepare('SELECT * FROM atlas_trips WHERE id=?').bind(media.trip_id).first();
        level = tripLevel(trip, v);
      } else {
        // a wishlist cover is public with its public wishlist entry
        const w = await A.prepare("SELECT id FROM atlas_wishlist WHERE cover_media_id=? AND owner_id=? AND visibility='public' AND deleted_at IS NULL").bind(media.id, v.ownerId).first();
        level = w && v.publicEnabled ? 'public' : null;
      }
    }
    if (!level) throw new HttpError(404, 'پیدا نشد.', 'not_found');
    let key;
    if (variant === 'original') { if (level !== 'owner' && !(media.kind !== 'image' && media.public_original)) throw new HttpError(404, 'پیدا نشد.', 'not_found'); key = media.original_key; }
    else key = variant === 'display' ? media.display_key : media.thumb_key;
    if (!key) throw new HttpError(404, 'پیدا نشد.', 'not_found');
    const R2 = bucket(env);
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
    let opt = {};
    if (range && (range[1] || range[2])) opt.range = range[1] ? { offset: Number(range[1]), ...(range[2] ? { length: Number(range[2]) - Number(range[1]) + 1 } : {}) } : { suffix: Number(range[2]) };
    const obj = await R2.get(key, opt);
    if (!obj) throw new HttpError(404, 'پیدا نشد.', 'not_found');
    const h = new Headers({ 'Content-Type': variant === 'original' ? media.mime : (obj.httpMetadata && obj.httpMetadata.contentType) || 'image/webp', 'Accept-Ranges': 'bytes', 'Content-Disposition': 'inline', 'Cache-Control': level === 'public' ? 'public, max-age=300' : 'private, max-age=300', Vary: 'Cookie' });
    if (obj.httpEtag) h.set('ETag', obj.httpEtag);
    let status = 200;
    if (opt.range && obj.range) { const off = obj.range.offset ?? (obj.size - obj.range.suffix), len = obj.range.length ?? (obj.size - off); h.set('Content-Range', `bytes ${off}-${off + len - 1}/${obj.size}`); h.set('Content-Length', String(len)); status = 206; }
    else if (obj.size != null) h.set('Content-Length', String(obj.size));
    return new Response(request.method === 'HEAD' ? null : obj.body, { status, headers: h });
  } catch (e) {
    if (e instanceof HttpError) return new Response(JSON.stringify({ error: e.message, code: e.code }), { status: e.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    console.error('atlas media error', e);
    return new Response(JSON.stringify({ error: 'خطای داخلی' }), { status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }
}

// ───────────────────────── export / import ─────────────────────────
async function exportAll(env, v) {
  const live = await loadSnapshot(env, v.ownerId), gone = await loadSnapshot(env, v.ownerId, { deleted: true });
  const strip = t => { const { destinations, segments, companions, ...rest } = t; return { ...rest, destinations, segments: segments.map(({ trip_id, ...s }) => s), companions }; };
  return {
    format: 'my-atlas', version: 1, exported_at: nowIso(), note: 'Metadata only: media files stay in R2 (keys listed per media row).',
    settings: v.settings, trips: [...live.trips, ...gone.trips].map(strip), memories: [...live.memories, ...gone.memories],
    media: [...live.media, ...gone.media], wishlist: [...live.wishlist, ...gone.wishlist],
  };
}

async function importAll(A, v, data) {
  if (!data || data.format !== 'my-atlas' || data.version !== 1) throw new HttpError(400, 'فایل خروجی اطلس (نسخهٔ ۱) نیست.', 'bad_import');
  const res = { trips: 0, memories: 0, wishlist: 0, skipped: 0 };
  const idMap = new Map();
  for (const t of (data.trips || []).slice(0, 5000)) {
    try {
      const keep = typeof t.id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(t.id);
      const exists = keep && await A.prepare('SELECT id, owner_id FROM atlas_trips WHERE id=?').bind(t.id).first();
      if (exists && exists.owner_id === v.ownerId) { idMap.set(t.id, t.id); res.skipped++; continue; }
      const nid = await createTrip(A, v, { ...t, cover_media_id: null, visibility: VISIBILITY.includes(t.visibility) ? t.visibility : 'private', is_draft: t.is_draft ? 1 : 0 }, keep && !exists ? { id: t.id } : undefined);
      idMap.set(t.id, nid); res.trips++;
    } catch (e) { res.skipped++; }
  }
  for (const m of (data.memories || []).slice(0, 50000)) {
    try {
      const r = await createMemory(A, v, { ...m, trip_id: m.trip_id ? idMap.get(m.trip_id) || null : null, client_key: m.client_key || ('import:' + m.id), visibility: VISIBILITY.includes(m.visibility) ? m.visibility : 'private', allow_empty: true });
      if (r.duplicate) res.skipped++; else res.memories++;
    } catch (e) { res.skipped++; }
  }
  for (const w of (data.wishlist || []).slice(0, 5000)) {
    try {
      const keep = typeof w.id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(w.id);
      if (keep && await A.prepare('SELECT id FROM atlas_wishlist WHERE id=?').bind(w.id).first()) { res.skipped++; continue; }
      const errors = []; const f = clean(WISH_SPEC, { ...w, cover_media_id: null }, errors); if (errors.length) throw 0;
      await insertWish(A, v, f, keep ? w.id : undefined); res.wishlist++;
    } catch (e) { res.skipped++; }
  }
  return res;
}

async function insertWish(A, v, f, id = uuid()) {
  const t = nowIso(), row = { priority: 2, status: 'dreaming', visibility: 'private', ...f, id, owner_id: v.ownerId, created_at: t, updated_at: t };
  const keys = Object.keys(row);
  await A.prepare(`INSERT INTO atlas_wishlist (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).bind(...keys.map(k => nn(row[k]))).run();
  return id;
}

// legacy «سفرها» entries (col trips: title, dest, from, to, notes) → private draft atlas trips, once each
async function importLegacy(env, A, v) {
  const H = makeHelpers(env), db = await H.read();
  const legacy = ((db.col || {}).trips || []).filter(x => x && x.userId === v.ownerId);
  let added = 0, skipped = 0;
  for (const x of legacy) {
    const key = 'legacy:' + x.id;
    if (await A.prepare('SELECT id FROM atlas_trips WHERE owner_id=? AND private_notes LIKE ?').bind(v.ownerId, '%[' + key + ']%').first()) { skipped++; continue; }
    const sd = isDate(x.from) ? x.from : null, ed = isDate(x.to) && (!sd || x.to >= sd) ? x.to : null;
    await createTrip(A, v, { title: str(x.title || x.dest || 'سفر', 140), city: str(x.dest, 80), start_date: sd, end_date: ed, status: sd && sd > localToday(v.tz) ? 'planning' : 'completed', private_notes: (str(x.notes, 9000) + '\n[' + key + ']').trim() });
    added++;
  }
  return { added, skipped };
}

// ───────────────────────── admin router ─────────────────────────
async function routeAdmin(request, env, url, p) {
  const v = await requireOwner(request, env, url), A = adb(env), M = request.method;
  let m;
  const ok = (data, status = 200) => jsonRes(status, data);

  if (p === '/api/admin/atlas/overview' && M === 'GET') {
    const [counts, recent, drafts, trash] = (await A.batch([
      A.prepare("SELECT (SELECT COUNT(*) FROM atlas_trips WHERE owner_id=?1 AND deleted_at IS NULL) trips, (SELECT COUNT(*) FROM atlas_memories WHERE owner_id=?1 AND deleted_at IS NULL) memories, (SELECT COUNT(*) FROM atlas_media WHERE owner_id=?1 AND deleted_at IS NULL) media, (SELECT COALESCE(SUM(bytes+derived_bytes),0) FROM atlas_media WHERE owner_id=?1) storage, (SELECT COUNT(*) FROM atlas_wishlist WHERE owner_id=?1 AND deleted_at IS NULL) wishlist, (SELECT COUNT(*) FROM atlas_trips WHERE owner_id=?1 AND deleted_at IS NULL AND visibility='public' AND is_draft=0) public_trips").bind(v.ownerId),
      A.prepare('SELECT id, title, trip_id, local_date, created_at FROM atlas_memories WHERE owner_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 8').bind(v.ownerId),
      A.prepare('SELECT id, slug, title, updated_at FROM atlas_trips WHERE owner_id=? AND deleted_at IS NULL AND is_draft=1 ORDER BY updated_at DESC LIMIT 8').bind(v.ownerId),
      A.prepare('SELECT (SELECT COUNT(*) FROM atlas_trips WHERE owner_id=?1 AND deleted_at IS NOT NULL) trips, (SELECT COUNT(*) FROM atlas_memories WHERE owner_id=?1 AND deleted_at IS NOT NULL) memories, (SELECT COUNT(*) FROM atlas_media WHERE owner_id=?1 AND deleted_at IS NOT NULL) media, (SELECT COUNT(*) FROM atlas_wishlist WHERE owner_id=?1 AND deleted_at IS NOT NULL) wishlist').bind(v.ownerId),
    ])).map(r => r.results || []);
    return ok({ totals: counts[0], recent_memories: recent, drafts, trash: trash[0], storage_configured: !!env.ATLAS_MEDIA, settings: v.settings });
  }
  if (p === '/api/admin/atlas/trips' && M === 'POST') { const id = await createTrip(A, v, await readJson(request)); return ok({ id, slug: (await A.prepare('SELECT slug FROM atlas_trips WHERE id=?').bind(id).first()).slug }, 201); }
  if (p === '/api/admin/atlas/trash' && M === 'GET') {
    const snap = await loadSnapshot(env, v.ownerId, { deleted: true }), vv = { ...v, isOwner: true };
    return ok({ trips: snap.trips.map(t => tripCore(t, vv)), memories: snap.memories.map(x => memoryOut(x, vv, null, [])), media: snap.media.map(x => mediaOut(x, vv)), wishlist: snap.wishlist.map(w => wishOut(w, vv)) });
  }
  if (p === '/api/admin/atlas/trash' && M === 'DELETE') {
    // purge: rows already soft-deleted go for good, with their files
    const R2 = env.ATLAS_MEDIA;
    const media = (await A.prepare('SELECT m.* FROM atlas_media m WHERE m.owner_id=?1 AND (m.deleted_at IS NOT NULL OR m.trip_id IN (SELECT id FROM atlas_trips WHERE owner_id=?1 AND deleted_at IS NOT NULL) OR m.memory_id IN (SELECT id FROM atlas_memories WHERE owner_id=?1 AND deleted_at IS NOT NULL))').bind(v.ownerId).all()).results || [];
    if (R2) for (const x of media) for (const k of [x.original_key, x.display_key, x.thumb_key]) if (k) await R2.delete(k).catch(() => {});
    await A.batch([
      A.prepare('DELETE FROM atlas_media WHERE owner_id=?1 AND (deleted_at IS NOT NULL OR trip_id IN (SELECT id FROM atlas_trips WHERE owner_id=?1 AND deleted_at IS NOT NULL) OR memory_id IN (SELECT id FROM atlas_memories WHERE owner_id=?1 AND deleted_at IS NOT NULL))').bind(v.ownerId),
      A.prepare('DELETE FROM atlas_memories WHERE owner_id=?1 AND (deleted_at IS NOT NULL OR trip_id IN (SELECT id FROM atlas_trips WHERE owner_id=?1 AND deleted_at IS NOT NULL))').bind(v.ownerId),
      A.prepare('DELETE FROM atlas_trips WHERE owner_id=? AND deleted_at IS NOT NULL').bind(v.ownerId),
      A.prepare('DELETE FROM atlas_wishlist WHERE owner_id=? AND deleted_at IS NOT NULL').bind(v.ownerId),
      A.prepare('DELETE FROM atlas_destinations WHERE owner_id=? AND id NOT IN (SELECT destination_id FROM atlas_trip_destinations)').bind(v.ownerId),
    ]);
    return ok({ ok: true, media_removed: media.length });
  }
  if ((m = /^\/api\/admin\/atlas\/trips\/([A-Za-z0-9-]{8,64})$/.exec(p))) {
    if (M === 'PATCH') { await patchTrip(A, v, m[1], await readJson(request)); return ok({ ok: true }); }
    if (M === 'DELETE') { await getOwned(A, 'atlas_trips', m[1], v.ownerId); await A.prepare('UPDATE atlas_trips SET deleted_at=?, updated_at=? WHERE id=?').bind(nowIso(), nowIso(), m[1]).run(); return ok({ ok: true, soft: true }); }
  }
  if ((m = /^\/api\/admin\/atlas\/(trips|memories|wishlist|media)\/([A-Za-z0-9-]{8,64})\/restore$/.exec(p)) && M === 'POST') {
    const table = { trips: 'atlas_trips', memories: 'atlas_memories', wishlist: 'atlas_wishlist', media: 'atlas_media' }[m[1]];
    await getOwned(A, table, m[2], v.ownerId, { deleted: true });
    await A.prepare(`UPDATE ${table} SET deleted_at=NULL WHERE id=?`).bind(m[2]).run();
    return ok({ ok: true });
  }
  if ((m = /^\/api\/admin\/atlas\/trips\/([A-Za-z0-9-]{8,64})\/duplicate$/.exec(p)) && M === 'POST') {
    const snap = await loadSnapshot(env, v.ownerId), t = snap.trips.find(x => x.id === m[1]);
    if (!t) throw new HttpError(404, 'سفر پیدا نشد.', 'not_found');
    const { id, slug, created_at, updated_at, deleted_at, archived_at, cover_media_id, owner_id, destinations, segments, companions, ...rest } = t;
    const nid = await createTrip(A, v, { ...rest, title: t.title + ' (کپی)', visibility: 'private', is_draft: 1, destinations, segments, companions });
    return ok({ id: nid }, 201);
  }
  if (p === '/api/admin/atlas/memories' && M === 'POST') { const r = await createMemory(A, v, await readJson(request)); return ok(r, r.duplicate ? 200 : 201); }
  if (p === '/api/admin/atlas/memories/reorder' && M === 'PATCH') {
    const d = await readJson(request), ids = Array.isArray(d.ids) ? d.ids.filter(x => /^[A-Za-z0-9-]{8,64}$/.test(x)).slice(0, 2000) : [];
    if (ids.length) await A.batch(ids.map((id, i) => A.prepare('UPDATE atlas_memories SET sort_order=?, updated_at=? WHERE id=? AND owner_id=?').bind(i, nowIso(), id, v.ownerId)));
    return ok({ ok: true });
  }
  if ((m = /^\/api\/admin\/atlas\/memories\/([A-Za-z0-9-]{8,64})$/.exec(p))) {
    if (M === 'PATCH') { await patchMemory(A, v, m[1], await readJson(request)); return ok({ ok: true }); }
    if (M === 'DELETE') { await getOwned(A, 'atlas_memories', m[1], v.ownerId); await A.prepare('UPDATE atlas_memories SET deleted_at=?, updated_at=? WHERE id=?').bind(nowIso(), nowIso(), m[1]).run(); return ok({ ok: true, soft: true }); }
  }
  if (p === '/api/admin/atlas/media' && M === 'POST') { const row = await uploadMedia(request, env, A, v, url); return ok({ id: row.id, kind: row.kind, mime: row.mime, bytes: row.bytes }, 201); }
  if (p === '/api/admin/atlas/media/reorder' && M === 'PATCH') {
    const d = await readJson(request), ids = Array.isArray(d.ids) ? d.ids.filter(x => /^[A-Za-z0-9-]{8,64}$/.test(x)).slice(0, 2000) : [];
    if (ids.length) await A.batch(ids.map((id, i) => A.prepare('UPDATE atlas_media SET sort_order=? WHERE id=? AND owner_id=?').bind(i, id, v.ownerId)));
    return ok({ ok: true });
  }
  if ((m = /^\/api\/admin\/atlas\/media\/([A-Za-z0-9-]{8,64})\/(display|thumb)$/.exec(p)) && M === 'PUT') return ok(await uploadDerivative(request, env, A, v, m[1], m[2]));
  if ((m = /^\/api\/admin\/atlas\/media\/([A-Za-z0-9-]{8,64})$/.exec(p))) {
    if (M === 'PATCH') {
      await getOwned(A, 'atlas_media', m[1], v.ownerId);
      const errors = [], d = await readJson(request), f = clean({ caption: ['str', 300], sort_order: ['int', -1e6, 1e6], public_original: ['bool'], memory_id: ['id'], trip_id: ['id'] }, d, errors);
      if (errors.length) throw invalid(errors);
      if (f.memory_id) await getOwned(A, 'atlas_memories', f.memory_id, v.ownerId);
      if (f.trip_id) await getOwned(A, 'atlas_trips', f.trip_id, v.ownerId);
      const keys = Object.keys(f);
      if (keys.length) await A.prepare(`UPDATE atlas_media SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).bind(...keys.map(k => nn(f[k])), m[1]).run();
      return ok({ ok: true });
    }
    if (M === 'DELETE') {
      await getOwned(A, 'atlas_media', m[1], v.ownerId);
      await A.batch([A.prepare('UPDATE atlas_media SET deleted_at=? WHERE id=?').bind(nowIso(), m[1]), A.prepare('UPDATE atlas_trips SET cover_media_id=NULL WHERE cover_media_id=? AND owner_id=?').bind(m[1], v.ownerId)]);
      return ok({ ok: true, soft: true });
    }
  }
  if (p === '/api/admin/atlas/wishlist' && M === 'POST') {
    const errors = [], f = clean(WISH_SPEC, await readJson(request), errors);
    if (errors.length) throw invalid(errors);
    if (!f.country_code && !f.city) throw new HttpError(400, 'کشور یا شهر مقصد لازم است.', 'validation');
    return ok({ id: await insertWish(A, v, f) }, 201);
  }
  if ((m = /^\/api\/admin\/atlas\/wishlist\/([A-Za-z0-9-]{8,64})$/.exec(p))) {
    if (M === 'PATCH') {
      await getOwned(A, 'atlas_wishlist', m[1], v.ownerId);
      const errors = [], f = clean(WISH_SPEC, await readJson(request), errors);
      if (errors.length) throw invalid(errors);
      f.updated_at = nowIso();
      const keys = Object.keys(f);
      await A.prepare(`UPDATE atlas_wishlist SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).bind(...keys.map(k => nn(f[k])), m[1]).run();
      return ok({ ok: true });
    }
    if (M === 'DELETE') { await getOwned(A, 'atlas_wishlist', m[1], v.ownerId); await A.prepare('UPDATE atlas_wishlist SET deleted_at=? WHERE id=?').bind(nowIso(), m[1]).run(); return ok({ ok: true, soft: true }); }
  }
  if ((m = /^\/api\/admin\/atlas\/wishlist\/([A-Za-z0-9-]{8,64})\/convert$/.exec(p)) && M === 'POST') {
    const w = await getOwned(A, 'atlas_wishlist', m[1], v.ownerId);
    if (w.trip_id) { const t = await A.prepare('SELECT id, slug FROM atlas_trips WHERE id=? AND deleted_at IS NULL').bind(w.trip_id).first(); if (t) return ok({ id: t.id, slug: t.slug, existing: true }); }
    const r = countryRow(w.country_code);
    const id = await createTrip(A, v, { title: [w.city, r ? r[3] : ''].filter(Boolean).join('، ') || 'سفر تازه', country_code: w.country_code, city: w.city, lat: w.lat, lng: w.lng, status: 'planning', visibility: 'private', is_draft: 1, intro: w.reason || '', wishlist_id: w.id });
    await A.prepare("UPDATE atlas_wishlist SET trip_id=?, status='planning', updated_at=? WHERE id=?").bind(id, nowIso(), w.id).run();
    return ok({ id, slug: (await A.prepare('SELECT slug FROM atlas_trips WHERE id=?').bind(id).first()).slug }, 201);
  }
  if (p.startsWith('/api/admin/atlas/places')) { const r = await routePlaces(request, env, url, p, v, A); if (r) return r; }
  if (p === '/api/admin/atlas/share-links') {
    if (M === 'GET') return ok({ items: (await A.prepare('SELECT id, target_type, target_id, label, created_at, expires_at, revoked_at FROM atlas_share_links WHERE owner_id=? ORDER BY created_at DESC').bind(v.ownerId).all()).results || [] });
    if (M === 'POST') {
      const d = await readJson(request), type = d.target_type === 'memory' ? 'memory' : d.target_type === 'trip' ? 'trip' : null;
      if (!type || !/^[A-Za-z0-9-]{8,64}$/.test(String(d.target_id || ''))) throw invalid(['target']);
      const target = await getOwned(A, type === 'trip' ? 'atlas_trips' : 'atlas_memories', d.target_id, v.ownerId);
      if (target.visibility === 'private') throw new HttpError(409, 'برای لینک اشتراک، سطح دسترسی را «فقط با لینک» یا «عمومی» کن.', 'private_target');
      const days = Number(d.expires_days) > 0 ? Math.min(3650, Math.round(Number(d.expires_days))) : null;
      const token = randomToken(), id = uuid();
      await A.prepare('INSERT INTO atlas_share_links (id, owner_id, token_hash, target_type, target_id, label, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)').bind(id, v.ownerId, await sha256Hex(token), type, d.target_id, str(d.label, 80), nowIso(), days ? new Date(Date.now() + days * 864e5).toISOString() : null).run();
      const path = type === 'trip' ? `/atlas/trip/${encodeURIComponent(target.slug)}?share=${token}` : `/atlas/memory/${target.id}?share=${token}`;
      return ok({ id, token, url: url.origin + path, note: 'This token is shown once; only its hash is stored.' }, 201);
    }
  }
  if ((m = /^\/api\/admin\/atlas\/share-links\/([A-Za-z0-9-]{8,64})$/.exec(p)) && M === 'DELETE') {
    await getOwned(A, 'atlas_share_links', m[1], v.ownerId, { deleted: true });
    await A.prepare('UPDATE atlas_share_links SET revoked_at=? WHERE id=? AND revoked_at IS NULL').bind(nowIso(), m[1]).run();
    return ok({ ok: true });
  }
  if (p === '/api/admin/atlas/settings') {
    if (M === 'GET') return ok({ settings: v.settings });
    if (M === 'PUT' || M === 'PATCH') {
      const errors = [], f = clean(SETTINGS_SPEC, await readJson(request), errors);
      if (errors.length) throw invalid(errors);
      if (f.home_country && f.home_lat == null && v.settings.home_lat == null) { const r = countryRow(f.home_country); f.home_lat = r[5]; f.home_lng = r[6]; }
      f.updated_at = nowIso();
      const keys = Object.keys(f);
      await A.prepare(`UPDATE atlas_settings SET ${keys.map(k => k + '=?').join(',')} WHERE owner_id=?`).bind(...keys.map(k => nn(f[k])), v.ownerId).run();
      return ok({ settings: await getSettings(env) });
    }
  }
  if (p === '/api/admin/atlas/export' && M === 'GET') {
    const data = await exportAll(env, v);
    return new Response(JSON.stringify(data, null, 1), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename="my-atlas-${localToday(v.tz)}.json"` } });
  }
  if (p === '/api/admin/atlas/import' && M === 'POST') return ok(await importAll(A, v, await readJson(request, LIMITS.import)));
  if (p === '/api/admin/atlas/import-legacy' && M === 'POST') return ok(await importLegacy(env, A, v));
  throw new HttpError(404, 'مسیر پیدا نشد.', 'not_found');
}

export async function handleAtlas(request, env) {
  const url = new URL(request.url), p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (p.startsWith('/api/admin/atlas')) return await routeAdmin(request, env, url, p);
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'روش درخواست مجاز نیست.', 'method');
    return await routePublic(request, env, url, p);
  } catch (e) {
    if (e instanceof HttpError) return errRes(e);
    console.error('atlas error', e && e.stack || e);
    return jsonRes(500, { error: 'خطای داخلی اطلس', code: 'internal' });
  }
}
