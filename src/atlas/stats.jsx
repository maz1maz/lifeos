// /atlas/statistics — numbers, world ring (detail 10), activity heatmap (detail 11), per-year bars, highlights,
// countries, favourites and achievements. Everything is computed by the server from the visitor's accessible trips.
import { useMemo, useState } from 'react';
import { Plane, Compass, Globe, Earth, Award, Map as MapIcon, Orbit, PlaneTakeoff, Backpack, BookHeart, Camera, Lock, Trophy, CalendarHeart, Ruler, Hourglass, Route, MapPinned, Clock, BarChart3, Star } from 'lucide-react';
import { useI18n } from './i18n.js';
import { useApi } from './api.js';
import { A, Loader, ErrorState, Empty, CountUp, ProgressRing, Reveal, Flag, Stars, Segmented } from './ui.jsx';

const DAY = 864e5;
const isoOf = ms => new Date(ms).toISOString().slice(0, 10);
const msOf = iso => Date.parse(iso + 'T00:00:00Z');
const PERSIAN = new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' });
const jParts = iso => { const o = {}; for (const p of PERSIAN.formatToParts(new Date(msOf(iso)))) o[p.type] = p.value; return { y: parseInt(o.year, 10), m: parseInt(o.month, 10), d: parseInt(o.day, 10) }; };
// first day (ISO) of Jalali year jy: Nowruz falls on 19–22 March of jy + 621
function jStart(jy) { for (let d = 19; d <= 23; d++) { const iso = `${jy + 621}-03-${String(d).padStart(2, '0')}`; const p = jParts(iso); if (p.y === jy && p.m === 1 && p.d === 1) return iso; } return `${jy + 621}-03-21`; }
const yearOf = (iso, lang) => (lang === 'fa' ? jParts(iso).y : Number(iso.slice(0, 4)));
const yearRange = (y, lang) => (lang === 'fa' ? [jStart(y), isoOf(msOf(jStart(y + 1)) - DAY)] : [`${y}-01-01`, `${y}-12-31`]);
const firstOfMonth = (iso, lang) => (lang === 'fa' ? jParts(iso).d === 1 : iso.endsWith('-01'));

const ACH_ICON = { first_takeoff: PlaneTakeoff, explorer: Compass, world_wanderer: Globe, global_citizen: Earth, century_club: Award, continental: MapIcon, around_the_world: Orbit, frequent_flyer: Plane, solo_adventure: Backpack, memory_collector: BookHeart, photographer: Camera };

export default function StatsPage() {
  const i = useI18n(), { t, num } = i;
  const st = useApi('/api/atlas/statistics'), ach = useApi('/api/atlas/achievements');
  if (st.loading && !st.data) return <Loader />;
  if (st.error) return <ErrorState error={st.error} onRetry={st.reload} />;
  const s = st.data.stats;
  if (!s.trips && !s.memories) return <Empty title={t('empty_title')} text={t('empty_text')}><A className="at-btn" href="/atlas">{t('back_home')}</A></Empty>;
  const est = <em className="at-est">{t('estimated')}</em>;
  return (
    <div className="at-stats-page">
      <div className="at-explore-head">
        <h1 className="at-title">{t('st_title')}</h1>
        <p className="at-muted">{t('st_sub')}</p>
      </div>

      <Reveal className="at-statgrid">
        <ProgressRing value={s.world.percent} size={150} label={t('world_explored')} sub={t('of_world', { n: num(s.world.total) })} />
        <dl className="at-stats">
          <div><dt>{t('s_countries')}</dt><dd><CountUp value={s.countries} /></dd></div>
          <div><dt>{t('s_cities')}</dt><dd><CountUp value={s.cities} /></dd></div>
          <div><dt>{t('s_continents')}</dt><dd><CountUp value={s.continents} /></dd></div>
          <div><dt>{t('s_trips')}</dt><dd><CountUp value={s.trips} /></dd></div>
          <div><dt>{t('s_flights')}</dt><dd><CountUp value={s.flights} /></dd></div>
          <div><dt>{t('s_km')} {est}</dt><dd><CountUp value={s.distance_km} /></dd></div>
          <div><dt>{t('s_days')}</dt><dd><CountUp value={s.travel_days} /></dd></div>
          <div><dt>{t('s_nights')}</dt><dd>{s.nights_abroad == null ? '—' : <CountUp value={s.nights_abroad} />}</dd></div>
          <div><dt>{t('s_memories')}</dt><dd><CountUp value={s.memories} /></dd></div>
          <div><dt>{t('s_photos')}</dt><dd><CountUp value={s.photos} /></dd></div>
        </dl>
      </Reveal>
      {!s.home_configured && <p className="at-muted small at-hint">{t('st_home_hint')}</p>}

      <Block title={t('st_heat')} icon={<CalendarHeart size={18} />}><Heatmap activity={s.activity || {}} /></Block>

      <Block title={t('st_highlights')} icon={<Star size={18} />}><Highlights s={s} /></Block>

      <div className="at-two">
        <Block title={t('st_per_year')} icon={<BarChart3 size={18} />}>
          <Bars rows={Object.entries(s.trips_per_year || {}).filter(([y]) => y !== 'unknown').sort().map(([y, n]) => ({ key: y, label: i.digits(y), value: n, shown: t('f_results', { n: num(n) }) }))} />
        </Block>
        <Block title={<>{t('st_km_year')} {est}</>} icon={<Route size={18} />}>
          <Bars rows={Object.entries(s.distance_by_year || {}).filter(([y]) => y !== 'unknown').sort().map(([y, n]) => ({ key: y, label: i.digits(y), value: n, shown: t('km_n', { n: num(n) }) }))} />
        </Block>
      </div>

      <div className="at-two">
        <Block title={t('st_continents')} icon={<Earth size={18} />}>
          <Bars rows={Object.entries(s.countries_by_continent || {}).sort((a, b) => b[1] - a[1]).map(([c, n]) => ({ key: c, label: i.continent(c), value: n, shown: num(n) }))} />
        </Block>
        {s.favorite_destinations && s.favorite_destinations.length > 0 && <Block title={t('st_favorites')} icon={<Trophy size={18} />}>
          <ol className="at-favlist">{s.favorite_destinations.slice(0, 6).map((f, k) => <li key={k}>
            <span className="at-favlist-n">{num(k + 1)}</span><Flag code={f.country && f.country.code} size={16} />
            <span><b>{f.city || i.country(f.country)}</b><small>{[f.city && i.country(f.country), t('visits_n', { n: num(f.visits) })].filter(Boolean).join(i.sep)}</small></span>
            <Stars value={f.rating ? Math.round(f.rating) : 0} />
          </li>)}</ol>
        </Block>}
      </div>

      {s.visited_countries && s.visited_countries.length > 0 && <Block title={t('st_countries')} icon={<MapPinned size={18} />}>
        <ul className="at-flaggrid">{s.visited_countries.slice().sort((a, b) => b.visits - a.visits || i.country(a).localeCompare(i.country(b))).map(c => <li key={c.code}>
          <A href={'/atlas/globe?country=' + c.code}><Flag code={c.code} size={20} /><span><b>{i.country(c)}</b><small>{t('visits_n', { n: num(c.visits) })}</small></span></A>
        </li>)}</ul>
      </Block>}

      <Block title={t('ach_title')} icon={<Award size={18} />} more={ach.data ? <span className="at-muted small">{t('ach_count', { a: num(ach.data.items.filter(a => a.unlocked).length), b: num(ach.data.items.length) })}</span> : null}>
        {ach.error ? <ErrorState error={ach.error} onRetry={ach.reload} /> : !ach.data ? <Loader /> : <Achievements items={ach.data.items} />}
      </Block>
    </div>
  );
}

function Block({ title, icon, more, children }) {
  return <section className="at-section"><div className="at-section-head"><h2>{icon}{title}</h2>{more}</div>{children}</section>;
}

// detail 11 — contribution-style calendar of travel days (+ memories); Jalali year in Persian, Gregorian in English
function Heatmap({ activity }) {
  const i = useI18n(), { t, num, lang } = i;
  const years = useMemo(() => {
    const set = new Set(Object.keys(activity).map(d => yearOf(d, lang)));
    return [...set].filter(Boolean).sort((a, b) => b - a);
  }, [activity, lang]);
  const [pick, setPick] = useState(null);
  const year = pick && years.includes(pick) ? pick : years[0];
  const [hover, setHover] = useState(null);
  const grid = useMemo(() => {
    if (!year) return null;
    const [a, b] = yearRange(year, lang), ws = lang === 'fa' ? 6 : 1;
    const start = msOf(a), end = msOf(b), off = (new Date(start).getUTCDay() - ws + 7) % 7;
    const cells = [], months = [];
    let travel = 0, mem = 0;
    for (let ms = start - off * DAY, k = 0; ms <= end || k % 7; ms += DAY, k++) {
      const iso = isoOf(ms), inYear = ms >= start && ms <= end, x = inYear ? activity[iso] : null;
      const lvl = !x ? 0 : Math.min(4, (x.travel ? 1 : 0) + Math.min(3, x.memories || 0)) || (x.memories ? 1 : 0);
      if (x && inYear) { travel += x.travel ? 1 : 0; mem += x.memories || 0; }
      cells.push({ iso, inYear, lvl, x });
      if (inYear && firstOfMonth(iso, lang)) months.push({ col: Math.floor(k / 7), label: i.mon(iso) });
    }
    return { cells, months, cols: Math.ceil(cells.length / 7), travel, mem };
  }, [year, activity, lang]);
  if (!year || !grid) return <p className="at-muted">{t('timeline_empty')}</p>;
  const sum = t('st_heat_sum', { a: num(grid.travel), b: num(grid.mem), y: i.digits(year) });
  const describe = c => [i.date(c.iso), c.x && c.x.travel ? t('st_cell_travel') : t('st_cell_none'), c.x && c.x.memories ? t('st_cell_mem', { n: num(c.x.memories) }) : ''].filter(Boolean).join(' · ');
  return (
    <div className="at-heat-wrap">
      {years.length > 1 && <Segmented value={year} label={t('f_year')} onChange={setPick} options={years.map(y => ({ value: y, label: i.digits(y) }))} />}
      <div className="at-heat-scroll">
        <div className="at-heat" style={{ '--cols': grid.cols }}>
          <div className="at-heat-months" aria-hidden="true">{grid.months.map(m => <span key={m.col} style={{ gridColumn: m.col + 1 }}>{m.label}</span>)}</div>
          <div className="at-heat-grid" role="img" aria-label={sum} onMouseLeave={() => setHover(null)}>
            {grid.cells.map(c => <i key={c.iso} className={c.inYear ? 'l' + c.lvl : 'out'} title={c.inYear ? describe(c) : undefined} onMouseEnter={c.inYear ? () => setHover(c) : undefined} />)}
          </div>
        </div>
      </div>
      <div className="at-heat-foot">
        <span className="at-muted small" aria-live="polite">{hover ? describe(hover) : sum}</span>
        <span className="at-heat-legend" aria-hidden="true">{t('st_less')}<i className="l0" /><i className="l1" /><i className="l2" /><i className="l3" /><i className="l4" />{t('st_more')}</span>
      </div>
    </div>
  );
}

// one-series horizontal bars; the value is written on every row, so no legend or table is needed
function Bars({ rows }) {
  const { t } = useI18n();
  if (!rows.length) return <p className="at-muted">—</p>;
  const max = Math.max(...rows.map(r => r.value), 1);
  return (
    <Reveal as="ul" className="at-bars" aria-label={t('st_table')}>
      {rows.map(r => <li key={r.key} title={`${r.label}: ${r.shown}`}>
        <span className="at-bars-l">{r.label}</span>
        <span className="at-bars-t"><i style={{ '--k': r.value / max }} /></span>
        <span className="at-bars-v">{r.shown}</span>
      </li>)}
    </Reveal>
  );
}

function Highlights({ s }) {
  const i = useI18n(), { t, num } = i;
  const trip = (k, icon, x) => x && { k, icon, title: x.title, sub: [x.city || i.country(x.country), x.days ? t('days_n', { n: num(x.days) }) : null, x.start_date ? i.date(x.start_date, /^\d{4}$/.test(x.start_date) ? 'year' : undefined) : null].filter(Boolean).join(' · '), href: '/atlas/trip/' + encodeURIComponent(x.slug), flag: x.country && x.country.code };
  const cards = [
    s.most_visited_country && { k: 'st_most_country', icon: Flag, title: i.country(s.most_visited_country), sub: t('visits_n', { n: num(s.most_visited_country.visits) }), flag: s.most_visited_country.code },
    s.most_visited_city && { k: 'st_most_city', icon: MapPinned, title: s.most_visited_city.city, sub: [i.country(s.most_visited_city.country), t('visits_n', { n: num(s.most_visited_city.visits) })].join(' · '), flag: s.most_visited_city.country && s.most_visited_city.country.code },
    trip('st_longest', Hourglass, s.longest_trip),
    s.shortest_trip && s.longest_trip && s.shortest_trip.slug !== s.longest_trip.slug ? trip('st_shortest', Clock, s.shortest_trip) : null,
    trip('st_first', Plane, s.first_trip),
    trip('st_first_intl', PlaneTakeoff, s.first_international_trip),
    s.farthest_destination && { k: 'st_farthest', icon: Ruler, title: s.farthest_destination.city || i.country(s.farthest_destination.country), sub: <>{t('km_n', { n: num(s.farthest_destination.km) })} <em className="at-est">{t('estimated')}</em></>, href: s.farthest_destination.trip_slug ? '/atlas/trip/' + encodeURIComponent(s.farthest_destination.trip_slug) : null, flag: s.farthest_destination.country && s.farthest_destination.country.code },
    s.most_active_year && { k: 'st_active_year', icon: CalendarHeart, title: i.digits(s.most_active_year.year), sub: t('f_results', { n: num(s.most_active_year.trips) }), href: '/atlas/timeline?year=' + s.most_active_year.year },
    s.trips_per_year_avg ? { k: 'st_avg', icon: BarChart3, title: num(s.trips_per_year_avg, { maximumFractionDigits: 1 }), sub: t('s_trips') } : null,
  ].filter(Boolean);
  return (
    <ul className="at-highlights">{cards.map((c, k) => {
      const Icon = c.icon === Flag ? null : c.icon;
      const body = <>
        <span className="at-hl-k">{Icon ? <Icon size={15} aria-hidden="true" /> : null}{t(c.k)}</span>
        <b>{c.flag ? <Flag code={c.flag} size={15} /> : null}<bdi>{c.title}</bdi></b>
        {c.sub && <small>{c.sub}</small>}
      </>;
      return <Reveal as="li" key={c.k} delay={k * 40}>{c.href ? <A href={c.href} className="at-hl">{body}</A> : <div className="at-hl">{body}</div>}</Reveal>;
    })}</ul>
  );
}

function Achievements({ items }) {
  const i = useI18n(), { t, num, lang } = i;
  const sorted = items.slice().sort((a, b) => (b.unlocked - a.unlocked) || ((b.progress / b.goal) - (a.progress / a.goal)));
  return (
    <ul className="at-ach">{sorted.map((a, k) => {
      const Icon = ACH_ICON[a.code] || Award, pct = Math.min(100, (a.progress / a.goal) * 100);
      return <Reveal as="li" key={a.code} delay={k * 40} className={a.unlocked ? 'won' : 'locked'}>
        <span className="at-ach-medal" aria-hidden="true"><Icon size={22} />{!a.unlocked && <Lock className="at-ach-lock" size={12} />}</span>
        <span className="at-ach-body">
          <b>{lang === 'en' ? a.name : a.name_fa}</b>
          <small>{lang === 'en' ? a.description : a.description_fa}</small>
          {a.unlocked
            ? <em className="at-ach-date">{t('ach_unlocked', { d: i.date(a.unlocked_at) })}</em>
            : a.requires_home ? <em className="at-ach-date">{t('ach_need_home')}</em>
              : <span className="at-ach-bar" role="progressbar" aria-valuemin={0} aria-valuemax={a.goal} aria-valuenow={a.value} aria-label={t('ach_progress', { a: num(a.value), b: num(a.goal) })}><i style={{ '--k': pct / 100 }} /><small>{t('ach_progress', { a: num(a.value), b: num(a.goal) })}</small></span>}
        </span>
      </Reveal>;
    })}</ul>
  );
}
