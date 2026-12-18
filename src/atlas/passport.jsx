// /atlas/passport — souvenir passport: a holder page, then pages of SVG stamps (shape, tilt and ink come from the
// server, derived from the trip, so a stamp looks the same on every visit). Detail 3: stamps land with an ink press.
// Decorative only: no names, numbers or identity data anywhere.
import { useEffect, useMemo, useRef, useState, useId } from 'react';
import { BookOpen } from 'lucide-react';
import { useI18n } from './i18n.js';
import { useApi, useLocation, setQuery, reducedMotion } from './api.js';
import { A, Loader, ErrorState, Empty, PrevIcon, NextIcon } from './ui.jsx';

const PER_PAGE = 6;

function useWide() {
  const q = '(min-width: 900px)';
  const [wide, set] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q), f = () => set(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, []);
  return wide;
}

export default function PassportPage() {
  const i = useI18n(), { t, num } = i;
  const loc = useLocation(), qs = new URLSearchParams(loc.split('?')[1] || '');
  const r = useApi('/api/atlas/passport');
  const wide = useWide(), per = wide ? 2 : 1;
  const cont = qs.get('continent') || '';
  const [open, setOpen] = useState(qs.has('p'));
  const stamps = r.data ? r.data.stamps : [];
  const continents = useMemo(() => [...new Set(stamps.map(s => s.country && s.country.continent).filter(Boolean))], [stamps]);
  const shown = cont ? stamps.filter(s => s.country && s.country.continent === cont) : stamps;
  const pages = useMemo(() => { const out = [{ holder: true }]; for (let k = 0; k < shown.length; k += PER_PAGE) out.push({ stamps: shown.slice(k, k + PER_PAGE), n: out.length }); return out; }, [shown]);
  const spreads = Math.max(1, Math.ceil(pages.length / per));
  const at = Math.min(spreads - 1, Math.max(0, Math.floor((Number(qs.get('p')) || 0) / per)));
  const [dirn, setDirn] = useState(1);
  const go = d => { const next = at + d; if (next < 0 || next >= spreads) return; setDirn(d); setQuery({ p: next ? next * per : null }); };
  const sw = useRef(null);
  if (r.loading && !r.data) return <Loader />;
  if (r.error) return <ErrorState error={r.error} onRetry={r.reload} />;
  const key = e => { if (e.key === 'ArrowLeft') { e.preventDefault(); go(i.dir === 'rtl' ? 1 : -1); } else if (e.key === 'ArrowRight') { e.preventDefault(); go(i.dir === 'rtl' ? -1 : 1); } };
  const tStart = e => { sw.current = e.touches[0].clientX; };
  const tEnd = e => { if (sw.current == null) return; const dx = e.changedTouches[0].clientX - sw.current; sw.current = null; if (Math.abs(dx) > 50) go((dx < 0) === (i.dir === 'rtl') ? -1 : 1); };
  const first = stamps[0], last = stamps[stamps.length - 1];
  const view = pages.slice(at * per, at * per + per);
  return (
    <div className="at-pp-wrap">
      <div className="at-explore-head">
        <h1 className="at-title">{t('pp_title')}</h1>
        <p className="at-muted">{t('pp_sub')}</p>
      </div>
      {!stamps.length ? <Empty title={t('pp_empty')}><A className="at-btn" href="/atlas">{t('back_home')}</A></Empty> : !open ? (
        <div className="at-pp-closed">
          <button type="button" className="at-pp-cover" onClick={() => setOpen(true)} aria-label={t('pp_open')}>
            <span className="at-pp-cover-top">{t('pp_souvenir')}</span>
            <Emblem />
            <span className="at-pp-cover-brand">{t('brand')}</span>
            <span className="at-pp-cover-sub">{t('tagline')}</span>
            <span className="at-pp-cover-chip" aria-hidden="true"><i /></span>
          </button>
          <button type="button" className="at-btn primary" onClick={() => setOpen(true)}><BookOpen size={17} aria-hidden="true" />{t('pp_open')}</button>
        </div>
      ) : (<>
        {continents.length > 1 && <div className="at-row at-pp-filter" role="group" aria-label={t('f_continent')}>
          <button type="button" className={`at-chip ${!cont ? 'on' : ''}`} aria-pressed={!cont} onClick={() => setQuery({ continent: null, p: null })}>{t('pp_all')}</button>
          {continents.map(c => <button key={c} type="button" className={`at-chip ${cont === c ? 'on' : ''}`} aria-pressed={cont === c} onClick={() => setQuery({ continent: c, p: null })}>{i.continent(c)}</button>)}
        </div>}
        <div className={`at-pp-book ${per === 2 ? 'two' : 'one'}`} tabIndex={0} onKeyDown={key} onTouchStart={tStart} onTouchEnd={tEnd} aria-roledescription="book" aria-label={t('pp_pages', { a: num(at + 1), b: num(spreads) })}>
          <div className="at-pp-spread" key={at + '|' + cont} style={{ '--turn': dirn }}>
            {view.map(pg => pg.holder ? <HolderPage key="h" count={stamps.length} countries={r.data.countries} first={first} last={last} /> : <StampPage key={pg.n} page={pg} />)}
            {view.length < per ? <div className="at-pp-page blank" aria-hidden="true" /> : null}
          </div>
        </div>
        <div className="at-pp-nav">
          <button type="button" className="at-btn" onClick={() => go(-1)} disabled={at === 0} aria-label={t('pp_prev')}><PrevIcon size={18} aria-hidden="true" />{t('prev')}</button>
          <span className="at-muted" aria-live="polite">{t('pp_pages', { a: num(at + 1), b: num(spreads) })}</span>
          <button type="button" className="at-btn" onClick={() => go(1)} disabled={at >= spreads - 1} aria-label={t('pp_next')}>{t('next')}<NextIcon size={18} aria-hidden="true" /></button>
        </div>
        <p className="at-center"><button type="button" className="at-btn ghost small" onClick={() => { setOpen(false); setQuery({ p: null }); }}>{t('pp_close')}</button></p>
      </>)}
    </div>
  );
}

function Emblem() {
  return (
    <svg className="at-pp-emblem" viewBox="0 0 120 120" aria-hidden="true">
      <circle cx="60" cy="60" r="40" /><ellipse cx="60" cy="60" rx="16" ry="40" /><ellipse cx="60" cy="60" rx="40" ry="13" />
      <path d="M22 46h76M22 74h76" /><circle cx="60" cy="60" r="50" className="thin" /><circle cx="60" cy="60" r="54" className="thin" />
      <path className="plane" d="M84 22 l10 -2 l-3 4 l7 6 l-3 1 l-7 -4 l-6 5 l1 3 l-2 1 l-2 -4 l-4 -2 l1 -2 l3 1 l5 -6 z" />
    </svg>
  );
}

function HolderPage({ count, countries, first, last }) {
  const i = useI18n(), { t, num } = i;
  return (
    <section className="at-pp-page holder" aria-label={t('pp_souvenir')}>
      <header className="at-pp-page-head"><span>{t('pp_souvenir')}</span><span dir="ltr">MY ATLAS</span></header>
      <div className="at-pp-holder">
        <Emblem />
        <dl>
          <div><dt>{t('pp_holder')}</dt><dd>{t('brand')}</dd></div>
          <div><dt>{t('pp_type')}</dt><dd>{t('pp_type_v')}</dd></div>
          <div><dt>{t('pp_stamps')}</dt><dd>{num(count)}</dd></div>
          <div><dt>{t('s_countries')}</dt><dd>{num(countries)}</dd></div>
          {first && <div><dt>{t('pp_first')}</dt><dd>{i.date(first.date)}</dd></div>}
          {last && last !== first && <div><dt>{t('pp_last')}</dt><dd>{i.date(last.date)}</dd></div>}
        </dl>
      </div>
      <p className="at-pp-note">{t('pp_note')}</p>
      <div className="at-pp-mrz" dir="ltr" aria-hidden="true"><span>P&lt;ATLAS&lt;&lt;MY&lt;ATLAS&lt;&lt;SOUVENIR&lt;&lt;&lt;&lt;&lt;&lt;&lt;&lt;</span><span>NOT&lt;A&lt;TRAVEL&lt;DOCUMENT&lt;&lt;&lt;&lt;&lt;&lt;&lt;&lt;&lt;&lt;&lt;</span></div>
    </section>
  );
}

function StampPage({ page }) {
  const i = useI18n(), ref = useRef(null), [on, setOn] = useState(false);
  useEffect(() => {
    if (reducedMotion() || !('IntersectionObserver' in window)) { setOn(true); return; }
    const io = new IntersectionObserver(es => { if (es.some(x => x.isIntersecting)) { setOn(true); io.disconnect(); } }, { threshold: 0.2 });
    if (ref.current) io.observe(ref.current);
    return () => io.disconnect();
  }, []);
  return (
    <section ref={ref} className={`at-pp-page ${on ? 'on' : ''}`} aria-label={i.t('pp_page', { n: i.num(page.n) })}>
      <header className="at-pp-page-head"><span>{i.t('pp_stamps')}</span><span>{i.num(page.n)}</span></header>
      <ul className="at-pp-stamps">{page.stamps.map((s, k) => <li key={s.id}><Stamp s={s} delay={k * 140} /></li>)}</ul>
    </section>
  );
}

// one stamp: circle, rectangle or oval; text in the stamp's own ink, a rough edge and worn spots from an SVG filter
export function Stamp({ s, delay = 0 }) {
  const i = useI18n(), id = useId().replace(/:/g, '');
  const name = i.country(s.country) || '';
  const label = i.t('pp_label' + (s.variant || 0));
  const code = s.airport_code || (s.trip_number ? '#' + String(s.trip_number).padStart(3, '0') : (s.country && s.country.code) || '');
  const exact = /^\d{4}-\d{2}-\d{2}$/.test(s.date || '');
  const day = exact ? i.short(s.date) : '', yr = i.year(s.date);
  const cn = i.lang === 'en' ? name.toUpperCase() : name;
  const fs = Math.max(7.5, Math.min(12, 12 - Math.max(0, cn.length - 9) * 0.32));
  const city = (s.city || '').slice(0, 22);
  const aria = i.t('pp_stamp_aria', { c: name, city: city || '—', d: exact ? i.date(s.date) : yr });
  const dash = s.variant % 2 ? '3 2' : undefined;
  return (
    <A className={`at-stamp ${s.shape}`} href={'/atlas/trip/' + encodeURIComponent(s.trip_slug)} aria-label={aria} title={aria} style={{ '--rot': (s.rotation || 0) + 'deg', '--ink': s.ink, '--d': delay + 'ms' }}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <defs>
          <filter id={'ink' + id} x="-8%" y="-8%" width="116%" height="116%">
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed={(s.variant || 0) + 3} result="n" />
            <feDisplacementMap in="SourceGraphic" in2="n" scale="1.7" xChannelSelector="R" yChannelSelector="G" result="d" />
            <feTurbulence type="fractalNoise" baseFrequency="0.05" numOctaves="3" seed={((s.rotation || 0) + 20) % 97} result="w" />
            <feColorMatrix in="w" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -1.7 1.62" result="m" />
            <feComposite in="d" in2="m" operator="in" />
          </filter>
          {s.shape === 'circle' && <path id={'arc' + id} d="M20 60 A40 40 0 0 1 100 60" />}
          {s.shape === 'circle' && <path id={'arcb' + id} d="M22 66 A38 38 0 0 0 98 66" />}
        </defs>
        <g filter={`url(#ink${id})`} fill="none" stroke="currentColor">
          {s.shape === 'circle' ? (<>
            <circle cx="60" cy="60" r="55" strokeWidth="3.2" /><circle cx="60" cy="60" r="48" strokeWidth="1.2" strokeDasharray={dash} />
            <text fill="currentColor" stroke="none" fontSize={fs} fontWeight="800" textAnchor="middle" letterSpacing={i.lang === 'en' ? '.06em' : undefined}><textPath href={'#arc' + id} startOffset="50%">{cn}</textPath></text>
            <text fill="currentColor" stroke="none" fontSize="8" fontWeight="700" textAnchor="middle" letterSpacing=".12em"><textPath href={'#arcb' + id} startOffset="50%">{label}</textPath></text>
            <text x="60" y="58" fill="currentColor" stroke="none" fontSize="17" fontWeight="900" textAnchor="middle" direction="ltr">{code}</text>
            <text x="60" y="73" fill="currentColor" stroke="none" fontSize="8.5" fontWeight="700" textAnchor="middle">{day || city}</text>
            <text x="60" y="84" fill="currentColor" stroke="none" fontSize="8.5" fontWeight="700" textAnchor="middle">{yr}</text>
          </>) : s.shape === 'rect' ? (<>
            <rect x="6" y="22" width="108" height="76" rx="7" strokeWidth="3.2" /><rect x="12" y="28" width="96" height="64" rx="4" strokeWidth="1.1" strokeDasharray={dash} />
            <text x="60" y="41" fill="currentColor" stroke="none" fontSize="8" fontWeight="800" textAnchor="middle" letterSpacing=".14em">{label}</text>
            <text x="60" y="58" fill="currentColor" stroke="none" fontSize={fs + 1} fontWeight="900" textAnchor="middle">{cn}</text>
            <text x="60" y="72" fill="currentColor" stroke="none" fontSize="9" fontWeight="700" textAnchor="middle">{[day, yr].filter(Boolean).join(' ')}</text>
            <text x="60" y="85" fill="currentColor" stroke="none" fontSize="8" fontWeight="600" textAnchor="middle">{city}{s.airport_code ? ' · ' + s.airport_code : ''}</text>
          </>) : (<>
            <ellipse cx="60" cy="60" rx="56" ry="40" strokeWidth="3.2" /><ellipse cx="60" cy="60" rx="49" ry="33" strokeWidth="1.1" strokeDasharray={dash} />
            <text x="60" y="44" fill="currentColor" stroke="none" fontSize="7.5" fontWeight="800" textAnchor="middle" letterSpacing=".14em">{label}</text>
            <text x="60" y="62" fill="currentColor" stroke="none" fontSize={fs + 1} fontWeight="900" textAnchor="middle">{cn}</text>
            <text x="60" y="77" fill="currentColor" stroke="none" fontSize="8.5" fontWeight="700" textAnchor="middle">{[day || city, yr].filter(Boolean).join(' · ')}</text>
            <path d="M24 60 l3 -2 l3 2 l-3 2z M90 60 l3 -2 l3 2 l-3 2z" fill="currentColor" stroke="none" />
          </>)}
        </g>
      </svg>
    </A>
  );
}
