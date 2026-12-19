// My Atlas admin — «جاذبه‌ها»: the famous places of each travelled city (OpenStreetMap, ranked by Wikidata),
// with «دیدم» (seen) and ❤️ marks, a filter over the kept list and a search to add any named place nearby.
// Seen places appear on the globe; visitors only see places marked seen on trips they can see (server-enforced).
import { useEffect, useMemo, useState } from 'react';
import { api, fa } from './life-core';

export const PLACE_KIND_FA = { museum: 'موزه', gallery: 'گالری', attraction: 'جاذبه', viewpoint: 'چشم‌انداز', zoo: 'باغ‌وحش', theme_park: 'شهربازی', aquarium: 'آکواریوم', castle: 'قلعه', palace: 'کاخ', fort: 'دژ', monument: 'بنای یادبود', memorial: 'یادمان', ruins: 'ویرانهٔ تاریخی', archaeological: 'محوطهٔ باستانی', religious: 'مکان مذهبی', park: 'پارک و باغ', beach: 'ساحل', waterfall: 'آبشار', volcano: 'آتشفشان', peak: 'قله', tower: 'برج', market: 'بازار', other: 'دیگر' };
const nameOf = p => p.name_fa || p.name_en || p.name;
const norm = s => String(s || '').toLowerCase().replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/\u200c/g, ' ').trim();

export default function PlacesTab({ startCity }) {
  const [cities, setCities] = useState(null), [key, setKey] = useState(startCity || ''), [err, setErr] = useState('');
  const [data, setData] = useState(null), [busy, setBusy] = useState(false), [filter, setFilter] = useState('all'), [q, setQ] = useState('');
  const [found, setFound] = useState(null), [searching, setSearching] = useState(false), [msg, setMsg] = useState('');

  useEffect(() => {
    api('/api/atlas/globe').then(g => {
      const list = (g.cities || []).filter(c => c.lat != null && c.key).sort((a, b) => (a.planned - b.planned) || String(b.last_date || '').localeCompare(String(a.last_date || '')));
      setCities(list);
      setKey(k => (k && list.some(c => c.key === k) ? k : list[0]?.key || ''));
    }).catch(e => { setErr(e.message); setCities([]); });
  }, []);
  const city = useMemo(() => (cities || []).find(c => c.key === key), [cities, key]);
  const qs = c => `cc=${encodeURIComponent(c.country?.code || '')}&city=${encodeURIComponent(c.city)}&lat=${c.lat}&lng=${c.lng}`;

  const load = async (refresh = false) => {
    if (!city) return;
    setBusy(true); setErr(''); setFound(null); setMsg('');
    try { setData(await api(`/api/admin/atlas/places?${qs(city)}${refresh ? '&refresh=1' : ''}`)); }
    catch (e) { setErr(e.message); setData(null); }
    setBusy(false);
  };
  useEffect(() => { setData(null); setQ(''); if (city) load(); }, [key, !!city]);

  const patch = async (p, body) => {
    const before = data;
    setData(d => ({ ...d, items: d.items.map(x => (x.id === p.id ? { ...x, ...('seen' in body ? { seen: body.seen } : {}), ...('liked' in body ? { liked: body.liked } : {}) } : x)).filter(x => !(x.id === p.id && body.hidden)) }));
    try { await api('/api/admin/atlas/places/' + p.id, { method: 'PATCH', body: JSON.stringify(body) }); }
    catch (e) { setData(before); setMsg(e.message); }
  };
  const search = async e => {
    e && e.preventDefault();
    if (!q.trim() || !city) return;
    setSearching(true); setMsg('');
    try { setFound((await api(`/api/admin/atlas/places/search?${qs(city)}&q=${encodeURIComponent(q.trim())}`)).items); }
    catch (x) { setMsg(x.message); setFound([]); }
    setSearching(false);
  };
  const add = async (f, seen) => {
    try {
      const r = await api('/api/admin/atlas/places', { method: 'POST', body: JSON.stringify({ cc: city.country?.code, city: city.city, ref: f.ref, name: f.name, kind: f.kind, place_lat: f.lat, place_lng: f.lng, seen }) });
      setData(d => ({ ...d, items: [...d.items.filter(x => x.id !== r.item.id), r.item] }));
      setFound(list => list.map(x => (x.ref === f.ref ? { ...x, kept: true } : x)));
      setMsg(`«${f.name}» اضافه شد${seen ? ' و دیده‌شده خورد ✓' : ''}.`);
    } catch (e) { setMsg(e.message); }
  };

  if (cities === null) return <p className="lf-empty">در حال دریافت…</p>;
  if (!cities.length) return <div className="at-first"><h3>هنوز شهری نداری</h3><p>اول یک سفر با مقصد ثبت کن؛ بعد جاهای معروف هر شهر این‌جا می‌آید.</p></div>;
  const items = data?.items || [];
  const nq = norm(q);
  const shown = items.filter(p => (filter === 'all' || (filter === 'seen' ? p.seen : filter === 'liked' ? p.liked : !p.seen)) && (!nq || norm(nameOf(p) + ' ' + p.name + ' ' + (PLACE_KIND_FA[p.kind] || '')).includes(nq)));
  const seenN = items.filter(p => p.seen).length;

  return <div className="at-places">
    <div className="at-place-cities" role="tablist" aria-label="شهرها">
      {cities.map(c => <button key={c.key} role="tab" aria-selected={c.key === key} className={c.key === key ? 'on' : ''} onClick={() => setKey(c.key)}>
        {c.country?.code ? <img src={`/atlas-app/flags/${c.country.code}.svg`} alt="" width="18" height="12" /> : null}<span dir="auto">{c.city}</span>{c.planned ? <small>برنامه</small> : null}
      </button>)}
    </div>
    {city ? <div className="at-place-head">
      <div><h3 dir="auto">جاهای دیدنی {city.city}</h3><small>{items.length ? `${fa(seenN)} از ${fa(items.length)} دیده‌شده` : busy ? 'در حال پیدا کردن جاهای معروف…' : ''}</small></div>
      <a className="lf-btn ghost" href={`/atlas/globe?focus=${city.lat},${city.lng},12`} target="_blank" rel="noopener">دیدن روی کره ↗</a>
      {items.length ? <div className="at-place-bar" aria-hidden="true"><i style={{ width: `${Math.round((seenN / items.length) * 100)}%` }} /></div> : null}
    </div> : null}
    {err ? <p className="lf-err">{err}</p> : null}
    {data?.error ? <div className="at-alert soft">{data.error} <button className="lf-link" onClick={() => load(true)} disabled={busy}>دوباره امتحان</button></div> : null}

    <form className="at-row at-bar" onSubmit={search}>
      <input className="at-search" type="search" placeholder="جست‌وجو در جاهای این شهر (مثلاً موزه، برج، ساحل)…" value={q} onChange={e => { setQ(e.target.value); setFound(null); }} aria-label="جست‌وجوی جاذبه" />
      <button className="lf-btn ghost" disabled={!q.trim() || searching}>{searching ? '…' : 'جست‌وجوی بیشتر'}</button>
    </form>
    <div className="at-chips at-place-filter" role="group" aria-label="فیلتر">
      {[['all', 'همه'], ['todo', 'ندیده'], ['seen', 'دیده‌شده'], ['liked', 'پسندیده']].map(([k, l]) => <button key={k} type="button" className={`at-chip ${filter === k ? 'on' : ''}`} aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>)}
    </div>
    {msg ? <p className="at-hint" role="status">{msg}</p> : null}

    {busy && !items.length ? <p className="lf-empty">در حال پیدا کردن ۱۰ تا ۱۵ جای معروف از OpenStreetMap…</p>
      : !shown.length && items.length ? <p className="lf-empty">در این فیلتر چیزی نیست.</p>
      : <ul className="at-sight-list">{shown.map((p, n) => <li key={p.id} className={`lf-card ${p.seen ? 'seen' : ''}`}>
        <span className="at-place-n" aria-hidden="true">{p.seen ? '✓' : fa(n + 1)}</span>
        <div className="at-main">
          <b dir="auto">{nameOf(p)}</b>
          <small dir="auto">{[PLACE_KIND_FA[p.kind] || PLACE_KIND_FA.other, nameOf(p) !== p.name ? p.name : ''].filter(Boolean).join('، ')}</small>
        </div>
        <div className="at-place-ops">
          <button type="button" className={`at-place-seen ${p.seen ? 'on' : ''}`} aria-pressed={p.seen} onClick={() => patch(p, { seen: !p.seen })}>{p.seen ? 'دیدم ✓' : 'دیدم'}</button>
          <button type="button" className={`at-place-like ${p.liked ? 'on' : ''}`} aria-pressed={p.liked} aria-label="پسندیدم" title="پسندیدم" onClick={() => patch(p, { liked: !p.liked })}>{p.liked ? '❤' : '♡'}</button>
          <a className="lf-link" href={`https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lng}#map=17/${p.lat}/${p.lng}`} target="_blank" rel="noopener noreferrer">نقشه ↗</a>
          <button type="button" className="lf-link del" onClick={() => confirm(`«${nameOf(p)}» از فهرست این شهر برداشته شود؟`) && patch(p, { hidden: true })}>برداشتن</button>
        </div>
      </li>)}</ul>}

    {found ? <section className="at-place-found">
      <h4>نتیجهٔ جست‌وجو در OpenStreetMap</h4>
      {!found.length ? <p className="lf-empty">جایی با این نام در اطراف {city?.city} پیدا نشد.</p> : <ul className="at-sight-list">{found.map(f => <li key={f.ref} className="lf-card">
        <div className="at-main"><b dir="auto">{f.name}</b><small dir="auto">{[PLACE_KIND_FA[f.kind] || PLACE_KIND_FA.other, f.area].filter(Boolean).join('، ')}</small></div>
        <div className="at-place-ops">{f.kept ? <span className="at-chip good">در فهرست</span> : <>
          <button type="button" className="lf-btn ghost" onClick={() => add(f, false)}>افزودن</button>
          <button type="button" className="lf-btn" onClick={() => add(f, true)}>افزودن و دیدم ✓</button>
        </>}</div>
      </li>)}</ul>}
    </section> : null}
    <p className="at-hint">داده‌ها از OpenStreetMap و Wikidata. فقط جاهایی که «دیدم» خورده‌اند، آن هم در سفرهای عمومی، روی سایت عمومی دیده می‌شوند.</p>
  </div>;
}
