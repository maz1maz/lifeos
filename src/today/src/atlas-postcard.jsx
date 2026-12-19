// Atlas postcards (Phase 4): a trip becomes a printable/shareable PNG, drawn entirely in the browser on a canvas.
// Never published anywhere: the PNG is downloaded or shared by the owner, and drafts stay in this browser only.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './life-core';
import { jLabel, isoToJ } from './jdate';
import { ATLAS_COUNTRIES } from '../../../cloudflare/lib/atlas-countries.js';

const W = 1500, H = 1000, FONT = '"Vazirmatn", system-ui, sans-serif';
const DRAFTS = 'lifeos-atlas-postcards';
const NUM_TO_A2 = new Map(ATLAS_COUNTRIES.filter(r => r[8]).map(r => [r[8], r[0]]));
const COUNTRY_FA = new Map(ATLAS_COUNTRIES.map(r => [r[0], r[3]]));
export const TEMPLATES = [
  { id: 'classic', name: 'کلاسیک', bg: ['#f7f0e1', '#efe3c8'], ink: '#24345c', soft: '#6b5a3e', accent: '#c0392b', land: '#24345c', paper: true },
  { id: 'night', name: 'شب پرستاره', bg: ['#0b1f44', '#2b1055'], ink: '#ffffff', soft: '#c9d3ff', accent: '#ffd43b', land: '#ffd43b', stars: true },
  { id: 'vivid', name: 'رنگارنگ', bg: ['#ff6b6b', '#cc5de8', '#4dabf7'], ink: '#ffffff', soft: '#fff3f8', accent: '#ffe066', land: '#ffffff' },
  { id: 'sunset', name: 'غروب', bg: ['#ff922b', '#f06595'], ink: '#ffffff', soft: '#fff4e6', accent: '#2b1055', land: '#2b1055' },
];

let geoPromise = null;
const countries = () => (geoPromise ||= Promise.all([import('world-atlas/countries-50m.json'), import('topojson-client')]).then(([w, t]) => {
  const world = w.default || w;
  return t.feature(world, world.objects.countries).features.map(f => ({ code: NUM_TO_A2.get(f.id) || '', geometry: f.geometry }));
}));

// polygons worth drawing: the big ones, and never a shape that wraps the antimeridian
function shapesOf(geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  const area = p => { let a = 0; const r = p[0]; for (let k = 0; k < r.length - 1; k++) a += r[k][0] * r[k + 1][1] - r[k + 1][0] * r[k][1]; return Math.abs(a) / 2; };
  const max = Math.max(...polys.map(area));
  let keep = polys.filter(p => area(p) >= max * 0.015);
  const lngs = keep.flatMap(p => p[0].map(c => c[0]));
  if (Math.max(...lngs) - Math.min(...lngs) > 180) keep = [polys.find(p => area(p) === max)];
  return keep;
}

const loadImg = src => new Promise(res => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = src; });

function wrapLines(ctx, text, width, max) {
  const out = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const next = line ? line + ' ' + w : w;
      if (ctx.measureText(next).width > width && line) { out.push(line); line = w; } else line = next;
    }
    out.push(line);
  }
  if (out.length > max) { out.length = max; out[max - 1] = out[max - 1].replace(/\s*\S*$/, '') + '…'; }
  return out;
}
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

export async function drawPostcard(canvas, d, trip, shapes) {
  const T = TEMPLATES.find(x => x.id === d.template) || TEMPLATES[0];
  const ctx = canvas.getContext('2d');
  canvas.width = W; canvas.height = H;
  try { await document.fonts.load('800 60px Vazirmatn'); await document.fonts.load('400 30px Vazirmatn'); } catch (e) {}
  // background
  const g = ctx.createLinearGradient(0, 0, W, H); T.bg.forEach((c, k) => g.addColorStop(k / Math.max(1, T.bg.length - 1), c));
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  if (T.stars) { ctx.fillStyle = 'rgba(255,255,255,.75)'; for (let k = 0; k < 140; k++) { const x = (k * 197.3) % W, y = (k * 311.7) % H, r = (k % 5 === 0) ? 1.8 : 0.9; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); } }
  if (T.paper) { ctx.fillStyle = 'rgba(120,90,40,.05)'; for (let k = 0; k < 900; k++) ctx.fillRect((k * 53.7) % W, (k * 97.1) % H, 2, 2); }
  // airmail border
  if (T.id === 'classic') {
    const s = 22; ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.rect(s, s, W - 2 * s, H - 2 * s); ctx.clip('evenodd');
    for (let x = -H; x < W + H; x += 60) { ctx.fillStyle = (x / 60) % 2 ? '#c0392b' : '#24345c'; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + 30, 0); ctx.lineTo(x + 30 - H, H); ctx.lineTo(x - H, H); ctx.fill(); }
    ctx.restore();
  } else { ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 3; roundRect(ctx, 26, 26, W - 52, H - 52, 26); ctx.stroke(); }

  // art panel (left): country silhouette with the trip's cities
  const P = { x: 70, y: 70, w: 640, h: H - 140 };
  ctx.save(); roundRect(ctx, P.x, P.y, P.w, P.h, 28); ctx.fillStyle = T.paper ? 'rgba(36,52,92,.06)' : 'rgba(255,255,255,.12)'; ctx.fill(); ctx.clip();
  const code = trip.country?.code || trip.destinations?.[0]?.country_code;
  const geom = shapes && code && shapes.find(c => c.code === code);
  if (geom) {
    const polys = shapesOf(geom.geometry), pts = polys.flatMap(p => p[0]);
    const lats = pts.map(c => c[1]), mid = (Math.min(...lats) + Math.max(...lats)) / 2, k = Math.cos(mid * Math.PI / 180);
    const xs = pts.map(c => c[0] * k), minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...lats), maxY = Math.max(...lats);
    const pad = 70, sc = Math.min((P.w - 2 * pad) / (maxX - minX || 1), (P.h - 2 * pad - 60) / (maxY - minY || 1));
    const ox = P.x + (P.w - (maxX - minX) * sc) / 2, oy = P.y + 30 + (P.h - 60 - (maxY - minY) * sc) / 2;
    const proj = (lng, lat) => [ox + (lng * k - minX) * sc, oy + (maxY - lat) * sc];
    ctx.beginPath();
    for (const p of polys) for (const ring of p) ring.forEach((c, n) => { const [x, y] = proj(c[0], c[1]); n ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.fillStyle = T.land; ctx.globalAlpha = T.paper ? 0.88 : 0.9; ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 24; ctx.fill('evenodd'); ctx.globalAlpha = 1; ctx.shadowBlur = 0;
    ctx.font = `700 26px ${FONT}`; ctx.direction = 'rtl'; ctx.textAlign = 'center';
    const placed = [];
    for (const dst of (trip.destinations || []).filter(x => x.lat != null && x.country_code === code)) {
      const [x, y] = proj(dst.lng, dst.lat);
      const crowded = placed.some(([px, py]) => Math.abs(px - x) < 120 && Math.abs(py - y) < 40); placed.push([x, y]);
      ctx.beginPath(); ctx.arc(x, y, 13, 0, 7); ctx.fillStyle = T.accent; ctx.fill(); ctx.lineWidth = 5; ctx.strokeStyle = T.paper ? '#fff' : 'rgba(255,255,255,.95)'; ctx.stroke();
      ctx.fillStyle = T.paper ? T.ink : '#fff'; ctx.strokeStyle = T.paper ? 'rgba(247,240,225,.9)' : 'rgba(0,0,0,.35)'; ctx.lineWidth = 6; if (!crowded) { ctx.strokeText(dst.city || '', x, y - 24); ctx.fillText(dst.city || '', x, y - 24); }
    }
  }
  ctx.restore();
  ctx.font = `800 40px ${FONT}`; ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillStyle = T.paper ? T.ink : '#fff';
  ctx.fillText(COUNTRY_FA.get(code) || '', P.x + P.w / 2, P.y + P.h - 34);

  // stamp (top-left of the art) + postmark
  const S = { x: P.x + 26, y: P.y + 26, w: 150, h: 182 };
  ctx.save(); ctx.translate(S.x + S.w / 2, S.y + S.h / 2); ctx.rotate(-0.06); ctx.translate(-S.w / 2, -S.h / 2);
  ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 10; ctx.fillStyle = '#fffdf7'; ctx.fillRect(0, 0, S.w, S.h); ctx.shadowBlur = 0;
  ctx.fillStyle = T.paper ? '#efe3c8' : T.bg[0]; for (let x = 0; x <= S.w; x += 15) { ctx.beginPath(); ctx.arc(x, 0, 5, 0, 7); ctx.arc(x, S.h, 5, 0, 7); ctx.fill(); } for (let y = 0; y <= S.h; y += 15) { ctx.beginPath(); ctx.arc(0, y, 5, 0, 7); ctx.arc(S.w, y, 5, 0, 7); ctx.fill(); }
  const fl = code && await loadImg(`/atlas-app/flags/${code}.svg`);
  if (fl) ctx.drawImage(fl, 18, 22, S.w - 36, (S.w - 36) * 2 / 3); else { ctx.fillStyle = T.accent; ctx.fillRect(18, 22, S.w - 36, 76); }
  ctx.fillStyle = '#24345c'; ctx.font = `800 22px ${FONT}`; ctx.textAlign = 'center'; ctx.fillText(COUNTRY_FA.get(code) || 'سفر', S.w / 2, 140);
  ctx.font = `700 18px ${FONT}`; ctx.fillStyle = '#c0392b'; ctx.fillText(trip.start_date ? String(isoToJ(trip.start_date).jy).replace(/[0-9]/g, x => '۰۱۲۳۴۵۶۷۸۹'[x]) : '', S.w / 2, 166);
  ctx.restore();
  const pmx = S.x + S.w + 82, pmy = S.y + 128;
  ctx.save(); ctx.globalAlpha = 0.75; ctx.strokeStyle = T.paper ? '#6b2f2a' : '#ffffff'; ctx.fillStyle = ctx.strokeStyle; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.arc(pmx, pmy, 62, 0, 7); ctx.stroke(); ctx.beginPath(); ctx.arc(pmx, pmy, 50, 0, 7); ctx.lineWidth = 2; ctx.stroke();
  ctx.font = `700 19px ${FONT}`; ctx.textAlign = 'center'; ctx.direction = 'rtl'; ctx.fillText((trip.destinations?.[0]?.city || trip.city || '').slice(0, 12), pmx, pmy - 4);
  ctx.font = `600 15px ${FONT}`; ctx.fillText(trip.start_date ? jLabel(trip.start_date) : '', pmx, pmy + 20);
  ctx.lineWidth = 3; for (let k = 0; k < 4; k++) { ctx.beginPath(); for (let x = 0; x <= 170; x += 6) { const y = pmy - 24 + k * 16 + Math.sin(x / 14) * 5; x ? ctx.lineTo(pmx + 70 + x, y) : ctx.moveTo(pmx + 70, y); } ctx.stroke(); }
  ctx.restore();

  // text panel (right, RTL)
  const R = { x: 780, w: 650, right: 1430 };
  ctx.strokeStyle = T.paper ? 'rgba(36,52,92,.3)' : 'rgba(255,255,255,.4)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(R.x - 34, 110); ctx.lineTo(R.x - 34, H - 110); ctx.stroke();
  ctx.direction = 'rtl'; ctx.textAlign = 'right';
  ctx.fillStyle = T.accent; ctx.font = `700 26px ${FONT}`; ctx.fillText('کارت‌پستال از سفر', R.right, 120);
  ctx.fillStyle = T.ink; ctx.font = `900 64px ${FONT}`;
  let y = 205; for (const l of wrapLines(ctx, d.title || 'سلام از ' + (trip.destinations?.[0]?.city || ''), R.w, 2)) { ctx.fillText(l, R.right, y); y += 78; }
  ctx.fillStyle = T.soft; ctx.font = `600 26px ${FONT}`;
  const when = trip.start_date ? (trip.end_date && trip.end_date !== trip.start_date ? jLabel(trip.start_date) + ' تا ' + jLabel(trip.end_date) : jLabel(trip.start_date)) : '';
  if (when) { ctx.fillText(when, R.right, y); y += 50; }
  if (d.route) {
    const legs = (trip.segments || []).filter(s => s.kind === 'flight');
    const codes = legs.length ? [legs[0].from_code || legs[0].from_name, ...legs.map(s => s.to_code || s.to_name)].filter(Boolean) : [];
    if (codes.length > 1) { ctx.save(); ctx.direction = 'ltr'; ctx.textAlign = 'right'; ctx.font = `800 30px ui-monospace, SFMono-Regular, Menlo, monospace`; ctx.fillStyle = T.ink; ctx.fillText(codes.join('  ✈  '), R.right, y + 6); ctx.restore(); y += 58; }
  }
  y += 18;
  ctx.fillStyle = T.ink; ctx.font = `400 32px ${FONT}`;
  for (const l of wrapLines(ctx, d.message, R.w, Math.max(2, Math.floor((H - 190 - y) / 50)))) {
    if (T.paper) { ctx.strokeStyle = 'rgba(36,52,92,.18)'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(R.x, y + 14); ctx.lineTo(R.right, y + 14); ctx.stroke(); }
    ctx.fillText(l, R.right, y); y += 50;
  }
  if (d.signature) { ctx.font = `800 34px ${FONT}`; ctx.fillStyle = T.accent; ctx.textAlign = 'left'; ctx.fillText('— ' + d.signature, R.x, H - 110); }
  return canvas;
}

const readDrafts = () => { try { return JSON.parse(localStorage.getItem(DRAFTS) || '[]'); } catch (e) { return []; } };
const blank = tripId => ({ id: 'pc-' + Date.now().toString(36), tripId: tripId || '', template: 'classic', title: '', message: '', signature: '', route: true });

export default function PostcardTab() {
  const [trips, setTrips] = useState(null), [d, setD] = useState(blank()), [trip, setTrip] = useState(null), [mems, setMems] = useState([]);
  const [shapes, setShapes] = useState(null), [drafts, setDrafts] = useState(readDrafts), [msg, setMsg] = useState('');
  const canvas = useRef(null), timer = useRef(0);
  const set = o => setD(x => ({ ...x, ...o }));
  useEffect(() => { api('/api/atlas/trips?limit=100').then(r => { setTrips(r.items || []); if ((r.items || [])[0]) setD(x => (x.tripId ? x : { ...x, tripId: r.items[0].id })); }).catch(e => setMsg(e.message)); countries().then(setShapes).catch(() => setShapes([])); }, []);
  useEffect(() => {
    if (!d.tripId) return;
    setTrip(null); setMems([]);
    api('/api/atlas/trips/' + d.tripId).then(r => setTrip({ ...r.trip, destinations: (r.trip.destinations || []).map(x => ({ ...x, country_code: x.country?.code || x.country_code })) })).catch(e => setMsg(e.message));
    api('/api/atlas/memories?limit=100&q=&trip=' + d.tripId).then(r => setMems(r.items || [])).catch(() => {});
  }, [d.tripId]);
  useEffect(() => { clearTimeout(timer.current); if (!trip || !canvas.current) return; timer.current = setTimeout(() => drawPostcard(canvas.current, d, trip, shapes), 120); return () => clearTimeout(timer.current); }, [d, trip, shapes]);
  const fileName = () => `postcard-${trip?.start_date || 'trip'}-${d.template}.png`; // ASCII: some browsers drop non-Latin download names
  const blob = () => new Promise(r => canvas.current.toBlob(r, 'image/png'));
  const download = async () => { const b = await blob(); const u = URL.createObjectURL(b); const a = document.createElement('a'); a.href = u; a.download = fileName(); a.hidden = true; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 2000); };
  const share = async () => { const f = new File([await blob()], fileName(), { type: 'image/png' }); if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f], title: d.title || trip?.title }); } catch (e) {} } else { setMsg('این مرورگر اشتراک فایل ندارد؛ دانلودش کن.'); } };
  const saveDraft = () => { const list = [{ ...d, tripTitle: trip?.title || '', saved_at: new Date().toISOString() }, ...drafts.filter(x => x.id !== d.id)].slice(0, 20); localStorage.setItem(DRAFTS, JSON.stringify(list)); setDrafts(list); setMsg('در همین مرورگر ذخیره شد ✓'); };
  const removeDraft = id => { const list = drafts.filter(x => x.id !== id); localStorage.setItem(DRAFTS, JSON.stringify(list)); setDrafts(list); };
  const canShare = useMemo(() => typeof navigator !== 'undefined' && !!navigator.canShare, []);
  if (trips === null) return <p className="lf-empty">{msg || 'در حال دریافت…'}</p>;
  if (!trips.length) return <p className="lf-empty">اول یک سفر ثبت کن تا از آن کارت‌پستال بسازی.</p>;
  return <div className="at-pc">
    <form className="lf-card at-pc-form" onSubmit={e => e.preventDefault()}>
      <label className="at-field"><span>سفر</span><select value={d.tripId} onChange={e => set({ tripId: e.target.value })}>{trips.map(x => <option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <div className="at-field"><span>قالب</span><div className="at-pc-tpl" role="radiogroup" aria-label="قالب کارت">{TEMPLATES.map(x => <button type="button" role="radio" aria-checked={d.template === x.id} key={x.id} className={d.template === x.id ? 'on' : ''} onClick={() => set({ template: x.id })}><i style={{ background: `linear-gradient(135deg, ${x.bg.join(', ')})` }} aria-hidden="true" />{x.name}</button>)}</div></div>
      <label className="at-field"><span>عنوان روی کارت</span><input value={d.title} onChange={e => set({ title: e.target.value })} placeholder={'سلام از ' + (trip?.destinations?.[0]?.city || '…')} dir="auto" maxLength={60} /></label>
      {mems.length ? <label className="at-field"><span>متن از یک خاطره</span><select value="" onChange={e => { const m = mems.find(x => x.id === e.target.value); if (m) set({ message: [m.title, (m.body || '').replace(/[#*_>`]/g, '')].filter(Boolean).join('\n').slice(0, 400) }); }}><option value="">— انتخاب خاطره —</option>{mems.map(m => <option key={m.id} value={m.id}>{m.title}</option>)}</select></label> : null}
      <label className="at-field"><span>پیام</span><textarea rows={5} value={d.message} onChange={e => set({ message: e.target.value })} dir="auto" maxLength={500} placeholder="چند خط از این سفر…" /></label>
      <label className="at-field"><span>امضا</span><input value={d.signature} onChange={e => set({ signature: e.target.value })} dir="auto" maxLength={40} /></label>
      <label className="at-toggle"><input type="checkbox" checked={d.route} onChange={e => set({ route: e.target.checked })} /><span className="at-switch" aria-hidden="true" /><b>نمایش مسیر پرواز</b><small>کد فرودگاه‌ها، اگر ثبت شده باشند</small></label>
      <div className="at-row">
        <button type="button" className="lf-btn" disabled={!trip} onClick={download}>دانلود PNG</button>
        {canShare ? <button type="button" className="lf-btn ghost" disabled={!trip} onClick={share}>اشتراک…</button> : null}
        <button type="button" className="lf-btn ghost" onClick={saveDraft}>ذخیرهٔ پیش‌نویس</button>
        <button type="button" className="lf-btn ghost" onClick={() => setD(blank(d.tripId))}>کارت تازه</button>
      </div>
      {msg ? <p className={`at-msg ${/✓/.test(msg) ? 'ok' : 'bad'}`} role="status">{msg}</p> : null}
      <p className="at-hint">کارت‌پستال هیچ‌جا منتشر نمی‌شود: فقط فایلش را دانلود یا خودت به اشتراک می‌گذاری، و پیش‌نویس‌ها فقط در همین مرورگر می‌مانند.</p>
    </form>
    <div className="at-pc-side">
      <div className="at-pc-preview">{trip ? <canvas ref={canvas} width={W} height={H} aria-label="پیش‌نمایش کارت‌پستال" role="img" /> : <p className="lf-empty">در حال آماده‌سازی…</p>}</div>
      {drafts.length ? <section className="lf-card at-pc-drafts"><h3>پیش‌نویس‌های این مرورگر</h3><ul>{drafts.map(x => <li key={x.id}><button type="button" className="lf-link" onClick={() => setD({ ...blank(), ...x })}>{x.title || x.tripTitle || 'بدون عنوان'}</button><small>{x.tripTitle}{x.saved_at ? '، ' + jLabel(x.saved_at.slice(0, 10)) : ''}</small><button type="button" className="lf-link del" onClick={() => removeDraft(x.id)}>حذف</button></li>)}</ul></section> : null}
    </div>
  </div>;
}
