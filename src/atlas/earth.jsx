// Zoomable Earth (MapLibre GL globe projection, BSD-3) — one surface from space down to streets.
// From space: NASA Blue Marble imagery (public domain, self-hosted tiles in /atlas-app/earth/tiles) under a deep-blue
// atmosphere; zooming in it fades into the OpenFreeMap "liberty" vector style (© OpenStreetMap contributors) with
// country, province and city detail. Visited countries get a soft tint (world-atlas 50m, Natural Earth), wishlist outlined,
// city pins with labels, recorded routes as great-circle arcs with moving dashes, a zoom-level breadcrumb,
// globe ↔ flat switch, auto-rotate that pauses on interaction, and the journey replay (Phase 4).
import { useEffect, useRef, useState, useCallback } from 'react';
import { feature } from 'topojson-client';
import world from 'world-atlas/countries-50m.json';
import { RotateCcw, Route, Heart, Tags, Pause, Play, Maximize2, Minimize2, Plus, Minus, Globe2, Map as MapIcon, Clapperboard, X, FastForward } from 'lucide-react';
import { useI18n, NUMERIC_TO_A2 } from './i18n.js';
import { navigate, reducedMotion, hasWebGL, seeded } from './api.js';
import { A } from './ui.jsx';
import maplibregl, { ensureRtl, localise, OFM, arc, bearingBetween, earthQuality, easeInOutCubic } from './mapcore.js';

const COUNTRIES = feature(world, world.objects.countries).features.map(f => ({ ...f, properties: { ...f.properties, code: NUMERIC_TO_A2.get(f.id) || (f.properties.name === 'Kosovo' ? 'XK' : '') } }));
// calm, natural tints that sit on real imagery instead of hiding it
const COLORS = ['#D9B477', '#73B9B1', '#85ACD1', '#B79ACB', '#D58F80', '#96B88A', '#C9A88A', '#72B9CD', '#D0BF88', '#B18D9C'];
const colorOf = code => COLORS[Math.floor(seeded('c:' + code) * COLORS.length)];
const ROUTE_A = '#E8B969', ROUTE_M = '#FFF0C5', ROUTE_B = '#9DDFFF', GOLD = '#e4b66a', WISH = '#9adbd5';
const IDLE_MS = 9000, OWN = ['ea-countries', 'ea-routes', 'ea-cities', 'ea-wish', 'ea-trail', 'ea-plane', 'ea-sat', 'ea-places'];
const PLACE_KIND = { museum: ['موزه', 'Museum'], gallery: ['گالری', 'Gallery'], attraction: ['جاذبه', 'Attraction'], viewpoint: ['چشم‌انداز', 'Viewpoint'], zoo: ['باغ‌وحش', 'Zoo'], theme_park: ['شهربازی', 'Theme park'], aquarium: ['آکواریوم', 'Aquarium'], castle: ['قلعه', 'Castle'], palace: ['کاخ', 'Palace'], fort: ['دژ', 'Fort'], monument: ['بنای یادبود', 'Monument'], memorial: ['یادمان', 'Memorial'], ruins: ['ویرانهٔ تاریخی', 'Ruins'], archaeological: ['محوطهٔ باستانی', 'Archaeological site'], religious: ['مکان مذهبی', 'Place of worship'], park: ['پارک و باغ', 'Park'], beach: ['ساحل', 'Beach'], waterfall: ['آبشار', 'Waterfall'], volcano: ['آتشفشان', 'Volcano'], peak: ['قله', 'Peak'], tower: ['برج', 'Tower'], market: ['بازار', 'Market'], other: ['دیدنی', 'Sight'] };
const SAT_TILES = '/atlas-app/earth/tiles/{z}/{x}/{y}.webp';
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

export default function Earth({ data, slugs, height, query = '', replay = null, focus = null, onReplayEnd }) {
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
  const globeRef = useRef(globe); globeRef.current = globe;
  const busy = useRef(false); // user or replay is driving the camera
  const [marks, setMarks] = useState({}); // owner's seen/liked changes made on the globe, until data reloads
  const latest = useRef({}); latest.current = { data, slugs, layers, marks };

  // build once per language (labels are localised into the style)
  useEffect(() => {
    if (!ok || !host.current) return;
    ensureRtl();
    let m;
    try {
      m = new maplibregl.Map({ container: host.current, style: OFM + 'liberty', center: HOME_CENTER, zoom: homeZoom(host.current), attributionControl: false, maxPitch: 60, fadeDuration: reducedMotion() ? 0 : 250, renderWorldCopies: false, pixelRatio: earthQuality().pixelRatio });
    } catch (e) { setFailed(true); return; }
    map.current = m;
    m.addControl(new maplibregl.AttributionControl({ compact: true }), i.dir === 'rtl' ? 'bottom-left' : 'bottom-right');
    m.once('load', () => { const a = host.current && host.current.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show'); if (a) a.classList.remove('maplibregl-compact-show'); });
    // only a missing base style is fatal; a failed tile, glyph or the imagery just leaves that piece out
    m.on('error', e => { if (e && e.error && !e.sourceId && !e.tile && /style/i.test(String(e.error.message || '')) && !m.isStyleLoaded()) setFailed(true); });
    m.on('style.load', () => {
      try { m.setProjection({ type: 'globe' }); } catch (e) {}
      try { m.setSky({ 'sky-color': '#020711', 'horizon-color': '#74baff', 'fog-color': '#c5e1fa', 'sky-horizon-blend': 0.32, 'horizon-fog-blend': 0.68, 'fog-ground-blend': 0.42, 'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 2, 1, 3, 0.96, 4, 0.8, 5, 0.52, 6, 0.24, 7, 0] }); } catch (e) {}
      localise(m, i.lang, OWN);
      addSatellite(m);
      addLayers(m);
      setReady(n => n + 1);
    });
    // interaction pauses the spin; it resumes after a quiet spell
    const hold = () => { busy.current = true; clearTimeout(idle.current); };
    const release = () => { clearTimeout(idle.current); idle.current = setTimeout(() => { busy.current = false; }, IDLE_MS); };
    m.on('mousedown', hold); m.on('touchstart', hold); m.on('wheel', () => { hold(); release(); });
    m.on('mouseup', release); m.on('touchend', release);
    m.on('moveend', () => { if (!m._eaSpinning) updateCrumb(m); });
    m.on('click', 'ea-city-dot', e => { e.preventDefault(); openCity(m, e.features[0]); });
    m.on('click', 'ea-place-dot', e => { e.preventDefault(); openPlace(m, e.features[0]); });
    m.on('mouseenter', 'ea-place-dot', () => { m.getCanvas().style.cursor = 'pointer'; setHover(null); });
    m.on('mouseleave', 'ea-place-dot', () => { m.getCanvas().style.cursor = ''; });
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

    // slow spin while zoomed out and idle (globe view only); moving dashes on the routes.
    // The loop sleeps while the Earth is off screen or the tab is hidden.
    let last = performance.now(), onScreen = true, crumbAt = 0;
    const tick = now => {
      spinRaf.current = 0;
      if (!onScreen || document.hidden) return;
      const dt = Math.min(64, now - last); last = now;
      if (globeRef.current && spinRef.current && !busy.current && m.getZoom() < 3.2 && !m.isMoving()) {
        const c = m.getCenter(); m._eaSpinning = true; m.jumpTo({ center: [c.lng - dt * 0.0035, c.lat] }); m._eaSpinning = false;
        if (now - crumbAt > 800) { crumbAt = now; updateCrumb(m); }
      }
      if (!reducedMotion() && m.getLayer('ea-routes-dash')) {
        dashT.current += dt;
        const step = Math.floor(dashT.current / 90) % DASHES.length;
        if (step !== m._eaDash) { m._eaDash = step; m.setPaintProperty('ea-routes-dash', 'line-dasharray', DASHES[step]); }
      }
      spinRaf.current = requestAnimationFrame(tick);
    };
    const wake = () => { if (!spinRaf.current && onScreen && !document.hidden) { last = performance.now(); spinRaf.current = requestAnimationFrame(tick); } };
    wake();
    const io = 'IntersectionObserver' in window ? new IntersectionObserver(([en]) => { onScreen = en.isIntersecting; wake(); }) : null;
    io && io.observe(host.current);
    document.addEventListener('visibilitychange', wake);
    const ro = new ResizeObserver(() => m.resize()); ro.observe(host.current);
    const fs = () => { setFull(document.fullscreenElement === wrap.current); setTimeout(() => m.resize(), 50); };
    document.addEventListener('fullscreenchange', fs);
    return () => { cancelAnimationFrame(spinRaf.current); spinRaf.current = 0; ctl.current.stop = true; clearTimeout(idle.current); ro.disconnect(); io && io.disconnect(); document.removeEventListener('visibilitychange', wake); document.removeEventListener('fullscreenchange', fs); popup.current && popup.current.remove(); m.remove(); map.current = null; };
  }, [ok, i.lang]);

  function firstSymbol(m) { return (m.getStyle().layers || []).find(l => l.type === 'symbol')?.id; }

  // NASA Blue Marble from space, fading into the vector map as you come down (above water, under roads and labels)
  function addSatellite(m) {
    if (m.getSource('ea-sat')) return;
    const before = (m.getStyle().layers || []).find(l => /^(aeroway|tunnel|road|bridge|building|boundary)/.test(l.id) || l.type === 'symbol')?.id;
    m.addSource('ea-sat', { type: 'raster', tiles: [location.origin + SAT_TILES], tileSize: 512, minzoom: 0, maxzoom: 3, attribution: 'Imagery: NASA Blue Marble' });
    m.addLayer({ id: 'ea-sat', type: 'raster', source: 'ea-sat', maxzoom: 8, paint: {
      'raster-opacity': ['interpolate', ['linear'], ['zoom'], 0, 1, 3.5, 1, 4.5, 0.9, 5.5, 0.62, 6.5, 0.26, 7.5, 0],
      'raster-saturation': -0.05, 'raster-contrast': 0.06, 'raster-fade-duration': reducedMotion() ? 0 : 400, 'raster-resampling': 'linear' } }, before);
  }

  function addLayers(m) {
    const below = firstSymbol(m), font = ['Noto Sans Bold'];
    m.addSource('ea-countries', { type: 'geojson', data: fc([]), generateId: true });
    m.addLayer({ id: 'ea-country-hit', type: 'fill', source: 'ea-countries', paint: { 'fill-color': '#000', 'fill-opacity': 0 } }, below);
    m.addLayer({ id: 'ea-visited', type: 'fill', source: 'ea-countries', filter: ['==', ['get', 'visited'], true], paint: { 'fill-color': ['get', 'color'], 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 0, 0.3, 2, 0.27, 4, 0.2, 6, 0.1, 8, 0.045, 10, 0] } }, below);
    m.addLayer({ id: 'ea-visited-glow', type: 'line', source: 'ea-countries', filter: ['==', ['get', 'visited'], true], paint: { 'line-color': GOLD, 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 3, 6, 7], 'line-opacity': 0.18, 'line-blur': 3 } }, below);
    m.addLayer({ id: 'ea-visited-line', type: 'line', source: 'ea-countries', filter: ['==', ['get', 'visited'], true], paint: { 'line-color': '#f4cb89', 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.7, 6, 1.8], 'line-opacity': 0.85 } }, below);
    m.addLayer({ id: 'ea-wish', type: 'line', source: 'ea-countries', filter: ['==', ['get', 'wish'], true], paint: { 'line-color': WISH, 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.9, 6, 1.8], 'line-opacity': 0.8, 'line-dasharray': [2, 1.5] } }, below);
    m.addSource('ea-routes', { type: 'geojson', data: fc([]), lineMetrics: true });
    m.addLayer({ id: 'ea-routes-glow', type: 'line', source: 'ea-routes', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': GOLD, 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 4, 3, 7, 6, 11, 10, 15], 'line-opacity': 0.2, 'line-blur': 4 } });
    m.addLayer({ id: 'ea-routes', type: 'line', source: 'ea-routes', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1.1, 3, 1.7, 6, 2.6, 10, 3.4], 'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, ROUTE_A, 0.48, ROUTE_M, 1, ROUTE_B], 'line-opacity': ['case', ['==', ['get', 'planned'], true], 0.4, 0.93] } });
    m.addLayer({ id: 'ea-routes-dash', type: 'line', source: 'ea-routes', paint: { 'line-color': '#fffaf0', 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.8, 6, 1.6], 'line-opacity': 0.55, 'line-dasharray': DASHES[0] } });
    m.addSource('ea-trail', { type: 'geojson', data: fc([]), lineMetrics: true });
    m.addLayer({ id: 'ea-trail-glow', type: 'line', source: 'ea-trail', layout: { 'line-cap': 'round' }, paint: { 'line-color': GOLD, 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 8, 6, 14], 'line-opacity': 0.28, 'line-blur': 5 } });
    m.addLayer({ id: 'ea-trail', type: 'line', source: 'ea-trail', layout: { 'line-cap': 'round' }, paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 2.4, 6, 4], 'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, ROUTE_A, 0.6, ROUTE_M, 1, '#ffffff'] } });
    m.addSource('ea-wish-pts', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-wish-pts', type: 'circle', source: 'ea-wish-pts', paint: { 'circle-radius': 5.5, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 2, 'circle-stroke-color': WISH } });
    m.addSource('ea-cities', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-city-halo', type: 'circle', source: 'ea-cities', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 0, 9, 8, 16], 'circle-color': GOLD, 'circle-opacity': 0.22, 'circle-blur': 0.5 } });
    m.addLayer({ id: 'ea-city-dot', type: 'circle', source: 'ea-cities', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 0, 3.8, 8, 7], 'circle-color': '#fffaf0', 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 0, 2, 8, 3.2], 'circle-stroke-color': ['get', 'color'] } });
    m.addLayer({ id: 'ea-city-label', type: 'symbol', source: 'ea-cities', layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': ['interpolate', ['linear'], ['zoom'], 0, 11, 8, 14], 'text-offset': [0, 1.25], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': '#f3f6fc', 'text-halo-color': 'rgba(2,7,17,.88)', 'text-halo-width': 1.6 } });
    // famous places of each city, from city zoom down: gold = seen, hollow = not yet, pink ring = liked
    m.addSource('ea-places', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-place-dot', type: 'circle', source: 'ea-places', minzoom: 9, paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 4, 14, 8],
      'circle-color': ['case', ['get', 'seen'], GOLD, 'rgba(255,255,255,0.18)'],
      'circle-stroke-color': ['case', ['get', 'liked'], '#f06595', ['get', 'seen'], '#fff3d6', '#ffffff'],
      'circle-stroke-width': ['case', ['get', 'liked'], 3, 2],
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 9, 0, 9.6, 1], 'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 9, 0, 9.6, 1] } });
    m.addLayer({ id: 'ea-place-label', type: 'symbol', source: 'ea-places', minzoom: 11, layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': ['interpolate', ['linear'], ['zoom'], 11, 11, 15, 13.5], 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true, 'text-max-width': 9 },
      paint: { 'text-color': ['case', ['get', 'seen'], '#ffe4ad', '#f3f6fc'], 'text-halo-color': 'rgba(2,7,17,.9)', 'text-halo-width': 1.6 } });
    // the replay plane flies above everything, nose along the route
    addPlaneIcon(m);
    m.addSource('ea-plane', { type: 'geojson', data: fc([]) });
    m.addLayer({ id: 'ea-plane-glow', type: 'circle', source: 'ea-plane', paint: { 'circle-radius': 18, 'circle-color': GOLD, 'circle-opacity': 0.22, 'circle-blur': 0.8 } });
    m.addLayer({ id: 'ea-plane', type: 'symbol', source: 'ea-plane', layout: { 'icon-image': 'atlas-plane', 'icon-size': ['interpolate', ['linear'], ['zoom'], 0, 0.75, 4, 1, 8, 1.2], 'icon-rotate': ['coalesce', ['get', 'bearing'], 0], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'viewport', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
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
    const pl = (data.places || []).filter(x => !slugs || cities.some(c => c.key === x.city_key));
    m.getSource('ea-places').setData(fc(pl.map(x => { const k = marks[x.id] || {}; return pt(x.lng, x.lat, { id: x.id, name: placeName(x), seen: k.seen ?? !!x.seen, liked: k.liked ?? !!x.liked }); })));
    m.setLayoutProperty('ea-place-label', 'visibility', layers.labels ? 'visible' : 'none');
    m.getSource('ea-wish-pts').setData(fc(layers.wish ? (data.wishlist || []).filter(w => w.lat != null && w.lng != null).map(w => pt(w.lng, w.lat)) : []));
    m.setLayoutProperty('ea-city-label', 'visibility', layers.labels ? 'visible' : 'none');
    for (const id of ['ea-routes', 'ea-routes-glow', 'ea-routes-dash']) m.setLayoutProperty(id, 'visibility', layers.routes ? 'visible' : 'none');
  }, [data, slugs, layers, ready, i.lang, marks]);

  useEffect(() => { const m = map.current; if (m && ready) { try { m.setProjection({ type: globe ? 'globe' : 'mercator' }); } catch (e) {} } }, [globe, ready]);

  function placeName(x) { return i.lang === 'fa' ? (x.name_fa || x.name_en || x.name) : (x.name_en || x.name); }

  // a place card: name, kind, seen/liked; the owner can mark it right here (the server checks ownership again)
  function openPlace(m, f) {
    const x = (latest.current.data.places || []).find(p => p.id === f.properties.id); if (!x) return;
    const mk = () => ({ seen: !!x.seen, liked: !!x.liked, ...(latest.current.marks[x.id] || {}) });
    const el = document.createElement('div'); el.className = 'at-map-card at-earth-card at-place-card'; el.dir = i.dir;
    const b = document.createElement('b'); b.textContent = placeName(x); el.appendChild(b);
    const s = document.createElement('small'); el.appendChild(s);
    const paint = () => { const k = mk(); s.textContent = [(PLACE_KIND[x.kind] || PLACE_KIND.other)[i.lang === 'fa' ? 0 : 1], k.seen ? t('p_seen') : t('p_not_seen'), k.liked ? '❤' : ''].filter(Boolean).join('، '); };
    paint();
    if (latest.current.data.can_mark) {
      const row = document.createElement('div'); row.className = 'at-place-ctl';
      const seen = document.createElement('button'), like = document.createElement('button');
      seen.type = like.type = 'button'; seen.className = 'at-earth-zoom'; like.className = 'at-earth-zoom like';
      const sync = () => { const k = mk(); seen.textContent = k.seen ? t('p_seen') + ' ✓' : t('p_mark_seen'); seen.setAttribute('aria-pressed', k.seen); like.textContent = k.liked ? '❤' : '♡'; like.setAttribute('aria-pressed', k.liked); like.setAttribute('aria-label', t('p_like')); paint(); };
      const save = async patch => {
        const prev = mk(); setMarks(ms => ({ ...ms, [x.id]: { ...prev, ...patch } })); latest.current.marks = { ...latest.current.marks, [x.id]: { ...prev, ...patch } }; sync();
        try { const r = await fetch('/api/admin/atlas/places/' + encodeURIComponent(x.id), { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }); if (!r.ok) throw new Error(); }
        catch (e) { setMarks(ms => ({ ...ms, [x.id]: prev })); latest.current.marks = { ...latest.current.marks, [x.id]: prev }; sync(); s.textContent = t('p_save_failed'); }
      };
      seen.addEventListener('click', () => save({ seen: !mk().seen }));
      like.addEventListener('click', () => save({ liked: !mk().liked }));
      row.append(seen, like); el.appendChild(row); sync();
    }
    popup.current && popup.current.remove();
    popup.current = new maplibregl.Popup({ closeButton: true, closeOnClick: true, offset: 12, className: 'at-map-pop', maxWidth: '260px' }).setLngLat([x.lng, x.lat]).setDOMContent(el).addTo(m);
  }

  function openCity(m, f) {
    const c = (latest.current.data.cities || []).filter(x => !latest.current.slugs || (x.trips || []).some(tr => latest.current.slugs.has(tr.slug)))[f.properties.n]; if (!c) return;
    const el = document.createElement('div'); el.className = 'at-map-card at-earth-card'; el.dir = i.dir;
    const b = document.createElement('b'); b.textContent = (c.city || '') + ' — ' + i.country(c.country); el.appendChild(b);
    const pl = (latest.current.data.places || []).filter(p => p.city_key === c.key), ms = latest.current.marks;
    const seenN = pl.filter(p => (ms[p.id]?.seen ?? p.seen)).length;
    const s = document.createElement('small'); s.textContent = [c.planned ? t('planned') : t('visits_n', { n: i.num(c.visits) }), c.last_date ? i.date(c.last_date) : '', pl.length ? (latest.current.data.can_mark ? t('p_count', { n: i.num(seenN), total: i.num(pl.length) }) : t('p_seen_n', { n: i.num(seenN) })) : ''].filter(Boolean).join('، '); el.appendChild(s);
    for (const tr of (c.trips || []).slice(0, 4)) {
      const a = document.createElement('a'); a.href = '/atlas/trip/' + encodeURIComponent(tr.slug); a.textContent = tr.title;
      a.addEventListener('click', e => { e.preventDefault(); navigate(a.getAttribute('href')); });
      el.appendChild(a);
    }
    const z = document.createElement('button'); z.type = 'button'; z.className = 'at-earth-zoom'; z.textContent = t('e_zoom_city');
    if (pl.length) z.textContent = t('p_zoom_city');
    z.addEventListener('click', () => { popup.current && popup.current.remove(); m.flyTo({ center: [c.lng, c.lat], zoom: pl.length ? 12 : 11.5, duration: reducedMotion() ? 0 : 2200, essential: true }); });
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
    setCrumb(p => p.level === level && p.country === country ? p : { level, country });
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
    // only legs that were actually travelled are replayed; trips that are still only plans are skipped
    for (const r of data.routes || []) { const x = trips.get(r.trip_slug); if (x && !r.planned && r.from.lat != null && r.to.lat != null) x.legs.push(r); }
    for (const x of trips.values()) { x.planned = (data.routes || []).some(r => r.trip_slug === x.slug) && !x.legs.length; x.legs.sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))); }
    const list = [...trips.values()].filter(x => !x.planned).sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    if (!list.length) return;
    popup.current && popup.current.remove();
    ctl.current.stop = true; // end any replay still running
    const run = ctl.current = { paused: false, stop: false, speed: 1 };
    busy.current = true; clearTimeout(idle.current);
    const still = reducedMotion();
    const alive = () => { if (run.stop || map.current !== m) throw new Error('stop'); };
    const held = async () => { while (run.paused) { alive(); await new Promise(r => setTimeout(r, 80)); } alive(); };
    const wait = async ms => { let left = ms; while (left > 0) { alive(); await new Promise(r => setTimeout(r, 50)); if (!run.paused) left -= 50 * run.speed; } };
    const settle = () => new Promise(r => { if (!m.isMoving()) { r(); return; } m.once('moveend', () => r()); });
    const fly = async opts => { await held(); m.flyTo({ curve: 1.55, easing: easeInOutCubic, ...opts, duration: still ? 0 : (opts.duration || 2200) / run.speed, essential: true }); await settle(); await held(); };
    const trail = m.getSource('ea-trail'), plane = m.getSource('ea-plane');
    try {
      for (let n = 0; n < list.length; n++) {
        const tr = list[n];
        setShow({ n, total: list.length, title: tr.title, date: tr.date, slug: tr.slug, paused: run.paused, speed: run.speed });
        const done = [];
        for (const leg of tr.legs) {
          const coords = arc(leg.from, leg.to, 96);
          const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
          await held();
          m.fitBounds(b, { padding: 90, maxZoom: 5.5, duration: still ? 0 : 1600 / run.speed, easing: easeInOutCubic, essential: true });
          await settle(); await held();
          const total = still ? 1 : Math.min(4200, 1400 + (leg.distance_km || 1000) * 0.3);
          let t0 = performance.now(), elapsed = 0, shown = -1;
          while (elapsed < total) {
            alive();
            await new Promise(r => requestAnimationFrame(r));
            const now = performance.now(); if (!run.paused) elapsed += (now - t0) * run.speed; t0 = now;
            const k = Math.max(2, Math.ceil(Math.min(1, elapsed / total) * coords.length));
            if (k === shown) continue; // nothing new to draw this frame
            shown = k;
            trail.setData(fc([...done, line(coords.slice(0, k))]));
            plane.setData(fc([pt(coords[k - 1][0], coords[k - 1][1], { bearing: bearingBetween(coords[k - 2], coords[k - 1]) })]));
          }
          done.push(line(coords));
        }
        // land where the journey ended: the last travelled leg's arrival (a round trip ends at its farthest stop)
        const out = tr.legs.filter(l => !(tr.legs.length > 1 && l === tr.legs[tr.legs.length - 1] && Math.abs(l.to.lat - tr.legs[0].from.lat) < 0.5 && Math.abs(l.to.lng - tr.legs[0].from.lng) < 0.5));
        const end = out[out.length - 1]?.to;
        const stop = end ? { lng: end.lng, lat: end.lat } : tr.stops[tr.stops.length - 1];
        if (stop) await fly({ center: [stop.lng, stop.lat], zoom: 6.4, pitch: 42, bearing: -12, duration: 3200 });
        plane.setData(fc([]));
        await wait(2600);
        trail.setData(fc([]));
        await fly({ pitch: 0, bearing: 0, zoom: Math.max(2, m.getZoom() - 3), duration: 1600 });
      }
      await fly({ center: HOME_CENTER, zoom: homeZoom(host.current), pitch: 0, duration: 2000 });
    } catch (e) { /* stopped */ }
    if (map.current !== m || (run.stop && ctl.current !== run)) return; // the map was rebuilt or a new replay took over
    try { m.stop(); trail.setData(fc([])); plane.setData(fc([])); m.easeTo({ pitch: 0, bearing: 0, duration: 0 }); } catch (e) {}
    setShow(null); busy.current = false;
    onReplayEnd && onReplayEnd();
  }, [data, slugs, ready, onReplayEnd]);

  // ?focus=lat,lng[,zoom] opens the Earth on a place (used by the admin's «روی کره» links)
  useEffect(() => {
    const m = map.current, f = String(focus || '').split(',').map(Number);
    if (!m || !ready || f.length < 2 || !f.slice(0, 2).every(Number.isFinite) || Math.abs(f[0]) > 90 || Math.abs(f[1]) > 180) return;
    busy.current = true; clearTimeout(idle.current);
    m.jumpTo({ center: [f[1], f[0]], zoom: Number.isFinite(f[2]) ? Math.min(16, Math.max(1, f[2])) : 12 });
    updateCrumb(m);
  }, [focus, ready]);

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
          <button type="button" className="at-icon" onClick={() => { ctl.current.paused = !ctl.current.paused; if (ctl.current.paused) map.current?.stop(); setShow(s => ({ ...s, paused: ctl.current.paused })); }} aria-label={show.paused ? t('e_play') : t('e_pause')} title={show.paused ? t('e_play') : t('e_pause')}>{show.paused ? <Play size={16} /> : <Pause size={16} />}</button>
          <button type="button" className={`at-icon ${show.speed > 1 ? 'on' : ''}`} onClick={() => { ctl.current.speed = ctl.current.speed > 1 ? 1 : 2; setShow(s => ({ ...s, speed: ctl.current.speed })); }} aria-label={t('e_speed')} title={t('e_speed')}><FastForward size={16} /></button>
          <A className="at-icon" href={'/atlas/trip/' + encodeURIComponent(show.slug)} aria-label={t('e_open_trip')} title={t('e_open_trip')}><Route size={16} /></A>
          <button type="button" className="at-icon" onClick={() => { ctl.current.stop = true; map.current?.stop(); }} aria-label={t('e_stop')} title={t('e_stop')}><X size={16} /></button>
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

// a small airliner drawn once on a canvas (no external image), nose up = north; rotated by the route bearing
function addPlaneIcon(map) {
  if (map.hasImage('atlas-plane')) return;
  const c = document.createElement('canvas'); c.width = c.height = 96;
  const x = c.getContext('2d'); if (!x) return;
  x.translate(48, 48);
  x.fillStyle = '#fff8e9'; x.strokeStyle = '#90652c'; x.lineWidth = 2; x.lineJoin = 'round';
  x.shadowColor = 'rgba(255,205,116,.8)'; x.shadowBlur = 10;
  x.beginPath();
  x.moveTo(0, -39); x.quadraticCurveTo(5, -36, 5, -22); x.lineTo(5, -9); x.lineTo(33, 8); x.lineTo(33, 15); x.lineTo(5, 6);
  x.lineTo(4, 24); x.lineTo(13, 31); x.lineTo(13, 36); x.lineTo(0, 32); x.lineTo(-13, 36); x.lineTo(-13, 31); x.lineTo(-4, 24);
  x.lineTo(-5, 6); x.lineTo(-33, 15); x.lineTo(-33, 8); x.lineTo(-5, -9); x.lineTo(-5, -22); x.quadraticCurveTo(-5, -36, 0, -39);
  x.closePath(); x.fill(); x.stroke();
  map.addImage('atlas-plane', x.getImageData(0, 0, 96, 96), { pixelRatio: 3 });
}
