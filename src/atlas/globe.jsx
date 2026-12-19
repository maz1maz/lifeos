// 3D globe (globe.gl / three, MIT) — loaded lazily. Countries from world-atlas 110m (Natural Earth, public domain).
// Visited / wishlist / other countries, city pins with floating cards, recorded routes as animated arcs,
// auto-rotate that pauses on interaction, offscreen and in hidden tabs; WebGL fallback; reduced motion respected.
import { useEffect, useRef, useState } from 'react';
import Globe from 'globe.gl';
import { MeshPhongMaterial, Color } from 'three';
import { feature } from 'topojson-client';
import world from 'world-atlas/countries-110m.json';
import { RotateCcw, Route, Heart, Tags, Pause, Play, Maximize2, Minimize2, Map as MapIcon } from 'lucide-react';
import { useI18n, NUMERIC_TO_A2 } from './i18n.js';
import { navigate, reducedMotion, hasWebGL, cssVar } from './api.js';
import { fmtCoord, A } from './ui.jsx';

const FEATURES = feature(world, world.objects.countries).features.map(f => ({ ...f, code: NUMERIC_TO_A2.get(f.id) || (f.properties.name === 'Kosovo' ? 'XK' : null) }));
const IDLE_MS = 9000;

function palette() {
  const light = document.documentElement.dataset.mode === 'light';
  const accent = cssVar('--g-accent', '#d8a44c');
  return {
    light, accent,
    ocean: light ? '#e9e4da' : '#0f1013',
    land: light ? 'rgba(120,108,90,.28)' : 'rgba(255,255,255,.075)',
    stroke: light ? 'rgba(60,50,35,.25)' : 'rgba(255,255,255,.12)',
    visited: accent,
    wish: light ? 'rgba(168,116,30,.30)' : 'rgba(216,164,76,.26)',
    atmo: accent,
  };
}
const hexA = (hex, a) => { const c = new Color(hex); return `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${a})`; };

export default function AtlasGlobe({ data, slugs, compact = false, height, query = '' }) {
  const i = useI18n(), { t } = i;
  const wrap = useRef(null), host = useRef(null), coords = useRef(null), g = useRef(null), idle = useRef(null);
  const [ok] = useState(hasWebGL);
  const [layers, setLayers] = useState({ routes: true, wish: true, labels: !compact });
  const [spin, setSpin] = useState(!reducedMotion());
  const [hover, setHover] = useState(null); // { name, code, visits, last, x, y }
  const [full, setFull] = useState(false);
  const spinRef = useRef(spin); spinRef.current = spin;
  const vm = useRef(new Map()), ws = useRef(new Set()), hoverRef = useRef(null);
  vm.current = new Map((data?.visited_countries || []).map(c => [c.code, c]));
  ws.current = new Set(data?.wishlist_countries || []);

  // build once
  useEffect(() => {
    if (!ok || !host.current) return;
    const p = palette();
    const globe = new Globe(host.current, { animateIn: !reducedMotion(), rendererConfig: { antialias: true, alpha: true, powerPreference: 'low-power' } });
    g.current = globe;
    globe.backgroundColor('rgba(0,0,0,0)').showAtmosphere(true).atmosphereColor(p.atmo).atmosphereAltitude(0.17)
      .globeMaterial(new MeshPhongMaterial({ color: p.ocean, shininess: 4, transparent: false }))
      .polygonsTransitionDuration(reducedMotion() ? 0 : 400).htmlTransitionDuration(0).arcsTransitionDuration(reducedMotion() ? 0 : 900)
      .htmlElementVisibilityModifier((el, vis) => { el.classList.toggle('hidden', !vis); });
    const c = globe.controls();
    c.autoRotate = spinRef.current; c.autoRotateSpeed = 0.32; c.enableDamping = true; c.dampingFactor = 0.08; c.minDistance = 160; c.maxDistance = 520;
    if (compact) { c.enableZoom = false; globe.renderer().domElement.style.touchAction = 'pan-y'; }
    const pauseSpin = () => { c.autoRotate = false; clearTimeout(idle.current); };
    const resume = () => { clearTimeout(idle.current); idle.current = setTimeout(() => { if (spinRef.current) c.autoRotate = true; }, IDLE_MS); };
    c.addEventListener('start', pauseSpin); c.addEventListener('end', resume);
    globe.onZoom(pov => { if (coords.current) coords.current.textContent = fmtCoord(pov.lat, pov.lng, i.digits); });
    // start over the most recent visited place (or Tehran)
    const last = (data?.cities || []).filter(x => !x.planned).sort((a, b) => String(b.last_date || '').localeCompare(String(a.last_date || '')))[0];
    globe.pointOfView({ lat: last ? last.lat : 32, lng: last ? last.lng : 53, altitude: compact ? 2.1 : 2.3 }, 0);
    // size + pause when offscreen / tab hidden
    const ro = new ResizeObserver(() => { const r = host.current.getBoundingClientRect(); globe.width(r.width).height(r.height); });
    ro.observe(host.current);
    let onScreen = true;
    const io = new IntersectionObserver(es => { onScreen = es[0].isIntersecting; sync(); }, { threshold: 0.02 });
    io.observe(host.current);
    const sync = () => { if (onScreen && !document.hidden) globe.resumeAnimation(); else globe.pauseAnimation(); };
    document.addEventListener('visibilitychange', sync);
    // theme switch → recolour
    const mo = new MutationObserver(() => recolour());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    return () => { ro.disconnect(); io.disconnect(); mo.disconnect(); document.removeEventListener('visibilitychange', sync); clearTimeout(idle.current); try { globe._destructor(); } catch (e) {} if (host.current) host.current.textContent = ''; g.current = null; };
  }, [ok]);

  function recolour() {
    const globe = g.current; if (!globe) return;
    const p = palette();
    globe.globeMaterial().color = new Color(p.ocean);
    globe.atmosphereColor(p.atmo);
    const visitedMap = vm.current, wishSet = ws.current;
    globe.polygonCapColor(f => visitedMap.has(f.code) ? hexA(p.visited, f === hoverRef.current ? 0.95 : 0.72) : wishSet.has(f.code) ? p.wish : f === hoverRef.current ? hexA(p.accent, 0.18) : p.land)
      .polygonSideColor(() => 'rgba(0,0,0,0)').polygonStrokeColor(() => p.stroke)
      .polygonAltitude(f => (f === hoverRef.current ? 0.022 : visitedMap.has(f.code) ? 0.011 : 0.006));
  }

  // data layers
  useEffect(() => {
    const globe = g.current; if (!globe || !data) return;
    const keep = x => !slugs || (x.trips || []).some(tr => slugs.has(tr.slug));
    globe.polygonsData(FEATURES).onPolygonHover(f => {
      hoverRef.current = f; recolour();
      if (!f || !f.code) { setHover(null); return; }
      const v = vm.current.get(f.code);
      setHover(h => ({ x: h ? h.x : 0, y: h ? h.y : 0, code: f.code, name: i.country(f.code), visits: v ? v.visits : 0, last: v ? v.last_date : null, wish: ws.current.has(f.code) }));
    }).onPolygonClick(f => { if (f && f.code && vm.current.has(f.code)) navigate('/atlas/globe?country=' + f.code); });
    recolour();
    const cities = (data.cities || []).filter(keep).map(c => ({ ...c, _type: 'city' }));
    const wish = layers.wish ? (data.wishlist || []).filter(w => w.lat != null && w.lng != null).map(w => ({ ...w, _type: 'wish' })) : [];
    declutter([...cities, ...wish]);
    globe.htmlElementsData([...cities, ...wish]).htmlLat('lat').htmlLng('lng').htmlAltitude(0.016).htmlElement(d => marker(d, i, t));
    const routes = layers.routes ? (data.routes || []).filter(r => !slugs || slugs.has(r.trip_slug)) : [];
    const p = palette(), still = reducedMotion();
    globe.arcsData(routes).arcStartLat(r => r.from.lat).arcStartLng(r => r.from.lng).arcEndLat(r => r.to.lat).arcEndLng(r => r.to.lng)
      .arcColor(r => (r.planned ? [hexA(p.accent, 0.25), hexA(p.accent, 0.5)] : [hexA(p.accent, 0.35), p.accent])).arcStroke(0.45).arcAltitudeAutoScale(0.42)
      .arcDashLength(still ? 1 : 0.45).arcDashGap(still ? 0 : 0.18).arcDashInitialGap(r => (still ? 0 : (r.distance_km % 7) / 7)).arcDashAnimateTime(still ? 0 : 2800);
  }, [data, slugs, layers.routes, layers.wish, i.lang]);

  useEffect(() => { const c = g.current && g.current.controls(); if (c) c.autoRotate = spin; }, [spin]);
  useEffect(() => { const f = () => setFull(document.fullscreenElement === wrap.current); document.addEventListener('fullscreenchange', f); return () => document.removeEventListener('fullscreenchange', f); }, []);

  if (!ok) return <div className="at-globe-off" style={{ height }}><p>{t('webgl_off')}</p><A className="at-btn" href={'/atlas/map' + query}>{t('to_2d')}</A></div>;

  const toggle = k => setLayers(s => ({ ...s, [k]: !s[k] }));
  const reset = () => { const globe = g.current; if (!globe) return; globe.pointOfView({ lat: 32, lng: 53, altitude: 2.3 }, reducedMotion() ? 0 : 1200); };
  const fullscreen = () => { if (document.fullscreenElement) document.exitFullscreen(); else wrap.current.requestFullscreen?.(); };
  const move = e => { const r = wrap.current.getBoundingClientRect(); const x = e.clientX - r.left, y = e.clientY - r.top; setHover(h => (h ? { ...h, x, y } : h)); };
  return (
    <div ref={wrap} className={`at-globe ${compact ? 'compact' : ''} ${layers.labels ? 'labels' : ''}`} style={{ height }} onPointerMove={move} onPointerLeave={() => setHover(null)}>
      <div className="at-globe-glow" aria-hidden="true" />
      <div ref={host} className="at-globe-canvas" role="img" aria-label={t('v_globe') + ' — ' + t('s_countries') + ': ' + i.num(vm.current.size)} />
      <div className="at-globe-coords" dir="ltr" aria-hidden="true" ref={coords} />
      {hover && hover.code && <div className="at-float-card country" style={{ transform: `translate(${hover.x + 14}px, ${hover.y + 14}px)` }} aria-hidden="true">
        <b>{hover.name}</b>
        <small>{hover.visits ? `${t('visited')} · ${t('visits_n', { n: i.num(hover.visits) })}${hover.last ? ' · ' + i.date(hover.last) : ''}` : hover.wish ? t('wish') : ''}</small>
      </div>}
      {!compact && <div className="at-globe-tools" role="toolbar" aria-label={t('v_globe')}>
        <button type="button" className="at-icon" onClick={reset} title={t('reset_view')} aria-label={t('reset_view')}><RotateCcw size={17} /></button>
        <button type="button" className={`at-icon ${layers.routes ? 'on' : ''}`} aria-pressed={layers.routes} onClick={() => toggle('routes')} title={t('routes')} aria-label={t('routes')}><Route size={17} /></button>
        <button type="button" className={`at-icon ${layers.wish ? 'on' : ''}`} aria-pressed={layers.wish} onClick={() => toggle('wish')} title={t('wishlist_layer')} aria-label={t('wishlist_layer')}><Heart size={17} /></button>
        <button type="button" className={`at-icon ${layers.labels ? 'on' : ''}`} aria-pressed={layers.labels} onClick={() => toggle('labels')} title={t('labels')} aria-label={t('labels')}><Tags size={17} /></button>
        <button type="button" className="at-icon" aria-pressed={!spin} onClick={() => setSpin(s => !s)} title={spin ? t('pause_rotation') : t('resume_rotation')} aria-label={spin ? t('pause_rotation') : t('resume_rotation')}>{spin ? <Pause size={17} /> : <Play size={17} />}</button>
        <button type="button" className="at-icon" onClick={fullscreen} title={full ? t('exit_fullscreen') : t('fullscreen')} aria-label={full ? t('exit_fullscreen') : t('fullscreen')}>{full ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button>
        <A className="at-icon" href={'/atlas/map' + query} title={t('to_2d')} aria-label={t('to_2d')}><MapIcon size={17} /></A>
      </div>}
    </div>
  );
}

// detail 5 — city pin with a floating location card (DOM built with textContent: nothing from the data is parsed as HTML)
// pins closer than ~350 km share one label: the most visited/recent keeps it, the rest show theirs on hover
function declutter(list) {
  const km = (a, b) => { const r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r; const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2; return 12742 * Math.asin(Math.min(1, Math.sqrt(h))); };
  const order = [...list].sort((a, b) => (a._type === 'wish') - (b._type === 'wish') || (b.visits || 0) - (a.visits || 0) || String(b.last_date || '').localeCompare(String(a.last_date || '')));
  const kept = [];
  for (const d of order) { d._nolabel = kept.some(k => km(k, d) < 350); if (!d._nolabel) kept.push(d); }
}
function marker(d, i, t) {
  const el = document.createElement(d._type === 'wish' ? 'span' : 'button');
  el.dir = i.dir;
  el.className = 'at-pin ' + (d._type === 'wish' ? 'wish' : d.planned ? 'planned' : 'visited') + (d.favorite ? ' fav' : '') + (d._nolabel ? ' nolabel' : '');
  const name = d.city || i.country(d.country);
  if (d._type !== 'wish') { el.type = 'button'; el.setAttribute('aria-label', name + ' — ' + i.country(d.country)); }
  const dot = document.createElement('i'); el.appendChild(dot);
  const label = document.createElement('em'); label.className = 'at-pin-label'; label.textContent = name; el.appendChild(label);
  const card = document.createElement('span'); card.className = 'at-float-card';
  const cover = d.cover && (d.cover.thumb || d.cover.display) || d.cover;
  if (typeof cover === 'string') { const img = document.createElement('img'); img.src = cover; img.alt = ''; img.loading = 'lazy'; card.appendChild(img); }
  const head = document.createElement('b');
  const code = d.country && d.country.code;
  if (code && /^[A-Z]{2}$/.test(code)) { const f = document.createElement('img'); f.className = 'at-flag'; f.src = `/atlas-app/flags/${code}.svg`; f.alt = ''; f.width = 18; f.height = 12; head.appendChild(f); }
  head.appendChild(document.createTextNode(' ' + name)); card.appendChild(head);
  const sub = document.createElement('small');
  sub.textContent = d._type === 'wish' ? [t('wish'), d.target_year ? i.digits(d.target_year) : ''].filter(Boolean).join(' · ')
    : [i.country(d.country), d.planned ? t('planned') : t('visits_n', { n: i.num(d.visits) }), d.last_date ? i.date(d.last_date, /^\d{4}$/.test(d.last_date) ? 'year' : 'day') : ''].filter(Boolean).join(' · ');
  card.appendChild(sub);
  el.appendChild(card);
  if (d._type !== 'wish') {
    el.addEventListener('click', e => {
      e.stopPropagation();
      const trips = d.trips || [];
      if (trips.length === 1) navigate('/atlas/trip/' + encodeURIComponent(trips[0].slug));
      else navigate('/atlas/globe?city=' + encodeURIComponent(d.city || '') + (code ? '&country=' + code : ''));
    });
  }
  return el;
}
