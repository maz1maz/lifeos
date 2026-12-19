// My Atlas — owner's management panel (/?page=atlas-admin, also reached from /admin/atlas).
// Phase 1: overview, trip wizard (6 steps, draft save at every step), memories, media upload with
// in-browser derivatives (display/thumb re-encoded to WebP/JPEG, which drops EXIF/GPS), wishlist,
// share links, settings, export/import, trash. All rules (privacy, ownership, validation) live on the server.
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
const PostcardTab = lazy(() => import('./atlas-postcard.jsx'));
const PlacesTab = lazy(() => import('./atlas-places.jsx'));
import { api, Page, fa, todayIso } from './life-core';
import { JalaliDateInput, jLabel } from './jdate';
import { clearDraft, enqueue, flush, isNetworkError, loadDraft, onOutbox, pending, saveDraft } from './atlas-outbox.js';
import { ATLAS_COUNTRIES } from '../../../cloudflare/lib/atlas-countries.js';

const T = (pairs) => Object.fromEntries(pairs);
export const TYPE_FA = T([['leisure', 'تفریحی'], ['business', 'کاری'], ['family', 'خانوادگی'], ['solo', 'تنهایی'], ['friends', 'با دوستان'], ['romantic', 'دونفره'], ['adventure', 'ماجراجویی'], ['study', 'تحصیلی'], ['pilgrimage', 'زیارتی'], ['road-trip', 'جاده‌ای'], ['other', 'سایر']]);
export const STATUS_FA = T([['dreaming', 'در رؤیا'], ['planning', 'در برنامه‌ریزی'], ['booked', 'رزروشده'], ['traveling', 'در سفر'], ['completed', 'انجام‌شده'], ['cancelled', 'لغوشده']]);
export const VIS_FA = T([['private', 'خصوصی'], ['unlisted', 'فقط با لینک'], ['public', 'عمومی']]);
export const KIND_FA = T([['attraction', 'جاذبه'], ['restaurant', 'رستوران'], ['hotel', 'اقامتگاه'], ['airport', 'فرودگاه'], ['beach', 'ساحل'], ['nature', 'طبیعت'], ['shopping', 'خرید'], ['adventure', 'ماجراجویی'], ['food', 'غذا'], ['people', 'آدم‌ها'], ['transportation', 'حمل‌ونقل'], ['moment', 'لحظهٔ شخصی'], ['other', 'سایر']]);
export const MOOD_FA = T([['happy', 'شاد'], ['excited', 'هیجان‌زده'], ['peaceful', 'آرام'], ['emotional', 'احساساتی'], ['nostalgic', 'نوستالژیک'], ['surprised', 'شگفت‌زده'], ['adventurous', 'ماجراجو'], ['relaxed', 'آسوده']]);
const SEG_FA = T([['flight', 'پرواز'], ['train', 'قطار'], ['car', 'خودرو'], ['bus', 'اتوبوس'], ['ship', 'کشتی'], ['other', 'سایر']]);
const COUNTRIES = ATLAS_COUNTRIES.map(r => ({ code: r[0], en: r[2], fa: r[3], lat: r[5], lng: r[6] })).sort((a, b) => a.fa.localeCompare(b.fa, 'fa'));
const countryFa = code => (COUNTRIES.find(c => c.code === code) || {}).fa || '';
const flag = code => (code && /^[A-Z]{2}$/.test(code) ? String.fromCodePoint(...[...code].map(c => 0x1f1a5 + c.charCodeAt(0))) : '');
const TZS = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch (e) { return ['Asia/Tehran', 'Europe/Istanbul', 'Europe/Paris', 'Asia/Dubai', 'UTC']; } })();
const MB = b => fa((Number(b) || 0) / 1048576, 1) + ' مگابایت';
const dateFa = d => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? jLabel(d) : d ? fa(d, 0).replace(/٬/g, '') : '—');
const daysBetween = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1 : null);

// ───────────── small inputs ─────────────
function CountrySelect({ value, onChange, required }) {
  return <select value={value || ''} onChange={e => onChange(e.target.value || null)} required={required} aria-label="کشور">
    <option value="">— کشور —</option>
    {COUNTRIES.map(c => <option key={c.code} value={c.code}>{flag(c.code)} {c.fa} · {c.en}</option>)}
  </select>;
}
function Field({ label, hint, children, wide }) { return <label className={`at-field ${wide ? 'wide' : ''}`}><span>{label}{hint ? <em>{hint}</em> : null}</span>{children}</label>; }
function Coords({ lat, lng, onChange }) {
  return <div className="at-coords" dir="ltr">
    <input inputMode="decimal" placeholder="lat" aria-label="عرض جغرافیایی" value={lat ?? ''} onChange={e => onChange({ lat: e.target.value === '' ? null : e.target.value, lng })} />
    <input inputMode="decimal" placeholder="lng" aria-label="طول جغرافیایی" value={lng ?? ''} onChange={e => onChange({ lat, lng: e.target.value === '' ? null : e.target.value })} />
  </div>;
}
// city search: Open-Meteo geocoding (already allowed in connect-src); fills country, coords, timezone
const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const geoCache = new Map();
const KNOWN = new Set(COUNTRIES.map(c => c.code));
const r6 = v => Math.round(Number(v) * 1e6) / 1e6;
export async function geoSearch(q) {
  const k = q.trim().toLowerCase();
  if (geoCache.has(k)) return geoCache.get(k);
  const r = await fetch(`${GEO_URL}?name=${encodeURIComponent(q.trim())}&count=8&language=fa&format=json`, { credentials: 'omit' });
  if (!r.ok) throw new Error('geo');
  const out = ((await r.json()).results || []).filter(x => x.country_code && KNOWN.has(String(x.country_code).toUpperCase())).map(x => ({ id: x.id, name: x.name, admin: x.admin1 && x.admin1 !== x.name ? x.admin1 : '', country_code: String(x.country_code).toUpperCase(), country: x.country || countryFa(String(x.country_code).toUpperCase()), lat: r6(x.latitude), lng: r6(x.longitude), timezone: x.timezone || null }));
  if (geoCache.size > 200) geoCache.clear();
  geoCache.set(k, out);
  return out;
}
let psSeq = 0;
function PlaceSearch({ label, value, place, onPick, onText, placeholder, wide = true }) {
  const [q, setQ] = useState(value || ''), [items, setItems] = useState([]), [open, setOpen] = useState(false), [act, setAct] = useState(0), [state, setState] = useState('');
  const id = useMemo(() => 'at-ps' + (++psSeq), []), timer = useRef(0), seq = useRef(0);
  useEffect(() => { setQ(value || ''); }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const search = text => {
    setQ(text); onText && onText(text); clearTimeout(timer.current);
    if (text.trim().length < 2) { seq.current++; setItems([]); setOpen(false); setState(''); return; }
    setState('busy'); const n = ++seq.current;
    timer.current = setTimeout(() => geoSearch(text).then(r => { if (n !== seq.current) return; setItems(r); setAct(0); setOpen(!!r.length); setState(r.length ? '' : 'none'); }).catch(() => { if (n === seq.current) { setState('err'); setOpen(false); } }), 300);
  };
  const pick = p => { seq.current++; setOpen(false); setItems([]); setQ(p.name); setState(''); onPick(p); };
  const key = e => {
    if (!open || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAct(a => (a + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAct(a => (a - 1 + items.length) % items.length); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(items[act]); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
  };
  const found = place && place.lat != null && place.lat !== '';
  const note = state === 'busy' ? 'در حال جست‌وجو…' : state === 'none' ? 'پیدا نشد؛ املای دیگری (فارسی یا انگلیسی) را امتحان کن.' : state === 'err' ? 'جست‌وجو در دسترس نیست؛ از «جزئیات بیشتر» دستی وارد کن.' : found ? `${place.country_code ? flag(place.country_code) + ' ' + countryFa(place.country_code) + '، ' : ''}روی نقشه ثبت شد ✓` : 'نام شهر را بنویس و از فهرست انتخاب کن.';
  return <div className={`at-field at-place ${wide ? 'wide' : ''}`}>
    <span id={id + '-l'}>{label}</span>
    <div className="at-place-box">
      <input role="combobox" aria-expanded={open} aria-controls={id} aria-autocomplete="list" aria-labelledby={id + '-l'} aria-activedescendant={open ? `${id}-${act}` : undefined} value={q} placeholder={placeholder || 'شهر را بنویس…'} onChange={e => search(e.target.value)} onKeyDown={key} onFocus={() => items.length && setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} dir="auto" autoComplete="off" />
      {open ? <ul id={id} role="listbox" className="at-place-list">{items.map((p, i) => <li key={p.id || i} id={`${id}-${i}`} role="option" aria-selected={i === act} className={i === act ? 'on' : ''} onMouseDown={e => { e.preventDefault(); pick(p); }} onMouseEnter={() => setAct(i)}>
        <span className="at-place-flag" aria-hidden="true">{flag(p.country_code)}</span><b dir="auto">{p.name}</b><small dir="auto">{[p.admin, p.country].filter(Boolean).join('، ')}</small>
      </li>)}</ul> : null}
    </div>
    <small className={`at-place-note ${found && !state ? 'ok' : state === 'err' || state === 'none' ? 'bad' : ''}`} role="status">{note}</small>
  </div>;
}
function More({ label = 'جزئیات بیشتر (اختیاری)', children }) { return <details className="at-more"><summary>{label}</summary><div className="at-more-body">{children}</div></details>; }
function Toggle({ on, onChange, label, hint }) { return <label className="at-toggle"><input type="checkbox" checked={!!on} onChange={e => onChange(e.target.checked)} /><span className="at-switch" aria-hidden="true" /><b>{label}</b>{hint ? <small>{hint}</small> : null}</label>; }
function Chip({ children, tone }) { return <span className={`at-chip ${tone || ''}`}>{children}</span>; }
function VisChip({ t }) { return t.is_draft ? <Chip tone="muted">پیش‌نویس</Chip> : <Chip tone={t.visibility === 'public' ? 'good' : t.visibility === 'unlisted' ? 'warn' : ''}>{VIS_FA[t.visibility]}</Chip>; }
const toNum = v => (v === '' || v == null ? null : Number(String(v).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d))));

// ───────────── media: derivatives + upload ─────────────
// display/thumb are drawn on a canvas and re-encoded: the browser writes no EXIF/GPS into them
async function derive(file, max) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const out = await new Promise(r => c.toBlob(r, 'image/webp', 0.82));
  const blob = out && out.type === 'image/webp' ? out : await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  return { blob, width: bmp.width, height: bmp.height };
}
function xhr(method, url, body, type, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url); x.withCredentials = true; x.setRequestHeader('Content-Type', type);
    if (onProgress) x.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch (e) {} x.status < 300 ? resolve(j) : reject(new Error(j.error || 'بارگذاری ناموفق بود.')); };
    x.onerror = () => reject(new Error('اتصال قطع شد.'));
    x.send(body);
  });
}
export function Uploader({ tripId, memoryId, onDone, compact }) {
  const [items, setItems] = useState([]), [drag, setDrag] = useState(false);
  const fileRef = useRef(null), camRef = useRef(null);
  const patch = (id, o) => setItems(xs => xs.map(x => (x.id === id ? { ...x, ...o } : x)));
  const run = async it => {
    patch(it.id, { state: 'up', progress: 0, error: '' });
    try {
      const f = it.file, kind = f.type.split('/')[0];
      let d = null, t = null;
      if (kind === 'image') { try { d = await derive(f, 2048); t = await derive(f, 480); } catch (e) { d = null; } }
      const q = new URLSearchParams({ ...(tripId ? { trip_id: tripId } : {}), ...(memoryId ? { memory_id: memoryId } : {}), ...(d ? { width: d.width, height: d.height } : {}) });
      const r = it.mediaId ? { id: it.mediaId } : await xhr('POST', '/api/admin/atlas/media?' + q, f, f.type || 'application/octet-stream', p => patch(it.id, { progress: p * 0.85 }));
      patch(it.id, { mediaId: r.id });
      if (d) { await xhr('PUT', `/api/admin/atlas/media/${r.id}/display`, d.blob, d.blob.type); await xhr('PUT', `/api/admin/atlas/media/${r.id}/thumb`, t.blob, t.blob.type); }
      patch(it.id, { state: 'done', progress: 1, note: kind === 'image' && !d ? 'نسخهٔ نمایشی ساخته نشد (مثلاً HEIC)؛ فقط برای خودت دیده می‌شود.' : '' });
      onDone && onDone();
    } catch (e) { patch(it.id, { state: 'error', error: e.message }); }
  };
  const add = list => {
    const next = [...list].filter(f => /^(image|video|audio)\//.test(f.type)).map(f => ({ id: crypto.randomUUID(), file: f, preview: f.type.startsWith('image/') ? URL.createObjectURL(f) : null, state: 'wait', progress: 0 }));
    setItems(xs => [...xs, ...next]);
    (async () => { for (const it of next) await run(it); })(); // one at a time keeps memory and bandwidth low on phones
  };
  useEffect(() => () => items.forEach(x => x.preview && URL.revokeObjectURL(x.preview)), []); // eslint-disable-line
  return <div className={`at-upload ${compact ? 'compact' : ''}`}>
    <div className={`at-drop ${drag ? 'on' : ''}`} onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={e => { e.preventDefault(); setDrag(false); add(e.dataTransfer.files); }}>
      <p>عکس، ویدیو یا صدا را اینجا رها کن</p>
      <div className="at-row">
        <button type="button" className="lf-btn ghost" onClick={() => fileRef.current.click()}>انتخاب فایل</button>
        <button type="button" className="lf-btn ghost" onClick={() => camRef.current.click()}>دوربین</button>
      </div>
      <small>اصل فایل خصوصی می‌ماند؛ نسخهٔ نمایشی بدون اطلاعات مکان ساخته می‌شود.</small>
      <input ref={fileRef} type="file" multiple accept="image/*,video/*,audio/*" hidden onChange={e => { add(e.target.files); e.target.value = ''; }} />
      <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={e => { add(e.target.files); e.target.value = ''; }} />
    </div>
    {items.length ? <ul className="at-queue">{items.map(it => <li key={it.id} className={it.state}>
      {it.preview ? <img src={it.preview} alt="" /> : <span className="at-file">{it.file.type.split('/')[0] === 'video' ? 'ویدیو' : 'صدا'}</span>}
      <div><b dir="auto">{it.file.name}</b><small>{MB(it.file.size)}{it.note ? ' · ' + it.note : ''}{it.error ? ' · ' + it.error : ''}</small>
        <progress max="1" value={it.progress} aria-label="پیشرفت بارگذاری" /></div>
      {it.state === 'error' ? <button type="button" className="lf-link" onClick={() => run(it)}>تلاش دوباره</button> : <span className="at-state">{it.state === 'done' ? '✓' : it.state === 'up' ? fa(Math.round(it.progress * 100)) + '٪' : '…'}</span>}
    </li>)}</ul> : null}
  </div>;
}

function MediaGrid({ media, coverId, onCover, onChanged }) {
  const [busy, setBusy] = useState('');
  const act = async (id, fn) => { setBusy(id); try { await fn(); await onChanged(); } catch (e) { alert(e.message); } setBusy(''); };
  const move = (i, d) => { const ids = media.map(m => m.id); const j = i + d; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; act(ids[i], () => api('/api/admin/atlas/media/reorder', { method: 'PATCH', body: JSON.stringify({ ids }) })); };
  if (!media.length) return <p className="lf-empty">هنوز رسانه‌ای نیست.</p>;
  return <ul className="at-media">{media.map((m, i) => <li key={m.id} className={busy === m.id ? 'busy' : ''}>
    {m.kind === 'image' ? <img src={m.thumb || m.display} alt={m.caption || ''} loading="lazy" /> : <span className="at-file">{m.kind === 'video' ? 'ویدیو' : 'صدا'}</span>}
    {coverId === m.id ? <Chip tone="good">کاور</Chip> : null}
    {m.kind === 'image' && !m.has_display ? <Chip tone="warn">فقط خصوصی</Chip> : null}
    <div className="at-media-ops">
      <button type="button" dir="ltr" aria-label="جابه‌جایی به قبل" onClick={() => move(i, -1)}>›</button>
      <button type="button" dir="ltr" aria-label="جابه‌جایی به بعد" onClick={() => move(i, 1)}>‹</button>
      {onCover && m.kind === 'image' ? <button type="button" onClick={() => act(m.id, () => onCover(m.id))}>کاور</button> : null}
      <button type="button" onClick={() => { const c = prompt('شرح عکس:', m.caption || ''); if (c !== null) act(m.id, () => api('/api/admin/atlas/media/' + m.id, { method: 'PATCH', body: JSON.stringify({ caption: c }) })); }}>شرح</button>
      <button type="button" className="del" onClick={() => confirm('این فایل به سطل بازیافت برود؟') && act(m.id, () => api('/api/admin/atlas/media/' + m.id, { method: 'DELETE' }))}>حذف</button>
    </div>
  </li>)}</ul>;
}

// ───────────── trip wizard ─────────────
const STEPS = ['مقصد', 'تاریخ', 'جابه‌جایی', 'رسانه', 'روایت', 'انتشار'];
const blankTrip = () => ({ title: '', travel_type: 'leisure', status: 'completed', visibility: 'private', is_draft: true, hide_coords: false, hide_dates: false, hide_accommodation: true, hide_companions: true, destinations: [{ country_code: null, city: '', lat: null, lng: null }], segments: [], companions: [], timezone: 'Asia/Tehran' });
const fromServer = t => ({ ...t, destinations: (t.destinations || []).map(d => ({ country_code: d.country?.code || null, city: d.city, lat: d.lat, lng: d.lng, timezone: d.timezone, arrive_date: d.arrive_date, depart_date: d.depart_date })), segments: (t.segments || []).map(s => ({ ...s })), companions: t.companions || [] });
function toPayload(t) {
  const n = toNum;
  return {
    title: t.title, subtitle: t.subtitle || '', intro: t.intro || '', conclusion: t.conclusion || '', start_date: t.start_date || null, end_date: t.end_date || null, timezone: t.timezone || null,
    travel_type: t.travel_type, status: t.status, visibility: t.visibility, is_draft: !!t.is_draft, hide_coords: !!t.hide_coords, hide_dates: !!t.hide_dates, hide_accommodation: !!t.hide_accommodation, hide_companions: !!t.hide_companions,
    rating: t.rating || null, would_revisit: t.would_revisit ?? null, favorite: !!t.favorite, favorite_food: t.favorite_food || '', favorite_memory: t.favorite_memory || '', soundtrack_url: t.soundtrack_url || '', accommodation: t.accommodation || '', private_notes: t.private_notes || '',
    companions: t.companions || [], cover_media_id: t.cover_media_id || null,
    destinations: (t.destinations || []).filter(d => d.country_code).map(d => ({ country_code: d.country_code, city: d.city || '', lat: n(d.lat), lng: n(d.lng), timezone: d.timezone || t.timezone || null, arrive_date: d.arrive_date || null, depart_date: d.depart_date || null })),
    segments: (t.segments || []).map(s => ({ kind: s.kind, from_name: s.from_name || '', from_code: s.from_code || null, from_lat: n(s.from_lat), from_lng: n(s.from_lng), to_name: s.to_name || '', to_code: s.to_code || null, to_lat: n(s.to_lat), to_lng: n(s.to_lng), depart_date: s.depart_date || null, arrive_date: s.arrive_date || null, carrier: s.carrier || '', flight_number: s.flight_number || '', booking_ref: s.booking_ref || '' })),
  };
}

function TripWizard({ initialId, onClose }) {
  const [home, setHome] = useState(null);
  useEffect(() => { api('/api/admin/atlas/settings').then(r => setHome(r.settings)).catch(() => {}); }, []);
  const [t, setT] = useState(null), [step, setStep] = useState(0), [msg, setMsg] = useState(''), [busy, setBusy] = useState(false), [media, setMedia] = useState([]), [preview, setPreview] = useState(null);
  const set = o => setT(x => ({ ...x, ...o }));
  const load = async id => { const r = await api('/api/atlas/trips/' + id); setT(fromServer(r.trip)); setMedia(r.media || []); };
  useEffect(() => { if (initialId) load(initialId).catch(e => setMsg(e.message)); else setT(blankTrip()); }, [initialId]);
  if (!t) return <div className="at-wizard"><p className="lf-empty">{msg || 'در حال دریافت…'}</p></div>;
  const save = async (extra = {}) => {
    if (!t.title.trim()) { setMsg('عنوان سفر لازم است.'); setStep(0); return null; }
    setBusy(true); setMsg('');
    try {
      const body = toPayload({ ...t, ...extra });
      if (t.id) await api('/api/admin/atlas/trips/' + t.id, { method: 'PATCH', body: JSON.stringify(body) });
      else { const r = await api('/api/admin/atlas/trips', { method: 'POST', body: JSON.stringify(body) }); t.id = r.id; }
      await load(t.id); setMsg('ذخیره شد ✓'); return t.id;
    } catch (e) { setMsg(e.message); return null; } finally { setBusy(false); }
  };
  const dest = (i, o) => set({ destinations: t.destinations.map((d, j) => (j === i ? { ...d, ...o } : d)) });
  const seg = (i, o) => set({ segments: t.segments.map((s, j) => (j === i ? { ...s, ...o } : s)) });
  const pickDest = (i, p) => set({
    destinations: t.destinations.map((d, j) => (j === i ? { ...d, country_code: p.country_code, city: p.name, lat: p.lat, lng: p.lng, timezone: p.timezone || d.timezone } : d)),
    ...(i === 0 && p.timezone ? { timezone: p.timezone } : {}),
    ...(i === 0 && !t.title.trim() ? { title: 'سفر به ' + p.name } : {}),
  });
  const addSegs = round => {
    const h = home && home.home_lat != null ? { name: home.home_city || countryFa(home.home_country) || 'خانه', lat: home.home_lat, lng: home.home_lng } : null;
    const d = t.destinations.find(x => x.lat != null && x.lat !== '') || {};
    const go = { kind: 'flight', from_name: h ? h.name : '', from_lat: h ? h.lat : null, from_lng: h ? h.lng : null, to_name: d.city || '', to_lat: d.lat ?? null, to_lng: d.lng ?? null, depart_date: t.start_date || null };
    const back = { kind: 'flight', from_name: go.to_name, from_lat: go.to_lat, from_lng: go.to_lng, to_name: go.from_name, to_lat: go.from_lat, to_lng: go.from_lng, depart_date: t.end_date || null };
    set({ segments: [...t.segments, go, ...(round ? [back] : [])] });
  };
  const days = daysBetween(t.start_date, t.end_date);
  const publish = t.is_draft ? 'draft' : t.visibility;
  const showPreview = async () => {
    // what a visitor would receive: the same API called without the session cookie
    const r = await fetch('/api/atlas/trips/' + encodeURIComponent(t.slug), { credentials: 'omit', cache: 'no-store' });
    setPreview(r.ok ? (await r.json()).trip : { error: r.status === 404 ? 'برای بازدیدکننده دیده نمی‌شود (خصوصی، پیش‌نویس، فقط با لینک یا اطلس عمومی خاموش است).' : 'پیش‌نمایش ناموفق بود.' });
  };
  return <section className="at-wizard" aria-label="ویرایشگر سفر">
    <header className="at-wiz-head">
      <div><small>{t.id ? 'ویرایش سفر' : 'سفر تازه'}</small><h2 dir="auto">{t.title || 'بدون عنوان'}</h2></div>
      <div className="at-row"><button type="button" className="lf-btn ghost" disabled={busy} onClick={() => save()}>{busy ? '…' : 'ذخیرهٔ پیش‌نویس'}</button><button type="button" className="lf-btn ghost" onClick={onClose}>بستن</button></div>
    </header>
    <ol className="at-steps" role="tablist">{STEPS.map((s, i) => <li key={s}><button type="button" role="tab" aria-selected={i === step} className={i === step ? 'on' : i < step ? 'done' : ''} onClick={() => setStep(i)}><i>{fa(i + 1)}</i>{s}</button></li>)}</ol>
    {msg ? <p className={`at-msg ${/✓/.test(msg) ? 'ok' : 'bad'}`} role="status">{msg}</p> : null}
    <div className="at-step">
      {step === 0 ? <>
        <h3 className="at-sub">کجا رفتی؟</h3>
        {t.destinations.map((d, i) => <div className="at-dest" key={i}>
          <PlaceSearch label={t.destinations.length > 1 ? `مقصد ${fa(i + 1)}` : 'شهر مقصد'} value={d.city} place={d} placeholder="مثلاً: پاریس، استانبول، دبی…" onText={x => dest(i, { city: x, lat: null, lng: null })} onPick={p => pickDest(i, p)} />
          {t.destinations.length > 1 ? <button type="button" className="lf-link del" onClick={() => set({ destinations: t.destinations.filter((_, j) => j !== i) })}>حذف</button> : null}
          <More label="کشور و مختصات دستی">
            <Field label="کشور"><CountrySelect value={d.country_code} onChange={c => { const r = COUNTRIES.find(x => x.code === c); dest(i, { country_code: c, ...(d.lat == null && r ? { lat: r.lat, lng: r.lng } : {}) }); }} /></Field>
            <Field label="مختصات" hint=" (درجهٔ اعشاری)"><Coords lat={d.lat} lng={d.lng} onChange={c => dest(i, c)} /></Field>
          </More>
        </div>)}
        <button type="button" className="lf-btn ghost" onClick={() => set({ destinations: [...t.destinations, { country_code: null, city: '', lat: null, lng: null }] })}>＋ شهر دیگر در همین سفر</button>
        <Field label="عنوان سفر *" wide><input value={t.title} onChange={e => set({ title: e.target.value })} placeholder="خودکار از مقصد پر می‌شود؛ می‌توانی عوضش کنی" dir="auto" /></Field>
        <Field label="نوع سفر"><select value={t.travel_type} onChange={e => set({ travel_type: e.target.value })}>{Object.entries(TYPE_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="وضعیت"><select value={t.status} onChange={e => set({ status: e.target.value })}>{Object.entries(STATUS_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <More label="زیرعنوان (اختیاری)"><Field label="زیرعنوان" wide><input value={t.subtitle || ''} onChange={e => set({ subtitle: e.target.value })} dir="auto" /></Field></More>
      </> : null}
      {step === 1 ? <>
        <Field label="تاریخ رفت"><JalaliDateInput value={t.start_date || ''} onChange={v => set({ start_date: v || null })} /></Field>
        <Field label="تاریخ برگشت"><JalaliDateInput value={t.end_date || ''} min={t.start_date || undefined} onChange={v => set({ end_date: v || null })} /></Field>
        <More label={`منطقهٔ زمانی: ${t.timezone || '—'} (خودکار از مقصد)`}><Field label="منطقهٔ زمانی مقصد"><input list="at-tz" value={t.timezone || ''} onChange={e => set({ timezone: e.target.value })} dir="ltr" /><datalist id="at-tz">{TZS.map(z => <option key={z} value={z} />)}</datalist></Field></More>
        <div className="at-calc">{days ? <><b>{fa(days)}</b> روز · <b>{fa(days - 1)}</b> شب</> : 'مدت سفر بعد از انتخاب هر دو تاریخ حساب می‌شود.'}</div>
      </> : null}
      {step === 2 ? <>
        {!t.segments.length ? <p className="at-hint">چطور رفتی؟ یک دکمه بزن؛ مبدأ از «شهر خانه» و مقصد از گام اول خودکار پر می‌شود.</p> : null}
        {t.segments.map((s, i) => <fieldset className="at-seg" key={i}>
          <legend>{SEG_FA[s.kind] || 'بخش'} {fa(i + 1)}</legend>
          <Field label="نوع"><select value={s.kind} onChange={e => seg(i, { kind: e.target.value })}>{Object.entries(SEG_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          <Field label="تاریخ حرکت"><JalaliDateInput value={s.depart_date || ''} onChange={v => seg(i, { depart_date: v || null })} /></Field>
          <PlaceSearch wide={false} label="از" value={s.from_name} place={{ lat: s.from_lat }} placeholder="تهران" onText={x => seg(i, { from_name: x, from_lat: null, from_lng: null })} onPick={p => seg(i, { from_name: p.name, from_lat: p.lat, from_lng: p.lng })} />
          <PlaceSearch wide={false} label="به" value={s.to_name} place={{ lat: s.to_lat }} placeholder="پاریس" onText={x => seg(i, { to_name: x, to_lat: null, to_lng: null })} onPick={p => seg(i, { to_name: p.name, to_lat: p.lat, to_lng: p.lng })} />
          <More label="جزئیات بیشتر: شرکت، کد فرودگاه، شمارهٔ پرواز (اختیاری)">
            <Field label="شرکت / خط"><input value={s.carrier || ''} onChange={e => seg(i, { carrier: e.target.value })} dir="auto" /></Field>
            <Field label="شمارهٔ پرواز" hint=" — همیشه خصوصی"><input value={s.flight_number || ''} onChange={e => seg(i, { flight_number: e.target.value })} dir="ltr" /></Field>
            <Field label="کد فرودگاه مبدأ"><input value={s.from_code || ''} maxLength={4} onChange={e => seg(i, { from_code: e.target.value.toUpperCase() })} dir="ltr" placeholder="IKA" /></Field>
            <Field label="کد فرودگاه مقصد"><input value={s.to_code || ''} maxLength={4} onChange={e => seg(i, { to_code: e.target.value.toUpperCase() })} dir="ltr" placeholder="CDG" /></Field>
            <Field label="کد رزرو" hint=" — همیشه خصوصی"><input value={s.booking_ref || ''} onChange={e => seg(i, { booking_ref: e.target.value })} dir="ltr" /></Field>
            <Field label="مختصات مبدأ"><Coords lat={s.from_lat} lng={s.from_lng} onChange={c => seg(i, { from_lat: c.lat, from_lng: c.lng })} /></Field>
            <Field label="مختصات مقصد"><Coords lat={s.to_lat} lng={s.to_lng} onChange={c => seg(i, { to_lat: c.lat, to_lng: c.lng })} /></Field>
          </More>
          <button type="button" className="lf-link del" onClick={() => set({ segments: t.segments.filter((_, j) => j !== i) })}>حذف این بخش</button>
        </fieldset>)}
        <div className="at-row at-seg-add">
          <button type="button" className="lf-btn" onClick={() => addSegs(true)}>＋ رفت‌وبرگشت</button>
          <button type="button" className="lf-btn ghost" onClick={() => addSegs(false)}>＋ فقط یک مسیر</button>
        </div>
        <p className="at-hint">مسیر روی کره فقط از همین بخش‌ها کشیده می‌شود؛ مسیری حدس زده نمی‌شود. فاصله‌ها با فرمول هاورساین «تخمینی» هستند.</p>
      </> : null}
      {step === 3 ? <>
        {t.id ? <>
          <Uploader tripId={t.id} onDone={() => load(t.id)} />
          <h3 className="at-sub">رسانه‌های سفر</h3>
          <MediaGrid media={media} coverId={t.cover_media_id} onCover={id => api('/api/admin/atlas/trips/' + t.id, { method: 'PATCH', body: JSON.stringify({ cover_media_id: id }) })} onChanged={() => load(t.id)} />
        </> : <div className="at-empty-step"><p>برای افزودن عکس، اول سفر را ذخیره کن.</p><button type="button" className="lf-btn" onClick={() => save()}>ذخیرهٔ پیش‌نویس</button></div>}
        <Field label="موسیقی سفر" hint=" (لینک https — اسپاتیفای، یوتیوب یا فایل مجاز)" wide><input value={t.soundtrack_url || ''} onChange={e => set({ soundtrack_url: e.target.value })} dir="ltr" /></Field>
      </> : null}
      {step === 4 ? <>
        <Field label="مقدمه" hint=" (Markdown ساده)" wide><textarea rows={6} value={t.intro || ''} onChange={e => set({ intro: e.target.value })} dir="auto" /></Field>
        <Field label="بهترین خاطره" wide><input value={t.favorite_memory || ''} onChange={e => set({ favorite_memory: e.target.value })} dir="auto" /></Field>
        <Field label="غذای محبوب"><input value={t.favorite_food || ''} onChange={e => set({ favorite_food: e.target.value })} dir="auto" /></Field>
        <Field label="همسفرها" hint=" (با ویرگول جدا کن)"><input value={(t.companions || []).join('، ')} onChange={e => set({ companions: e.target.value.split(/[,،]/).map(x => x.trim()).filter(Boolean) })} dir="auto" /></Field>
        <Field label="امتیاز من"><div className="at-stars" role="radiogroup" aria-label="امتیاز">{[1, 2, 3, 4, 5].map(n => <button type="button" key={n} role="radio" aria-checked={t.rating === n} aria-label={fa(n) + ' از ۵'} className={(t.rating || 0) >= n ? 'on' : ''} onClick={() => set({ rating: t.rating === n ? null : n })}>★</button>)}</div></Field>
        <Field label="دوباره می‌روم؟"><select value={t.would_revisit == null ? '' : t.would_revisit ? '1' : '0'} onChange={e => set({ would_revisit: e.target.value === '' ? null : e.target.value === '1' })}><option value="">—</option><option value="1">بله</option><option value="0">نه</option></select></Field>
        <Field label="اقامتگاه" hint=" (پیش‌فرض پنهان)" wide><input value={t.accommodation || ''} onChange={e => set({ accommodation: e.target.value })} dir="auto" /></Field>
        <Field label="جمع‌بندی" wide><textarea rows={3} value={t.conclusion || ''} onChange={e => set({ conclusion: e.target.value })} dir="auto" /></Field>
        <Field label="یادداشت خصوصی" hint=" — هرگز عمومی نمی‌شود" wide><textarea rows={3} value={t.private_notes || ''} onChange={e => set({ private_notes: e.target.value })} dir="auto" /></Field>
      </> : null}
      {step === 5 ? <>
        <div className="at-publish" role="radiogroup" aria-label="وضعیت انتشار">
          {[['draft', 'پیش‌نویس', 'فقط برای خودت'], ['private', 'خصوصی', 'منتشرشده ولی فقط برای خودت'], ['unlisted', 'فقط با لینک', 'با لینک اشتراک قابل لغو'], ['public', 'عمومی', 'وقتی اطلس عمومی روشن باشد']].map(([k, l, s]) => <button type="button" role="radio" aria-checked={publish === k} key={k} className={publish === k ? 'on' : ''} onClick={() => set(k === 'draft' ? { is_draft: true } : { is_draft: false, visibility: k })}><b>{l}</b><small>{s}</small></button>)}
        </div>
        <Toggle on={t.hide_coords} onChange={v => set({ hide_coords: v })} label="پنهان کردن مختصات دقیق" hint="به دقت شهر گرد می‌شود" />
        <Toggle on={t.hide_dates} onChange={v => set({ hide_dates: v })} label="پنهان کردن تاریخ دقیق" hint="فقط سال نمایش داده می‌شود" />
        <Toggle on={t.hide_accommodation} onChange={v => set({ hide_accommodation: v })} label="پنهان کردن اقامتگاه" />
        <Toggle on={t.hide_companions} onChange={v => set({ hide_companions: v })} label="پنهان کردن همسفرها" />
        <Toggle on={t.favorite} onChange={v => set({ favorite: v })} label="سفر محبوب" />
        <div className="at-row">
          <button type="button" className="lf-btn" disabled={busy} onClick={() => save()}>{busy ? '…' : 'ذخیره'}</button>
          {t.id && t.slug ? <button type="button" className="lf-btn ghost" onClick={showPreview}>پیش‌نمایش از دید بازدیدکننده</button> : null}
        </div>
        {preview ? <div className="at-preview">{preview.error ? <p>{preview.error}</p> : <>
          <p><b>{preview.title}</b> · {preview.city} {preview.country ? flag(preview.country.code) : ''}</p>
          <p>تاریخ: {dateFa(preview.start_date)} · مختصات: {preview.coords_precision === 'exact' ? 'دقیق' : 'تقریبی'} · همسفرها: {preview.companions ? preview.companions.join('، ') || '—' : 'پنهان'} · اقامتگاه: {preview.accommodation === undefined ? 'پنهان' : preview.accommodation || '—'}</p>
          <p className="at-hint">شمارهٔ پرواز، کد رزرو، یادداشت خصوصی و فایل‌های اصلی هرگز به بازدیدکننده نمی‌رسند.</p>
        </>}</div> : null}
      </> : null}
    </div>
    <footer className="at-wiz-foot">
      <button type="button" className="lf-btn ghost" disabled={step === 0} onClick={() => setStep(step - 1)}>قبل</button>
      <span>{fa(step + 1)} از {fa(STEPS.length)}</span>
      {step < STEPS.length - 1 ? <button type="button" className="lf-btn" onClick={async () => { if (step === 0 && !t.id) { if (await save()) setStep(1); } else setStep(step + 1); }}>بعد</button> : <button type="button" className="lf-btn" onClick={async () => { if (await save()) onClose(); }}>پایان</button>}
    </footer>
  </section>;
}

// ───────────── memories ─────────────
const blankMemory = tripId => ({ trip_id: tripId || '', title: '', body: '', kind: 'moment', mood: null, local_date: todayIso(), local_time: new Date().toTimeString().slice(0, 5), visibility: 'private', tags: [], companions: [], favorite: false, client_key: crypto.randomUUID() });
function MemoryEditor({ initial, trips, onClose, onSaved }) {
  const [m, setM] = useState(initial), [busy, setBusy] = useState(false), [err, setErr] = useState(''), [media, setMedia] = useState(initial.media || []), [geo, setGeo] = useState(''), [queued, setQueued] = useState(false);
  const set = o => setM(x => ({ ...x, ...o }));
  // a new memory's text is kept on this device while typing, so a closed tab or a dropped connection loses nothing
  useEffect(() => { if (!m.id && !queued && (m.title || m.body || m.private_notes)) saveDraft({ ...m, _draft: true }); }, [m, queued]);
  const refresh = async () => { if (!m.id) return; const r = await api('/api/atlas/memories?limit=100&q=&trip=' + (m.trip_id || '')); const x = (r.items || []).find(y => y.id === m.id); if (x) setMedia(x.media); };
  const submit = async e => {
    e.preventDefault(); setBusy(true); setErr('');
    const body = { trip_id: m.trip_id || null, title: m.title, body: m.body, kind: m.kind, mood: m.mood || null, local_date: m.local_date || null, local_time: m.local_time || null, timezone: m.timezone || null, place_name: m.place_name || '', lat: toNum(m.lat), lng: toNum(m.lng), city: m.city || '', country_code: m.country_code || null, address: m.address || '', weather: m.weather || '', temperature: toNum(m.temperature), private_notes: m.private_notes || '', visibility: m.visibility, favorite: !!m.favorite, tags: m.tags, companions: m.companions };
    try {
      if (m.id) await api('/api/admin/atlas/memories/' + m.id, { method: 'PATCH', body: JSON.stringify(body) });
      else {
        try { const r = await api('/api/admin/atlas/memories', { method: 'POST', body: JSON.stringify({ ...body, client_key: m.client_key }) }); set({ id: r.id }); clearDraft(); }
        catch (x) { if (!isNetworkError(x)) throw x; enqueue(m.client_key, body); clearDraft(); setQueued(true); setBusy(false); return; }
      }
      onSaved();
    } catch (x) { setErr(x.message); }
    setBusy(false);
  };
  const locate = () => {
    if (!navigator.geolocation) { setGeo('مرورگر موقعیت را پشتیبانی نمی‌کند.'); return; }
    setGeo('در حال گرفتن موقعیت…');
    navigator.geolocation.getCurrentPosition(p => { set({ lat: Math.round(p.coords.latitude * 1e6) / 1e6, lng: Math.round(p.coords.longitude * 1e6) / 1e6 }); setGeo('موقعیت ثبت شد؛ در صورت نیاز اصلاحش کن.'); }, e => setGeo(e.code === 1 ? 'اجازهٔ موقعیت داده نشد.' : 'موقعیت پیدا نشد.'), { enableHighAccuracy: true, timeout: 15000 });
  };
  return <div className="lf-drawer-bg" onClick={onClose}>
    <form className="lf-drawer at-drawer" onClick={e => e.stopPropagation()} onSubmit={submit} aria-label="خاطره">
      <header><h2>{m.id ? 'ویرایش خاطره' : m._draft ? 'ادامهٔ پیش‌نویس' : 'خاطرهٔ تازه'}</h2><button type="button" onClick={onClose} aria-label="بستن">×</button></header>
      <div className="lf-drawer-body at-grid">
        <Field label="سفر" wide><select value={m.trip_id || ''} onChange={e => set({ trip_id: e.target.value })}><option value="">— بدون سفر —</option>{trips.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></Field>
        <Field label="عنوان" wide><input value={m.title} onChange={e => set({ title: e.target.value })} dir="auto" /></Field>
        <Field label="متن" hint=" (Markdown ساده)" wide><textarea rows={4} value={m.body} onChange={e => set({ body: e.target.value })} dir="auto" /></Field>
        <Field label="تاریخ"><JalaliDateInput value={m.local_date || ''} onChange={v => set({ local_date: v || null })} /></Field>
        <Field label="ساعت محلی"><input type="time" value={m.local_time || ''} onChange={e => set({ local_time: e.target.value })} /></Field>
        <Field label="نوع"><select value={m.kind} onChange={e => set({ kind: e.target.value })}>{Object.entries(KIND_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="حال"><select value={m.mood || ''} onChange={e => set({ mood: e.target.value || null })}><option value="">—</option>{Object.entries(MOOD_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="نام مکان" wide><input value={m.place_name || ''} onChange={e => set({ place_name: e.target.value })} dir="auto" /></Field>
        <PlaceSearch label="شهر" value={m.city} place={m} onText={x => set({ city: x })} onPick={p => set({ city: p.name, country_code: p.country_code, ...(m.lat == null || m.lat === '' ? { lat: p.lat, lng: p.lng } : {}), ...(!m.timezone && p.timezone ? { timezone: p.timezone } : {}) })} />
        <div className="at-field"><span>&nbsp;</span><button type="button" className="lf-btn ghost" onClick={locate}>موقعیت فعلی من</button>{geo ? <small className="at-hint">{geo}</small> : null}</div>
        <More label="مختصات، آب‌وهوا و دما (اختیاری)">
          <Field label="کشور"><CountrySelect value={m.country_code} onChange={c => set({ country_code: c })} /></Field>
          <Field label="مختصات"><Coords lat={m.lat} lng={m.lng} onChange={c => set(c)} /></Field>
          <Field label="آب‌وهوا"><input value={m.weather || ''} onChange={e => set({ weather: e.target.value })} dir="auto" /></Field>
          <Field label="دما (°C)"><input inputMode="decimal" value={m.temperature ?? ''} onChange={e => set({ temperature: e.target.value })} dir="ltr" /></Field>
        </More>
        <Field label="برچسب‌ها" hint=" (با ویرگول)" wide><input value={(m.tags || []).join('، ')} onChange={e => set({ tags: e.target.value.split(/[,،]/).map(x => x.trim()).filter(Boolean) })} dir="auto" /></Field>
        <Field label="یادداشت خصوصی" wide><textarea rows={2} value={m.private_notes || ''} onChange={e => set({ private_notes: e.target.value })} dir="auto" /></Field>
        <Field label="دسترسی"><select value={m.visibility} onChange={e => set({ visibility: e.target.value })}>{Object.entries(VIS_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Toggle on={m.favorite} onChange={v => set({ favorite: v })} label="خاطرهٔ محبوب" />
        <p className="at-hint wide">خاطره هرگز از سفرش عمومی‌تر نمی‌شود.</p>
        {m.id ? <div className="wide"><h3 className="at-sub">عکس‌ها و صداها</h3><Uploader memoryId={m.id} compact onDone={refresh} /><MediaGrid media={media} onChanged={refresh} /></div> : <p className="at-hint wide">بعد از ذخیره می‌توانی عکس اضافه کنی.</p>}
        {err ? <p className="lf-err wide">{err}</p> : null}
      </div>
      {queued ? <div className="at-queued" role="status"><b>در این دستگاه نگه داشته شد ✓</b><span>اینترنت وصل نیست؛ با برگشتن اتصال خودش ارسال می‌شود. عکس را بعد از ارسال اضافه کن.</span><button type="button" className="lf-btn" onClick={onClose}>باشه</button></div> : null}
      {queued ? null : <footer>{m._draft && !m.id ? <button type="button" className="lf-btn ghost at-drop-draft" onClick={() => { clearDraft(); onClose(); }}>دور انداختن پیش‌نویس</button> : null}<button className="lf-btn" disabled={busy}>{busy ? '…' : m.id ? 'ذخیره' : 'ذخیره و افزودن عکس'}</button><button type="button" className="lf-btn ghost" onClick={onClose}>بستن</button></footer>}
    </form>
  </div>;
}

// ───────────── tabs ─────────────
function Overview({ data, go, reload }) {
  if (!data) return <p className="lf-empty">در حال دریافت…</p>;
  const x = data.totals || {};
  const legacy = async () => { try { const r = await api('/api/admin/atlas/import-legacy', { method: 'POST' }); alert(`${fa(r.added)} سفر از بخش «سفر» وارد شد${r.skipped ? `؛ ${fa(r.skipped)} مورد قبلاً وارد شده بود` : ''}.`); reload(); } catch (e) { alert(e.message); } };
  return <>
    {!data.storage_configured ? <div className="at-alert">فضای ذخیرهٔ رسانه (R2) هنوز وصل نیست؛ سفر و خاطره ذخیره می‌شود ولی بارگذاری عکس تا ساخت bucket خطا می‌دهد.</div> : null}
    {!data.settings?.public_enabled ? <div className="at-alert soft">اطلس عمومی خاموش است؛ هیچ‌چیز برای بازدیدکننده‌ها دیده نمی‌شود. از «تنظیمات» روشنش کن.</div> : null}
    <div className="at-tiles">
      {[['سفرها', x.trips], ['خاطره‌ها', x.memories], ['رسانه‌ها', x.media], ['سفر عمومی', x.public_trips], ['آرزوها', x.wishlist]].map(([l, v]) => <div key={l} className="at-tile"><b>{fa(v || 0)}</b><span>{l}</span></div>)}
      <div className="at-tile"><b>{MB(x.storage)}</b><span>فضای مصرفی</span></div>
    </div>
    <div className="at-row at-quick"><button className="lf-btn" onClick={() => go('trips', 'new')}>＋ سفر تازه</button><button className="lf-btn ghost" onClick={() => go('memories', 'new')}>＋ خاطرهٔ تازه</button><button className="lf-btn ghost" onClick={() => go('wishlist', 'new')}>＋ مقصد آرزو</button><button className="lf-btn ghost" onClick={legacy}>ورود سفرها از بخش «سفر»</button></div>
    <div className="at-cols">
      <section className="lf-card"><h2>پیش‌نویس‌ها</h2>{data.drafts?.length ? <ul className="at-list">{data.drafts.map(d => <li key={d.id}><button className="lf-link" onClick={() => go('trips', d.id)}>{d.title}</button></li>)}</ul> : <p className="lf-empty">پیش‌نویسی نیست.</p>}</section>
      <section className="lf-card"><h2>خاطره‌های تازه</h2>{data.recent_memories?.length ? <ul className="at-list">{data.recent_memories.map(m => <li key={m.id}><span dir="auto">{m.title || 'بدون عنوان'}</span><small>{dateFa(m.local_date)}</small></li>)}</ul> : <p className="lf-empty">هنوز خاطره‌ای ثبت نشده.</p>}</section>
    </div>
  </>;
}

function TripsTab({ openId, setOpenId }) {
  const [list, setList] = useState(null), [q, setQ] = useState(''), [err, setErr] = useState('');
  const load = () => api('/api/atlas/trips?limit=100' + (q ? '&q=' + encodeURIComponent(q) : '')).then(r => setList(r.items)).catch(e => setErr(e.message));
  useEffect(() => { load(); }, [q]);
  const act = async (fn, ok) => { try { await fn(); ok && alert(ok); load(); } catch (e) { alert(e.message); } };
  const share = async t => {
    try {
      const r = await api('/api/admin/atlas/share-links', { method: 'POST', body: JSON.stringify({ target_type: 'trip', target_id: t.id }) });
      try { await navigator.clipboard.writeText(r.url); } catch (e) {}
      prompt('لینک اشتراک (فقط یک بار نشان داده می‌شود؛ کپی شد):', r.url);
    } catch (e) { alert(e.message); }
  };
  if (openId) return <TripWizard initialId={openId === 'new' ? null : openId} onClose={() => { setOpenId(null); load(); }} />;
  return <>
    <div className="at-row at-bar"><input className="at-search" type="search" placeholder="جست‌وجوی سفر، شهر یا کشور…" value={q} onChange={e => setQ(e.target.value)} aria-label="جست‌وجو" /><button className="lf-btn" onClick={() => setOpenId('new')}>＋ سفر تازه</button></div>
    {err ? <p className="lf-err">{err}</p> : list === null ? <p className="lf-empty">در حال دریافت…</p> : !list.length ? <div className="at-first">
      <h3>اولین سفرت را ثبت کن</h3><p>هر سفر یک فصل است: مقصد، تاریخ، مسیر، عکس‌ها و روایت. همه‌چیز تا خودت نخواهی خصوصی می‌ماند.</p><button className="lf-btn" onClick={() => setOpenId('new')}>شروع</button>
    </div> : <ul className="at-trips">{list.map(t => <li key={t.id} className="lf-card">
      {t.cover ? <img src={t.cover.thumb} alt="" loading="lazy" /> : <span className="at-noimg" aria-hidden="true">{flag(t.country?.code)}</span>}
      <div className="at-trip-main">
        <b dir="auto">{t.title}</b>
        <small>{[t.city, t.country?.name_fa].filter(Boolean).join('، ')} · {dateFa(t.start_date)}{t.days ? ` · ${fa(t.days)} روز` : ''}</small>
        <div className="at-chips"><VisChip t={t} /><Chip>{STATUS_FA[t.status]}</Chip>{t.favorite ? <Chip tone="good">محبوب</Chip> : null}{t.archived_at ? <Chip tone="muted">بایگانی</Chip> : null}<Chip>{fa(t.memory_count)} خاطره · {fa(t.photo_count)} عکس</Chip></div>
      </div>
      <div className="at-ops">
        <button className="lf-link" onClick={() => setOpenId(t.id)}>ویرایش</button>
        <button className="lf-link" onClick={() => act(() => api(`/api/admin/atlas/trips/${t.id}/duplicate`, { method: 'POST' }), 'یک کپی پیش‌نویس ساخته شد.')}>کپی</button>
        <button className="lf-link" onClick={() => act(() => api('/api/admin/atlas/trips/' + t.id, { method: 'PATCH', body: JSON.stringify({ archived: !t.archived_at }) }))}>{t.archived_at ? 'خروج از بایگانی' : 'بایگانی'}</button>
        {!t.is_draft && t.visibility !== 'private' ? <button className="lf-link" onClick={() => share(t)}>لینک اشتراک</button> : null}
        <button className="lf-link del" onClick={() => confirm(`«${t.title}» به سطل بازیافت برود؟`) && act(() => api('/api/admin/atlas/trips/' + t.id, { method: 'DELETE' }))}>حذف</button>
      </div>
    </li>)}</ul>}
  </>;
}

function MemoriesTab({ startNew, clearStart }) {
  const [trips, setTrips] = useState([]), [trip, setTrip] = useState(''), [list, setList] = useState(null), [edit, setEdit] = useState(null), [q, setQ] = useState('');
  const load = () => api('/api/atlas/memories?limit=100' + (trip ? '&trip=' + trip : '') + (q ? '&q=' + encodeURIComponent(q) : '')).then(r => setList(r.items)).catch(() => setList([]));
  useEffect(() => { api('/api/atlas/trips?limit=100').then(r => setTrips(r.items)).catch(() => {}); }, []);
  useEffect(() => { load(); }, [trip, q]);
  const fresh = () => { const d = loadDraft(); return d && !d.id && d.client_key ? d : blankMemory(trip); };
  useEffect(() => { if (startNew) { setEdit(fresh()); clearStart(); } }, [startNew]);
  useEffect(() => onOutbox(load), [trip, q]);
  return <>
    <div className="at-row at-bar">
      <select value={trip} onChange={e => setTrip(e.target.value)} aria-label="فیلتر سفر"><option value="">همهٔ سفرها</option>{trips.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select>
      <input className="at-search" type="search" placeholder="جست‌وجو در خاطره‌ها…" value={q} onChange={e => setQ(e.target.value)} aria-label="جست‌وجو" />
      <button className="lf-btn" onClick={() => setEdit(fresh())}>＋ خاطره</button>
    </div>
    {list === null ? <p className="lf-empty">در حال دریافت…</p> : !list.length ? <p className="lf-empty">خاطره‌ای پیدا نشد.</p> : <ul className="at-mems">{list.map(m => <li key={m.id} className="lf-card">
      {m.media?.[0]?.thumb ? <img src={m.media[0].thumb} alt="" loading="lazy" /> : null}
      <div className="at-main"><b dir="auto">{m.title || 'بدون عنوان'}</b><small>{dateFa(m.local_date)}{m.local_time ? ' · ' + fa(m.local_time, 0).replace(/٬/g, '') : ''}{m.trip_title ? ' · ' + m.trip_title : ''}</small>
        <div className="at-chips"><Chip tone={m.visibility === 'public' ? 'good' : m.visibility === 'unlisted' ? 'warn' : ''}>{VIS_FA[m.visibility]}</Chip><Chip>{KIND_FA[m.kind]}</Chip>{m.mood ? <Chip>{MOOD_FA[m.mood]}</Chip> : null}{m.favorite ? <Chip tone="good">محبوب</Chip> : null}{m.media?.length ? <Chip>{fa(m.media.length)} رسانه</Chip> : null}</div></div>
      <div className="at-ops"><button className="lf-link" onClick={() => setEdit({ ...m, country_code: m.country_code || m.country?.code })}>ویرایش</button><button className="lf-link del" onClick={() => confirm('این خاطره به سطل بازیافت برود؟') && api('/api/admin/atlas/memories/' + m.id, { method: 'DELETE' }).then(load).catch(e => alert(e.message))}>حذف</button></div>
    </li>)}</ul>}
    {edit ? <MemoryEditor initial={edit} trips={trips} onClose={() => setEdit(null)} onSaved={load} /> : null}
  </>;
}

function WishlistTab({ startNew, clearStart }) {
  const [list, setList] = useState(null), [edit, setEdit] = useState(null), [err, setErr] = useState('');
  const load = () => api('/api/atlas/wishlist').then(r => setList(r.items)).catch(e => setErr(e.message));
  useEffect(() => { load(); }, []);
  useEffect(() => { if (startNew) { setEdit({ priority: 2, status: 'dreaming', visibility: 'private' }); clearStart(); } }, [startNew]);
  const save = async e => {
    e.preventDefault();
    const w = edit, body = { country_code: w.country_code || null, city: w.city || '', lat: toNum(w.lat), lng: toNum(w.lng), target_year: toNum(w.target_year), priority: Number(w.priority) || 2, reason: w.reason || '', notes: w.notes || '', status: w.status, visibility: w.visibility };
    try { if (w.id) await api('/api/admin/atlas/wishlist/' + w.id, { method: 'PATCH', body: JSON.stringify(body) }); else await api('/api/admin/atlas/wishlist', { method: 'POST', body: JSON.stringify(body) }); setEdit(null); load(); } catch (x) { setErr(x.message); }
  };
  const set = o => setEdit(x => ({ ...x, ...o }));
  return <>
    <div className="at-row at-bar"><button className="lf-btn" onClick={() => setEdit({ priority: 2, status: 'dreaming', visibility: 'private' })}>＋ مقصد آرزو</button></div>
    {err ? <p className="lf-err">{err}</p> : null}
    {list === null ? <p className="lf-empty">در حال دریافت…</p> : !list.length ? <p className="lf-empty">هنوز مقصدی در فهرست آرزوها نیست.</p> : <ul className="at-mems">{list.map(w => <li key={w.id} className="lf-card">
      <span className="at-noimg sm" aria-hidden="true">{flag(w.country?.code)}</span>
      <div className="at-main"><b dir="auto">{[w.city, w.country?.name_fa].filter(Boolean).join('، ')}</b><small dir="auto">{w.reason || '—'}</small>
        <div className="at-chips"><Chip>اولویت {fa(w.priority)}</Chip>{w.target_year ? <Chip>سال {fa(w.target_year, 0).replace(/٬/g, '')}</Chip> : null}<Chip>{STATUS_FA[w.status]}</Chip><Chip tone={w.visibility === 'public' ? 'good' : ''}>{VIS_FA[w.visibility]}</Chip></div></div>
      <div className="at-ops">
        <button className="lf-link" onClick={() => setEdit({ ...w, country_code: w.country?.code })}>ویرایش</button>
        <button className="lf-link" onClick={() => api(`/api/admin/atlas/wishlist/${w.id}/convert`, { method: 'POST' }).then(r => alert(r.existing ? 'این آرزو قبلاً به سفر تبدیل شده.' : 'سفر پیش‌نویس ساخته شد؛ در «سفرها» کاملش کن.')).then(load).catch(e => alert(e.message))}>تبدیل به سفر</button>
        <button className="lf-link del" onClick={() => confirm('حذف شود؟') && api('/api/admin/atlas/wishlist/' + w.id, { method: 'DELETE' }).then(load)}>حذف</button>
      </div>
    </li>)}</ul>}
    {edit ? <div className="lf-drawer-bg" onClick={() => setEdit(null)}><form className="lf-drawer at-drawer" onClick={e => e.stopPropagation()} onSubmit={save}>
      <header><h2>{edit.id ? 'ویرایش آرزو' : 'مقصد آرزو'}</h2><button type="button" onClick={() => setEdit(null)} aria-label="بستن">×</button></header>
      <div className="lf-drawer-body at-grid">
        <PlaceSearch label="کجا؟" value={edit.city} place={edit} placeholder="شهر آرزو: توکیو، رم…" onText={x => set({ city: x, lat: null, lng: null })} onPick={p => set({ city: p.name, country_code: p.country_code, lat: p.lat, lng: p.lng })} />
        <More label="کشور و مختصات دستی">
          <Field label="کشور"><CountrySelect value={edit.country_code} onChange={c => { const r = COUNTRIES.find(x => x.code === c); set({ country_code: c, ...(edit.lat == null && r ? { lat: r.lat, lng: r.lng } : {}) }); }} /></Field>
          <Field label="مختصات"><Coords lat={edit.lat} lng={edit.lng} onChange={c => set(c)} /></Field>
        </More>
        <Field label="سال موردنظر"><input inputMode="numeric" value={edit.target_year ?? ''} onChange={e => set({ target_year: e.target.value })} dir="ltr" /></Field>
        <Field label="اولویت"><select value={edit.priority} onChange={e => set({ priority: e.target.value })}><option value="1">بالا</option><option value="2">متوسط</option><option value="3">کم</option></select></Field>
        <Field label="وضعیت"><select value={edit.status} onChange={e => set({ status: e.target.value })}>{Object.entries(STATUS_FA).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="چرا می‌خواهم بروم" wide><textarea rows={2} value={edit.reason || ''} onChange={e => set({ reason: e.target.value })} dir="auto" /></Field>
        <Field label="یادداشت خصوصی" wide><textarea rows={2} value={edit.notes || ''} onChange={e => set({ notes: e.target.value })} dir="auto" /></Field>
        <Field label="دسترسی"><select value={edit.visibility} onChange={e => set({ visibility: e.target.value })}><option value="private">خصوصی</option><option value="public">عمومی</option></select></Field>
      </div>
      <footer><button className="lf-btn">ذخیره</button><button type="button" className="lf-btn ghost" onClick={() => setEdit(null)}>انصراف</button></footer>
    </form></div> : null}
  </>;
}

function SettingsTab({ reload }) {
  const [s, setS] = useState(null), [msg, setMsg] = useState(''), [links, setLinks] = useState([]);
  const [pubMsg, setPubMsg] = useState('');
  // the public switch saves on its own, so it cannot be left on-screen but unsaved
  const togglePublic = async v => {
    setS(x => ({ ...x, public_enabled: v })); setPubMsg('در حال ذخیره…');
    try { await api('/api/admin/atlas/settings', { method: 'PATCH', body: JSON.stringify({ public_enabled: v }) }); setPubMsg(v ? 'ذخیره شد ✓ سایت عمومی روشن است.' : 'ذخیره شد ✓ سایت عمومی خاموش است.'); reload(); }
    catch (e) { setS(x => ({ ...x, public_enabled: !v })); setPubMsg('ذخیره نشد: ' + e.message); }
  };
  const load = () => { api('/api/admin/atlas/settings').then(r => setS(r.settings)); api('/api/admin/atlas/share-links').then(r => setLinks(r.items)); };
  useEffect(load, []);
  if (!s) return <p className="lf-empty">در حال دریافت…</p>;
  const set = o => setS(x => ({ ...x, ...o }));
  const save = async () => { try { await api('/api/admin/atlas/settings', { method: 'PUT', body: JSON.stringify({ home_country: s.home_country || null, home_city: s.home_city || '', home_lat: toNum(s.home_lat), home_lng: toNum(s.home_lng), timezone: s.timezone || 'Asia/Tehran', map_style_url: s.map_style_url || '', map_attribution: s.map_attribution || '', public_enabled: !!s.public_enabled }) }); setMsg('ذخیره شد ✓'); reload(); } catch (e) { setMsg(e.message); } };
  const importFile = async f => {
    if (!f) return;
    try { const data = JSON.parse(await f.text()); if (!confirm(`${fa((data.trips || []).length)} سفر و ${fa((data.memories || []).length)} خاطره وارد شود؟ موارد تکراری رد می‌شوند.`)) return; const r = await api('/api/admin/atlas/import', { method: 'POST', body: JSON.stringify(data) }); alert(`وارد شد: ${fa(r.trips)} سفر، ${fa(r.memories)} خاطره، ${fa(r.wishlist)} آرزو · ${fa(r.skipped)} رد شد`); reload(); } catch (e) { alert(e.message || 'فایل معتبر نیست.'); }
  };
  return <div className="at-settings">
    <section className="lf-card"><h2>اطلس عمومی</h2>
      <Toggle on={s.public_enabled} onChange={togglePublic} label="نمایش سفرهای «عمومی» برای همه" hint="خاموش = هیچ‌چیز بیرون دیده نمی‌شود، حتی سفرهای عمومی؛ با یک لمس ذخیره می‌شود" />
      {pubMsg ? <p className={`at-msg ${/✓/.test(pubMsg) ? 'ok' : 'bad'}`} role="status">{pubMsg}</p> : null}
    </section>
    <section className="lf-card at-grid"><h2 className="wide">خانه</h2>
      <PlaceSearch label="شهر خانه" value={s.home_city} place={{ country_code: s.home_country, lat: s.home_lat }} placeholder="مثلاً: تهران" onText={x => set({ home_city: x, home_lat: null, home_lng: null })} onPick={p => set({ home_city: p.name, home_country: p.country_code, home_lat: p.lat, home_lng: p.lng, ...(p.timezone ? { timezone: p.timezone } : {}) })} />
      <More label="کشور، مختصات و منطقهٔ زمانی دستی">
        <Field label="کشور خانه"><CountrySelect value={s.home_country} onChange={c => set({ home_country: c })} /></Field>
        <Field label="مختصات خانه" hint=" — برای «دورترین مقصد»"><Coords lat={s.home_lat} lng={s.home_lng} onChange={c => set({ home_lat: c.lat, home_lng: c.lng })} /></Field>
        <Field label="منطقهٔ زمانی"><input list="at-tz2" value={s.timezone || ''} onChange={e => set({ timezone: e.target.value })} dir="ltr" /><datalist id="at-tz2">{TZS.map(z => <option key={z} value={z} />)}</datalist></Field>
      </More>
      <p className="at-hint wide">«شب‌های خارج از کشور» و «اولین سفر خارجی» با کشور خانه حساب می‌شوند.</p>
    </section>
    <section className="lf-card at-grid"><h2 className="wide">نقشه</h2>
      <Field label="آدرس استایل نقشه (MapLibre)" hint=" — اختیاری" wide><input value={s.map_style_url || ''} onChange={e => set({ map_style_url: e.target.value })} dir="ltr" placeholder="https://…/style.json" /></Field>
      <Field label="منبع نقشه (attribution)" wide><input value={s.map_attribution || ''} onChange={e => set({ map_attribution: e.target.value })} dir="ltr" /></Field>
    </section>
    <div className="at-row"><button className="lf-btn" onClick={save}>ذخیرهٔ تنظیمات</button>{msg ? <span className={`at-msg ${/✓/.test(msg) ? 'ok' : 'bad'}`}>{msg}</span> : null}</div>
    <section className="lf-card"><h2>لینک‌های اشتراک</h2>
      {links.length ? <ul className="at-list">{links.map(l => <li key={l.id}><span>{l.target_type === 'trip' ? 'سفر' : 'خاطره'} · {jLabel(l.created_at.slice(0, 10))}{l.label ? ' · ' + l.label : ''}</span>{l.revoked_at ? <Chip tone="muted">لغوشده</Chip> : <button className="lf-link del" onClick={() => confirm('این لینک لغو شود؟ هرکس آن را دارد دیگر نمی‌تواند باز کند.') && api('/api/admin/atlas/share-links/' + l.id, { method: 'DELETE' }).then(load)}>لغو</button>}</li>)}</ul> : <p className="lf-empty">لینکی ساخته نشده.</p>}
    </section>
    <section className="lf-card"><h2>پشتیبان</h2>
      <div className="at-row"><a className="lf-btn ghost" href="/api/admin/atlas/export">دانلود خروجی JSON</a><label className="lf-btn ghost">ورود از فایل<input type="file" accept="application/json,.json" hidden onChange={e => { importFile(e.target.files[0]); e.target.value = ''; }} /></label></div>
      <p className="at-hint">خروجی فقط داده‌هاست؛ فایل‌های عکس در R2 می‌مانند.</p>
    </section>
  </div>;
}

function TrashTab({ reload }) {
  const [d, setD] = useState(null);
  const load = () => api('/api/admin/atlas/trash').then(setD);
  useEffect(() => { load(); }, []);
  if (!d) return <p className="lf-empty">در حال دریافت…</p>;
  const restore = (type, id) => api(`/api/admin/atlas/${type}/${id}/restore`, { method: 'POST' }).then(() => { load(); reload(); }).catch(e => alert(e.message));
  const total = d.trips.length + d.memories.length + d.media.length + d.wishlist.length;
  const row = (type, id, label) => <li key={id}><span dir="auto">{label}</span><button className="lf-link" onClick={() => restore(type, id)}>بازگردانی</button></li>;
  return <>
    {!total ? <p className="lf-empty">سطل بازیافت خالی است.</p> : <>
      <ul className="at-list">
        {d.trips.map(t => row('trips', t.id, 'سفر: ' + t.title))}
        {d.memories.map(m => row('memories', m.id, 'خاطره: ' + (m.title || 'بدون عنوان')))}
        {d.media.map(m => row('media', m.id, (m.kind === 'image' ? 'عکس' : m.kind === 'video' ? 'ویدیو' : 'صدا') + (m.caption ? ': ' + m.caption : '')))}
        {d.wishlist.map(w => row('wishlist', w.id, 'آرزو: ' + [w.city, w.country?.name_fa].filter(Boolean).join('، ')))}
      </ul>
      <button className="lf-btn danger" onClick={() => confirm('همهٔ موارد سطل بازیافت برای همیشه پاک شوند؟ فایل‌ها هم حذف می‌شوند و برگشت ندارد.') && api('/api/admin/atlas/trash', { method: 'DELETE' }).then(() => { load(); reload(); })}>خالی کردن سطل (برگشت‌ناپذیر)</button>
    </>}
  </>;
}

const TABS = [['overview', 'نمای کلی'], ['trips', 'سفرها'], ['memories', 'خاطره‌ها'], ['wishlist', 'آرزوها'], ['places', 'جاذبه‌ها'], ['postcards', 'کارت‌پستال'], ['settings', 'تنظیمات'], ['trash', 'سطل بازیافت']];
export function AtlasAdminPage({ Nav }) {
  const params = new URLSearchParams(location.search);
  const [tab, setTabState] = useState(TABS.some(t => t[0] === params.get('tab')) ? params.get('tab') : 'overview');
  const [overview, setOverview] = useState(null), [err, setErr] = useState('');
  const [tripOpen, setTripOpen] = useState(params.get('trip') || null), [newMem, setNewMem] = useState(false), [newWish, setNewWish] = useState(false);
  const loadOverview = () => api('/api/admin/atlas/overview').then(setOverview).catch(e => setErr(e.message));
  useEffect(() => { loadOverview(); }, []);
  const [outbox, setOutbox] = useState(pending().length), [sending, setSending] = useState(''), [online, setOnline] = useState(navigator.onLine);
  const send = async () => {
    if (!pending().length) return;
    setSending('در حال ارسال…');
    const r = await flush();
    setSending(r.error ? r.error : r.sent ? `${fa(r.sent)} خاطره ارسال شد ✓` : navigator.onLine ? 'ارسال نشد؛ دوباره امتحان کن.' : '');
    if (r.sent) loadOverview();
  };
  useEffect(() => {
    const sync = () => setOutbox(pending().length), up = () => { setOnline(true); setErr(''); loadOverview(); send(); }, down = () => setOnline(false);
    const off = onOutbox(sync); addEventListener('online', up); addEventListener('offline', down);
    if (navigator.onLine) send();
    return () => { off(); removeEventListener('online', up); removeEventListener('offline', down); };
  }, []);
  const setTab = t => { setTabState(t); const u = new URL(location.href); u.searchParams.set('tab', t); u.searchParams.delete('trip'); history.replaceState(null, '', u); };
  const go = (t, what) => { setTab(t); if (t === 'trips') setTripOpen(what); if (t === 'memories' && what === 'new') setNewMem(true); if (t === 'wishlist' && what === 'new') setNewWish(true); };
  return <Page Nav={Nav} className="atlas-admin" kicker="بایگانی شخصی سفرها" title="مدیریت اطلس سفرهای من" sub="هر سنجاق یک داستان است؛ هر سفر یک فصل." actions={<a className="lf-btn ghost at-view-site" href="/atlas" target="_blank" rel="noopener">دیدن سایت ↗</a>}>
    {err && online ? <div className="at-alert">{err}</div> : null}
    {!online ? <div className="at-alert soft at-offline">آفلاین هستی؛ خاطرهٔ تازه در همین دستگاه نگه داشته می‌شود و بعداً ارسال می‌شود.</div> : null}
    {outbox ? <div className="at-outbox" role="status"><span>{fa(outbox)} خاطره در این دستگاه منتظر ارسال است.</span>{sending ? <small>{sending}</small> : null}<button className="lf-btn" onClick={send} disabled={!online || sending === 'در حال ارسال…'}>ارسال الان</button></div> : sending ? <div className="at-outbox done" role="status"><span>{sending}</span></div> : null}
    <nav className="at-tabs" role="tablist" aria-label="بخش‌های مدیریت اطلس">{TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => { setTab(k); if (k === 'trips') setTripOpen(null); }}>{l}</button>)}</nav>
    <div className="at-panel" role="tabpanel">
      {tab === 'overview' ? <Overview data={overview} go={go} reload={loadOverview} /> : null}
      {tab === 'trips' ? <TripsTab openId={tripOpen} setOpenId={id => { setTripOpen(id); if (!id) loadOverview(); }} /> : null}
      {tab === 'memories' ? <MemoriesTab startNew={newMem} clearStart={() => setNewMem(false)} /> : null}
      {tab === 'wishlist' ? <WishlistTab startNew={newWish} clearStart={() => setNewWish(false)} /> : null}
      {tab === 'places' ? <Suspense fallback={<p className="lf-empty">در حال آماده‌سازی…</p>}><PlacesTab startCity={params.get('city')} /></Suspense> : null}
      {tab === 'postcards' ? <Suspense fallback={<p className="lf-empty">در حال آماده‌سازی…</p>}><PostcardTab /></Suspense> : null}
      {tab === 'settings' ? <SettingsTab reload={loadOverview} /> : null}
      {tab === 'trash' ? <TrashTab reload={loadOverview} /> : null}
    </div>
  </Page>;
}
