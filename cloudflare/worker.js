// هِسته / Haste — Cloudflare Worker entry (the app's only backend).
// Code lives in cloudflare/lib/: helpers.js (makeHelpers), api.js (handleApi, all /api/* routes),
// edge.js (webhook, cron, tgju, uploads, shared list), security.js (CSP + security headers).
// Edit those files directly. Tests: test/worker-smoke.js, test/smoke.js (via test/worker-host.js).
// Persistence: D1 `kv` shards the application state so no individual row can approach D1's 2 MB value
// ceiling; read()/write() keep the legacy in-memory object shape, so routes don't know how state is stored.
import { handleApi } from './lib/api.js';
import { sessionState, handleUploadGet, handleSharedShop, handleTelegramWebhook, runScheduled, handleTgju, handleTgjuHistory } from './lib/edge.js';
import { withSecurityHeaders } from './lib/security.js';
import { handleAtlas, handleAtlasMedia } from './lib/atlas.js';

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(await routeRequest(request, env, ctx));
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
};

// a printable report kept for 30 minutes (see /api/report-link); no scripts may run in it (security.js)
async function reportLink(id, env) {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key=?').bind('tmp:report:' + id).first().catch(() => null);
  let rec = null; try { rec = row && JSON.parse(row.value); } catch (e) {}
  const H = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Lifeos-Csp': 'report' };
  if (!rec || !(rec.exp > Date.now())) return new Response('<!doctype html><meta charset="utf-8"><p dir="rtl" style="font:16px Tahoma;padding:24px">این لینک گزارش منقضی شده است؛ دوباره از LifeOS بساز.</p>', { status: 404, headers: H });
  return new Response(rec.html, { headers: H });
}

// /atlas, /atlas/trip/<slug>, … → public/atlas-app/index.html. The map style host the owner chose is added to
// this page's CSP connect-src (security.js); a style host that is not plain https is ignored.
async function atlasShell(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
  const r = await env.ASSETS.fetch(new Request(new URL('/atlas-app/', url), { headers: request.headers }));
  if (r.status !== 200) return new Response('My Atlas is not built yet (npm run build:atlas).', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  let extra = '';
  try {
    const row = await (env.ATLAS_DB || env.DB).prepare('SELECT map_style_url FROM atlas_settings LIMIT 1').first();
    const u = row && row.map_style_url ? new URL(row.map_style_url) : null;
    if (u && u.protocol === 'https:' && /^[a-z0-9.-]+$/i.test(u.host)) extra = u.origin;
  } catch (e) { /* tables not migrated yet: default map host only */ }
  const h = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Lifeos-Csp': 'atlas' });
  if (extra) h.set('X-Lifeos-Csp-Connect', extra);
  return new Response(request.method === 'HEAD' ? null : r.body, { status: 200, headers: h });
}

async function routeRequest(request, env, ctx) {
  {
    const url = new URL(request.url);
    if (url.pathname === '/api/telegram/webhook' && request.method === 'POST') return handleTelegramWebhook(request, env);
    if (url.pathname === '/api/tgju') return handleTgju(request, env);
    if (url.pathname === '/api/tgju/history') return handleTgjuHistory(request, env);
    if (url.pathname.startsWith('/uploads/') && request.method === 'GET') return handleUploadGet(url.pathname, request, env);
    if (url.pathname.startsWith('/s/') || url.pathname.startsWith('/api/s/')) return handleSharedShop(url, request, env);
    if (/^\/r\/[a-f0-9]{32}$/.test(url.pathname) && request.method === 'GET') return reportLink(url.pathname.slice(3), env);
    // My Atlas: public reads + owner writes (lib/atlas.js enforces visibility itself), and its private media server
    if (url.pathname === '/api/atlas' || url.pathname.startsWith('/api/atlas/') || url.pathname === '/api/admin/atlas' || url.pathname.startsWith('/api/admin/atlas/')) return handleAtlas(request, env);
    if (url.pathname.startsWith('/atlas-media/')) return handleAtlasMedia(request, env);
    // My Atlas public site: its own small bundle (public/atlas-app/, built by vite.atlas.config.mjs) — no LifeOS code,
    // no login. Every page path serves the same shell; the app routes on the client and the API decides what is visible.
    if (url.pathname === '/atlas' || url.pathname.startsWith('/atlas/')) return atlasShell(request, env, url);
    if (url.pathname.startsWith('/atlas-app/')) {
      const r = await env.ASSETS.fetch(request);
      if (r.status !== 200 || /text\/html/i.test(r.headers.get('content-type') || '')) return new Response('not found', { status: 404 }); // never the LifeOS SPA fallback
      const out = new Response(r.body, r);
      if (/\/atlas-app\/assets\/.+-[A-Za-z0-9_-]{8,}\./.test(url.pathname)) out.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      return out;
    }
    // owner panel lives in the SPA; the login gate below still applies after the redirect
    if (/^\/admin\/atlas(\/.*)?$/.test(url.pathname)) return Response.redirect(new URL('/?page=atlas-admin', url).toString(), 302);
    if (!url.pathname.startsWith('/api/')) {
      // 🚧 دروازه‌ی لاگین: بدون نشست معتبر، هیچ محتوایی سرو نمی‌شود — فقط صفحه‌ی ورود
      const isPublic = /^\/design\/login-page(\.html)?$/.test(url.pathname) || url.pathname === '/shared-theme.css' || url.pathname === '/shared-ui.js' || url.pathname === '/shared-shell.css' || /^\/assets\/fonts\/vazirmatn-(arabic|latin)\.woff2$/.test(url.pathname) || url.pathname === '/manifest.webmanifest' || /^\/assets\/img\/(icon-\d+|apple-touch-icon|favicon-32|logo|logo-[a-z]+)\.png$/.test(url.pathname) || url.pathname === '/favicon.ico';
      if (!isPublic) {
        let authed = false;
        try {
          authed = !!(await sessionState(request, env)).user;
        } catch (e) {}
        if (!authed) return Response.redirect(new URL('/design/login-page.html', url).toString(), 302);
      }
      return env.ASSETS.fetch(request);
    }
    return handleApi(request, env);
  }
}

