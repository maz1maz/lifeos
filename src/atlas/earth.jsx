// Zoomable Earth (MapLibre GL globe projection, BSD-3) — one surface from space down to streets.
// Colourful OpenFreeMap "liberty" vector style (© OpenStreetMap contributors) with country, province and city detail;
// visited countries painted in their own colours (world-atlas 50m, Natural Earth, public domain), wishlist outlined,
// city pins with labels, recorded routes as great-circle arcs with moving dashes, a zoom-level breadcrumb,
// globe ↔ flat switch, auto-rotate that pauses on interaction, and the journey replay (Phase 4).
import { useEffect, useRef, useState, useCallback } from 'react';
import { feature } from 'topojson-client';
import world from 'world-atlas/countries-50m.json';
import { RotateCcw, Route, Heart, Tags, Pause, Play, Maximize2, Minimize2, Plus, Minus, Globe2, Map as MapIcon, Clapperboard, X, FastForward } from 'lucide-react';
import { useI18n, NUMERIC_TO_A2 } from './i18n.js';
import { navigate, reducedMotion, hasWebGL, seeded } from './api.js';
import { A } from './ui.jsx';
import maplibregl, { ensureRtl, localise, OFM, arc } from './mapcore.js';

const COUNTRIES = feature(world, world.objects.countries).features.map(f => ({ ...f, properties: { ...f.properties, code: NUMERIC_TO_A2.get(f.id) || (f.properties.name === 'Kosovo' ? 'XK' : '') } }));
const COLORS = ['#ff6b6b', '#ff922b', '#fcc419', '#51cf66', '#20c997', '#22b8cf', '#4dabf7', '#748ffc', '#cc5de8', '#f06595'];
const colorOf = code => COLORS[Math.floor(seeded('c:' + code) * COLORS.length)];
const ROUTE_A = '#ffd43b', ROUTE_B = '#f06595';
const IDLE_MS = 9000, OWN = ['ea-countries', 'ea-routes', 'ea-cities', 'ea-wish', 'ea-trail', 'ea-plane'];
const HOME_CENTER = [53, 28];
// zoom at which the globe fills ~82% of the smaller side (globe diameter ≈ 155·2^z px)
const homeZoom = el => { const r = el ? el.getBoundingClientRect() : { width: 600, height: 600 }; return Math.max(0.6, Math.min(2.6, Math.log2(0.82 * Math.min(r.width, r.height) / 155))); };

function bboxOf(geom) {
  let w = 180, s = 90, e = -180, n = -90;
  const walk = c => { if (typeof c[0] === 'number') { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]); } else c.forEach(walk); };
  // countries that straddle the antimeridian (Russia, Fiji…) keep their largest polygon only
  if (geom.type === 'MultiPolygon') {
    const area = p => { let a = 0; const r = p[0]; for (let k = 0; k < r.length - 1; k++) a += r[k][0] * r[k + 1][1] - r[k + 1][0] * r[k][1]; return Math.abs(a); };
    walk([...geom.coordinates].sort((x, y) => area(y) - area(x))[0]);
  } else walk(geom.coordinates);
  return [[w, s], [e, n]];
}
const fc = features => ({ type: 'FeatureCollection', features });
const pt = (lng, lat, props = {}) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties: props });
const line = (coords, props = {}) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: props });

export default function Earth({ data, slugs, height, query = '', replay = null, onReplayEnd }) {
  const i = useI18n(), { t } = i;
  const wrap = useRef(null), host = useRef(null), map = useRef(null), popup = useRef(null), idle = useRef(null), spinRaf = useRef(0), dashT = useRef(0);
  const [ok] = useState(hasWebGL);
  const [failed, setFailed] = useState(false), [ready, setReady] = useState(0), [full, setFull] = useState(false);
  const [layers, setLayers] = useState({ routes: true, wish: true, labels: true });
  const [globe, setGlobe] = useState(true), [spin, setSpin] = useState(!reducedMotion());
  const [crumb, setCrumb] = useState({ level: 0, country: null });
  const [hover, setHover] = useState(null);
  const [show, setShow] = useState(null); // replay state for the overlay
  const spinRef = useRef(spin); spinRef.current = spin;
  const busy = useRef(false); // user or replay is driving the camera
  const latest = useRef({}); latest.current = { data, slugs, layers };

  // build once per language (labels are localised into the style)
  useEffect(() => {
    if (!ok || !host.current) return;
    ensureRtl();
    let m;
    try {
      m = new maplibregl.Map({ container: host.current, style: OFM + 'liberty', center: HOME_CENTER, zoom: homeZoom(host.current), attributionControl: false, maxPitch: 60, fadeDuration: reducedMotion() ? 0 : 250, renderWorldCopies: false });
    } catch (e) { setFailed(true); return; }
    map.current = m;
    m.addControl(new maplibregl.AttributionControl({ compact: true }), i.dir === 'rtl' ? 'bottom-left' : 'bottom-right');
    m.once('load', () => { const a = host.current && host.current.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show'); if (a) a.classList.remove('maplibregl-compact-show'); });
    m.on('error', e => { if (e && e.error && /style|Failed to fetch/i.test(String(e.error.message || '')) && !m.isStyleLoaded()) setFailed(true); });
    m.on('style.load', () => {
      try { m.setProjection({ type: 'globe' }); } catch (e) {}
      try { m.setSky({ 'sky-color': '#0b1f44', 'horizon-color': '#8ec5ff', 'fog-color': '#d6ecff', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.8, 'fog-ground-blend': 0.6, 'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0] }); } catch (e) {}
      localise(m, i.lang, OWN);
      addLayers(m);
      setReady(n => n + 1);
    });
    // interaction pauses the spin; it resumes after a quiet spell
    const hold = () => { busy.current = true; clearTimeout(idle.current); };
    const release = () => { clearTimeout(idle.current); idle.current = setTimeout(() => { busy.current = false; }, IDLE_MS); };
    m.on('mousedown', hold); m.on('touchstart', hold); m.on('wheel', () => { hold(); release(); });
    m.on('mouseup', release); m.on('touchend', release);
    m.on('moveend', () => updateCrumb(m));
    m.on('click', 'ea-city-dot', e => { e.preventDefault(); openCity(m, e.features[0]); });
    m.on('click', 'ea-country-hit', e => {
      if (e.defaultPrevented) return;
      const f = e.features[0]; if (!f || !f.properties.visited) return;
      const src = COUNTRIES.find(c => c.properties.code === f.properties.code); if (!src) return;
      m.fitBounds(bboxOf(src.geometry), { padding: 48, maxZoom: 6, duration: reducedMotion() ? 0 : 1600, essential: true });
    });
    m.on('mousemove', 'ea-country-hit', e => {
      const f = e.features[0]; if (!f) return;
      m.getCanvas().style.cursor = f.properties.visited ? 'pointer' : '';
      const r = host.current.getBoundingClientRect();
      setHover({ code: f.properties.code, x: e.originalEvent.clientX - r.left, y: e.originalEvent.clientY - r.top });
    });
    m.on('mouseleave', 'ea-country-hit', () => { m.getCanvas().style.cursor = ''; setHover(null); });
    m.on('mouseenter', 'ea-city-dot', () => { m.getCanvas().style.cursor = 'pointer'; setHover(null); });
    m.on('mouseleave', 'ea-city-dot', () => { m.getCanvas().style.cursor = ''; });

    // slow spin while zoomed out and idle; moving dashes on the routes
    let last = performance.now();
    const tick = now => {
      const dt = Math.min(64, now - last); last = now;
      if (spinRef.current && !busy.current && !document.hidden && m.getZoom() < 3.2 && !m.isMoving()) {
        const c = m.getCenter(); m.jumpTo({ center: [c.lng - dt * 0.0035, c.lat] });
      }
      if (!reducedMotion() && m.getLayer('ea-routes-dash')) {
        dashT.current += dt;
        const step = Math.floor(dashT.current / 90) % DASHES.length;
        if (step !== m._eaDash) { m._eaDash = step; m.setPaintProperty('ea-routes-dash', 'line-dasharray', DASHES[step]); }
      }
      spinRaf.current = requestAnimationFrame(tick);
    };
    spinRaf.current = requestAnimationFrame(tick);
    const ro = new ResizeObserver(() => m.resize()); ro.observe(host.current);
    const fs = () => { setFull(document.fullscreenElement === wrap.current); setTimeout(() => m.resize(), 50); };
    document.addEventListener('fullscreenchange', fs);
    return () => { cancelAnimationFrame(spinRaf.current); clearTimeout(idle.current); ro.disconnect(); document.removeEventListener('fullscreenchange', fs); popup.current && popup.current.remove(); m.remove(); map.current = null; };
  }, [ok, i.lang]);

  function firstSymbol(m) { return (m.getStyle().layers || []).find(l => l.type === 'symbol')?.id; }

  function addLayers(m) {
    const below = firstSymbol(m), font = ['Noto Sans Bold'];
    m.addSource('ea-countries', { type: 'geojson', data: fc([]), generateId: true });
    m.addLayer({ id: 'ea-country-hit', type: 'fill', source: 'ea-countries', paint: { 'fill-color': '#000', 'fill-opacity': 0 } }, below);
    m.addLayer({ id: 'ea-visited', type: 'fill', source: 'ea-countries', filter: ['==', ['get', 'visited'], true], paint: { 'fill-color': ['get', 'color'], 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 0, 0.62, 4, 0.5, 6, 0.22, 9, 0.06] } }, below);
    m.addLayer({ id: 'ea-visited-line', type: 'line', source: 'ea-countries', filter: ['==', ['get', 'visited'], true], paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.8, 6, 2.2], 'line-opacity': 0.95 } }, below);
    m.addLayer({ id: 'ea-wish', type: 'line', source: 'ea-countries', filter: ['==', ['get', 'wish'], true], paint: { 'line-color': '#fcc419', 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1, 6, 2], 'line-dasharray': [2, 1.5] } }, below);
    m.addSource('ea-routes', { type: 'geojson', data: fc([]), lineMetrics: true });
    m.addLayer({ id: 'ea-routes-glow', type: 'line', source: 'ea-routes', layout: { 'line-cap': 'round' }, paint: { 'line-color': ROUTE_B, 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 4, 6, 9], 'line-opacity': 0.18, 'line-blur': 3 } });
    m.addLayer({ id: 'ea-routes', type: 'line', source: 'ea-routes', layout: { 'line-cap': 'round' }, paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1.6, 6, 3.4], 'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, ROUTE_A, 1, ROUTE_B], 'line-opacity': ['case', ['==', ['get', 'planned'], true], 0.45, 0.95] } });
    m.addLayer({ id: 'ea-routes-dash', type: 'line', source: 'ea-routes', paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1, 6, 2], 'line-opacity': 0.75, 'line-dasharray': DASHES[0] } });
    m.addSource('ea-trail', { type: 'geojson', data: fc([]), lineMetrics: true });
    m.addLayer({ id: 'ea-trail', type: 'line', source: 'ea-trail', layout: { 'line-cap': 'round' }, paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 3, 6, 5], 'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, ROUTE_A, 1, '#ffffff'] } });
    m.addSource('ea-plane', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-plane-glow', type: 'circle', source: 'ea-plane', paint: { 'circle-radius': 16, 'circle-color': ROUTE_A, 'circle-opacity': 0.25, 'circle-blur': 0.6 } });
    m.addLayer({ id: 'ea-plane', type: 'circle', source: 'ea-plane', paint: { 'circle-radius': 6, 'circle-color': '#ffffff', 'circle-stroke-width': 3, 'circle-stroke-color': ROUTE_A } });
    m.addSource('ea-wish-pts', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-wish-pts', type: 'circle', source: 'ea-wish-pts', paint: { 'circle-radius': 6, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 2.2, 'circle-stroke-color': '#fcc419' } });
    m.addSource('ea-cities', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-city-halo', type: 'circle', source: 'ea-cities', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 0, 9, 8, 16], 'circle-color': ['get', 'color'], 'circle-opacity': 0.28, 'circle-blur': 0.4 } });
    m.addLayer({ id: 'ea-city-dot', type: 'circle', source: 'ea-cities', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 0, 4.5, 8, 8], 'circle-color': '#ffffff', 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 0, 2.5, 8, 4], 'circle-stroke-color': ['get', 'color'] } });
    m.addLayer({ id: 'ea-city-label', type: 'symbol', source: 'ea-cities', layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': ['interpolate', ['linear'], ['zoom'], 0, 11, 8, 14], 'text-offset': [0, 1.25], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(10,14,30,.85)', 'text-halo-width': 1.6 } });
    m._eaDash = 0;
  }

  // data → sources
  useEffect(() => {
    const m = map.current; if (!m || !ready || !data) return;
    const keep = x => !slugs || (x.trips || []).some(tr => slugs.has(tr.slug));
    const visited = new Map((data.visited_countries || []).map(c => [c.code, c]));
    const wish = new Set(data.wishlist_countries || []);
    m.getSource('ea-countries').setData(fc(COUNTRIES.filter(f => f.properties.code).map(f => ({ ...f, properties: { code: f.properties.code, visited: visited.has(f.properties.code), wish: layers.wish && !visited.has(f.properties.code) && wish.has(f.properties.code), color: colorOf(f.properties.code) } }))));
    const cities = (data.cities || []).filter(keep);
    m.getSource('ea-cities').setData(fc(cities.map((c, n) => pt(c.lng, c.lat, { n, name: c.city || i.country(c.country), color: colorOf(c.country && c.country.code) }))));
    const routes = layers.routes ? (data.routes || []).filter(r => !slugs || slugs.has(r.trip_slug)) : [];
    m.getSource('ea-routes').setData(fc(routes.filter(r => r.from.lat != null && r.to.lat != null).map(r => line(arc(r.from, r.to), { planned: !!r.planned }))));
    m.getSource('ea-wish-pts').setData(fc(layers.wish ? (data.wishlist || []).filter(w => w.lat != null && w.lng != null).map(w => pt(w.lng, w.lat)) : []));
    m.setLayoutProperty('ea-city-label', 'visibility', layers.labels ? 'visible' : 'none');
    for (const id of ['ea-routes', 'ea-routes-glow', 'ea-routes-dash']) m.setLayoutProperty(id, 'visibility', layers.routes ? 'visible' : 'none');
  }, [data, slugs, layers, ready, i.lang]);

  useEffect(() => { const m = map.current; if (m && ready) { try { m.setProjection({ type: globe ? 'globe' : 'mercator' }); } catch (e) {} } }, [globe, ready]);

  function openCity(m, f) {
    const c = (latest.current.data.cities || []).filter(x => !latest.current.slugs || (x.trips || []).some(tr => latest.current.slugs.has(tr.slug)))[f.properties.n]; if (!c) return;
    const el = document.createElement('div'); el.className = 'at-map-card at-earth-card'; el.dir = i.dir;
    const b = document.createElement('b'); b.textContent = (c.city || '') + ' — ' + i.country(c.country); el.appendChild(b);
    const s = document.createElement('small'); s.textContent = [c.planned ? t('planned') : t('visits_n', { n: i.num(c.visits) }), c.last_date ? i.date(c.last_date) : ''].filter(Boolean).join('، '); el.appendChild(s);
    for (const tr of (c.trips || []).slice(0, 4)) {
      const a = document.createElement('a'); a.href = '/atlas/trip/' + encodeURIComponent(tr.slug); a.textContent = tr.title;
      a.addEventListener('click', e => { e.preventDefault(); navigate(a.getAttribute('href')); });
      el.appendChild(a);
    }
    const z = document.createElement('button'); z.type = 'button'; z.className = 'at-earth-zoom'; z.textContent = t('e_zoom_city');
    z.addEventListener('click', () => { popup.current && popup.current.remove(); m.flyTo({ center: [c.lng, c.lat], zoom: 11.5, duration: reducedMotion() ? 0 : 2200, essential: true }); });
    el.appendChild(z);
    popup.current && popup.current.remove();
    popup.current = new maplibregl.Popup({ closeButton: true, closeOnClick: true, offset: 14, className: 'at-map-pop', maxWidth: '260px' }).setLngLat([c.lng, c.lat]).setDOMContent(el).addTo(m);
  }

  function updateCrumb(m) {
    const z = m.getZoom(), level = z < 2.6 ? 0 : z < 5 ? 1 : z < 8 ? 2 : z < 12.5 ? 3 : 4;
    let country = null;
    if (level > 0) {
      const p = m.project(m.getCenter());
      const f = m.queryRenderedFeatures([p.x, p.y], { layers: ['ea-country-hit'] })[0];
      country = f ? f.properties.code : null;
    }
    setCrumb({ level, country });
  }

  // ───────── replay: trips in date order, the camera follows each recorded leg ─────────
  const ctl = useRef({ paused: false, stop: false, speed: 1 });
  const startReplay = useCallback(async only => {
    const m = map.current; if (!m || !ready || !data) return;
    const trips = new Map();
    for (const c of data.cities || []) for (const tr of c.trips || []) {
      if (only && tr.slug !== only) continue;
      if (slugs && !slugs.has(tr.slug)) continue;
      const x = trips.get(tr.slug) || { slug: tr.slug, title: tr.title, date: tr.date, stops: [], legs: [] };
      x.stops.push(c); if (!x.date || (tr.date && tr.date < x.date)) x.date = tr.date;
      trips.set(tr.slug, x);
    }
    for (const r of data.routes || []) { const x = trips.get(r.trip_slug); if (x && r.from.lat != null && r.to.lat != null) x.legs.push(r); }
    const list = [...trips.values()].filter(x => !x.legs.every(l => l.planned) || !x.legs.length).sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    if (!list.length) return;
    popup.current && popup.current.remove();
    ctl.current = { paused: false, stop: false, speed: 1 };
    busy.current = true; clearTimeout(idle.current);
    const still = reducedMotion();
    const wait = async ms => { let left = ms; while (left > 0) { if (ctl.current.stop) throw new Error('stop'); await new Promise(r => setTimeout(r, 50)); if (!ctl.current.paused) left -= 50 * ctl.current.speed; } };
    const settle = () => new Promise(r => { if (!m.isMoving()) { r(); return; } m.once('moveend', () => r()); });
    const fly = async opts => { if (ctl.current.stop) throw new Error('stop'); m.flyTo({ ...opts, duration: still ? 0 : (opts.duration || 2200) / ctl.current.speed, essential: true }); await settle(); };
    const trail = m.getSource('ea-trail'), plane = m.getSource('ea-plane');
    try {
      for (let n = 0; n < list.length; n++) {
        const tr = list[n];
        setShow({ n, total: list.length, title: tr.title, date: tr.date, slug: tr.slug, paused: false, speed: ctl.current.speed });
        const done = [];
        for (const leg of [...tr.legs].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))) {
          const coords = arc(leg.from, leg.to, 96);
          const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
          m.fitBounds(b, { padding: 90, maxZoom: 5.5, duration: still ? 0 : 1600 / ctl.current.speed, essential: true });
          await settle();
          const total = still ? 1 : Math.min(4200, 1400 + (leg.distance_km || 1000) * 0.3);
          let t0 = performance.now(), elapsed = 0;
          while (elapsed < total) {
            if (ctl.current.stop) throw new Error('stop');
            await new Promise(r => requestAnimationFrame(r));
            const now = performance.now(); if (!ctl.current.paused) elapsed += (now - t0) * ctl.current.speed; t0 = now;
            const k = Math.max(2, Math.ceil(Math.min(1, elapsed / total) * coords.length));
            trail.setData(fc([...done, line(coords.slice(0, k))]));
            plane.setData(fc([pt(...coords[k - 1])]));
          }
          done.push(line(coords));
        }
        const stop = tr.stops[0];
        if (stop) await fly({ center: [stop.lng, stop.lat], zoom: 6.2, pitch: 35, duration: 2400 });
        plane.setData(fc([]));
        await wait(2600);
        trail.setData(fc([]));
        await fly({ pitch: 0, zoom: Math.max(2, m.getZoom() - 3), duration: 1400 });
      }
      await fly({ center: HOME_CENTER, zoom: homeZoom(host.current), pitch: 0, duration: 2000 });
    } catch (e) { /* stopped */ }
    trail.setData(fc([])); plane.setData(fc([]));
    m.easeTo({ pitch: 0, duration: 0 });
    setShow(null); busy.current = false;
    onReplayEnd && onReplayEnd();
  }, [data, slugs, ready, onReplayEnd]);

  useEffect(() => { if (replay && ready && data) { const id = setTimeout(() => startReplay(replay === 'all' ? null : replay), 400); return () => clearTimeout(id); } }, [replay, ready, data]);
  useEffect(() => () => { ctl.current.stop = true; }, []);

  if (!ok) return <div className="at-globe-off" style={{ height }}><p>{t('webgl_off')}</p><A className="at-btn" href={'/atlas/map' + query}>{t('to_2d')}</A></div>;
  if (failed) return <div className="at-map-off" style={{ height }}><p>{t('map_off')}</p></div>;

  const m = map.current;
  const toggle = k => setLayers(s => ({ ...s, [k]: !s[k] }));
  const home = () => { popup.current && popup.current.remove(); m && m.flyTo({ center: HOME_CENTER, zoom: homeZoom(host.current), pitch: 0, bearing: 0, duration: reducedMotion() ? 0 : 1800, essential: true }); };
  const zoom = d => m && m.easeTo({ zoom: m.getZoom() + d, duration: reducedMotion() ? 0 : 300 });
  const fullscreen = () => { if (document.fullscreenElement) document.exitFullscreen(); else wrap.current.requestFullscreen?.(); };
  const LEVELS = [t('e_world'), t('e_country'), t('e_province'), t('e_city'), t('e_street')];
  const hv = hover && hover.code && (data?.visited_countries || []).find(c => c.code === hover.code);
  const wished = hover && (data?.wishlist_countries || []).includes(hover.code);
  return (
    <div ref={wrap} className="at-earth" style={{ height }} onPointerLeave={() => setHover(null)}>
      <div ref={host} className="at-earth-canvas" role="img" aria-label={t('v_globe') + ' — ' + t('s_countries') + ': ' + i.num((data?.visited_countries || []).length)} />
      <nav className="at-earth-crumb" aria-label={t('e_level')}>
        <button type="button" onClick={home}>{t('e_world')}</button>
        {crumb.country ? <><span aria-hidden="true">›</span><span>{i.country({ code: crumb.country })}</span></> : null}
        {crumb.level > 0 ? <em>{LEVELS[crumb.level]}</em> : null}
      </nav>
      {hover && hover.code && !show && <div className="at-float-card country" style={{ transform: `translate(${hover.x + 14}px, ${hover.y + 14}px)` }} aria-hidden="true">
        <b>{i.country({ code: hover.code })}</b>
        <small>{hv ? `${t('visited')}، ${t('visits_n', { n: i.num(hv.visits) })}${hv.last_date ? '، ' + i.date(hv.last_date) : ''} — ${t('e_click_zoom')}` : wished ? t('wish') : ''}</small>
      </div>}
      {show && <div className="at-replay" role="status" aria-live="polite">
        <span className="at-replay-year" dir="ltr">{show.date ? i.year(show.date) : ''}</span>
        <b>{show.title}</b>
        <small>{show.date ? i.date(show.date) + i.sep : ''}{i.num(show.n + 1)} {t('of')} {i.num(show.total)}</small>
        <div className="at-replay-ctl">
          <button type="button" className="at-icon" onClick={() => { ctl.current.paused = !ctl.current.paused; setShow(s => ({ ...s, paused: ctl.current.paused })); }} aria-label={show.paused ? t('e_play') : t('e_pause')} title={show.paused ? t('e_play') : t('e_pause')}>{show.paused ? <Play size={16} /> : <Pause size={16} />}</button>
          <button type="button" className={`at-icon ${show.speed > 1 ? 'on' : ''}`} onClick={() => { ctl.current.speed = ctl.current.speed > 1 ? 1 : 2; setShow(s => ({ ...s, speed: ctl.current.speed })); }} aria-label={t('e_speed')} title={t('e_speed')}><FastForward size={16} /></button>
          <A className="at-icon" href={'/atlas/trip/' + encodeURIComponent(show.slug)} aria-label={t('e_open_trip')} title={t('e_open_trip')}><Route size={16} /></A>
          <button type="button" className="at-icon" onClick={() => { ctl.current.stop = true; }} aria-label={t('e_stop')} title={t('e_stop')}><X size={16} /></button>
        </div>
      </div>}
      <div className="at-globe-tools" role="toolbar" aria-label={t('v_globe')}>
        <button type="button" className="at-icon at-replay-btn" disabled={!!show || !(data?.cities || []).length} onClick={() => startReplay(null)} title={t('e_replay')} aria-label={t('e_replay')}><Clapperboard size={17} /></button>
        <button type="button" className="at-icon" onClick={() => zoom(1)} aria-label={t('e_zoom_in')} title={t('e_zoom_in')}><Plus size={17} /></button>
        <button type="button" className="at-icon" onClick={() => zoom(-1)} aria-label={t('e_zoom_out')} title={t('e_zoom_out')}><Minus size={17} /></button>
        <button type="button" className="at-icon" onClick={home} title={t('reset_view')} aria-label={t('reset_view')}><RotateCcw size={17} /></button>
        <button type="button" className={`at-icon ${globe ? 'on' : ''}`} aria-pressed={globe} onClick={() => setGlobe(g => !g)} title={globe ? t('e_flat') : t('e_globe')} aria-label={globe ? t('e_flat') : t('e_globe')}>{globe ? <Globe2 size={17} /> : <MapIcon size={17} />}</button>
        <button type="button" className={`at-icon ${layers.routes ? 'on' : ''}`} aria-pressed={layers.routes} onClick={() => toggle('routes')} title={t('routes')} aria-label={t('routes')}><Route size={17} /></button>
        <button type="button" className={`at-icon ${layers.wish ? 'on' : ''}`} aria-pressed={layers.wish} onClick={() => toggle('wish')} title={t('wishlist_layer')} aria-label={t('wishlist_layer')}><Heart size={17} /></button>
        <button type="button" className={`at-icon ${layers.labels ? 'on' : ''}`} aria-pressed={layers.labels} onClick={() => toggle('labels')} title={t('labels')} aria-label={t('labels')}><Tags size={17} /></button>
        <button type="button" className="at-icon" aria-pressed={!spin} onClick={() => setSpin(s => !s)} title={spin ? t('pause_rotation') : t('resume_rotation')} aria-label={spin ? t('pause_rotation') : t('resume_rotation')}>{spin ? <Pause size={17} /> : <Play size={17} />}</button>
        <button type="button" className="at-icon" onClick={fullscreen} title={full ? t('exit_fullscreen') : t('fullscreen')} aria-label={full ? t('exit_fullscreen') : t('fullscreen')}>{full ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button>
      </div>
    </div>
  );
}

// moving-dash frames (MapLibre animates dashes by swapping the pattern)
const DASHES = [[0, 4, 3], [0.5, 4, 2.5], [1, 4, 2], [1.5, 4, 1.5], [2, 4, 1], [2.5, 4, 0.5], [3, 4, 0], [0, 0.5, 3, 3.5], [0, 1, 3, 3], [0, 1.5, 3, 2.5], [0, 2, 3, 2], [0, 2.5, 3, 1.5], [0, 3, 3, 1], [0, 3.5, 3, 0.5]];
