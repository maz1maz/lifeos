// Trip story (/atlas/trip/:slug) and memory page (/atlas/memory/:id).
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Plane, TrainFront, Car, Bus, Ship, Route as RouteIcon, MapPin, CalendarDays, Images, Star, Utensils, Heart, Music, Users, BedDouble, ExternalLink, QrCode, CloudSun, Smile, Tag, ArrowRight, ArrowLeft, Clapperboard } from 'lucide-react';
import QRCode from 'qrcode';
import { useI18n } from './i18n.js';
import { useApi, useMapInfo, reducedMotion, SHARE } from './api.js';
import { A, Loader, ErrorState, BoardingPass, FlightPath, Flag, Stars, Markdown, Polaroid, Reveal, Viewer, PrevIcon, NextIcon, Empty } from './ui.jsx';

const AtlasMap = lazy(() => import('./map.jsx'));
const SEG_ICON = { flight: Plane, train: TrainFront, car: Car, bus: Bus, ship: Ship, other: RouteIcon };
const dayNum = iso => Math.floor(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5);
const exactDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const gmaps = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

// detail 4 — cinematic cover with a light parallax (transform only, off for reduced motion)
function Cover({ trip }) {
  const i = useI18n(), img = useRef(null);
  useEffect(() => {
    if (reducedMotion() || !img.current) return;
    let raf = 0;
    const on = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { const y = Math.min(window.scrollY, 700); if (img.current) img.current.style.transform = `translate3d(0, ${y * 0.28}px, 0) scale(1.06)`; }); };
    window.addEventListener('scroll', on, { passive: true }); on();
    return () => { window.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [trip.id]);
  const src = trip.cover && (trip.cover.display || trip.cover.thumb);
  const place = trip.city || i.country(trip.country);
  return (
    <header className={`at-cover ${src ? '' : 'noimg'}`}>
      {src && <img ref={img} className="at-cover-img" src={src} alt="" fetchpriority="high" />}
      <div className="at-cover-shade" aria-hidden="true" />
      <p className="at-cover-giant" aria-hidden="true" dir="auto">{place}</p>
      <div className="at-cover-text">
        <p className="at-eyebrow"><Flag code={trip.country && trip.country.code} size={14} /> {[i.country(trip.country), trip.trip_number ? i.t('trip_no') + ' ' + i.num(trip.trip_number) : ''].filter(Boolean).join(' · ')}</p>
        <h1 className="at-display">{trip.title}</h1>
        {trip.subtitle && <p className="at-lead">{trip.subtitle}</p>}
        <p className="at-cover-meta">
          <span><CalendarDays size={15} aria-hidden="true" />{i.range(trip.start_date, trip.end_date, trip.date_precision)}</span>
          {trip.days ? <span>{i.t('days_n', { n: i.num(trip.days) })}</span> : null}
          {trip.travel_type && <span>{i.type(trip.travel_type)}</span>}
          {trip.rating ? <Stars value={trip.rating} /> : null}
        </p>
      </div>
    </header>
  );
}

function QrCard({ url }) {
  const { t } = useI18n(), [src, setSrc] = useState(null);
  useEffect(() => { QRCode.toDataURL(url, { margin: 1, width: 220, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } }).then(setSrc, () => setSrc(null)); }, [url]);
  if (!src) return null;
  return <figure className="at-qr"><img src={src} alt={t('qr')} width="110" height="110" /><figcaption><QrCode size={14} aria-hidden="true" />{t('qr_hint')}</figcaption></figure>;
}

export function TripPage({ slug }) {
  const i = useI18n(), { t, num } = i;
  const r = useApi('/api/atlas/trips/' + encodeURIComponent(slug)), info = useMapInfo();
  const [day, setDay] = useState('');
  const [active, setActive] = useState(null);
  const [view, setView] = useState(null);
  const map = useRef(null);
  useEffect(() => { setDay(''); setActive(null); }, [slug]);
  const d = r.data, trip = d && d.trip;
  useEffect(() => { if (trip) document.title = trip.title + ' — ' + t('brand'); return () => { document.title = 'My Atlas — اطلس سفرهای من'; }; }, [trip && trip.title, i.lang]);
  const mems = useMemo(() => (d ? d.memories.slice().sort((a, b) => String(a.local_date || '').localeCompare(String(b.local_date || '')) || String(a.local_time || '').localeCompare(String(b.local_time || '')) || (a.sort_order - b.sort_order)) : []), [d]);
  const days = useMemo(() => [...new Set(mems.map(m => m.local_date).filter(exactDate))].sort(), [mems]);
  const dayNo = iso => (trip && exactDate(trip.start_date) && exactDate(iso) ? dayNum(iso) - dayNum(trip.start_date) + 1 : null);
  const shown = day ? mems.filter(m => m.local_date === day) : mems;
  const numbered = useMemo(() => { let n = 0; const m = new Map(); for (const x of mems) if (x.lat != null && x.lng != null) m.set(x.id, ++n); return m; }, [mems]);
  const points = useMemo(() => shown.filter(m => numbered.has(m.id)).map(m => ({ id: m.id, lat: m.lat, lng: m.lng, n: numbered.get(m.id), title: m.title, sub: [m.place_name, m.local_time && i.time(m.local_time)].filter(Boolean).join(' · '), img: m.media[0] && (m.media[0].thumb || m.media[0].display) })), [shown, numbered, i.lang]);

  if (r.loading && !d) return <Loader />;
  if (r.error) return <ErrorState error={r.error} onRetry={r.reload} />;
  const pics = d.media.filter(x => x.display || x.thumb || x.src);
  const flight = trip.segments.find(s => s.kind === 'flight') || trip.segments[0];
  const isPublic = trip.visibility ? trip.visibility === 'public' && !trip.is_draft : !SHARE; // visitors only ever see public trips without a share link
  const select = id => { setActive(id); const el = document.getElementById('mem-' + id); if (el) el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' }); };
  const focus = m => { setActive(m.id); if (m.lat != null && map.current) map.current.flyTo(m.lat, m.lng, 14); };
  const viewItems = pics.map(x => ({ ...x, caption: x.caption || trip.title }));

  return (
    <article className="at-trip">
      <Cover trip={trip} />
      <div className="at-trip-body">
        <Reveal className="at-trip-pass">
          <BoardingPass trip={trip} />
          {flight && <FlightPath from={flight.from_code || flight.from_name} to={flight.to_code || flight.to_name} km={trip.distance_km} />}
          <ul className="at-trip-facts">
            {trip.days ? <li><CalendarDays size={15} aria-hidden="true" />{t('days_n', { n: num(trip.days) })}{trip.nights ? ' · ' + t('nights_n', { n: num(trip.nights) }) : ''}</li> : null}
            {trip.memory_count ? <li><MapPin size={15} aria-hidden="true" />{t('memories_n', { n: num(trip.memory_count) })}</li> : null}
            {trip.photo_count ? <li><Images size={15} aria-hidden="true" />{t('photos_n', { n: num(trip.photo_count) })}</li> : null}
            {trip.distance_km ? <li><RouteIcon size={15} aria-hidden="true" />{t('km_n', { n: num(trip.distance_km) })} <em className="at-est">{t('estimated')}</em></li> : null}
            {trip.coords_precision === 'approximate' && <li className="at-muted">{t('approx')}</li>}
          </ul>
        </Reveal>

        {trip.intro && <Reveal as="section" className="at-story"><h2>{t('story')}</h2><Markdown text={trip.intro} /></Reveal>}

        {trip.segments.length > 0 && <Reveal as="section" className="at-route"><h2>{t('route')}</h2>
          <ol>{trip.segments.map((s, k) => { const Ic = SEG_ICON[s.kind] || RouteIcon; const To = i.dir === 'rtl' ? ArrowLeft : ArrowRight; return (
            <li key={k}><Ic size={17} aria-hidden="true" /><span><span className="at-route-ft"><b>{s.from_name || s.from_code}</b><To size={13} aria-hidden="true" /><b>{s.to_name || s.to_code}</b></span><small>{[i.seg(s.kind), s.carrier, s.depart_date && i.date(s.depart_date), s.distance_km ? t('km_n', { n: num(s.distance_km) }) + ' (' + t('estimated') + ')' : ''].filter(Boolean).join(' · ')}</small></span></li>
          ); })}</ol>
          <A className="at-btn ghost at-replay-link" href={'/atlas/globe?replay=' + encodeURIComponent(trip.slug)}><Clapperboard size={16} aria-hidden="true" />{t('e_replay_trip')}</A>
        </Reveal>}

        {mems.length > 0 && <section className="at-journal-wrap">
          <div className="at-section-head"><h2>{t('journal')}</h2>
            {days.length > 1 && <div className="at-days" role="group" aria-label={t('date')}>
              <button type="button" className={`at-chip ${!day ? 'on' : ''}`} aria-pressed={!day} onClick={() => setDay('')}>{t('all_days')}</button>
              {days.map(x => <button key={x} type="button" className={`at-chip ${day === x ? 'on' : ''}`} aria-pressed={day === x} onClick={() => setDay(x)}>{dayNo(x) ? t('day_n', { n: num(dayNo(x)) }) : i.short(x)}</button>)}
            </div>}
          </div>
          <div className={`at-journal ${points.length ? '' : 'nomap'}`}>
            {numbered.size > 0 && <div className="at-journal-map">{info === undefined ? <Loader /> : <Suspense fallback={<Loader />}><AtlasMap ref={map} points={points} numbered cluster active={active} onSelect={select} styleUrl={info.style_url} attribution={info.attribution} height="100%" cooperative fitKey={slug + ':' + day} /></Suspense>}</div>}
            <ol className="at-journal-list">{shown.map(m => (
              <Reveal as="li" key={m.id} id={'mem-' + m.id} className={`at-mem ${active === m.id ? 'active' : ''}`}>
                <button type="button" className="at-mem-hit" onClick={() => focus(m)} aria-label={m.title}>{numbered.has(m.id) ? <span className="at-mem-n">{num(numbered.get(m.id))}</span> : <span className="at-mem-n off"><MapPin size={13} aria-hidden="true" /></span>}</button>
                {m.media[0] && (m.media[0].thumb || m.media[0].display) && <img src={m.media[0].thumb || m.media[0].display} alt="" loading="lazy" />}
                <div>
                  <p className="at-mem-when">{[dayNo(m.local_date) ? t('day_n', { n: num(dayNo(m.local_date)) }) : i.date(m.local_date, m.date_precision), m.local_time && i.time(m.local_time), m.kind && i.kind(m.kind)].filter(Boolean).join(' · ')}</p>
                  <h3><A href={'/atlas/memory/' + m.id}>{m.title}</A></h3>
                  {m.place_name && <p className="at-muted small">{m.place_name}</p>}
                  {m.body && <p className="at-mem-excerpt" dir="auto">{m.body.replace(/[#*_>`\[\]]/g, '').slice(0, 180)}{m.body.length > 180 ? '…' : ''}</p>}
                  {m.lat != null && <a className="at-link small" href={gmaps(m.lat, m.lng)} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} aria-hidden="true" />{t('open_gmaps')}</a>}
                </div>
              </Reveal>))}
            </ol>
          </div>
        </section>}

        {pics.length > 0 && <section className="at-trip-gallery"><h2>{t('gallery')}</h2>
          <div className="at-gallery">{pics.map((x, k) => <Reveal key={x.id} delay={(k % 8) * 40}><Polaroid seed={x.id} img={x.thumb || x.display} video={x.kind === 'video'} caption={x.caption} onOpen={() => setView(k)} /></Reveal>)}</div>
          <Viewer items={viewItems} index={view} onIndex={setView} onClose={() => setView(null)} />
        </section>}

        {(trip.conclusion || trip.favorite_food || trip.favorite_memory || trip.companions?.length || trip.accommodation || trip.soundtrack_url || trip.would_revisit != null) && <Reveal as="section" className="at-outro">
          {trip.conclusion && <><h2>{t('conclusion')}</h2><Markdown text={trip.conclusion} /></>}
          <dl className="at-facts">
            {trip.favorite_food && <div><dt><Utensils size={15} aria-hidden="true" />{t('fav_food')}</dt><dd dir="auto">{trip.favorite_food}</dd></div>}
            {trip.favorite_memory && <div><dt><Heart size={15} aria-hidden="true" />{t('fav_memory')}</dt><dd dir="auto">{trip.favorite_memory}</dd></div>}
            {trip.companions && trip.companions.length > 0 && <div><dt><Users size={15} aria-hidden="true" />{t('companions')}</dt><dd>{trip.companions.join(i.sep)}</dd></div>}
            {trip.accommodation && <div><dt><BedDouble size={15} aria-hidden="true" />{t('accommodation')}</dt><dd dir="auto">{trip.accommodation}</dd></div>}
            {trip.would_revisit != null && <div><dt><Star size={15} aria-hidden="true" />{t('would_revisit')}</dt><dd>{trip.would_revisit ? '✓' : '—'}</dd></div>}
            {trip.soundtrack_url && /^https:\/\//.test(trip.soundtrack_url) && <div><dt><Music size={15} aria-hidden="true" />{t('soundtrack')}</dt><dd><a className="at-link" href={trip.soundtrack_url} target="_blank" rel="noopener noreferrer nofollow">{new URL(trip.soundtrack_url).hostname}<ExternalLink size={13} aria-hidden="true" /></a></dd></div>}
          </dl>
        </Reveal>}

        {isPublic && <QrCard url={location.origin + '/atlas/trip/' + encodeURIComponent(trip.slug)} />}

        {(d.prev || d.next) && <nav className="at-prevnext" aria-label={t('prev_trip') + ' / ' + t('next_trip')}>
          {d.prev ? <A href={'/atlas/trip/' + encodeURIComponent(d.prev.slug)} className="prev"><PrevIcon size={18} aria-hidden="true" /><span><small>{t('prev_trip')}</small><b>{d.prev.title}</b></span></A> : <span />}
          {d.next ? <A href={'/atlas/trip/' + encodeURIComponent(d.next.slug)} className="next"><span><small>{t('next_trip')}</small><b>{d.next.title}</b></span><NextIcon size={18} aria-hidden="true" /></A> : <span />}
        </nav>}
      </div>
    </article>
  );
}

export function MemoryPage({ id }) {
  const i = useI18n(), { t } = i;
  const r = useApi('/api/atlas/memories/' + id), info = useMapInfo();
  const [view, setView] = useState(null);
  const d = r.data, m = d && d.memory;
  useEffect(() => { if (m) document.title = m.title + ' — ' + t('brand'); }, [m && m.title, i.lang]);
  if (r.loading && !d) return <Loader />;
  if (r.error) return <ErrorState error={r.error} onRetry={r.reload} />;
  const pics = m.media.filter(x => x.display || x.thumb || x.src), hero = pics.find(x => x.kind === 'image');
  const items = pics.map(x => ({ ...x, caption: x.caption || m.title }));
  const audio = m.media.filter(x => x.kind === 'audio' && x.src);
  return (
    <article className="at-memory">
      {d.trip && <A className="at-link at-back-link" href={'/atlas/trip/' + encodeURIComponent(d.trip.slug)}><PrevIcon size={16} aria-hidden="true" />{t('back_trip')}: {d.trip.title}</A>}
      <div className="at-memory-grid">
        <div className="at-memory-media">
          {hero ? <button type="button" className="at-memory-hero" onClick={() => setView(pics.indexOf(hero))}><img src={hero.display || hero.thumb} alt={hero.caption || m.title} /></button> : <Empty title={m.title} art="photo" />}
          {pics.length > 1 && <div className="at-thumbs">{pics.map((x, k) => <button key={x.id} type="button" onClick={() => setView(k)} aria-label={(x.caption || m.title) + ' ' + (k + 1)}>{x.thumb || x.display ? <img src={x.thumb || x.display} alt="" loading="lazy" /> : <Images size={18} aria-hidden="true" />}</button>)}</div>}
          {audio.map(x => <audio key={x.id} src={x.src} controls preload="none" />)}
        </div>
        <div className="at-memory-text">
          <p className="at-eyebrow">{[i.date(m.local_date, m.date_precision), m.local_time && i.time(m.local_time), m.kind && i.kind(m.kind)].filter(Boolean).join(' · ')}</p>
          <h1 className="at-title">{m.title}</h1>
          <ul className="at-memory-meta">
            {(m.place_name || m.city || m.country) && <li><MapPin size={15} aria-hidden="true" />{[m.place_name, m.city, i.country(m.country)].filter(Boolean).join(i.sep)}</li>}
            {m.mood && <li><Smile size={15} aria-hidden="true" />{i.mood(m.mood)}</li>}
            {(m.weather || m.temperature != null) && <li><CloudSun size={15} aria-hidden="true" />{[m.weather, m.temperature != null ? i.num(m.temperature) + '°' : ''].filter(Boolean).join(' · ')}</li>}
            {m.companions && m.companions.length > 0 && <li><Users size={15} aria-hidden="true" />{m.companions.join(i.sep)}</li>}
            {m.tags && m.tags.length > 0 && <li><Tag size={15} aria-hidden="true" />{m.tags.map(x => <span key={x} className="at-tag">{x}</span>)}</li>}
          </ul>
          <Markdown text={m.body} />
          {m.lat != null && m.lng != null && <>
            <div className="at-memory-map">{info === undefined ? <Loader /> : <Suspense fallback={<Loader />}><AtlasMap points={[{ id: m.id, lat: m.lat, lng: m.lng, n: 0, title: m.title, sub: m.place_name }]} cluster={false} styleUrl={info.style_url} attribution={info.attribution} height={260} cooperative fitKey={m.id} /></Suspense>}</div>
            <a className="at-link small" href={gmaps(m.lat, m.lng)} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} aria-hidden="true" />{t('open_gmaps')}</a>
          </>}
        </div>
      </div>
      {(d.prev || d.next) && <nav className="at-prevnext" aria-label={t('prev') + ' / ' + t('next')}>
        {d.prev ? <A href={'/atlas/memory/' + d.prev.id} className="prev"><PrevIcon size={18} aria-hidden="true" /><span><small>{t('prev')}</small><b>{d.prev.title}</b></span></A> : <span />}
        {d.next ? <A href={'/atlas/memory/' + d.next.id} className="next"><span><small>{t('next')}</small><b>{d.next.title}</b></span><NextIcon size={18} aria-hidden="true" /></A> : <span />}
      </nav>}
      <Viewer items={items} index={view} onIndex={setView} onClose={() => setView(null)} />
    </article>
  );
}
