// Shared pieces of the public atlas: flags, loader, counters, reveal, polaroid, boarding pass, ring, sheet, viewer, markdown.
import { useEffect, useRef, useState, useId, Fragment } from 'react';
import { ChevronLeft, ChevronRight, X, Plane, MapPin, Star, Images, Film, Camera } from 'lucide-react';
import { useI18n } from './i18n.js';
import { onLink, reducedMotion, seeded } from './api.js';

export const A = ({ href, children, onClick, ...p }) => <a href={href} onClick={e => { if (onClick) onClick(e); onLink(e); }} {...p}>{children}</a>;

// RTL rule (CLAUDE.md): "previous" sits on the right with a right-pointing arrow in Persian; DOM order is prev → next
export function PrevIcon(p) { const { dir } = useI18n(); return dir === 'rtl' ? <ChevronRight {...p} /> : <ChevronLeft {...p} />; }
export function NextIcon(p) { const { dir } = useI18n(); return dir === 'rtl' ? <ChevronLeft {...p} /> : <ChevronRight {...p} />; }

export function Flag({ code, size = 18, title }) {
  if (!code || !/^[A-Z]{2}$/.test(code)) return null;
  return <img className="at-flag" src={`/atlas-app/flags/${code}.svg`} width={Math.round(size * 1.5)} height={size} alt={title || ''} loading="lazy" decoding="async" />;
}

// detail 15 — airplane flying over a dotted route
export function Loader({ label }) {
  const { t } = useI18n();
  return (
    <div className="at-loader" role="status" aria-live="polite">
      <svg viewBox="0 0 220 70" aria-hidden="true">
        <path className="at-loader-route" d="M10 58 Q110 -8 210 58" />
        <circle cx="10" cy="58" r="4" className="at-loader-pin" /><circle cx="210" cy="58" r="4" className="at-loader-pin" />
        <g className="at-loader-plane"><path d="M0 0 l12 4 l-12 4 l3 -4 z" /></g>
      </svg>
      <span>{label || t('loading')}</span>
    </div>
  );
}

// detail 6 — counter that runs up once when it becomes visible (transform-free; text only, rAF, skipped on reduced motion)
export function CountUp({ value, decimals = 0, className }) {
  const { num } = useI18n(), ref = useRef(null), [shown, setShown] = useState(reducedMotion() ? value : 0);
  useEffect(() => {
    if (value == null) return;
    if (reducedMotion()) { setShown(value); return; }
    let raf, started = false;
    const run = () => { const t0 = performance.now(), dur = 1200; const step = now => { const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); setShown(value * e); if (k < 1) raf = requestAnimationFrame(step); }; raf = requestAnimationFrame(step); };
    const io = new IntersectionObserver(es => { if (!started && es.some(x => x.isIntersecting)) { started = true; run(); io.disconnect(); } }, { threshold: 0.3 });
    if (ref.current) io.observe(ref.current);
    return () => { io.disconnect(); cancelAnimationFrame(raf); };
  }, [value]);
  return <span ref={ref} className={className}>{value == null ? '—' : num(decimals ? Number(shown.toFixed(decimals)) : Math.round(shown))}</span>;
}

// detail 1 — coordinates readout; `setRef` lets the globe update it without re-rendering React
export function fmtCoord(lat, lng, digits) {
  const a = Math.abs(lat).toFixed(2), b = Math.abs(lng).toFixed(2);
  return digits(`${a}°${lat >= 0 ? 'N' : 'S'}  ${b}°${lng >= 0 ? 'E' : 'W'}`);
}

// detail 16 — reveal on scroll (opacity/transform only)
export function Reveal({ as: Tag = 'div', className = '', children, delay = 0, ...p }) {
  const ref = useRef(null), [on, setOn] = useState(false);
  useEffect(() => {
    if (reducedMotion() || !('IntersectionObserver' in window)) { setOn(true); return; }
    const io = new IntersectionObserver(es => { if (es.some(x => x.isIntersecting)) { setOn(true); io.disconnect(); } }, { rootMargin: '0px 0px -8% 0px' });
    if (ref.current) io.observe(ref.current);
    return () => io.disconnect();
  }, []);
  return <Tag ref={ref} className={`at-reveal ${on ? 'on' : ''} ${className}`} style={delay ? { transitionDelay: delay + 'ms' } : undefined} {...p}>{children}</Tag>;
}

// detail 13 — polaroid with a deterministic tilt (same photo → same angle on every visit)
export function Polaroid({ img, caption, sub, href, onOpen, seed, video }) {
  const tilt = ((seeded(seed || img || caption) * 7) - 3.5).toFixed(2);
  const body = (
    <>
      <span className="at-pol-img">{img ? <img src={img} alt={caption || ''} loading="lazy" decoding="async" /> : <span className="at-noimg"><Camera size={26} aria-hidden="true" /></span>}{video && <Film className="at-pol-video" size={18} aria-hidden="true" />}</span>
      {(caption || sub) && <span className="at-pol-cap"><b dir="auto">{caption}</b>{sub && <small>{Array.isArray(sub) ? sub.filter(Boolean).map((x, k) => <Fragment key={k}>{k ? ' · ' : ''}<bdi>{x}</bdi></Fragment>) : sub}</small>}</span>}
    </>
  );
  const style = { '--tilt': tilt + 'deg' };
  if (onOpen) return <button type="button" className="at-polaroid" style={style} onClick={onOpen}>{body}</button>;
  if (href) return <A href={href} className="at-polaroid" style={style}>{body}</A>;
  return <div className="at-polaroid" style={style}>{body}</div>;
}

// detail 12 — boarding-pass trip card with perforations
export function BoardingPass({ trip, compact }) {
  const i = useI18n(), { t, num, digits } = i;
  const from = trip.departure_code || '', to = trip.arrival_code || (trip.country ? trip.country.code : '');
  const cover = trip.cover && (trip.cover.thumb || trip.cover.display);
  const stub = (trip.city || i.country(trip.country) || '').slice(0, 14);
  return (
    <A href={`/atlas/trip/${encodeURIComponent(trip.slug)}`} className={`at-pass ${compact ? 'compact' : ''}`} aria-label={`${trip.title} — ${i.country(trip.country)}`}>
      <span className="at-pass-main">
        <span className="at-pass-head"><Plane size={14} aria-hidden="true" /><span>{t('boarding')}</span><span className="at-pass-no" dir="ltr">{trip.trip_number ? '#' + String(trip.trip_number).padStart(3, '0') : ''}</span></span>
        <span className="at-pass-route" dir="ltr">
          <span><b>{from || '···'}</b><small>{t('from')}</small></span>
          <span className="at-pass-line" aria-hidden="true"><i /><Plane size={14} /></span>
          <span><b>{to || '···'}</b><small>{t('to')}</small></span>
        </span>
        <span className="at-pass-title"><Flag code={trip.country && trip.country.code} size={14} />{trip.title}</span>
        <span className="at-pass-meta">
          <span><small>{t('date')}</small>{i.range(trip.start_date, trip.end_date, trip.date_precision)}</span>
          {trip.days ? <span><small>{t('duration')}</small>{t('days_n', { n: num(trip.days) })}</span> : null}
          {trip.distance_km ? <span><small>{t('s_km')}</small>{num(trip.distance_km)} <em className="at-est">{t('estimated')}</em></span> : null}
        </span>
      </span>
      <span className="at-pass-stub">
        {cover ? <img src={cover} alt="" loading="lazy" decoding="async" /> : <span className="at-pass-city" style={{ '--len': Math.max(6, stub.length) }} dir="auto">{stub}</span>}
        <span className="at-pass-counts">
          {trip.photo_count ? <span><Images size={12} aria-hidden="true" />{num(trip.photo_count)}</span> : null}
          {trip.memory_count ? <span><MapPin size={12} aria-hidden="true" />{num(trip.memory_count)}</span> : null}
          {trip.rating ? <span><Star size={12} aria-hidden="true" />{digits(trip.rating)}</span> : null}
        </span>
      </span>
    </A>
  );
}

// detail 10 — world progress ring
export function ProgressRing({ value = 0, size = 132, label, sub }) {
  const { num, lang } = useI18n(), r = 52, c = 2 * Math.PI * r, v = Math.max(0, Math.min(100, value));
  return (
    <figure className="at-ring" style={{ width: size, height: size }}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r={r} className="at-ring-bg" />
        <circle cx="60" cy="60" r={r} className="at-ring-fg" style={{ '--c': c, '--o': c * (1 - v / 100) }} strokeDasharray={c} transform="rotate(-90 60 60)" />
      </svg>
      <figcaption><b>{num(v, { maximumFractionDigits: 1 })}{lang === 'en' ? '%' : '٪'}</b>{label && <small>{label}</small>}{sub && <small>{sub}</small>}</figcaption>
    </figure>
  );
}

// detail 2 — flight path with a small airplane (SVG; still on reduced motion)
export function FlightPath({ from, to, km }) {
  const { t, num } = useI18n(), id = useId().replace(/:/g, ''), still = reducedMotion();
  return (
    <div className="at-flight" dir="ltr">
      <b>{from || '···'}</b>
      <svg viewBox="0 0 300 80" preserveAspectRatio="none" aria-hidden="true">
        <path id={'fp' + id} d="M8 70 Q150 -14 292 70" className="at-flight-route" />
        <g className="at-flight-plane">
          <path d="M-7 -4 L7 0 L-7 4 L-4 0 Z" />
          {still ? null : <animateMotion dur="4.5s" repeatCount="indefinite" rotate="auto" keyPoints="0;1" keyTimes="0;1" calcMode="spline" keySplines=".45 0 .55 1"><mpath href={'#fp' + id} /></animateMotion>}
        </g>
      </svg>
      <b>{to || '···'}</b>
      {km ? <small dir="auto">{t('km_n', { n: num(km) })} · {t('estimated')}</small> : null}
    </div>
  );
}

export function Stars({ value }) {
  if (!value) return null;
  return <span className="at-stars" aria-label={value + '/5'}>{[1, 2, 3, 4, 5].map(n => <Star key={n} size={14} className={n <= value ? 'on' : ''} aria-hidden="true" />)}</span>;
}

// detail 19 — empty state for the first trip (and other empties)
export function Empty({ title, text, children, art = 'globe' }) {
  return (
    <div className="at-empty">
      <svg viewBox="0 0 120 120" aria-hidden="true" className={'at-empty-art ' + art}>
        <circle cx="60" cy="60" r="44" className="g" /><ellipse cx="60" cy="60" rx="18" ry="44" className="m" /><ellipse cx="60" cy="60" rx="44" ry="14" className="m" />
        <path d="M60 22 c-9 0 -16 7 -16 16 c0 12 16 28 16 28 s16 -16 16 -28 c0 -9 -7 -16 -16 -16z" className="pin" /><circle cx="60" cy="38" r="5" className="dot" />
      </svg>
      <h2>{title}</h2>{text && <p>{text}</p>}{children}
    </div>
  );
}

export function ErrorState({ error, onRetry }) {
  const { t } = useI18n();
  if (error && error.status === 404) return <Empty title={t('not_found')}><A className="at-btn" href="/atlas">{t('back_home')}</A></Empty>;
  return <Empty title={t('error_title')} text={error && error.message}>{onRetry && <button type="button" className="at-btn" onClick={onRetry}>{t('retry')}</button>}</Empty>;
}

export function Segmented({ value, options, onChange, label }) {
  return (
    <div className="at-seg" role="tablist" aria-label={label}>
      {options.map(o => <button key={o.value} type="button" role="tab" aria-selected={value === o.value} className={value === o.value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.icon}{o.label}</button>)}
    </div>
  );
}

// focus trap + Escape + restore focus, shared by the sheet and the viewer
function useDialog(open, onClose, ref) {
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement, el = ref.current;
    const sel = 'button,[href],input,select,textarea,video,[tabindex]:not([tabindex="-1"])';
    (el && (el.querySelector('[data-autofocus]') || el.querySelector(sel)) || el)?.focus();
    const key = e => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
      if (e.key !== 'Tab' || !el) return;
      const f = [...el.querySelectorAll(sel)].filter(x => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    };
    document.addEventListener('keydown', key);
    const ov = document.body.style.overflow; document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', key); document.body.style.overflow = ov; if (prev && prev.focus) prev.focus(); };
  }, [open]);
}

// detail 20 — bottom sheet (mobile) / centered card (desktop), drag the handle down to dismiss
export function Sheet({ open, onClose, title, children }) {
  const { t } = useI18n(), ref = useRef(null), drag = useRef(null), [dy, setDy] = useState(0);
  useDialog(open, onClose, ref);
  useEffect(() => { if (open) setDy(0); }, [open]);
  if (!open) return null;
  const down = e => { drag.current = { y: e.clientY, id: e.pointerId }; e.currentTarget.setPointerCapture(e.pointerId); };
  const move = e => { if (drag.current) setDy(Math.max(0, e.clientY - drag.current.y)); };
  const up = () => { if (!drag.current) return; drag.current = null; if (dy > 110) onClose(); else setDy(0); };
  return (
    <div className="at-sheet-bg" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`at-sheet ${dy ? 'dragging' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} style={dy ? { transform: `translateY(${dy}px)` } : undefined}>
        <div className="at-sheet-handle" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} aria-hidden="true" title={t('drag_close')}><i /></div>
        <div className="at-sheet-head"><h2>{title}</h2><button type="button" className="at-icon" onClick={onClose} aria-label={t('close')}><X size={18} /></button></div>
        <div className="at-sheet-body">{children}</div>
      </div>
    </div>
  );
}

// detail 14 — fullscreen media viewer: keyboard, swipe, focus trap, captions, counter
export function Viewer({ items, index, onClose, onIndex }) {
  const i = useI18n(), ref = useRef(null), sw = useRef(null);
  const open = index != null && items && items[index];
  useDialog(!!open, onClose, ref);
  useEffect(() => {
    if (!open) return;
    const k = e => { if (e.key === 'ArrowLeft') go(i.dir === 'rtl' ? 1 : -1); else if (e.key === 'ArrowRight') go(i.dir === 'rtl' ? -1 : 1); };
    document.addEventListener('keydown', k); return () => document.removeEventListener('keydown', k);
  });
  if (!open) return null;
  const n = items.length, cur = items[index];
  function go(d) { if (n > 1) onIndex((index + d + n) % n); }
  const start = e => { sw.current = e.touches[0].clientX; };
  const end = e => { if (sw.current == null) return; const dx = e.changedTouches[0].clientX - sw.current; sw.current = null; if (Math.abs(dx) > 50) go((dx < 0) === (i.dir === 'rtl') ? -1 : 1); };
  return (
    <div className="at-viewer" ref={ref} role="dialog" aria-modal="true" aria-label={i.t('viewer')} onTouchStart={start} onTouchEnd={end}>
      <div className="at-viewer-top">
        <span className="at-viewer-count">{i.num(index + 1)} {i.t('of')} {i.num(n)}</span>
        <button type="button" className="at-icon" onClick={onClose} aria-label={i.t('close')} data-autofocus><X size={20} /></button>
      </div>
      <div className="at-viewer-stage" key={cur.id || index}>
        {cur.kind === 'video' ? (cur.src ? <video src={cur.src} controls playsInline preload="metadata" /> : null) : <img src={cur.display || cur.thumb} alt={cur.caption || ''} />}
      </div>
      {n > 1 && <div className="at-viewer-nav"><button type="button" className="at-icon" onClick={() => go(-1)} aria-label={i.t('prev')}><PrevIcon size={22} /></button><button type="button" className="at-icon" onClick={() => go(1)} aria-label={i.t('next')}><NextIcon size={22} /></button></div>}
      {(cur.caption || cur.sub) && <p className="at-viewer-cap">{cur.caption}{cur.sub && <small>{cur.sub}</small>}</p>}
    </div>
  );
}

// safe Markdown subset → React nodes (no innerHTML): # headings, paragraphs, - lists, > quotes, **bold**, *italic*, [link](https://…)
function inline(text, key) {
  const out = [], re = /(\*\*([^*]+)\*\*|\*([^*]+)\*|_([^_]+)_|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0, m, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2]) out.push(<strong key={key + 'b' + k++}>{m[2]}</strong>);
    else if (m[3] || m[4]) out.push(<em key={key + 'i' + k++}>{m[3] || m[4]}</em>);
    else if (m[5]) out.push(<a key={key + 'a' + k++} href={m[6]} target="_blank" rel="noopener noreferrer nofollow">{m[5]}</a>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
export function Markdown({ text, className = 'at-md' }) {
  if (!text) return null;
  const blocks = String(text).replace(/\r/g, '').split(/\n{2,}/), out = [];
  blocks.forEach((b, bi) => {
    const lines = b.split('\n');
    if (lines.every(l => /^\s*[-*]\s+/.test(l))) out.push(<ul key={bi}>{lines.map((l, li) => <li key={li}>{inline(l.replace(/^\s*[-*]\s+/, ''), bi + '-' + li)}</li>)}</ul>);
    else if (lines.every(l => /^>\s?/.test(l))) out.push(<blockquote key={bi}>{lines.map((l, li) => <Fragment key={li}>{li ? <br /> : null}{inline(l.replace(/^>\s?/, ''), bi + '-' + li)}</Fragment>)}</blockquote>);
    else if (/^#{1,3}\s/.test(lines[0]) && lines.length === 1) { const lv = lines[0].match(/^#+/)[0].length; const H = lv === 1 ? 'h3' : lv === 2 ? 'h4' : 'h5'; out.push(<H key={bi}>{inline(lines[0].replace(/^#+\s/, ''), bi)}</H>); }
    else out.push(<p key={bi}>{lines.map((l, li) => <Fragment key={li}>{li ? <br /> : null}{inline(l, bi + '-' + li)}</Fragment>)}</p>);
  });
  return <div className={className} dir="auto">{out}</div>;
}
