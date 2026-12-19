// 2D map (MapLibre GL, BSD-3) — loaded lazily. Vector tiles from OpenFreeMap (OpenMapTiles schema, © OpenStreetMap
// contributors) unless the owner set another style in the admin settings. Clustered points, optional numbered pins,
// recorded routes, a compass that follows the bearing (detail 17), fullscreen, Persian labels via the bundled RTL plugin.
import { useEffect, useRef, useState, forwardRef, useImperativeHandle } from 'react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import rtlUrl from './rtl-plugin.js?worker&url';
import { Plus, Minus, Maximize2, Minimize2 } from 'lucide-react';
import { useI18n } from './i18n.js';
import { reducedMotion, cssVar } from './api.js';

maplibregl.setWorkerUrl(workerUrl);
let rtlStarted = false;
function ensureRtl() { if (rtlStarted) return; rtlStarted = true; try { maplibregl.setRTLTextPlugin(rtlUrl, true).catch(() => {}); } catch (e) {} }

const OFM = 'https://tiles.openfreemap.org/styles/';
const styleFor = custom => custom || OFM + (document.documentElement.dataset.mode === 'light' ? 'positron' : 'dark');

// labels in the reader's language where OSM has them (name:fa / name:en), else the local name
function localise(map, lang) {
  for (const layer of map.getStyle().layers || []) {
    if (layer.type !== 'symbol' || layer.source === 'pts' || layer.source === 'routes') continue;
    const tf = map.getLayoutProperty(layer.id, 'text-field');
    if (!tf || !JSON.stringify(tf).includes('name')) continue;
    map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:' + lang], ['get', 'name']]);
  }
}

const AtlasMap = forwardRef(function AtlasMap({ points = [], routes = [], numbered = false, cluster = true, active, onSelect, styleUrl, attribution, height = 420, cooperative = false, fitKey }, ref) {
  const i = useI18n(), { t } = i;
  const wrap = useRef(null), host = useRef(null), map = useRef(null), needle = useRef(null), popup = useRef(null);
  const [failed, setFailed] = useState(false), [full, setFull] = useState(false), [ready, setReady] = useState(0);
  const latest = useRef({ points, routes, onSelect }); latest.current = { points, routes, onSelect };

  useImperativeHandle(ref, () => ({
    flyTo(lat, lng, zoom = 13) { map.current && map.current.flyTo({ center: [lng, lat], zoom, duration: reducedMotion() ? 0 : 1100, essential: true }); },
  }));

  useEffect(() => {
    if (!host.current) return;
    ensureRtl();
    let m;
    try {
      m = new maplibregl.Map({
        container: host.current, style: styleFor(styleUrl), center: [53, 32], zoom: 1.6, attributionControl: false, cooperativeGestures: cooperative,
        fadeDuration: reducedMotion() ? 0 : 300, dragRotate: true, pitchWithRotate: false, locale: { 'CooperativeGesturesHandler.WindowsHelpText': i.lang === 'fa' ? 'برای بزرگ‌نمایی Ctrl را نگه دار و اسکرول کن' : 'Use Ctrl + scroll to zoom the map', 'CooperativeGesturesHandler.MacHelpText': i.lang === 'fa' ? 'برای بزرگ‌نمایی ⌘ را نگه دار و اسکرول کن' : 'Use ⌘ + scroll to zoom the map', 'CooperativeGesturesHandler.MobileHelpText': i.lang === 'fa' ? 'برای حرکت نقشه از دو انگشت استفاده کن' : 'Use two fingers to move the map' },
      });
    } catch (e) { setFailed(true); return; }
    map.current = m;
    m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: styleUrl ? (attribution || undefined) : undefined /* OpenFreeMap styles carry their own credit */ }), i.dir === 'rtl' ? 'bottom-left' : 'bottom-right');
    m.once('load', () => { const a = host.current && host.current.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show'); if (a) a.classList.remove('maplibregl-compact-show'); }); // credit stays one tap away (ⓘ)
    m.on('error', e => { if (e && e.error && /style|Failed to fetch/i.test(String(e.error.message || '')) && !m.isStyleLoaded()) setFailed(true); });
    m.on('rotate', () => { if (needle.current) needle.current.style.transform = `rotate(${-m.getBearing()}deg)`; });
    m.on('style.load', () => { localise(m, i.lang); addLayers(m); setReady(n => n + 1); });
    m.on('click', 'clusters', async e => {
      const f = e.features[0], z = await m.getSource('pts').getClusterExpansionZoom(f.properties.cluster_id);
      m.easeTo({ center: f.geometry.coordinates, zoom: z, duration: reducedMotion() ? 0 : 500 });
    });
    m.on('click', 'pts', e => { const id = e.features[0].properties.id; latest.current.onSelect && latest.current.onSelect(id); });
    m.on('mouseenter', 'pts', e => { m.getCanvas().style.cursor = 'pointer'; showCard(m, e.features[0]); });
    m.on('mouseleave', 'pts', () => { m.getCanvas().style.cursor = ''; popup.current && popup.current.remove(); });
    m.on('mouseenter', 'clusters', () => { m.getCanvas().style.cursor = 'pointer'; });
    m.on('mouseleave', 'clusters', () => { m.getCanvas().style.cursor = ''; });

    const ro = new ResizeObserver(() => m.resize()); ro.observe(host.current);
    const mo = new MutationObserver(() => { if (!styleUrl) m.setStyle(styleFor(null)); });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    const fs = () => { setFull(document.fullscreenElement === wrap.current); setTimeout(() => m.resize(), 50); };
    document.addEventListener('fullscreenchange', fs);
    return () => { ro.disconnect(); mo.disconnect(); document.removeEventListener('fullscreenchange', fs); popup.current && popup.current.remove(); m.remove(); map.current = null; };
  }, [styleUrl, i.lang]);

  function addLayers(m) {
    const accent = cssVar('--g-accent', '#d8a44c'), fg = cssVar('--g-accent-fg', '#221904'), panel = cssVar('--g-panel', '#141416');
    if (!m.getSource('routes')) m.addSource('routes', { type: 'geojson', data: routeGeo(latest.current.routes) });
    if (!m.getLayer('routes')) m.addLayer({ id: 'routes', type: 'line', source: 'routes', paint: { 'line-color': accent, 'line-width': 2, 'line-opacity': 0.7, 'line-dasharray': [2, 2] } });
    if (!m.getSource('pts')) m.addSource('pts', { type: 'geojson', data: pointGeo(latest.current.points), cluster, clusterRadius: 42, clusterMaxZoom: 14 });
    const font = ['Noto Sans Bold'];
    if (cluster && !m.getLayer('clusters')) {
      m.addLayer({ id: 'clusters', type: 'circle', source: 'pts', filter: ['has', 'point_count'], paint: { 'circle-color': accent, 'circle-opacity': 0.88, 'circle-radius': ['step', ['get', 'point_count'], 15, 10, 19, 30, 24], 'circle-stroke-width': 3, 'circle-stroke-color': panel } });
      m.addLayer({ id: 'cluster-n', type: 'symbol', source: 'pts', filter: ['has', 'point_count'], layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': font, 'text-size': 12, 'text-allow-overlap': true }, paint: { 'text-color': fg } });
    }
    if (!m.getLayer('pts')) {
      m.addLayer({ id: 'pts', type: 'circle', source: 'pts', filter: ['!', ['has', 'point_count']], paint: { 'circle-color': ['case', ['==', ['get', 'planned'], true], panel, accent], 'circle-radius': numbered ? 11 : 7, 'circle-stroke-width': ['case', ['==', ['get', 'planned'], true], 2, 2.5], 'circle-stroke-color': ['case', ['==', ['get', 'planned'], true], accent, panel] } });
      m.addLayer({ id: 'pts-active', type: 'circle', source: 'pts', filter: ['==', ['get', 'id'], '__none__'], paint: { 'circle-color': 'rgba(0,0,0,0)', 'circle-radius': numbered ? 17 : 13, 'circle-stroke-width': 2.5, 'circle-stroke-color': accent } });
      if (numbered) m.addLayer({ id: 'pts-n', type: 'symbol', source: 'pts', filter: ['!', ['has', 'point_count']], layout: { 'text-field': ['to-string', ['get', 'n']], 'text-font': font, 'text-size': 11, 'text-allow-overlap': true }, paint: { 'text-color': fg } });
    }
  }

  // floating card for a point (DOM built with textContent)
  function showCard(m, f) {
    const p = latest.current.points.find(x => x.id === f.properties.id); if (!p) return;
    const el = document.createElement('div'); el.className = 'at-map-card'; el.dir = i.dir;
    if (p.img) { const im = document.createElement('img'); im.src = p.img; im.alt = ''; el.appendChild(im); }
    const b = document.createElement('b'); b.textContent = (p.n ? i.num(p.n) + '. ' : '') + (p.title || ''); el.appendChild(b);
    if (p.sub) { const s = document.createElement('small'); s.textContent = p.sub; el.appendChild(s); }
    popup.current && popup.current.remove();
    popup.current = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 14, className: 'at-map-pop', maxWidth: '240px' }).setLngLat(f.geometry.coordinates).setDOMContent(el).addTo(m);
  }

  // data → sources, then fit
  useEffect(() => {
    const m = map.current; if (!m || !ready) return;
    const src = m.getSource('pts'), rs = m.getSource('routes');
    if (src) src.setData(pointGeo(points)); if (rs) rs.setData(routeGeo(routes));
  }, [points, routes, ready]);
  useEffect(() => {
    const m = map.current; if (!m || !ready) return;
    const pts = points.filter(p => p.lat != null && p.lng != null);
    const all = [...pts.map(p => [p.lng, p.lat]), ...routes.flatMap(r => [[r.from.lng, r.from.lat], [r.to.lng, r.to.lat]])];
    if (!all.length) return;
    if (all.length === 1) { m.jumpTo({ center: all[0], zoom: 11 }); return; }
    const b = all.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(all[0], all[0]));
    m.fitBounds(b, { padding: 56, maxZoom: 13, duration: 0 });
  }, [fitKey, ready]);
  useEffect(() => {
    const m = map.current; if (!m || !ready || !m.getLayer('pts-active')) return;
    m.setFilter('pts-active', ['==', ['get', 'id'], active || '__none__']);
  }, [active, ready]);

  if (failed) return <div className="at-map-off" style={{ height }}><p>{t('map_off')}</p></div>;
  const zoom = d => map.current && map.current.easeTo({ zoom: map.current.getZoom() + d, duration: reducedMotion() ? 0 : 300 });
  const fullscreen = () => { if (document.fullscreenElement) document.exitFullscreen(); else wrap.current.requestFullscreen?.(); };
  return (
    <div ref={wrap} className="at-map" style={{ height }}>
      <div ref={host} className="at-map-canvas" />
      <div className="at-map-tools">
        <button type="button" className="at-compass" onClick={() => map.current && map.current.resetNorthPitch({ duration: reducedMotion() ? 0 : 500 })} title={t('compass')} aria-label={t('compass')}>
          <svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="18" className="ring" /><g ref={needle} className="needle"><path d="M20 5 L25 20 L20 18 L15 20 Z" className="n" /><path d="M20 35 L15 20 L20 22 L25 20 Z" className="s" /></g><text x="20" y="4.6" textAnchor="middle">N</text></svg>
        </button>
        <button type="button" className="at-icon" onClick={() => zoom(1)} aria-label="+"><Plus size={16} /></button>
        <button type="button" className="at-icon" onClick={() => zoom(-1)} aria-label="−"><Minus size={16} /></button>
        <button type="button" className="at-icon" onClick={fullscreen} aria-label={full ? t('exit_fullscreen') : t('fullscreen')} title={full ? t('exit_fullscreen') : t('fullscreen')}>{full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
      </div>
    </div>
  );
});
export default AtlasMap;

function pointGeo(points) {
  return { type: 'FeatureCollection', features: points.filter(p => p.lat != null && p.lng != null).map(p => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: { id: p.id, n: p.n || 0, planned: !!p.planned } })) };
}
function routeGeo(routes) {
  return { type: 'FeatureCollection', features: routes.filter(r => r.from.lat != null && r.to.lat != null).map(r => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[r.from.lng, r.from.lat], [r.to.lng, r.to.lat]] }, properties: {} })) };
}
