// /atlas/wishlist and /atlas/on-this-day
import { useMemo, useState } from 'react';
import { MapPin, History, CalendarDays, Sparkles } from 'lucide-react';
import { useI18n } from './i18n.js';
import { useApi, useLocation, setQuery } from './api.js';
import { A, Loader, ErrorState, Empty, Reveal, Flag, Polaroid, Segmented, PrevIcon, NextIcon, Markdown } from './ui.jsx';

export function WishlistPage() {
  const i = useI18n(), { t, num } = i;
  const r = useApi('/api/atlas/wishlist');
  const [sort, setSort] = useState('priority');
  const items = useMemo(() => {
    const list = (r.data ? r.data.items : []).filter(w => w.status !== 'completed' && w.status !== 'cancelled');
    const yr = w => w.target_year || 9999;
    return list.sort(sort === 'year' ? (a, b) => yr(a) - yr(b) || a.priority - b.priority : (a, b) => a.priority - b.priority || yr(a) - yr(b));
  }, [r.data, sort]);
  if (r.loading && !r.data) return <Loader />;
  if (r.error) return <ErrorState error={r.error} onRetry={r.reload} />;
  const groups = sort === 'priority' ? [1, 2, 3].map(p => ({ key: p, title: t('wl_p' + p), list: items.filter(w => w.priority === p) })) : [{ key: 'all', title: null, list: items }];
  return (
    <div className="at-wl-page">
      <div className="at-explore-head">
        <h1 className="at-title">{t('wl_title')}</h1>
        <p className="at-muted">{t('wl_sub')}{items.length ? ' · ' + t('wl_count', { n: num(items.length) }) : ''}</p>
      </div>
      {!items.length ? <Empty title={t('wl_empty')}><A className="at-btn" href="/atlas">{t('back_home')}</A></Empty> : (<>
        <div className="at-row"><Segmented value={sort} onChange={setSort} label={t('wl_sort')} options={[{ value: 'priority', label: t('wl_by_priority') }, { value: 'year', label: t('wl_by_year') }]} /></div>
        {groups.filter(g => g.list.length).map(g => <section key={g.key} className="at-section at-wl-group">
          {g.title && <div className="at-section-head"><h2><span className={`at-prio p${g.key}`} aria-hidden="true" />{g.title}</h2></div>}
          <ul className="at-wl">{g.list.map((w, k) => <Reveal as="li" key={w.id} delay={k * 50}>
            <span className="at-wl-art">{w.cover ? <img src={w.cover} alt="" loading="lazy" decoding="async" /> : <Flag code={w.country && w.country.code} size={40} />}
              <span className="at-wl-year">{w.target_year ? i.digits(w.target_year) : t('wl_someday')}</span></span>
            <span className="at-wl-body">
              <b><Flag code={w.country && w.country.code} size={14} /><bdi>{w.city || i.country(w.country)}</bdi></b>
              <small>{[w.city && i.country(w.country), w.country && i.continent(w.country.continent)].filter(Boolean).join(i.sep)}</small>
              {w.reason && <p dir="auto">{w.reason}</p>}
              <span className="at-row at-wl-tags">
                <span className={`at-tag at-prio-tag p${w.priority}`}>{t('wl_p' + w.priority)}</span>
                {w.status && w.status !== 'dreaming' ? <span className="at-tag">{t('ws_' + w.status)}</span> : null}
              </span>
            </span>
          </Reveal>)}</ul>
        </section>)}
      </>)}
    </div>
  );
}

// today in Asia/Tehran (the server uses the same day for on-this-day)
const tehranToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const shift = (iso, d) => new Date(Date.parse(iso + 'T00:00:00Z') + d * 864e5).toISOString().slice(0, 10);

export function OnThisDayPage({ Back }) {
  const i = useI18n(), { t, num } = i;
  const loc = useLocation(), q = new URLSearchParams(loc.split('?')[1] || '').get('date');
  const today = tehranToday(), date = /^\d{4}-\d{2}-\d{2}$/.test(q || '') ? q : today;
  const r = useApi('/api/atlas/memories/on-this-day?date=' + date + (i.lang === 'fa' ? '&cal=jalali' : ''));
  const [back, setBack] = useState(false);
  const go = d => { const next = shift(date, d); setQuery({ date: next === today ? null : next }); };
  const items = r.data ? r.data.items : [];
  const byYear = useMemo(() => { const m = new Map(); for (const x of items) { const k = x.years_ago; if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return [...m.entries()]; }, [items]);
  return (
    <div className="at-otd-page">
      <div className="at-explore-head">
        <h1 className="at-title"><Sparkles size={26} aria-hidden="true" />{t('otd_title')}</h1>
        <p className="at-muted">{t('otd_sub')}</p>
      </div>
      <div className="at-otd-bar">
        <button type="button" className="at-icon" onClick={() => go(-1)} aria-label={t('otd_prev')} title={t('otd_prev')}><PrevIcon size={20} /></button>
        <div className="at-otd-date"><CalendarDays size={18} aria-hidden="true" /><b>{i.dayMon(date)}</b></div>
        <button type="button" className="at-icon" onClick={() => go(1)} aria-label={t('otd_next')} title={t('otd_next')}><NextIcon size={20} /></button>
        {date !== today && <button type="button" className="at-chip" onClick={() => setQuery({ date: null })}>{t('otd_today')}</button>}
      </div>
      {r.loading && !r.data ? <Loader /> : r.error ? <ErrorState error={r.error} onRetry={r.reload} /> : !items.length ? (
        <Empty title={t('otd_none')}><button type="button" className="at-btn" onClick={() => setBack(true)}><History size={17} aria-hidden="true" />{t('take_me_back')}</button></Empty>
      ) : byYear.map(([ago, list]) => <section key={ago} className="at-section at-otd-year">
        <div className="at-section-head"><h2><span className="at-otd-ago">{t('years_ago', { n: num(ago) })}</span><small className="at-muted">{i.date(list[0].local_date, list[0].date_precision)}</small></h2></div>
        <div className="at-otd-list">{list.map(m => <Reveal key={m.id} className="at-otd-item">
          <Polaroid seed={m.id} img={m.media[0] && (m.media[0].thumb || m.media[0].display)} caption={m.title} sub={[m.place_name || m.city, i.country(m.country)]} href={'/atlas/memory/' + m.id} />
          <div className="at-otd-text">
            {m.trip_slug && <A className="at-link" href={'/atlas/trip/' + encodeURIComponent(m.trip_slug)}><MapPin size={14} aria-hidden="true" /><bdi>{m.trip_title}</bdi></A>}
            {m.body && <Markdown text={m.body.slice(0, 600)} />}
            <A className="at-btn small" href={'/atlas/memory/' + m.id}>{t('open_memory')}</A>
          </div>
        </Reveal>)}</div>
      </section>)}
      {Back && <Back open={back} onClose={() => setBack(false)} />}
    </div>
  );
}
