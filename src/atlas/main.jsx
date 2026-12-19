// My Atlas — public site. Separate bundle from LifeOS (vite.atlas.config.mjs); every /atlas… path serves this shell.
import { StrictMode, Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Earth, Sun, Moon, Languages, Compass, Images, CalendarRange, History, ArrowUpLeft, ArrowUpRight, Heart, Sparkles, Plane, MapPin, Settings, BookOpen, BarChart3, Star, Clapperboard } from 'lucide-react';
import { I18n, makeI18n, readLang, useI18n } from './i18n.js';
import { useApi, useLocation, navigate, SHARE, getJson } from './api.js';
import { A, Loader, CountUp, Reveal, Polaroid, BoardingPass, ProgressRing, Empty, ErrorState, Sheet, Flag, Markdown } from './ui.jsx';
import './atlas.css';

const Globe = lazy(() => import('./globe.jsx'));
const Explorer = lazy(() => import('./explore.jsx'));
const TripPage = lazy(() => import('./trip.jsx').then(m => ({ default: m.TripPage })));
const MemoryPage = lazy(() => import('./trip.jsx').then(m => ({ default: m.MemoryPage })));
const PassportPage = lazy(() => import('./passport.jsx'));
const StatsPage = lazy(() => import('./stats.jsx'));
const WishlistPage = lazy(() => import('./extras.jsx').then(m => ({ default: m.WishlistPage })));
const OnThisDayPage = lazy(() => import('./extras.jsx').then(m => ({ default: m.OnThisDayPage })));

function App() {
  const [lang, setLang] = useState(readLang);
  const i = useMemo(() => makeI18n(lang), [lang]);
  const loc = useLocation();
  const path = loc.split('?')[0].replace(/\/+$/, '') || '/atlas';
  useEffect(() => { document.documentElement.lang = lang; document.documentElement.dir = i.dir; try { localStorage.setItem('atlas-lang', lang); } catch (e) {} }, [lang]);
  let page, m;
  if (path === '/atlas') page = <Landing />;
  else if ((m = /^\/atlas\/(globe|map|gallery|timeline)$/.exec(path))) page = <Explorer view={m[1]} />;
  else if ((m = /^\/atlas\/trip\/([^/]+)$/.exec(path))) page = <TripPage slug={decodeURIComponent(m[1])} />;
  else if ((m = /^\/atlas\/memory\/([0-9a-f-]{36})$/.exec(path))) page = <MemoryPage id={m[1]} />;
  else if (path === '/atlas/passport') page = <PassportPage />;
  else if (path === '/atlas/statistics') page = <StatsPage />;
  else if (path === '/atlas/wishlist') page = <WishlistPage />;
  else if (path === '/atlas/on-this-day') page = <OnThisDayPage Back={TakeMeBack} />;
  else page = <Empty title={i.t('not_found')}><A className="at-btn" href="/atlas">{i.t('back_home')}</A></Empty>;
  return (
    <I18n.Provider value={i}>
      <a className="at-skip" href="#at-main">{i.t('skip')}</a>
      <Header path={path} setLang={setLang} />
      <main id="at-main" className="at-main-wrap" tabIndex={-1}>
        {SHARE && <p className="at-share-note">{i.t('shared_view')}</p>}
        <Suspense fallback={<Loader />}>{page}</Suspense>
      </main>
      <footer className="at-footer">
        <span><Earth size={14} aria-hidden="true" /> {i.t('brand')} · {i.t('tagline')}</span>
        <small>{i.t('estimated_note')} {i.t('footer_note')}</small>
      </footer>
    </I18n.Provider>
  );
}

function Header({ path, setLang }) {
  const i = useI18n(), { t } = i;
  const [mode, setMode] = useState(() => document.documentElement.dataset.mode || 'dark');
  const flip = () => { const next = mode === 'light' ? 'dark' : 'light'; document.documentElement.dataset.mode = next; try { localStorage.setItem('lifeos-mode', next); } catch (e) {} setMode(next); };
  const changeLang = () => { const next = i.lang === 'fa' ? 'en' : 'fa'; const u = new URL(location.href); if (u.searchParams.has('lang')) { u.searchParams.set('lang', next); history.replaceState(null, '', u.pathname + u.search); } setLang(next); };
  const on = p => (p === '/atlas' ? path === '/atlas' : path.startsWith(p)) ? 'on' : '';
  const explore = /^\/atlas\/(globe|map)/.test(path);
  return (
    <header className="at-header">
      <A href="/atlas" className="at-brand"><Earth size={20} aria-hidden="true" /><span>{t('brand')}</span></A>
      <nav className="at-nav" aria-label={t('brand')}>
        <A href="/atlas/globe" className={explore ? 'on' : ''} aria-current={explore ? 'page' : undefined}><Compass size={15} aria-hidden="true" />{t('nav_explore')}</A>
        <A href="/atlas/gallery" className={on('/atlas/gallery')} aria-current={on('/atlas/gallery') ? 'page' : undefined}><Images size={15} aria-hidden="true" />{t('nav_gallery')}</A>
        <A href="/atlas/timeline" className={on('/atlas/timeline')} aria-current={on('/atlas/timeline') ? 'page' : undefined}><CalendarRange size={15} aria-hidden="true" />{t('nav_timeline')}</A>
        <A href="/atlas/passport" className={on('/atlas/passport')} aria-current={on('/atlas/passport') ? 'page' : undefined}><BookOpen size={15} aria-hidden="true" />{t('nav_passport')}</A>
        <A href="/atlas/statistics" className={on('/atlas/statistics')} aria-current={on('/atlas/statistics') ? 'page' : undefined}><BarChart3 size={15} aria-hidden="true" />{t('nav_stats')}</A>
        <A href="/atlas/wishlist" className={on('/atlas/wishlist')} aria-current={on('/atlas/wishlist') ? 'page' : undefined}><Star size={15} aria-hidden="true" />{t('nav_wishlist')}</A>
      </nav>
      <div className="at-head-tools">
        <button type="button" className="at-chip" onClick={changeLang} lang={i.lang === 'fa' ? 'en' : 'fa'}><Languages size={15} aria-hidden="true" />{t('lang_switch')}</button>
        <button type="button" className="at-icon" onClick={flip} aria-label={mode === 'light' ? t('theme_dark') : t('theme_light')} title={mode === 'light' ? t('theme_dark') : t('theme_light')}>{mode === 'light' ? <Moon size={17} /> : <Sun size={17} />}</button>
      </div>
    </header>
  );
}

// ───────── landing (/atlas) ─────────
function Landing() {
  const i = useI18n(), { t, num } = i;
  const home = useApi('/api/atlas' + (i.lang === 'fa' ? '?cal=jalali' : '')), globe = useApi('/api/atlas/globe'), tl = useApi('/api/atlas/trips?limit=100');
  const [back, setBack] = useState(false);
  if (home.loading && !home.data) return <Loader />;
  if (home.error) return <ErrorState error={home.error} onRetry={home.reload} />;
  const d = home.data, s = d.stats, owner = d.owner.is_owner;
  const nothing = !s.trips && !d.recent_trips.length && !d.favorite_memories.length && !d.wishlist.length;
  if (nothing && !owner && !d.owner.public_enabled) return <Empty title={t('private_title')} text={t('private_text')} />;
  const Arrow = i.dir === 'rtl' ? ArrowUpLeft : ArrowUpRight;
  return (
    <div className="at-landing">
      <section className="at-hero">
        <div className="at-hero-grid" aria-hidden="true" />
        <div className="at-hero-text">
          <p className="at-eyebrow">{t('hero_label')}</p>
          <h1 className="at-display">{t('hero_title')}</h1>
          <p className="at-lead">{t('hero_text')}</p>
          <div className="at-hero-cta">
            <A className="at-btn primary" href="/atlas/globe"><Compass size={17} aria-hidden="true" />{t('explore_world')}</A>
            <button type="button" className="at-btn" onClick={() => setBack(true)}><History size={17} aria-hidden="true" />{t('take_me_back')}</button>
            {s.trips > 0 && <A className="at-btn ghost" href="/atlas/globe?replay=all"><Clapperboard size={17} aria-hidden="true" />{t('e_replay')}</A>}
            {s.trips > 0 && <A className="at-btn ghost" href="/atlas/passport"><BookOpen size={17} aria-hidden="true" />{t('view_passport')}</A>}
            {owner && <a className="at-btn ghost" href="/?page=atlas-admin"><Settings size={16} aria-hidden="true" />{t('owner_panel')}</a>}
          </div>
          <dl className="at-hero-stats">
            <div><dt>{t('s_countries')}</dt><dd><CountUp value={s.countries} /></dd></div>
            <div><dt>{t('s_cities')}</dt><dd><CountUp value={s.cities} /></dd></div>
            <div><dt>{t('s_trips')}</dt><dd><CountUp value={s.trips} /></dd></div>
            <div><dt>{t('s_km')} <em className="at-est">{t('estimated')}</em></dt><dd><CountUp value={s.distance_km} /></dd></div>
          </dl>
        </div>
        <div className="at-hero-globe">
          <Suspense fallback={<Loader />}>{globe.data ? <Globe data={globe.data} compact height="100%" /> : <Loader />}</Suspense>
        </div>
      </section>

      {nothing ? (
        <Empty title={t('empty_title')} text={t('empty_text')}>{owner && <a className="at-btn primary" href="/?page=atlas-admin&tab=trips"><Plane size={16} aria-hidden="true" />{t('empty_owner')}</a>}</Empty>
      ) : (<>
        {d.on_this_day.length > 0 && <Section title={t('sec_otd')} icon={<Sparkles size={18} />} more={<A href="/atlas/on-this-day" className="at-more">{t('see_all')}<Arrow size={15} aria-hidden="true" /></A>}>
          <div className="at-otd">{d.on_this_day.map(m => <Reveal key={m.id}><Polaroid seed={m.id} img={m.media[0] && (m.media[0].thumb || m.media[0].display)} caption={m.title} sub={t('years_ago', { n: num(m.years_ago) })} href={'/atlas/memory/' + m.id} /></Reveal>)}</div>
        </Section>}

        {d.recent_trips.length > 0 && <Section title={t('sec_recent')} icon={<Plane size={18} />} more={<A href="/atlas/timeline" className="at-more">{t('see_all')}<Arrow size={15} aria-hidden="true" /></A>}>
          <div className="at-passes">{d.recent_trips.map((tr, k) => <Reveal key={tr.id} delay={k * 60}><BoardingPass trip={tr} /></Reveal>)}</div>
        </Section>}

        {d.favorite_memories.length > 0 && <Section title={t('sec_fav_mem')} icon={<Heart size={18} />} more={<A href="/atlas/gallery" className="at-more">{t('open_gallery')}<Arrow size={15} aria-hidden="true" /></A>}>
          <div className="at-polaroids">{d.favorite_memories.map((m, k) => <Reveal key={m.id} delay={k * 50}><Polaroid seed={m.id} img={m.media[0] && (m.media[0].thumb || m.media[0].display)} caption={m.title} sub={[m.city || m.place_name, i.date(m.local_date, m.date_precision)]} href={'/atlas/memory/' + m.id} /></Reveal>)}</div>
        </Section>}

        {tl.data && tl.data.items.length > 0 && <Section title={t('sec_timeline')} icon={<CalendarRange size={18} />} more={<A href="/atlas/timeline" className="at-more">{t('open_timeline')}<Arrow size={15} aria-hidden="true" /></A>}>
          <YearRail trips={tl.data.items} />
        </Section>}

        <Section title={t('sec_stats')} icon={<Earth size={18} />} more={<A href="/atlas/statistics" className="at-more">{t('nav_stats')}<Arrow size={15} aria-hidden="true" /></A>}>
          <Reveal className="at-statgrid">
            <ProgressRing value={s.world.percent} label={t('world_explored')} sub={t('of_world', { n: num(s.world.total) })} />
            <dl className="at-stats">
              <div><dt>{t('s_countries')}</dt><dd><CountUp value={s.countries} /></dd></div>
              <div><dt>{t('s_cities')}</dt><dd><CountUp value={s.cities} /></dd></div>
              <div><dt>{t('s_continents')}</dt><dd><CountUp value={s.continents} /></dd></div>
              <div><dt>{t('s_flights')}</dt><dd><CountUp value={s.flights} /></dd></div>
              <div><dt>{t('s_km')} <em className="at-est">{t('estimated')}</em></dt><dd><CountUp value={s.distance_km} /></dd></div>
              <div><dt>{t('s_nights')}</dt><dd><CountUp value={s.nights_abroad} /></dd></div>
              <div><dt>{t('s_memories')}</dt><dd><CountUp value={s.memories} /></dd></div>
              <div><dt>{t('s_photos')}</dt><dd><CountUp value={s.photos} /></dd></div>
            </dl>
          </Reveal>
        </Section>

        {d.wishlist.length > 0 && <Section title={t('sec_wish')} icon={<MapPin size={18} />} more={<A href="/atlas/wishlist" className="at-more">{t('see_all')}<Arrow size={15} aria-hidden="true" /></A>}>
          <ul className="at-wish">{d.wishlist.map(w => <Reveal as="li" key={w.id}>
            {w.cover ? <img src={w.cover} alt="" loading="lazy" /> : <span className="at-wish-art" aria-hidden="true"><Flag code={w.country && w.country.code} size={22} /></span>}
            <span><b>{w.city || i.country(w.country)}</b><small>{[w.city && i.country(w.country), w.target_year && i.digits(w.target_year)].filter(Boolean).join(' · ')}</small>{w.reason && <em dir="auto">{w.reason}</em>}</span>
          </Reveal>)}</ul>
        </Section>}
      </>)}
      <TakeMeBack open={back} onClose={() => setBack(false)} />
    </div>
  );
}

function Section({ title, icon, more, children }) {
  return (
    <section className="at-section">
      <div className="at-section-head"><h2>{icon}{title}</h2>{more}</div>
      {children}
    </section>
  );
}

// horizontal year rail (timeline preview)
function YearRail({ trips }) {
  const i = useI18n();
  const years = {};
  for (const tr of trips) { const y = String(tr.start_date || '').slice(0, 4); if (y) (years[y] = years[y] || []).push(tr); }
  const keys = Object.keys(years).sort();
  return (
    <ol className="at-yearrail">
      {keys.map(y => <li key={y}>
        <A href={'/atlas/timeline?year=' + y} className="at-year"><b>{i.digits(y)}</b><small>{i.t('f_results', { n: i.num(years[y].length) })}</small></A>
        <span className="at-year-dots">{years[y].slice(0, 8).map(tr => <A key={tr.id} href={'/atlas/trip/' + encodeURIComponent(tr.slug)} title={tr.title}><Flag code={tr.country && tr.country.code} size={12} title={tr.title} /></A>)}</span>
      </li>)}
    </ol>
  );
}

// Take Me Back — a random memory (photos first), never the same twice in a row; new round when all were shown
function TakeMeBack({ open, onClose }) {
  const i = useI18n(), { t, num } = i;
  const [st, set] = useState({ loading: false, memory: null, error: null, note: '' });
  const [seen, setSeen] = useState([]);
  const pull = async (exclude = seen) => {
    set(s => ({ ...s, loading: true, error: null }));
    try {
      const r = await getJson('/api/atlas/memories/random?exclude=' + exclude.join(','));
      if (!r.memory) { set({ loading: false, memory: null, error: null, note: t('no_memory') }); return; }
      const next = r.round_complete ? [r.memory.id] : [...exclude, r.memory.id];
      setSeen(next);
      set({ loading: false, memory: r.memory, days: r.days_ago, error: null, note: r.round_complete && exclude.length ? t('round_done') : '' });
    } catch (e) { set({ loading: false, memory: null, error: e, note: '' }); }
  };
  useEffect(() => { if (open) pull(); }, [open]);
  const m = st.memory, img = m && m.media.find(x => x.display || x.thumb);
  return (
    <Sheet open={open} onClose={onClose} title={t('take_me_back')}>
      {st.loading && !m ? <Loader /> : st.error ? <ErrorState error={st.error} onRetry={() => pull()} /> : !m ? <p className="at-muted">{st.note}</p> : (
        <article className={`at-back ${st.loading ? 'busy' : ''}`} key={m.id}>
          {img && <img src={img.display || img.thumb} alt={img.caption || m.title} />}
          <div>
            <p className="at-eyebrow">{st.days != null ? (st.days >= 365 ? t('years_ago', { n: num(Math.floor(st.days / 365)) }) : t('days_ago', { n: num(st.days) })) : i.date(m.local_date, m.date_precision)}</p>
            <h3>{m.title}</h3>
            <p className="at-muted">{[m.place_name, m.city, i.country(m.country)].filter(Boolean).join(' · ')}</p>
            {m.body && <Markdown text={m.body.slice(0, 400)} />}
            {st.note && <p className="at-muted small">{st.note}</p>}
            <div className="at-row">
              <button type="button" className="at-btn" onClick={() => pull()} disabled={st.loading}><History size={16} aria-hidden="true" />{t('another')}</button>
              <A className="at-btn primary" href={'/atlas/memory/' + m.id} onClick={e => { onClose(); }}>{t('open_memory')}</A>
            </div>
          </div>
        </article>
      )}
    </Sheet>
  );
}

createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>);
