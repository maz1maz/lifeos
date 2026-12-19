// Shared MapLibre setup for the 2D map and the zoomable Earth: worker URL, Persian RTL text, localised labels.
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import rtlUrl from './rtl-plugin.js?worker&url';

maplibregl.setWorkerUrl(workerUrl);
let rtlStarted = false;
export function ensureRtl() { if (rtlStarted) return; rtlStarted = true; try { maplibregl.setRTLTextPlugin(rtlUrl, true).catch(() => {}); } catch (e) {} }

export const OFM = 'https://tiles.openfreemap.org/styles/';

// labels in the reader's language where OSM has them (name:fa / name:en), else the local name
export function localise(map, lang, skip = []) {
  for (const layer of map.getStyle().layers || []) {
    if (layer.type !== 'symbol' || skip.includes(layer.source)) continue;
    const tf = map.getLayoutProperty(layer.id, 'text-field');
    if (!tf || !JSON.stringify(tf).includes('name')) continue;
    map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:' + lang], ['get', 'name']]);
  }
}

// great-circle arc as a LineString (longitudes unwrapped so it never jumps across the antimeridian)
export function arc(a, b, n = 64) {
  const r = Math.PI / 180, d = 180 / Math.PI;
  const [la1, lo1, la2, lo2] = [a.lat * r, a.lng * r, b.lat * r, b.lng * r];
  const w = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
  if (!w) return [[a.lng, a.lat], [b.lng, b.lat]];
  const out = [];
  for (let k = 0; k <= n; k++) {
    const f = k / n, A = Math.sin((1 - f) * w) / Math.sin(w), B = Math.sin(f * w) / Math.sin(w);
    const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2), y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2), z = A * Math.sin(la1) + B * Math.sin(la2);
    let lng = Math.atan2(y, x) * d;
    if (out.length) { const prev = out[out.length - 1][0]; while (lng - prev > 180) lng -= 360; while (prev - lng > 180) lng += 360; }
    out.push([lng, Math.atan2(z, Math.sqrt(x * x + y * y)) * d]);
  }
  return out;
}

// initial compass bearing from a to b ([lng, lat] pairs), degrees clockwise from north
export function bearingBetween(a, b) {
  const r = Math.PI / 180, l1 = a[1] * r, l2 = b[1] * r, dl = (b[0] - a[0]) * r;
  const y = Math.sin(dl) * Math.cos(l2), x = Math.cos(l1) * Math.sin(l2) - Math.sin(l1) * Math.cos(l2) * Math.cos(dl);
  return (Math.atan2(y, x) / r + 360) % 360;
}

export const easeInOutCubic = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

export { earthQuality } from './quality.js';

export default maplibregl;
export { maplibregl };
