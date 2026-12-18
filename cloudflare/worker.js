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

