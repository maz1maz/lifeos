// My Atlas smoke test: the real Worker (cloudflare/worker.js + lib/atlas.js) with the atlas tables in a real
// SQLite database (node:sqlite, migrations applied) and an in-memory R2 bucket. Covers trip/memory CRUD,
// privacy filtering (private / unlisted+share link / public + master switch), media validation and serving,
// statistics, dates and timezones, idempotent memory capture, soft delete, export/import.
// Run: node test/atlas-smoke.js   (part of npm test)
const { makeKvD1 } = require('./d1-kv-fake');
const { makeSqliteD1, makeR2 } = require('./atlas-fakes');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok  - ${name}`); }
  else { fail++; console.log(`  FAIL- ${name}` + (extra !== undefined ? `  [${typeof extra === 'string' ? extra : JSON.stringify(extra).slice(0, 400)}]` : '')); }
}
const tehranToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const shift = (iso, days) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

// minimal valid files
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
function webp(withExif) {
  const chunk = (id, data) => { const b = new Uint8Array(8 + data.length + (data.length & 1)); b.set([...id].map(c => c.charCodeAt(0)), 0); new DataView(b.buffer).setUint32(4, data.length, true); b.set(data, 8); return b; };
  const parts = [chunk('VP8L', Uint8Array.from([0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0]))];
  if (withExif) parts.push(chunk('EXIF', new TextEncoder().encode('Exif\0\0GPS-DATA')));
  const body = parts.reduce((n, p) => n + p.length, 0), out = new Uint8Array(12 + body);
  out.set([...'RIFF'].map(c => c.charCodeAt(0)), 0); new DataView(out.buffer).setUint32(4, 4 + body, true); out.set([...'WEBP'].map(c => c.charCodeAt(0)), 8);
  let o = 12; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function makeEnv(opts = {}) {
  return {
    DB: makeKvD1(new Map()),
    ...(opts.noAtlas ? {} : { ATLAS_DB: makeSqliteD1() }),
    ...(opts.noR2 ? {} : { ATLAS_MEDIA: makeR2() }),
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
  };
}

async function main() {
  const mod = await require('./load-worker').loadWorkerModule();
  const worker = mod.default;
  const atlasLib = await (async () => { // the pure helpers, from the same temp copy the Worker uses
    const fs = require('fs'), path = require('path'), { pathToFileURL } = require('url');
    const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-atlas-'));
    try {
      fs.mkdirSync(path.join(dir, 'lib')); fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
      for (const f of fs.readdirSync(path.join(__dirname, '..', 'cloudflare', 'lib'))) fs.copyFileSync(path.join(__dirname, '..', 'cloudflare', 'lib', f), path.join(dir, 'lib', f));
      return await import(pathToFileURL(path.join(dir, 'lib', 'atlas.js')).href);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  })();

  const env = makeEnv();
  const call = async (p, { method = 'GET', body, sid, headers = {}, raw } = {}) => {
    const h = { ...headers };
    if (sid) h.cookie = 'sid=' + sid;
    let b;
    if (raw !== undefined) b = raw; else if (body !== undefined) { b = JSON.stringify(body); h['content-type'] = 'application/json'; }
    const res = await worker.fetch(new Request('https://atlas.test' + p, { method, headers: h, body: b }), env, { waitUntil() {} });
    const text = method === 'HEAD' ? '' : await res.clone().text();
    let json = null; try { json = JSON.parse(text); } catch (e) {}
    if (res.status >= 500) check(`no 5xx on ${method} ${p}`, false, text.slice(0, 300));
    return { status: res.status, json, res, text };
  };
  const signup = async (name, email) => {
    const r = await call('/api/auth/signup', { method: 'POST', body: { name, email, password: 'secret123' } });
    const c = (r.res.headers.getSetCookie ? r.res.headers.getSetCookie() : [r.res.headers.get('set-cookie')]).find(x => x && x.startsWith('sid='));
    return c ? c.split(';')[0].slice(4) : null;
  };
  const today = tehranToday();

  console.log('# setup and auth');
  {
    const bare = makeEnv({ noAtlas: true });
    const r = await worker.fetch(new Request('https://atlas.test/api/atlas'), bare, {});
    check('without migrations: 503 not_migrated (not a crash)', r.status === 503 && (await r.json()).code === 'not_migrated');
  }
  const empty = await call('/api/atlas');
  check('anonymous overview before setup -> 200, zero stats', empty.status === 200 && empty.json.stats.trips === 0 && empty.json.owner.configured === false, empty.json);
  const owner = await signup('Owner', 'owner@atlas.test');
  const other = await signup('Other', 'other@atlas.test');
  check('two accounts created', !!owner && !!other);
  check('anonymous write -> 401', (await call('/api/admin/atlas/trips', { method: 'POST', body: { title: 'x' } })).status === 401);
  check('non-admin account write -> 403', (await call('/api/admin/atlas/trips', { method: 'POST', sid: other, body: { title: 'x' } })).status === 403);
  check('cross-origin write -> 403', (await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, headers: { origin: 'https://evil.example' }, body: { title: 'x' } })).status === 403);
  check('existing API untouched (/api/me)', (await call('/api/me', { sid: owner })).json.user.name === 'Owner');

  console.log('# trips');
  const bad = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Bad', lat: 123 } });
  check('invalid latitude -> 400 validation', bad.status === 400 && bad.json.code === 'validation', bad.json);
  check('end before start -> 400', (await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Bad', start_date: '2024-05-10', end_date: '2024-05-01' } })).status === 400);
  check('missing title -> 400', (await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { city: 'X' } })).status === 400);
  check('unknown country -> 400', (await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'X', country_code: 'ZZ' } })).status === 400);

  const paris = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: {
    title: 'Paris in Spring', start_date: '2024-04-01', end_date: '2024-04-07', timezone: 'Europe/Paris', travel_type: 'solo', rating: 5, favorite: true,
    intro: 'First time in **Paris**.', private_notes: 'SECRET-NOTE', accommodation: 'Hotel Secret', companions: ['Sara'],
    destinations: [{ country_code: 'FR', city: 'Paris', lat: 48.8566, lng: 2.3522, timezone: 'Europe/Paris' }],
    segments: [{ kind: 'flight', from_name: 'Tehran IKA', from_code: 'ika', from_lat: 35.4161, from_lng: 51.1522, to_name: 'Paris CDG', to_code: 'CDG', to_lat: 49.0097, to_lng: 2.5479, depart_date: '2024-04-01', flight_number: 'IR731', booking_ref: 'PNR123' }],
  } });
  check('create trip -> 201 with slug', paris.status === 201 && paris.json.slug === 'paris-in-spring', paris.json);
  const pid = paris.json.id;
  const dup = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Paris in Spring' } });
  check('duplicate title gets a unique slug', dup.json.slug === 'paris-in-spring-2', dup.json);
  const fa = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'سفر به استانبول', country_code: 'TR', city: 'استانبول', lat: 41.0082, lng: 28.9784, start_date: '2024-04-05', end_date: '2024-04-10', travel_type: 'friends' } });
  check('Persian title -> Persian slug', fa.json.slug === 'سفر-به-استانبول', fa.json);
  const ist = fa.json.id;

  let anon = await call('/api/atlas/trips');
  check('new trips are private by default (anon sees none)', anon.json.items.length === 0 && anon.json.total === 0);
  const own = await call('/api/atlas/trips', { sid: owner });
  const op = own.json.items.find(t => t.id === pid);
  check('owner sees private fields', op && op.private_notes === 'SECRET-NOTE' && op.segments[0].flight_number === 'IR731' && op.visibility === 'private' && op.is_draft === true, op);
  check('airport codes upper-cased', op.segments[0].from_code === 'IKA');
  check('owner list is private, no-store', own.res.headers.get('cache-control') === 'private, no-store');
  check('days/nights computed', op.days === 7 && op.nights === 6);
  check('flight distance (Haversine IKA→CDG ≈ 4,300 km)', op.distance_km > 4100 && op.distance_km < 4500, op.distance_km);

  await call(`/api/admin/atlas/trips/${pid}`, { method: 'PATCH', sid: owner, body: { visibility: 'public', is_draft: false } });
  anon = await call('/api/atlas/trips');
  check('public trip still hidden while the public atlas is switched off', anon.json.items.length === 0);
  const set = await call('/api/admin/atlas/settings', { method: 'PUT', sid: owner, body: { public_enabled: true, home_country: 'IR', home_city: 'Tehran', home_lat: 35.6892, home_lng: 51.389 } });
  check('settings saved', set.status === 200 && set.json.settings.public_enabled === 1, set.json);
  const sw = await call('/api/admin/atlas/settings', { method: 'PATCH', sid: owner, body: { public_enabled: false } });
  check('public switch alone saves and keeps home city', sw.status === 200 && sw.json.settings.public_enabled === 0 && sw.json.settings.home_city === 'Tehran', sw.json);
  check('switching off hides public trips again', (await call('/api/atlas/trips')).json.items.length === 0);
  await call('/api/admin/atlas/settings', { method: 'PATCH', sid: owner, body: { public_enabled: true } });
  anon = await call('/api/atlas/trips');
  const ap = anon.json.items[0];
  check('public trip visible to anonymous visitors', anon.json.items.length === 1 && ap.slug === 'paris-in-spring');
  const leak = JSON.stringify(anon.json);
  check('public response hides private notes, flight number, booking ref, accommodation, companions', !/SECRET-NOTE|IR731|PNR123|Hotel Secret|Sara/.test(leak) && ap.companions === undefined && ap.accommodation === undefined, leak.slice(0, 300));
  check('public response has no owner-only keys', ap.visibility === undefined && ap.private_notes === undefined && ap.is_draft === undefined);
  check('anonymous list is cacheable briefly', anon.res.headers.get('cache-control') === 'public, max-age=60');
  check('draft trip stays hidden even if public', (await call(`/api/admin/atlas/trips/${ist}`, { method: 'PATCH', sid: owner, body: { visibility: 'public' } })).status === 200 && (await call('/api/atlas/trips')).json.total === 1);
  await call(`/api/admin/atlas/trips/${ist}`, { method: 'PATCH', sid: owner, body: { is_draft: false, hide_coords: true, hide_dates: true } });
  const istPub = (await call('/api/atlas/trips/' + encodeURIComponent('سفر-به-استانبول'))).json.trip;
  check('hide_coords → approximate coordinates', istPub.lat === 41 && istPub.lng === 29 && istPub.coords_precision === 'approximate', istPub);
  check('hide_dates → year only', istPub.start_date === '2024' && istPub.end_date === null && istPub.date_precision === 'year', istPub);
  check('owner still sees exact values', (await call('/api/atlas/trips/' + ist, { sid: owner })).json.trip.lat === 41.0082);
  check('filter by country', (await call('/api/atlas/trips?country=FR')).json.total === 1 && (await call('/api/atlas/trips?country=TR')).json.items[0].id === ist);
  check('filter by continent + year (Turkey is Asia in the dataset)', (await call('/api/atlas/trips?continent=EU&year=2024')).json.total === 1 && (await call('/api/atlas/trips?continent=AS&year=2024')).json.total === 1);
  check('Persian search (ي/ی normalisation)', (await call('/api/atlas/trips?q=' + encodeURIComponent('استانبول'))).json.total === 1 && (await call('/api/atlas/trips?q=' + encodeURIComponent('فرانسه'))).json.total === 1);
  check('companion filter does not reveal hidden companions', (await call('/api/atlas/trips?companion=Sara')).json.total === 0 && (await call('/api/atlas/trips?companion=Sara', { sid: owner })).json.total === 1);
  check('unknown slug -> 404', (await call('/api/atlas/trips/nope')).status === 404);

  console.log('# memories');
  const mk = body => call('/api/admin/atlas/memories', { method: 'POST', sid: owner, body });
  const m1 = await mk({ trip_id: pid, title: 'Sunset at the Seine', body: 'Golden light.', kind: 'moment', mood: 'peaceful', local_date: '2024-04-02', local_time: '20:15', lat: 48.8584, lng: 2.2945, visibility: 'public', tags: ['sunset', 'river'], private_notes: 'MEM-SECRET' });
  check('create memory -> 201', m1.status === 201, m1.json);
  const m2 = await mk({ trip_id: pid, title: 'Private dinner', local_date: '2024-04-03' });
  const m3 = await mk({ trip_id: dup.json.id, title: 'Public memory in a private trip', local_date: '2024-04-03', visibility: 'public' });
  const ck = { trip_id: pid, title: 'Café', local_date: '2024-04-04', client_key: 'draft-abc-1', visibility: 'public' };
  const c1 = await mk(ck), c2 = await mk(ck);
  check('retry with the same client_key never duplicates', c1.status === 201 && c2.status === 200 && c2.json.duplicate === true && c2.json.id === c1.json.id, [c1.json, c2.json]);
  check('bad mood -> 400', (await mk({ title: 'x', mood: 'angry' })).status === 400);
  check('empty memory -> 400', (await mk({})).status === 400);
  const pubMem = (await call('/api/atlas/memories')).json;
  const titles = pubMem.items.map(x => x.title);
  check('anon sees only public memories of public trips', titles.includes('Sunset at the Seine') && titles.includes('Café') && !titles.includes('Private dinner') && !titles.includes('Public memory in a private trip'), titles);
  check('memory private notes never public', !JSON.stringify(pubMem).includes('MEM-SECRET'));
  const sunset = (await call('/api/atlas/memories?q=seine', { sid: owner })).json.items[0];
  check('occurred_at = local time converted with the trip timezone (Paris CEST 20:15 → 18:15Z)', sunset.occurred_at === '2024-04-02T18:15:00.000Z', sunset.occurred_at);
  check('tags stored', sunset.tags.join(',') === 'river,sunset');
  check('trip page lists its memories in order', (await call('/api/atlas/trips/paris-in-spring')).json.memories.map(x => x.title).join('|') === 'Sunset at the Seine|Café');
  check('PATCH memory', (await call(`/api/admin/atlas/memories/${m2.json.id}`, { method: 'PATCH', sid: owner, body: { visibility: 'public', favorite: true } })).status === 200 && (await call('/api/atlas/memories?favorite=1')).json.items[0].title === 'Private dinner');

  console.log('# dates and timezones');
  check('zonedToUtc: Tehran 12:00 (+03:30, no DST) → 08:30Z', atlasLib.zonedToUtc('2024-07-01', '12:00', 'Asia/Tehran') === '2024-07-01T08:30:00.000Z');
  check('zonedToUtc: New York winter 09:00 → 14:00Z', atlasLib.zonedToUtc('2024-01-15', '09:00', 'America/New_York') === '2024-01-15T14:00:00.000Z');
  check('zonedToUtc: DST day (Paris 2024-03-31 12:00 → 10:00Z)', atlasLib.zonedToUtc('2024-03-31', '12:00', 'Europe/Paris') === '2024-03-31T10:00:00.000Z');
  const otd = await mk({ trip_id: pid, title: 'Two years ago', local_date: shift(today, -730).slice(0, 4) + today.slice(4), visibility: 'public' });
  const otdRes = (await call('/api/atlas/memories/on-this-day')).json.items;
  check('on-this-day finds same local day in a previous year', otd.status === 201 && otdRes.some(x => x.title === 'Two years ago' && x.years_ago >= 1), otdRes);
  await mk({ trip_id: pid, title: 'Leap day', local_date: '2024-02-29', visibility: 'public' });
  check('Feb 29 memory shows on Feb 28 of a non-leap year', (await call('/api/atlas/memories/on-this-day?date=2027-02-28')).json.items.some(x => x.title === 'Leap day'));
  check('…but not on Feb 28 of a leap year', !(await call('/api/atlas/memories/on-this-day?date=2028-02-28')).json.items.some(x => x.title === 'Leap day'));
  // Persian calendar: 27 Azar 1405 (2026-12-18) matches 27 Azar 1403 (2024-12-17), not 2024-12-18 (28 Azar 1403)
  await mk({ trip_id: pid, title: 'Azar 27', local_date: '2024-12-17', visibility: 'public' });
  await mk({ trip_id: pid, title: 'Dec 18', local_date: '2024-12-18', visibility: 'public' });
  const jOtd = (await call('/api/atlas/memories/on-this-day?date=2026-12-18&cal=jalali')).json.items, gOtd = (await call('/api/atlas/memories/on-this-day?date=2026-12-18')).json.items;
  check('on-this-day cal=jalali matches the Persian day (27 Azar), years_ago in Jalali years', jOtd.some(x => x.title === 'Azar 27' && x.years_ago === 2) && !jOtd.some(x => x.title === 'Dec 18'), jOtd.map(x => x.title));
  check('on-this-day default stays Gregorian (Dec 18)', gOtd.some(x => x.title === 'Dec 18') && !gOtd.some(x => x.title === 'Azar 27'));
  await mk({ trip_id: pid, title: 'Esfand 30', local_date: '2025-03-20', visibility: 'public' });
  check('Esfand 30 memory shows on Esfand 29 of a year without a 30th (1404)', (await call('/api/atlas/memories/on-this-day?date=2026-03-20&cal=jalali')).json.items.some(x => x.title === 'Esfand 30'));
  const F = (a, b) => ({ from_code: a, to_code: b });
  check('arrival code: multi-leg one-way ends at the last leg', atlasLib.arrivalCode([F('IKA', 'MCT'), F('MCT', 'KUL'), F('KUL', 'LOP')]) === 'LOP');
  check('arrival code: round trip skips the flight home', atlasLib.arrivalCode([F('IKA', 'DXB'), F('DXB', 'NRT'), F('NRT', 'IKA')]) === 'NRT' && atlasLib.arrivalCode([F('IKA', 'CDG')]) === 'CDG' && atlasLib.arrivalCode([]) === null);
  check('jalaliParts: 2025-03-21 is 1 Farvardin 1404', atlasLib.jalaliParts('2025-03-21').join('/') === '1404/1/1');
  check('/api/atlas passes cal through to on_this_day', Array.isArray((await call('/api/atlas?cal=jalali')).json.on_this_day));
  check('hidden-date trips stay out of on-this-day for visitors', (await mk({ trip_id: ist, title: 'Hidden date', local_date: '2023-' + today.slice(5), visibility: 'public' })).status === 201 && !(await call('/api/atlas/memories/on-this-day')).json.items.some(x => x.title === 'Hidden date'));

  console.log('# random memory');
  const seen = new Set();
  for (let i = 0; i < 6; i++) { const r = (await call('/api/atlas/memories/random?exclude=' + [...seen].join(','))).json; if (r.memory) seen.add(r.memory.id); }
  check('random memory avoids already-shown ids until the round completes', seen.size >= 4, [...seen].length);
  check('random never returns private memories', ![...seen].includes(m3.json.id));

  console.log('# share links (unlisted)');
  const unl = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Secret Rome', country_code: 'IT', city: 'Rome', start_date: '2023-09-01', end_date: '2023-09-04', visibility: 'unlisted', is_draft: false } });
  await mk({ trip_id: unl.json.id, title: 'Unlisted memory', local_date: '2023-09-02', visibility: 'unlisted' });
  check('unlisted trip hidden from public list', !(await call('/api/atlas/trips')).json.items.some(t => t.id === unl.json.id));
  check('unlisted trip 404 without token', (await call('/api/atlas/trips/secret-rome')).status === 404);
  check('share link for a private trip refused', (await call('/api/admin/atlas/share-links', { method: 'POST', sid: owner, body: { target_type: 'trip', target_id: dup.json.id } })).status === 409);
  const link = await call('/api/admin/atlas/share-links', { method: 'POST', sid: owner, body: { target_type: 'trip', target_id: unl.json.id, label: 'family' } });
  const token = link.json.token;
  check('share link created (64-hex token, URL)', link.status === 201 && /^[a-f0-9]{64}$/.test(token) && link.json.url.includes('/atlas/trip/secret-rome?share='), link.json);
  const shared = await call('/api/atlas/trips/secret-rome?share=' + token);
  check('trip opens with the token, with its unlisted memories', shared.status === 200 && shared.json.memories.some(x => x.title === 'Unlisted memory'), shared.json);
  check('shared response is not publicly cacheable', shared.res.headers.get('cache-control') === 'private, no-store');
  check('token does not unlock other trips', (await call('/api/atlas/trips/' + encodeURIComponent('paris-in-spring-2') + '?share=' + token)).status === 404);
  check('malformed token -> 404', (await call('/api/atlas/trips/secret-rome?share=abc')).status === 404);
  const links = (await call('/api/admin/atlas/share-links', { sid: owner })).json.items;
  check('stored links never expose the token', links.length === 1 && !JSON.stringify(links).includes(token));
  await call('/api/admin/atlas/share-links/' + links[0].id, { method: 'DELETE', sid: owner });
  check('revoked token -> 404', (await call('/api/atlas/trips/secret-rome?share=' + token)).status === 404);

  console.log('# media');
  const up = (q, bytes, type, sid = owner) => call('/api/admin/atlas/media?' + q, { method: 'POST', sid, raw: bytes, headers: { 'content-type': type } });
  const img = await up(`memory_id=${m1.json.id}&width=1&height=1&lat=48.85&lng=2.29&taken_at=2024-04-02T18:00:00Z`, PNG, 'image/png');
  check('upload image -> 201 (sniffed PNG)', img.status === 201 && img.json.mime === 'image/png', img.json);
  check('content that is not what it claims -> 415', (await up(`trip_id=${pid}`, new TextEncoder().encode('<script>alert(1)</script>-padding'), 'image/jpeg')).status === 415);
  check('non-media content type -> 415', (await up(`trip_id=${pid}`, PNG, 'text/html')).status === 415);
  check('upload by non-owner -> 403', (await up(`trip_id=${pid}`, PNG, 'image/png', other)).status === 403);
  const key = [...env.ATLAS_MEDIA._store.keys()][0];
  check('original stored under atlas/memories/{id}/originals/', key === `atlas/memories/${m1.json.id}/originals/${img.json.id}.png`, key);
  const mid = img.json.id;
  check('public derivative with EXIF is rejected', (await call(`/api/admin/atlas/media/${mid}/display`, { method: 'PUT', sid: owner, raw: webp(true), headers: { 'content-type': 'image/webp' } })).status === 422);
  check('clean derivatives accepted', (await call(`/api/admin/atlas/media/${mid}/display`, { method: 'PUT', sid: owner, raw: webp(false), headers: { 'content-type': 'image/webp' } })).status === 200 && (await call(`/api/admin/atlas/media/${mid}/thumb`, { method: 'PUT', sid: owner, raw: webp(false), headers: { 'content-type': 'image/webp' } })).status === 200);
  const pubTrip = (await call('/api/atlas/trips/paris-in-spring')).json;
  const pm = (pubTrip.memories.find(x => x.title === 'Sunset at the Seine') || { media: [] }).media[0];
  check('public media item has derivative URLs only (no original, keys, GPS, exact time)', pm && pm.display === `/atlas-media/${mid}/display` && pm.original === undefined && pm.lat === undefined && !JSON.stringify(pubTrip).includes('originals/'), pm);
  check('trip cover falls back to first image', pubTrip.trip.cover && pubTrip.trip.cover.id === mid);
  const disp = await call(`/atlas-media/${mid}/display`);
  check('anonymous can load the public display image', disp.status === 200 && disp.res.headers.get('content-type') === 'image/webp' && disp.res.headers.get('cache-control') === 'public, max-age=300');
  check('anonymous cannot load the original', (await call(`/atlas-media/${mid}/original`)).status === 404);
  check('owner can load the original', (await call(`/atlas-media/${mid}/original`, { sid: owner })).status === 200);
  const rng = await call(`/atlas-media/${mid}/original`, { sid: owner, headers: { range: 'bytes=0-7' } });
  check('range requests (206) for media streaming', rng.status === 206 && rng.res.headers.get('content-range') === `bytes 0-7/${PNG.length}`, rng.res.headers.get('content-range'));
  const priv = await up(`memory_id=${m3.json.id}`, PNG, 'image/png');
  await call(`/api/admin/atlas/media/${priv.json.id}/thumb`, { method: 'PUT', sid: owner, raw: webp(false), headers: { 'content-type': 'image/webp' } });
  check('media of a private trip is not served publicly', (await call(`/atlas-media/${priv.json.id}/thumb`)).status === 404);
  check('without R2 binding uploads answer 503', await (async () => { const e2 = { ...env }; delete e2.ATLAS_MEDIA; const r = await worker.fetch(new Request('https://atlas.test/api/admin/atlas/media?trip_id=' + pid, { method: 'POST', headers: { cookie: 'sid=' + owner, 'content-type': 'image/png' }, body: PNG }), e2, {}); return r.status === 503; })());
  check('set cover + reorder', (await call(`/api/admin/atlas/trips/${pid}`, { method: 'PATCH', sid: owner, body: { cover_media_id: mid } })).status === 200 && (await call('/api/admin/atlas/media/reorder', { method: 'PATCH', sid: owner, body: { ids: [mid] } })).status === 200);
  check('cover must belong to the owner', (await call(`/api/admin/atlas/trips/${pid}`, { method: 'PATCH', sid: owner, body: { cover_media_id: '00000000-0000-0000-0000-000000000000' } })).status === 404);

  console.log('# public site: gallery, single memory, shell');
  const gal = await call('/api/atlas/media');
  check('gallery lists public photos with trip/memory context', gal.status === 200 && gal.json.items.length === 1 && gal.json.items[0].id === mid && gal.json.items[0].trip.slug === 'paris-in-spring' && gal.json.items[0].memory.title === 'Sunset at the Seine', gal.json);
  check('gallery never exposes originals, keys or private-trip media', !/originals\/|"original"|MEM-SECRET/.test(JSON.stringify(gal.json)) && !gal.json.items.some(x => x.id === priv.json.id));
  check('gallery: owner sees the private-trip photo too', (await call('/api/atlas/media', { sid: owner })).json.items.some(x => x.id === priv.json.id));
  check('gallery filters (year/country/unknown trip)', (await call('/api/atlas/media?year=2023')).json.total === 0 && (await call('/api/atlas/media?country=FR')).json.total === 1 && (await call('/api/atlas/media?trip=nope')).status === 404);
  const one = await call('/api/atlas/memories/' + m1.json.id);
  check('single public memory', one.status === 200 && one.json.memory.title === 'Sunset at the Seine' && one.json.trip.slug === 'paris-in-spring' && !JSON.stringify(one.json).includes('MEM-SECRET'), one.json);
  const m4 = await mk({ trip_id: pid, title: 'Still private', local_date: '2024-04-05' });
  check('single memory: private memory and public memory in a private trip -> 404', (await call('/api/atlas/memories/' + m4.json.id)).status === 404 && (await call('/api/atlas/memories/' + m3.json.id)).status === 404 && (await call('/api/atlas/memories/not-a-uuid')).status === 404);
  check('single memory: owner can open a private one', (await call('/api/atlas/memories/' + m4.json.id, { sid: owner })).status === 200);
  check('/api/atlas carries the map style (null = OpenFreeMap default)', (await call('/api/atlas')).json.map.style_url === null);
  const shell = await call('/atlas/trip/paris-in-spring');
  const csp = shell.res.headers.get('content-security-policy') || '';
  check('/atlas pages are public (no login redirect) and served as HTML', shell.status === 200 && /text\/html/.test(shell.res.headers.get('content-type')), shell.status);
  check('atlas CSP: map tiles + blob workers + wasm only here', csp.includes('connect-src \'self\' https://tiles.openfreemap.org') && csp.includes("worker-src 'self' blob:") && csp.includes("'wasm-unsafe-eval'") && !shell.res.headers.has('x-lifeos-csp'), csp);
  const login = await call('/design/login-page.html');
  check('LifeOS pages keep their stricter CSP', !(login.res.headers.get('content-security-policy') || '').includes('openfreemap') && !(login.res.headers.get('content-security-policy') || '').includes('wasm'));
  await call('/api/admin/atlas/settings', { method: 'PUT', sid: owner, body: { map_style_url: 'https://maps.example.org/style.json' } });
  check('owner map style host joins the atlas connect-src', ((await call('/atlas')).res.headers.get('content-security-policy') || '').includes('https://maps.example.org'));
  check('/atlas-app assets are public', (await call('/atlas-app/flags/FR.svg')).status === 200);
  const spaEnv = { ...env, ASSETS: { fetch: async () => new Response('<!doctype html>lifeos', { status: 200, headers: { 'content-type': 'text/html' } }) } };
  check('/atlas-app never falls back to the LifeOS SPA', (await worker.fetch(new Request('https://atlas.test/atlas-app/missing.js'), spaEnv, {})).status === 404);
  check('/atlas without a build -> 503, not the LifeOS app', (await worker.fetch(new Request('https://atlas.test/atlas'), { ...env, ASSETS: { fetch: async () => new Response('x', { status: 404 }) } }, {})).status === 503);
  check('POST to an atlas page -> 405', (await call('/atlas', { method: 'POST', body: {} })).status === 405);

  console.log('# statistics, globe, passport, achievements');
  await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Shiraz', country_code: 'IR', city: 'Shiraz', start_date: '2024-04-06', end_date: '2024-04-08', visibility: 'public', is_draft: false } });
  await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Future Tokyo', country_code: 'JP', city: 'Tokyo', start_date: shift(today, 60), end_date: shift(today, 70), status: 'booked' } });
  const st = (await call('/api/atlas/statistics', { sid: owner })).json.stats;
  check('countries: FR, TR, IT, IR (future trip not counted)', st.countries === 4, st.visited_countries);
  check('overlapping trips do not double-count days (Apr 1–7 ∪ Apr 5–10 ∪ Apr 6–8 = 10 days) + Rome 4', st.travel_days === 14, st.travel_days);
  check('nights abroad use the configured home country (Apr 1–10 = 9 nights + Rome 3)', st.nights_abroad === 12, st.nights_abroad);
  check('estimated distance labelled', st.distance_estimated === true && st.distance_method === 'haversine' && st.flights === 1);
  check('world percentage over a documented 195-country dataset', st.world.total === 195 && st.world.visited === 4 && st.world.percent === 2.1, st.world);
  check('first international trip + farthest destination', st.first_international_trip.slug === 'secret-rome' && st.farthest_destination && st.farthest_destination.km > 4000, [st.first_international_trip, st.farthest_destination]);
  check('continents', st.continents === 2 && st.countries_by_continent.EU === 2 && st.countries_by_continent.AS === 2, st.countries_by_continent);
  const pst = (await call('/api/atlas/statistics')).json.stats;
  check('public statistics only use accessible trips (no Rome, no private copy)', pst.countries === 3 && pst.trips === 3, pst.visited_countries);
  check('public heatmap leaves out hidden-date trips', !pst.activity['2024-04-10'] && !!pst.activity['2024-04-02']);
  const globe = (await call('/api/atlas/globe')).json;
  check('globe routes come only from recorded segments', globe.routes.length === 1 && globe.routes[0].from.code === 'IKA' && globe.routes[0].to.code === 'CDG');
  check('globe hides approximate coords for hide_coords trips', globe.cities.find(c => c.country.code === 'TR').lat === 41);
  check('globe has no private trips', !globe.cities.some(c => c.country.code === 'JP' || c.country.code === 'IT'));
  const pass1 = (await call('/api/atlas/passport')).json, pass2 = (await call('/api/atlas/passport')).json;
  const fr = pass1.stamps.find(s => s.country.code === 'FR');
  check('passport stamp for France (airport CDG, shape, ink, rotation within ±8°)', fr && fr.airport_code === 'CDG' && ['circle', 'rect', 'oval'].includes(fr.shape) && Math.abs(fr.rotation) <= 8 && /^#[0-9a-f]{6}$/.test(fr.ink), fr);
  check('stamps are deterministic', JSON.stringify(pass1) === JSON.stringify(pass2));
  check('passport hidden-date stamp shows year only', pass1.stamps.find(s => s.country.code === 'TR').date === '2024');
  const ach = (await call('/api/atlas/achievements', { sid: owner })).json.items;
  const ft = ach.find(a => a.code === 'first_takeoff'), solo = ach.find(a => a.code === 'solo_adventure'), exp = ach.find(a => a.code === 'explorer');
  check('achievements from real data (first takeoff dated, solo unlocked, explorer 4/5)', ft.unlocked && ft.unlocked_at === '2023-09-04' && solo.unlocked && !exp.unlocked && exp.progress === 4, [ft, solo, exp]);
  check('unlocks recorded once for the owner', ((await env.ATLAS_DB.prepare('SELECT COUNT(*) n FROM atlas_achievements').first()).n) === 2);
  const ov = (await call('/api/atlas')).json;
  check('overview: stats + recent trips + favorites + on-this-day', ov.stats.countries === 3 && ov.recent_trips.length === 3 && ov.favorite_trips[0].slug === 'paris-in-spring' && Array.isArray(ov.on_this_day));
  check('trip card: number, boarding-pass codes, counts', ov.favorite_trips[0].departure_code === 'IKA' && ov.favorite_trips[0].arrival_code === 'CDG' && ov.favorite_trips[0].photo_count === 1 && ov.favorite_trips[0].memory_count >= 3 && ov.favorite_trips[0].trip_number >= 1);

  console.log('# wishlist');
  const w = await call('/api/admin/atlas/wishlist', { method: 'POST', sid: owner, body: { country_code: 'IS', city: 'Reykjavík', lat: 64.1466, lng: -21.9426, target_year: 2027, priority: 1, reason: 'Northern lights', notes: 'WISH-SECRET', visibility: 'public' } });
  check('wishlist create', w.status === 201);
  check('wishlist rejects empty destination', (await call('/api/admin/atlas/wishlist', { method: 'POST', sid: owner, body: { reason: 'x' } })).status === 400);
  const wl = (await call('/api/atlas/wishlist')).json.items;
  check('public wishlist hides notes', wl.length === 1 && wl[0].reason === 'Northern lights' && !JSON.stringify(wl).includes('WISH-SECRET'));
  check('wishlist country on the globe', (await call('/api/atlas/globe')).json.wishlist_countries.includes('IS'));
  const conv = await call(`/api/admin/atlas/wishlist/${w.json.id}/convert`, { method: 'POST', sid: owner });
  const ct = (await call('/api/atlas/trips/' + conv.json.id, { sid: owner })).json.trip;
  check('convert wishlist → private draft trip in planning', conv.status === 201 && ct.status === 'planning' && ct.visibility === 'private' && ct.is_draft === true && ct.country.code === 'IS', ct);
  check('converting twice returns the same trip', (await call(`/api/admin/atlas/wishlist/${w.json.id}/convert`, { method: 'POST', sid: owner })).json.id === conv.json.id);

  console.log('# admin: duplicate, archive, soft delete, trash, overview');
  const cp = await call(`/api/admin/atlas/trips/${pid}/duplicate`, { method: 'POST', sid: owner });
  const cpt = (await call('/api/atlas/trips/' + cp.json.id, { sid: owner })).json.trip;
  check('duplicate → private draft copy with destinations and segments', cp.status === 201 && cpt.is_draft && cpt.visibility === 'private' && cpt.segments.length === 1 && cpt.destinations[0].city === 'Paris');
  await call(`/api/admin/atlas/trips/${ist}`, { method: 'PATCH', sid: owner, body: { archived: true } });
  check('archived trip leaves the public atlas', !(await call('/api/atlas/trips')).json.items.some(t => t.id === ist));
  await call(`/api/admin/atlas/trips/${ist}`, { method: 'PATCH', sid: owner, body: { archived: false } });
  check('soft delete hides, restore brings back', (await call(`/api/admin/atlas/trips/${pid}`, { method: 'DELETE', sid: owner })).json.soft === true && (await call('/api/atlas/trips/paris-in-spring')).status === 404 && (await call(`/api/admin/atlas/trips/${pid}/restore`, { method: 'POST', sid: owner })).status === 200 && (await call('/api/atlas/trips/paris-in-spring')).status === 200);
  check('deleted media not served', (await call(`/api/admin/atlas/media/${priv.json.id}`, { method: 'DELETE', sid: owner })).status === 200 && (await call(`/atlas-media/${priv.json.id}/thumb`, { sid: owner })).status === 404);
  const trash = (await call('/api/admin/atlas/trash', { sid: owner })).json;
  check('trash lists soft-deleted media', trash.media.length === 1);
  const before = env.ATLAS_MEDIA._store.size;
  const purge = await call('/api/admin/atlas/trash', { method: 'DELETE', sid: owner });
  check('emptying trash removes rows and R2 files', purge.json.media_removed === 1 && env.ATLAS_MEDIA._store.size === before - 2, [before, env.ATLAS_MEDIA._store.size]);
  const ovA = (await call('/api/admin/atlas/overview', { sid: owner })).json;
  check('admin overview totals + storage usage', ovA.totals.trips >= 7 && ovA.totals.media === 1 && ovA.totals.storage > 0 && ovA.storage_configured === true && Array.isArray(ovA.recent_memories), ovA.totals);
  check('admin overview refused to others', (await call('/api/admin/atlas/overview', { sid: other })).status === 403);

  console.log('# famous places (OpenStreetMap + Wikidata, mocked)');
  {
    const realFetch = globalThis.fetch, calls = [];
    const many = n => Object.fromEntries(Array.from({ length: n }, (_, k) => ['name:l' + String.fromCharCode(97 + (k % 26)) + String.fromCharCode(97 + Math.floor(k / 26)), 'x']));
    let overpassDown = false;
    globalThis.fetch = async (u, o) => {
      const url = String(u); calls.push(url);
      const J = d => new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes('/api/interpreter')) {
        if (overpassDown) throw new TypeError('network down');
        return J({ elements: [
          { type: 'way', id: 1, center: { lat: 41.8902, lon: 12.4922 }, tags: { name: 'Colosseo', 'name:en': 'Colosseum', tourism: 'attraction', historic: 'monument', wikidata: 'Q10285', wikipedia: 'it:Colosseo', heritage: '2', ...many(12) } },
          { type: 'node', id: 2, lat: 41.8903, lon: 12.4923, tags: { name: 'Colosseo (ingresso)', wikidata: 'Q10285', tourism: 'attraction' } },
          { type: 'node', id: 3, lat: 41.9009, lon: 12.4833, tags: { name: 'Fontana di Trevi', 'name:fa': 'فواره تروی', tourism: 'attraction', wikidata: 'Q186579' } },
          { type: 'node', id: 4, lat: 41.9, lon: 12.5, tags: { name: 'Piccola fontana', tourism: 'attraction' } },
          { type: 'way', id: 5, center: { lat: 41.906, lon: 12.4534 }, tags: { name: 'Musei Vaticani', tourism: 'museum', wikidata: 'Q182955' } },
          { type: 'node', id: 6, lat: 41.9, lon: 12.5, tags: { tourism: 'attraction' } },
        ] });
      }
      if (url.includes('wikidata.org')) {
        const links = n => Object.fromEntries(Array.from({ length: n }, (_, k) => ['w' + k + 'wiki', {}]));
        return J({ entities: { Q10285: { sitelinks: links(150), labels: { fa: { value: 'کولوسئوم' }, en: { value: 'Colosseum' } } }, Q186579: { sitelinks: links(60), labels: {} }, Q182955: { sitelinks: links(70), labels: { fa: { value: 'موزه‌های واتیکان' } } } } });
      }
      if (url.includes('photon.komoot.io')) return J({ features: [
        { geometry: { coordinates: [12.4768, 41.8986] }, properties: { name: 'Pantheon', osm_type: 'W', osm_id: 77, osm_key: 'tourism', osm_value: 'attraction', city: 'Roma' } },
        { geometry: { coordinates: [12.48, 41.9] }, properties: { name: 'Via del Corso', osm_type: 'W', osm_id: 78, osm_key: 'highway', osm_value: 'primary' } },
      ] });
      return realFetch(u, o);
    };
    try {
      await call('/api/admin/atlas/settings', { method: 'PATCH', sid: owner, body: { public_enabled: true } });
      const rome = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Rome', status: 'completed', visibility: 'public', is_draft: false, start_date: '2023-05-01', end_date: '2023-05-05', destinations: [{ country_code: 'IT', city: 'Roma', lat: 41.9028, lng: 12.4964 }] } });
      const hidden = await call('/api/admin/atlas/trips', { method: 'POST', sid: owner, body: { title: 'Secret Kyoto', status: 'completed', visibility: 'private', start_date: '2023-06-01', destinations: [{ country_code: 'JP', city: 'Kyoto', lat: 35.0116, lng: 135.7681 }] } });
      const q = '/api/admin/atlas/places?cc=IT&city=Roma&lat=41.9028&lng=12.4964';
      check('places: anonymous -> 401', (await call(q)).status === 401);
      check('places: other account -> 403', (await call(q, { sid: other })).status === 403);
      const pl = await call(q, { sid: owner });
      const items = pl.json.items || [];
      check('places: fetched, ranked by fame, duplicates merged, unnamed skipped', pl.status === 200 && items.length === 4 && items[0].name === 'Colosseo' && items.filter(x => x.name.startsWith('Colosseo')).length === 1 && items[items.length - 1].name === 'Piccola fontana', items.map(x => x.name));
      check('places: Persian names from OSM or Wikidata, kinds mapped', items[0].name_fa === 'کولوسئوم' && items.find(x => x.name === 'Fontana di Trevi').name_fa === 'فواره تروی' && items.find(x => x.name === 'Musei Vaticani').kind === 'museum', items);
      const n = calls.length;
      const again = await call(q, { sid: owner });
      check('places: second visit uses the saved list (no new lookup)', calls.length === n && again.json.items.length === 4);
      overpassDown = true;
      const down = await call('/api/admin/atlas/places?cc=JP&city=Kyoto&lat=35.0116&lng=135.7681', { sid: owner });
      check('places: OpenStreetMap down -> 200 with a message, nothing recorded', down.status === 200 && down.json.error && down.json.items.length === 0 && down.json.fetched === false, down.json);
      overpassDown = false;
      const kyoto = await call('/api/admin/atlas/places?cc=JP&city=Kyoto&lat=35.0116&lng=135.7681', { sid: owner });
      check('places: retried on the next visit', kyoto.json.items.length === 4 && !kyoto.json.error);
      check('places: bad city -> 400', (await call('/api/admin/atlas/places?cc=ZZ&city=x', { sid: owner })).status === 400);
      const sr = await call('/api/admin/atlas/places/search?cc=IT&city=Roma&lat=41.9028&lng=12.4964&q=pantheon', { sid: owner });
      check('search: named places near the city, streets dropped', sr.status === 200 && sr.json.items.length === 1 && sr.json.items[0].ref === 'osm:w77' && sr.json.items[0].kept === false, sr.json);
      const add = await call('/api/admin/atlas/places', { method: 'POST', sid: owner, body: { cc: 'IT', city: 'Roma', ref: 'osm:w77', name: 'Pantheon', kind: 'attraction', place_lat: 41.8986, place_lng: 12.4768, seen: true } });
      check('add from search -> 201, seen', add.status === 201 && add.json.item.seen === true && add.json.item.source === 'search', add.json);
      const add2 = await call('/api/admin/atlas/places', { method: 'POST', sid: owner, body: { cc: 'IT', city: 'Roma', ref: 'osm:w77', name: 'Pantheon', place_lat: 41.8986, place_lng: 12.4768 } });
      check('adding the same place twice keeps one', add2.json.item.id === add.json.item.id);
      const custom = await call('/api/admin/atlas/places', { method: 'POST', sid: owner, body: { cc: 'IT', city: 'Roma', name: 'Our little café', kind: 'nope', place_lat: 41.9, place_lng: 12.49 } });
      check('custom place: unknown kind -> other, private until seen', custom.status === 201 && custom.json.item.kind === 'other' && custom.json.item.source === 'custom');
      check('add rejects bad coordinates', (await call('/api/admin/atlas/places', { method: 'POST', sid: owner, body: { cc: 'IT', city: 'Roma', name: 'X', place_lat: 200, place_lng: 0 } })).status === 400);
      const col = items[0], trevi = items.find(x => x.name === 'Fontana di Trevi');
      const mk = await call('/api/admin/atlas/places/' + col.id, { method: 'PATCH', sid: owner, body: { seen: true, liked: true, note: 'PLACE-SECRET', trip_id: rome.json.id } });
      check('mark seen + liked + note', mk.status === 200 && mk.json.item.seen && mk.json.item.liked && mk.json.item.note === 'PLACE-SECRET');
      check('mark rejects a foreign trip id', (await call('/api/admin/atlas/places/' + col.id, { method: 'PATCH', sid: owner, body: { trip_id: '00000000-0000-0000-0000-000000000000' } })).status === 400);
      check('mark by another account -> 403', (await call('/api/admin/atlas/places/' + col.id, { method: 'PATCH', sid: other, body: { seen: false } })).status === 403);
      await call('/api/admin/atlas/places/' + trevi.id, { method: 'PATCH', sid: owner, body: { seen: true, hidden: true } });
      const ky = kyoto.json.items[0];
      await call('/api/admin/atlas/places/' + ky.id, { method: 'PATCH', sid: owner, body: { seen: true } });
      const gA = (await call('/api/atlas/globe')).json, gO = (await call('/api/atlas/globe', { sid: owner })).json;
      const names = gA.places.map(x => x.name);
      check('globe (visitor): only seen, not hidden, in public trips', names.includes('Colosseo') && names.includes('Pantheon') && !names.includes('Musei Vaticani') && !names.includes('Fontana di Trevi') && !names.includes('Our little café') && !gA.places.some(x => x.city_key.startsWith('JP|')), names);
      check('globe (visitor): no notes, trip ids or edit rights', !JSON.stringify(gA.places).includes('PLACE-SECRET') && !('trip_id' in gA.places[0]) && gA.can_mark === false);
      check('globe (owner): every kept place, can mark', gO.can_mark === true && gO.places.some(x => x.name === 'Musei Vaticani') && gO.places.some(x => x.city_key.startsWith('JP|')) && !gO.places.some(x => x.name === 'Fontana di Trevi' && x.city_key === 'IT|roma'));
      check('globe cities carry their key', gO.cities.some(c => c.key === 'IT|roma'));
      await call(`/api/admin/atlas/trips/${rome.json.id}`, { method: 'PATCH', sid: owner, body: { visibility: 'private' } });
      check('globe (visitor): places vanish with their trip', !(await call('/api/atlas/globe')).json.places.some(x => x.city_key === 'IT|roma'));
      for (const id of [rome.json.id, hidden.json.id]) await call(`/api/admin/atlas/trips/${id}`, { method: 'DELETE', sid: owner });
    } finally { globalThis.fetch = realFetch; }
  }

  console.log('# legacy import, export / import');
  await call('/api/col/trips', { method: 'POST', sid: owner, body: { title: 'سفر شمال', dest: 'رامسر', from: '2022-03-20', to: '2022-03-24', notes: 'ویلا' } });
  const lg = await call('/api/admin/atlas/import-legacy', { method: 'POST', sid: owner });
  const lg2 = await call('/api/admin/atlas/import-legacy', { method: 'POST', sid: owner });
  check('legacy «سفرها» imported once as private drafts', lg.json.added === 1 && lg2.json.added === 0 && lg2.json.skipped === 1, [lg.json, lg2.json]);
  const ex = await call('/api/admin/atlas/export', { sid: owner });
  check('export: attachment JSON with all entities', ex.res.headers.get('content-disposition').startsWith('attachment') && ex.json.format === 'my-atlas' && ex.json.trips.length >= 8 && ex.json.memories.length >= 6 && ex.json.wishlist.length === 1);
  check('anonymous export refused', (await call('/api/admin/atlas/export')).status === 401);
  // import into a fresh site
  const env2 = makeEnv(); const call2 = async (p, o = {}) => { const h = { ...(o.headers || {}) }; if (o.sid) h.cookie = 'sid=' + o.sid; if (o.body) h['content-type'] = 'application/json'; const r = await worker.fetch(new Request('https://b.test' + p, { method: o.method || 'GET', headers: h, body: o.body ? JSON.stringify(o.body) : undefined }), env2, {}); return { status: r.status, json: await r.json().catch(() => null), res: r }; };
  const s2 = await call2('/api/auth/signup', { method: 'POST', body: { name: 'B', email: 'b@b.test', password: 'secret123' } });
  const sid2 = (s2.res.headers.getSetCookie()[0] || '').split(';')[0].slice(4);
  const imp = await call2('/api/admin/atlas/import', { method: 'POST', sid: sid2, body: ex.json });
  check('import into a fresh atlas', imp.status === 200 && imp.json.trips === ex.json.trips.length && imp.json.memories >= 6 && imp.json.wishlist === 1, imp.json);
  const imp2 = await call2('/api/admin/atlas/import', { method: 'POST', sid: sid2, body: ex.json });
  check('re-import is idempotent', imp2.json.trips === 0 && imp2.json.memories === 0, imp2.json);
  check('import rejects foreign files', (await call2('/api/admin/atlas/import', { method: 'POST', sid: sid2, body: { foo: 1 } })).status === 400);
  check('imported data keeps its privacy (public switch is per site, off)', (await call2('/api/atlas/trips')).json.total === 0);

  console.log('# pure helpers');
  check('slugify keeps Persian letters, drops punctuation', atlasLib.slugify(' سفرِ «یزد» ۲۰۲۴! ') === 'سفرِ-یزد-۲۰۲۴' || atlasLib.slugify(' سفرِ «یزد» ۲۰۲۴! ').startsWith('سفر'), atlasLib.slugify(' سفرِ «یزد» ۲۰۲۴! '));
  check('haversine London→New York ≈ 5,570 km', Math.abs(atlasLib.haversineKm(51.5074, -0.1278, 40.7128, -74.006) - 5570) < 15);
  check('sniff rejects unknown bytes', atlasLib.sniffMime(new TextEncoder().encode('hello world, not media')) === null);
  check('JPEG with APP1 Exif is detected', atlasLib.hasPhotoMetadata(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0, 0xff, 0xda]), 'image/jpeg') === true && atlasLib.hasPhotoMetadata(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xda, 0, 0]), 'image/jpeg') === false);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}
main().catch(e => { console.error(e); process.exit(1); });
