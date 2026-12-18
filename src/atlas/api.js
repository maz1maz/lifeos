// Data + routing helpers for the public atlas. The server decides visibility; this file only asks.
import { useEffect, useState, useCallback, useSyncExternalStore } from 'react';

// a share link (?share=<64 hex>) is kept for this tab so moving between pages of the shared trip keeps working
const SHARE_KEY = 'atlas-share';
export const SHARE = (() => {
  const q = new URLSearchParams(location.search).get('share');
  try {
    if (q && /^[0-9a-f]{64}$/.test(q)) { sessionStorage.setItem(SHARE_KEY, q); return q; }
    const s = sessionStorage.getItem(SHARE_KEY);
    return s && /^[0-9a-f]{64}$/.test(s) ? s : null;
  } catch (e) { return q && /^[0-9a-f]{64}$/.test(q) ? q : null; }
})();

export class ApiError extends Error { constructor(msg, status, code) { super(msg); this.status = status; this.code = code; } }

export async function getJson(path, { signal } = {}) {
  const u = new URL(path, location.origin);
  if (SHARE && !u.searchParams.has('share')) u.searchParams.set('share', SHARE);
  const r = await fetch(u.pathname + u.search, { credentials: 'same-origin', signal, headers: { Accept: 'application/json' } });
  let body = null; try { body = await r.json(); } catch (e) {}
  if (!r.ok) throw new ApiError((body && body.error) || 'HTTP ' + r.status, r.status, body && body.code);
  return body;
}

// tiny fetch hook: { data, error, loading, reload }
export function useApi(path) {
  const [state, set] = useState({ data: null, error: null, loading: !!path });
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) { set({ data: null, error: null, loading: false }); return; }
    const ac = new AbortController();
    set(s => ({ data: s.data && s.path === path ? s.data : null, error: null, loading: true, path }));
    getJson(path, { signal: ac.signal }).then(data => set({ data, error: null, loading: false, path }), error => { if (error.name !== 'AbortError') set({ data: null, error, loading: false, path }); });
    return () => ac.abort();
  }, [path, n]);
  return { ...state, reload: useCallback(() => setN(x => x + 1), []) };
}

// ── history routing (every /atlas… path serves the same shell) ──
const listeners = new Set();
const emit = () => listeners.forEach(f => f());
window.addEventListener('popstate', emit);
const snapshot = () => location.pathname + location.search;
export function useLocation() { return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, snapshot); }
export function navigate(to, { replace = false, keepScroll = false } = {}) {
  if (to === snapshot()) return;
  const samePath = new URL(to, location.origin).pathname === location.pathname;
  const go = () => { history[replace ? 'replaceState' : 'pushState'](null, '', to); emit(); if (!keepScroll && !samePath) window.scrollTo({ top: 0 }); };
  // smooth view transitions where the browser has them (detail 7); reduced motion skips it
  if (document.startViewTransition && !samePath && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(go); else go();
}
export function setQuery(patch, opts = { replace: true, keepScroll: true }) {
  const u = new URL(location.href);
  for (const [k, v] of Object.entries(patch)) { if (v == null || v === '' || v === false) u.searchParams.delete(k); else u.searchParams.set(k, v === true ? '1' : v); }
  navigate(u.pathname + u.search, opts);
}
// internal link: plain <a href> (works with modifier keys / new tab) that routes in-app on a normal click
export function onLink(e) {
  const a = e.currentTarget;
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === '_blank') return;
  const u = new URL(a.href);
  if (u.origin !== location.origin || !u.pathname.startsWith('/atlas')) return;
  e.preventDefault();
  navigate(u.pathname + u.search + u.hash);
}

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const hasWebGL = () => { try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch (e) { return false; } };
// stable pseudo-random number in [0,1) from a string (polaroid rotation, stamp tilt…) — deterministic, no Math.random
export function seeded(s) { let h = 0x811c9dc5; for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return (h >>> 0) / 4294967296; }
export const cssVar = (name, fallback) => (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() || fallback;

// map style chosen by the owner (admin settings) — read once from /api/atlas
let mapInfo = null;
export function useMapInfo() {
  const [v, set] = useState(mapInfo ? mapInfo.value : undefined);
  useEffect(() => {
    if (!mapInfo) mapInfo = { p: getJson('/api/atlas').then(r => (mapInfo.value = r.map || {}), () => (mapInfo.value = {})) };
    mapInfo.p.then(x => set(x));
  }, []);
  return v;
}
