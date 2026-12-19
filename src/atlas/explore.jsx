// Explorer: Globe / Map / Gallery / Timeline over the same URL filters (?q, year, continent, type, favorite, country, city).
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Globe2, Map as MapIcon, Images, CalendarRange, Search, X } from 'lucide-react';
import { useI18n, TYPES, ATLAS_CONTINENTS } from './i18n.js';
import { useApi, useLocation, navigate, setQuery, getJson, useMapInfo } from './api.js';
import { Loader, Segmented, BoardingPass, Polaroid, Reveal, Viewer, Empty, ErrorState, Flag, A } from './ui.jsx';

const Earth = lazy(() => import('./earth.jsx'));
const AtlasMap = lazy(() => import('./map.jsx'));
const FILTERS = ['q', 'year', 'continent', 'type', 'favorite', 'country', 'city'];

export default function Explorer({ view }) {
  const i = useI18n(), { t } = i, loc = useLocation();
  const qs = new URLSearchParams(loc.split('?')[1] || '');
  const f = Object.fromEntries(FILTERS.map(k => [k, qs.get(k) || '']));
  const fq = FILTERS.filter(k => f[k]).map(k => k + '=' + encodeURIComponent(f[k])).join('&');
  const query = fq ? '?' + fq : '';
  const go = v => navigate('/atlas/' + v + query, { keepScroll: true });
  return (
    <div className="at-explore">
      <div className="at-explore-head">
        <h1 className="at-title">{t('nav_explore')}</h1>
        <Segmented label={t('view_label')} value={view} onChange={go} options={[
          { value: 'globe', label: t('v_globe'), icon: <Globe2 size={15} aria-hidden="true" /> },
          { value: 'map', label: t('v_map'), icon: <MapIcon size={15} aria-hidden="true" /> },
          { value: 'gallery', label: t('v_gallery'), icon: <Images size={15} aria-hidden="true" /> },
          { value: 'timeline', label: t('v_timeline'), icon: <CalendarRange size={15} aria-hidden="true" /> },
        ]} />
      </div>
      <FilterBar f={f} view={view} />
      <div className="at-view" key={view}>
        {view === 'globe' && <GlobeView f={f} fq={fq} query={query} replay={qs.get('replay')} focus={qs.get('focus')} />}
        {view === 'map' && <MapView f={f} fq={fq} />}
        {view === 'gallery' && <GalleryView f={f} />}
        {view === 'timeline' && <TimelineView fq={fq} />}
      </div>
    </div>
  );
}

function FilterBar({ f, view }) {
  const i = useI18n(), { t } = i;
  const all = useApi('/api/atlas/trips?limit=100');
  const [q, setQ] = useState(f.q);
  useEffect(() => setQ(f.q), [f.q]);
  useEffect(() => { if (q === f.q) return; const h = setTimeout(() => setQuery({ q: q.trim() }), 350); return () => clearTimeout(h); }, [q]);
  const years = useMemo(() => [...new Set((all.data ? all.data.items : []).map(x => String(x.start_date || '').slice(0, 4)).filter(Boolean))].sort().reverse(), [all.data]);
  const countries = useMemo(() => { const m = new Map(); for (const x of all.data ? all.data.items : []) if (x.country) m.set(x.country.code, x.country); return [...m.values()].sort((a, b) => i.country(a).localeCompare(i.country(b), i.lang)); }, [all.data, i.lang]);
  const any = FILTERS.some(k => f[k]);
  const gallery = view === 'gallery';
  return (
    <form className="at-filters" role="search" onSubmit={e => { e.preventDefault(); setQuery({ q: q.trim() }); }}>
      {!gallery && <label className="at-search"><Search size={16} aria-hidden="true" /><span className="sr-only">{t('f_search')}</span><input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder={t('f_search')} dir="auto" /></label>}
      <label><span className="sr-only">{t('f_year')}</span><select value={f.year} onChange={e => setQuery({ year: e.target.value })}><option value="">{t('f_year')}: {t('f_all')}</option>{years.map(y => <option key={y} value={y}>{i.digits(y)}</option>)}</select></label>
      <label><span className="sr-only">{i.lang === 'en' ? 'Country' : 'کشور'}</span><select value={f.country} onChange={e => setQuery({ country: e.target.value, city: '' })}><option value="">{i.lang === 'en' ? 'Country' : 'کشور'}: {t('f_all')}</option>{countries.map(c => <option key={c.code} value={c.code}>{i.country(c)}</option>)}</select></label>
      {!gallery && <>
        <label><span className="sr-only">{t('f_continent')}</span><select value={f.continent} onChange={e => setQuery({ continent: e.target.value })}><option value="">{t('f_continent')}: {t('f_all')}</option>{Object.keys(ATLAS_CONTINENTS).filter(c => c !== 'AN').map(c => <option key={c} value={c}>{i.continent(c)}</option>)}</select></label>
        <label><span className="sr-only">{t('f_type')}</span><select value={f.type} onChange={e => setQuery({ type: e.target.value })}><option value="">{t('f_type')}: {t('f_all')}</option>{Object.keys(TYPES.en).map(k => <option key={k} value={k}>{i.type(k)}</option>)}</select></label>
        <label className="at-check"><input type="checkbox" checked={f.favorite === '1'} onChange={e => setQuery({ favorite: e.target.checked })} />{t('f_fav')}</label>
      </>}
      {f.city && <span className="at-chip on">{f.city}<button type="button" onClick={() => setQuery({ city: '' })} aria-label={t('close')}><X size={13} /></button></span>}
      {any && <button type="button" className="at-btn ghost small" onClick={() => setQuery(Object.fromEntries(FILTERS.map(k => [k, ''])))}>{t('f_clear')}</button>}
    </form>
  );
}

function TripList({ fq, compact = true }) {
  const i = useI18n(), r = useApi('/api/atlas/trips?limit=100' + (fq ? '&' + fq : ''));
  if (r.loading && !r.data) return <Loader />;
  if (r.error) return <ErrorState error={r.error} onRetry={r.reload} />;
  if (!r.data.items.length) return <p className="at-muted at-pad">{i.t('no_results')}</p>;
  return (
    <div className="at-triplist">
      <p className="at-muted small">{i.t('f_results', { n: i.num(r.data.total) })}</p>
      {r.data.items.map((tr, k) => <Reveal key={tr.id} delay={Math.min(k, 6) * 40}><BoardingPass trip={tr} compact={compact} /></Reveal>)}
    </div>
  );
}

function useFilteredSlugs(fq) {
  const r = useApi(fq ? '/api/atlas/trips?limit=100&' + fq : null);
  return useMemo(() => (fq && r.data ? new Set(r.data.items.map(x => x.slug)) : null), [fq, r.data]);
}

function GlobeView({ fq, query, replay, focus }) {
  const g = useApi('/api/atlas/globe'), slugs = useFilteredSlugs(fq);
  const ended = useCallback(() => setQuery({ replay: null }), []);
  if (g.error) return <ErrorState error={g.error} onRetry={g.reload} />;
  return (
    <div className="at-split">
      <div className="at-split-main"><Suspense fallback={<Loader />}>{g.data ? <Earth data={g.data} slugs={slugs} query={query} replay={replay} focus={focus} onReplayEnd={ended} height="min(76vh, 720px)" /> : <Loader />}</Suspense></div>
      <aside className="at-split-side"><TripList fq={fq} /></aside>
    </div>
  );
}

function MapView({ f, fq }) {
  const i = useI18n(), g = useApi('/api/atlas/globe'), slugs = useFilteredSlugs(fq), info = useMapInfo();
  const points = useMemo(() => (g.data ? g.data.cities.filter(c => !slugs || c.trips.some(x => slugs.has(x.slug))).map((c, k) => ({
    id: 'c' + k, lat: c.lat, lng: c.lng, planned: c.planned, title: c.city || i.country(c.country), img: c.cover && (c.cover.thumb || c.cover.display),
    sub: [i.country(c.country), c.planned ? i.t('planned') : i.t('visits_n', { n: i.num(c.visits) })].join(' · '), city: c,
  })) : []), [g.data, slugs, i.lang]);
  const routes = useMemo(() => (g.data ? g.data.routes.filter(r => !slugs || slugs.has(r.trip_slug)) : []), [g.data, slugs]);
  if (g.error) return <ErrorState error={g.error} onRetry={g.reload} />;
  if (!g.data || info === undefined) return <Loader />;
  const select = id => { const p = points.find(x => x.id === id); if (!p) return; const trips = p.city.trips; if (trips.length === 1) navigate('/atlas/trip/' + encodeURIComponent(trips[0].slug)); else setQuery({ city: p.city.city, country: p.city.country && p.city.country.code }); };
  return (
    <div className="at-split">
      <div className="at-split-main"><Suspense fallback={<Loader />}><AtlasMap points={points} routes={routes} onSelect={select} styleUrl={info.style_url} attribution={info.attribution} height="min(72vh, 680px)" fitKey={fq + ':' + points.length} /></Suspense></div>
      <aside className="at-split-side"><TripList fq={fq} /></aside>
    </div>
  );
}

// detail 13/14 — polaroid gallery + fullscreen viewer, paged
function GalleryView({ f }) {
  const i = useI18n(), { t } = i;
  const base = '/api/atlas/media?limit=48' + (f.year ? '&year=' + f.year : '') + (f.country ? '&country=' + f.country : '');
  const [pages, setPages] = useState({ items: [], total: 0, page: 0, loading: true, error: null });
  const [open, setOpen] = useState(null);
  const load = async (p, reset) => {
    setPages(s => ({ ...s, loading: true, error: null }));
    try { const r = await getJson(base + '&page=' + p); setPages(s => ({ items: reset ? r.items : [...s.items, ...r.items], total: r.total, page: p, loading: false, error: null })); }
    catch (e) { setPages(s => ({ ...s, loading: false, error: e })); }
  };
  useEffect(() => { load(1, true); }, [base]);
  if (pages.error && !pages.items.length) return <ErrorState error={pages.error} onRetry={() => load(1, true)} />;
  if (pages.loading && !pages.items.length) return <Loader />;
  if (!pages.items.length) return <Empty title={t('gallery_empty')} art="photo" />;
  const sub = x => [x.memory ? x.memory.title : x.trip.title, x.trip.city || i.country(x.trip.country), i.date(x.date, x.date_precision)].filter(Boolean).join(' · ');
  const viewItems = pages.items.map(x => ({ ...x, caption: x.caption || (x.memory && x.memory.title) || x.trip.title, sub: sub(x) }));
  return (
    <>
      <div className="at-gallery">{pages.items.map((x, k) => <Reveal key={x.id} delay={(k % 12) * 30}>
        <Polaroid seed={x.id} img={x.thumb || x.display} video={x.kind === 'video'} caption={x.caption || (x.memory && x.memory.title) || x.trip.title} sub={[x.trip.city || i.country(x.trip.country), i.date(x.date, x.date_precision)]} onOpen={() => setOpen(k)} />
      </Reveal>)}</div>
      {pages.items.length < pages.total && <div className="at-center"><button type="button" className="at-btn" disabled={pages.loading} onClick={() => load(pages.page + 1)}>{t('load_more')}</button></div>}
      <Viewer items={viewItems} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
    </>
  );
}

function TimelineView({ fq }) {
  const i = useI18n(), { t } = i, r = useApi('/api/atlas/trips?limit=100' + (fq ? '&' + fq : ''));
  if (r.loading && !r.data) return <Loader />;
  if (r.error) return <ErrorState error={r.error} onRetry={r.reload} />;
  if (!r.data.items.length) return fq ? <p className="at-muted at-pad">{t('no_results')}</p> : <Empty title={t('timeline_empty')} />;
  const years = [];
  for (const tr of r.data.items) { const y = String(tr.start_date || '').slice(0, 4) || '—'; let g = years.find(x => x.y === y); if (!g) years.push(g = { y, trips: [] }); g.trips.push(tr); }
  return (
    <ol className="at-timeline">
      {years.map(g => <li key={g.y} className="at-tl-year">
        <h2 className="at-tl-label"><span>{i.digits(g.y)}</span><small>{t('f_results', { n: i.num(g.trips.length) })}</small></h2>
        <ol>{g.trips.map(tr => <Reveal as="li" key={tr.id} className="at-tl-item">
          <span className="at-tl-dot" aria-hidden="true" />
          <p className="at-tl-date">{tr.date_precision === 'year' ? t('year_only') : i.range(tr.start_date, tr.end_date)}</p>
          <BoardingPass trip={tr} compact />
        </Reveal>)}</ol>
      </li>)}
    </ol>
  );
}
