// Worker smoke test: exercises the REAL cloudflare/worker.js artifact in-process,
// with an in-memory fake for the D1 `kv` table.
//
// Why this exists: `node server.js` never sees makeHeaders' `return {...}` or the
// handleApi destructuring, so test/smoke.js stays green even when a helper is
// defined but not exported — while every request to the affected routes dies
// with ReferenceError (HTTP 500) on Cloudflare. This test imports worker.js
// itself, so that exact bug class fails here. Any HTTP 500 anywhere in this
// file is an automatic failure (see call()).
//
// Run with: npm test  (or) node test/worker-smoke.js
// Zero new prerequisites: the static `xlsx` import is stubbed out (the single
// route that needs it is skipped here; production bundles the real package via
// wrangler). Routes that need real network (tgju, news sync) or secrets are
// asserted at their pre-network 503/400 guards instead.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok  - ${name}`); }
  else { fail++; console.log(`  FAIL- ${name}` + (extra ? `  [${extra}]` : '')); }
}
function today() {
  try {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' });
    const parts = {};
    for (const p of f.formatToParts(new Date())) if (p.type !== 'literal') parts[p.type] = p.value;
    return parts.year + '-' + parts.month + '-' + parts.day;
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}
function daysAgo(n) {
  const dt = new Date(today() + 'T12:00:00Z');
  dt.setUTCDate(dt.getUTCDate() - n);
  return dt.toISOString().slice(0, 10);
}

const { makeKvD1 } = require('./d1-kv-fake');
function makeEnv(legacy = null) {
  const store = new Map();
  if (legacy !== null) store.set('db', JSON.stringify(legacy));
  return {
    DB: makeKvD1(store),
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    // No secrets on purpose — same as test/smoke.js (no .env there either).
  };
}

async function main() {
  // cloudflare/worker.js + cloudflare/lib/*.js, imported from a temp copy (see test/load-worker.js)
  const worker = (await require('./load-worker').loadWorkerModule()).default;
  if (!worker || typeof worker.fetch !== 'function') throw new Error('worker.js did not export { fetch }');

  // The legacy value is just under D1's former hard limit. It contains a
  // user-owned array large enough to prove that v2 splits it before saving.
  const env = makeEnv({
    users: [], sessions: [], tasks: [], inbox: [], daily: [],
    transactions: Array.from({ length: 4 }, (_, i) => ({ id: 'seed-' + i, userId: 'seed-user', note: 'x'.repeat(400000) })),
    _meta: { currencyUnit: 'IRR' },
  });
  async function call(p, { method = 'GET', cookie = null, body = null } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let b;
    if (body !== null) { headers['content-type'] = 'application/json'; b = JSON.stringify(body); }
    const res = await worker.fetch(new Request('https://worker-smoke.local' + p, { method, headers, body: b }), env, {});
    const text = await res.text();
    let d = null;
    try { d = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON body */ }
    // The whole point of this file: any 500 (e.g. ReferenceError from a helper
    // that is defined but not exported) fails immediately, with the route shown.
    if (res.status === 500) check(`no 500 on ${method} ${p}`, false, String(text).slice(0, 160));
    return { status: res.status, d, text, headers: res.headers };
  }

  console.log('\n[W1] auth on the worker artifact');
  const email = `wsmoke_${Date.now()}@example.com`;
  const signup = await call('/api/auth/signup', { method: 'POST', body: { name: 'Wsmoke', email, password: 'secret123' } });
  check('signup -> 201', signup.status === 201);
  {
    // HTML gets a CSP whose script-src lists the exact sha256 of each inline <script> (no 'unsafe-inline')
    const inline = "document.documentElement.dataset.mode='dark'";
    const htmlEnv = { ...env, ASSETS: { fetch: async () => new Response(`<html><head><script>${inline}</script><script src="/a.js"></script></head></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } }) } };
    const page = await worker.fetch(new Request('https://worker-smoke.local/design/login-page.html'), htmlEnv, {});
    const csp = page.headers.get('content-security-policy') || '';
    const want = require('crypto').createHash('sha256').update(inline).digest('base64');
    const scriptSrc = (csp.split(';').find(x => x.trim().startsWith('script-src')) || '').trim();
    check('HTML CSP allows inline scripts only by their sha256', scriptSrc === `script-src 'self' 'sha256-${want}'` && /frame-ancestors 'self'/.test(csp) && /object-src 'none'/.test(csp), scriptSrc);
    check('HTML body survives the CSP pass unchanged', (await page.text()).includes(inline));
    // crypto chart page frames TradingView's widget; its script still may not run on our pages
    check('CSP frames TradingView charts but loads no TradingView script', /frame-src[^;]*https:\/\/s\.tradingview\.com/.test(csp) && !/tradingview/.test(scriptSrc), csp);
  }
  check('security headers on every response (nosniff, frame, HSTS, referrer)', signup.headers.get('x-content-type-options') === 'nosniff' && signup.headers.get('x-frame-options') === 'SAMEORIGIN' && /max-age=\d+/.test(signup.headers.get('strict-transport-security') || '') && !!signup.headers.get('referrer-policy'));
  const v2Rows = [...env.DB._store.entries()].filter(([key]) => key.startsWith('state:v2:'));
  check('legacy state migrates to v2 shards', env.DB._store.has('state:v2:meta') && !env.DB._store.has('db') && v2Rows.some(([key]) => key.includes('seed-user')));
  check('each persisted state shard stays below the safe size', v2Rows.filter(([key]) => key !== 'state:v2:meta').every(([, value]) => Buffer.byteLength(value) <= 1600000));
  const setCookies = typeof signup.headers.getSetCookie === 'function' ? signup.headers.getSetCookie() : [signup.headers.get('set-cookie')];
  const sidCookie = String(setCookies[0] || '').split(';')[0];
  check('signup sets an sid cookie', sidCookie.startsWith('sid='));
  const wrongPw = await call('/api/auth/login', { method: 'POST', body: { email, password: 'WRONG' } });
  check('login wrong password -> 401', wrongPw.status === 401);
  const login = await call('/api/auth/login', { method: 'POST', body: { email, password: 'secret123' } });
  check('login correct password -> 200', login.status === 200);
  const cookie = String((typeof login.headers.getSetCookie === 'function' ? login.headers.getSetCookie()[0] : login.headers.get('set-cookie')) || '').split(';')[0];
  const badAuth = await call('/api/tasks', { method: 'POST', cookie: 'sid=not-a-real-session', body: { title: 'x' } });
  check('invalid cookie on mutating route -> 401 (not a crash)', badAuth.status === 401);

  console.log('\n[W2] REGRESSION: the two routes that 500’d with ReferenceError on deploy');
  const tx = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'اسنپ', amount: 85000, kind: 'expense', date: today() } })).d;
  const patched = await call(`/api/transactions/${tx.id}`, { method: 'PATCH', cookie, body: { category: 'حمل‌ونقل' } });
  check('PATCH transaction category -> 200 (normalizeCategoryName wired)', patched.status === 200);
  check('manual category edit flags catManual', patched.d && patched.d.catManual === true);
  await call('/api/transactions', { method: 'POST', cookie, body: { title: 'داروخانه', amount: 310000, kind: 'expense', date: today() } });
  const preview = await call('/api/transactions/recategorize', { method: 'POST', cookie, body: {} });
  check('recategorize preview -> 200 (categorizeTransaction wired)', preview.status === 200 && preview.d && preview.d.applied === false && preview.d.matched >= 1);
  {
    await call('/api/debts', { method: 'POST', cookie, body: { person: 'تست', amount: 5000000, type: 'payable', dueDate: today() } });
    const jp = Object.fromEntries(new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', { timeZone: 'Asia/Tehran', year: 'numeric', month: 'numeric' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    const rep = await call(`/api/finance/monthly-report?jy=${parseInt(jp.year)}&jm=${parseInt(jp.month)}`, { cookie });
    check('monthly report -> 200 with income/expense lines', rep.status === 200 && /گزارش ماهانه/.test(rep.d?.text || '') && /هزینه/.test(rep.d.text), (rep.d?.text || rep.text).slice(0, 200));
    check('monthly report lists the due debt', /بدهی به تست/.test(rep.d?.text || ''));
    check('monthly report: Jalali month, «خالص ماه» (not the ambiguous «مانده»), «(تا امروز)» for the running month', /خالص ماه \(درآمد − هزینه\)/.test(rep.d.text) && !/⚖️ مانده/.test(rep.d.text) && /\(تا امروز\)/.test(rep.d.text) && /ریال/.test(rep.d.text), rep.d.text.slice(0, 400));
    const bad = await call('/api/finance/monthly-report?jy=1405&jm=13', { cookie });
    check('monthly report rejects bad month -> 400', bad.status === 400);
    const deb = (await call('/api/debts', { cookie })).d.items.find((x) => x.person === 'تست');
    const pay = await call(`/api/debts/${deb.id}/pay`, { method: 'POST', cookie, body: { amount: 2000000 } });
    check('partial debt payment reduces amount', pay.status === 200 && pay.d.amount === 3000000 && pay.d.paid === 2000000);
    const rec = await call('/api/transactions', { method: 'POST', cookie, body: { title: 'اجاره', amount: 1000, kind: 'expense', category: 'مسکن', date: daysAgo(70), recurrence: 'jmonthly' } });
    check('jalali-monthly recurring tx created', rec.status === 201 && rec.d.recurrenceId);
    const rl = await call('/api/transactions/recurring', { cookie });
    const chain = (rl.d?.items || []).find((x) => x.title === 'اجاره');
    check('recurring list advances the chain (>=2 occurrences, next date in future)', chain && chain.count >= 2 && chain.nextDate > today(), JSON.stringify(chain));
    const stop = await call('/api/transactions/recurring/stop', { method: 'POST', cookie, body: { recurrenceId: rec.d.recurrenceId } });
    check('stop recurring', stop.status === 200 && stop.d.stopped >= 1);
    const yr = await call(`/api/finance/year?jy=${parseInt(jp.year)}`, { cookie });
    check('year comparison -> 12+12 months', yr.status === 200 && yr.d.current.length === 12 && yr.d.previous.length === 12);
    const g = await call('/api/savings-goals', { method: 'POST', cookie, body: { title: 'لپ‌تاپ', target: 100 } });
    const dep = await call(`/api/savings-goals/${g.d.id}/deposit`, { method: 'POST', cookie, body: { amount: 40 } });
    check('savings goal deposit', dep.status === 200 && dep.d.saved === 40);
    const wr = await call('/api/finance/weekly-report', { cookie });
    check('weekly report text', wr.status === 200 && /مرور هفته/.test(wr.d.text));
    const scan = await call('/api/transactions/receipt-scan', { method: 'POST', cookie, body: { image: 'data:image/png;base64,AAAA' } });
    check('receipt scan without AI key -> 503 (not 500)', scan.status === 503);
    const nd = await call('/api/tasks', { method: 'POST', cookie, body: { title: 'بدون تاریخ', date: '' } });
    check('task without a chosen date defaults to today', nd.status === 201 && nd.d.date === today(), nd.d && nd.d.date);
    const att = await call('/api/attachments', { method: 'POST', cookie, body: { ownerType: 'task', ownerId: nd.d.id, name: 'a.txt', dataUrl: 'data:text/plain;base64,aGk=' } });
    check('attachment without telegram -> 503 with message (not 500)', att.status === 503);
    const mods = await call('/api/me', { method: 'PATCH', cookie, body: { modules: { football: false, watch: false } } });
    const me2 = await call('/api/me', { cookie });
    check('per-user modules saved', mods.status === 200 && me2.d.user.modules && me2.d.user.modules.football === false && me2.d.user.modules.finance === true);
    const rm = await call('/api/reminders', { method: 'POST', cookie, body: { title: 'قرص', date: today(), time: '09:00', leadMinutes: 10 } });
    check('reminder stores lead time', rm.status === 201 && rm.d.leadMinutes === 10);
    const sn = await call(`/api/reminders/${rm.d.id}/act`, { method: 'POST', cookie, body: { act: 'snooze' } });
    check('reminder snooze moves time ~15 min ahead', sn.status === 200 && /^\d{2}:\d{2}$/.test(sn.d.reminder.time) && sn.d.reminder.time !== '09:00');
    const tm = await call(`/api/reminders/${rm.d.id}/act`, { method: 'POST', cookie, body: { act: 'tomorrow' } });
    check('reminder tomorrow', tm.status === 200 && tm.d.reminder.date > today());
    const dn = await call(`/api/reminders/${rm.d.id}/act`, { method: 'POST', cookie, body: { act: 'done' } });
    check('reminder done', dn.status === 200 && dn.d.reminder.done === true);
    const pk = await call('/api/push/key', { cookie });
    check('VAPID public key generated (65-byte P-256, base64url)', pk.status === 200 && /^[A-Za-z0-9_-]{86,88}$/.test(pk.d.publicKey), pk.d && pk.d.publicKey);
    const pk2 = await call('/api/push/key', { cookie });
    check('VAPID key is stable', pk2.d.publicKey === pk.d.publicKey);
    const c1 = await call('/api/col/health', { method: 'POST', cookie, body: { date: today(), weight: 80.5, id: 'hack', userId: 'x' } });
    check('collection create strips id/userId', c1.status === 201 && c1.d.weight === 80.5 && c1.d.id !== 'hack');
    const c2 = await call(`/api/col/health/${c1.d.id}`, { method: 'PATCH', cookie, body: { weight: 80 } });
    check('collection patch', c2.status === 200 && c2.d.weight === 80);
    {
      // crypto wallets page: wallets with holdings, and a 2-year history doc (~730 points) must store whole
      const w = await call('/api/col/cryptoWallets', { method: 'POST', cookie, body: { name: 'Ledger', holdings: [{ coin: 'ETH', chain: 'Ethereum', amount: 1.5, price: 2400 }] } });
      const wl = await call('/api/col/cryptoWallets', { cookie });
      check('crypto wallet stored with holdings', w.status === 201 && wl.d.items.some(x => x.id === w.d.id && x.holdings[0].coin === 'ETH' && x.holdings[0].amount === 1.5));
      const points = Array.from({ length: 730 }, (_, i) => ({ t: new Date(Date.UTC(2024, 9, 28) + i * 864e5).toISOString(), total: 90000 + i, wallets: { [w.d.id]: 90000 + i, other1: 1234.56, other2: 98765.43 }, est: true }));
      const hb = await call('/api/col/cryptoHistory', { method: 'POST', cookie, body: { day: 'backfill', points } });
      check('crypto history keeps 730 points', hb.status === 201 && hb.d.points.length === 730 && hb.d.points[729].total === 90729);
      const tr = await call('/api/col/cryptoTrades', { method: 'POST', cookie, body: { items: Array.from({ length: 90 }, (_, k) => ({ date: '2021-04-15', type: k % 9 ? 'buy' : 'sell', coin: 'C' + k, amount: 10 + k, usd: 100 + k })) } });
      check('crypto trades stored in one batch', tr.status === 201 && tr.d.items.length === 90 && (await call('/api/col/cryptoTrades', { cookie })).d.items.length === 90);
    }
    {
      // a contract's bill of quantities + measurement sheet + cover logos must survive whole (old limit cut JSON at 20k → 500)
      const boq = Array.from({ length: 120 }, (_, i) => ({ id: 'b' + i, desc: 'آیتم قرارداد شمارهٔ ' + i + ' — تهیه و نصب', qty: 100 + i, unit: 'مترمربع', price: 299818766 }));
      const measures = Array.from({ length: 300 }, (_, i) => ({ id: 'm' + i, statementNo: 1 + (i % 5), itemId: 'b' + (i % 120), date: '2026-06-16', qty: 1.5, note: 'ریزمتره' }));
      const logo = 'data:image/png;base64,' + 'A'.repeat(40000);
      const big = await call('/api/col/projectContracts', { method: 'POST', cookie, body: { projectId: 'p-boq', boq, measures, svBrand: { employerLogo: logo, note: 'x'.repeat(9000) } } });
      check('contract with large boq/measures/logo saves whole', big.status === 201 && big.d.boq.length === 120 && big.d.measures.length === 300 && big.d.svBrand.employerLogo === logo && big.d.svBrand.note.length === 9000);
      const huge = await call(`/api/col/projectContracts/${big.d.id}`, { method: 'PATCH', cookie, body: { measures: Array.from({ length: 5000 }, (_, i) => ({ id: 'm' + i, note: 'y'.repeat(100) })) } });
      check('oversized nested data -> 413 (not a 500)', huge.status === 413 && /حجم/.test(huge.d.error || ''));
      const plain = await call(`/api/col/projectContracts/${big.d.id}`, { method: 'PATCH', cookie, body: { note: 'z'.repeat(9000) } });
      check('plain long strings still cut at 8000', plain.status === 200 && plain.d.note.length === 8000);
    }
    check('unknown collection -> 404', (await call('/api/col/secrets', { cookie })).status === 404);
    const sh = await call('/api/shop/share', { method: 'POST', cookie, body: {} });
    const pub = await worker.fetch(new Request(`https://worker-smoke.local/api/s/${sh.d.code}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ add: 'نان، شیر' }) }), env, {});
    const pj = await pub.json();
    check('shared shopping list works without login', pub.status === 200 && pj.items.length === 2);
    check('shared list page served', (await worker.fetch(new Request(`https://worker-smoke.local/s/${sh.d.code}`), env, {})).status === 200);
    check('bad share code -> 404', (await worker.fetch(new Request('https://worker-smoke.local/s/deadbeef00'), env, {})).status === 404);
    // v44: loss limit, poker+bet month status, project report, portfolio snapshots, top-3 tasks
    check('me exposes backup/limit/project-report settings', await (async () => { const m = (await call('/api/me', { cookie })).d.user; return m.backupFreq === 'weekly' && m.funLossLimit === 0 && m.tgProjectsOn === true; })());
    const reportBrand = await call('/api/report-brand', { method: 'PATCH', cookie, body: { headerText: 'شرکت نما <b>', footerText: 'تهران · تلفن ۱۲۳', logo: 'data:image/png;base64,AA==' } });
    check('project PDF branding saves sanitized header, footer and logo', reportBrand.status === 200 && reportBrand.d.headerText === 'شرکت نما b' && reportBrand.d.footerText === 'تهران · تلفن ۱۲۳' && reportBrand.d.logo === 'data:image/png;base64,AA==');
    { // iPhone home-screen app: the report is kept behind a 30-minute /r/<id> link where no script may run
      const rl = await call('/api/report-link', { method: 'POST', cookie, body: { html: '<!doctype html><html><body><h1>گزارش</h1><script>alert(1)</script></body></html>' } });
      const page = rl.d && rl.d.url ? await worker.fetch(new Request('https://worker-smoke.local' + rl.d.url), env, {}) : null;
      const csp = page ? page.headers.get('content-security-policy') || '' : '';
      check('report link opens without login and blocks scripts', rl.status === 200 && /^\/r\/[a-f0-9]{32}$/.test(rl.d.url) && page.status === 200 && /گزارش/.test(await page.text()) && /default-src 'none'/.test(csp) && !/script-src/.test(csp) && !page.headers.get('x-lifeos-csp'));
      check('report link needs login and a whole page', (await call('/api/report-link', { method: 'POST', body: { html: '<!doctype html><p>x' } })).status === 401 && (await call('/api/report-link', { method: 'POST', cookie, body: { html: '<p>x' } })).status === 400);
      check('unknown report link -> 404', (await worker.fetch(new Request('https://worker-smoke.local/r/' + 'a'.repeat(32)), env, {})).status === 404);
    }
    check('project PDF branding rejects an oversized logo', (await call('/api/report-brand', { method: 'PATCH', cookie, body: { logo: 'data:image/png;base64,' + 'A'.repeat(230000) } })).status === 400);
    await call('/api/me', { method: 'PATCH', cookie, body: { funLossLimit: '100,000,000', backupFreq: 'daily' } });
    const me44 = (await call('/api/me', { cookie })).d.user;
    check('loss limit accepts grouped digits; backup freq saved', me44.funLossLimit === 100000000 && me44.backupFreq === 'daily');
    await call('/api/me', { method: 'PATCH', cookie, body: { backupFreq: 'hourly' } });
    check('invalid backup freq ignored', (await call('/api/me', { cookie })).d.user.backupFreq === 'daily');
    await call('/api/poker', { method: 'POST', cookie, body: { date: today(), buyIn: 300000000, cashOut: 100000000, location: 'X', usdRate: 1000000 } });
    await call('/api/bet', { method: 'POST', cookie, body: { date: today(), start: 100, balance: 50, usdRate: 1000000 } });
    const bt44 = (await call('/api/bet', { cookie })).d.items.find(x => x.date === today());
    check('bet day keeps the dollar rate it was entered with', bt44 && bt44.usdRate === 1000000, JSON.stringify(bt44));
    const fs44 = (await call('/api/fun/status', { cookie })).d;
    check('fun status: month net = poker + bet×rate', fs44.limit === 100000000 && fs44.poker === -200000000 && fs44.betUsd === -50 && fs44.net === -250000000, JSON.stringify(fs44));
    const pr44 = (await call('/api/col/projects', { method: 'POST', cookie, body: { name: 'پروژه تست', deadline: today() } })).d;
    await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pr44.id, title: 'کارت ۱', col: 'done', doneAt: Date.now() } });
    await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pr44.id, title: 'کارت ۲', col: 'todo' } });
    const rep44 = (await call('/api/projects/report', { cookie })).d;
    check('weekly project report text', /پروژه تست/.test(rep44.text) && /۵۰٪/.test(rep44.text) && /کارت ۱/.test(rep44.text), rep44.text);
    check('project report send without telegram -> 503', (await call('/api/projects/report', { method: 'POST', cookie })).status === 503);
    await call('/api/portfolio/snapshots', { method: 'POST', cookie, body: { date: '2026-01-01', value: 1000, cost: 800 } });
    await call('/api/portfolio/snapshots', { method: 'POST', cookie, body: { date: '2026-01-01', value: 1200, cost: 800 } });
    const ps44 = (await call('/api/portfolio/snapshots', { cookie })).d.items;
    check('portfolio snapshot upserts per day', ps44.length === 1 && ps44[0].value === 1200);
    check('bad snapshot -> 400', (await call('/api/portfolio/snapshots', { method: 'POST', cookie, body: { value: 'x' } })).status === 400);
    const t44 = (await call('/api/tasks', { method: 'POST', cookie, body: { title: 'مهم' } })).d;
    const m44 = await call(`/api/tasks/${t44.id}`, { method: 'PATCH', cookie, body: { mit: today() } });
    check('task can be starred as one of today\'s three', m44.d && m44.d.mit === today());
    check('bad mit value cleared', (await call(`/api/tasks/${t44.id}`, { method: 'PATCH', cookie, body: { mit: '<x>' } })).d.mit === '');
    // v45: admin overview — only the first account (no ADMIN_EMAILS) may read it
    const ad1 = await call('/api/admin/overview', { cookie });
    const meA = (await call('/api/me', { cookie })).d.user;
    check('admin flag matches access', (ad1.status === 200) === (meA.isAdmin === true), `${ad1.status} ${meA.isAdmin}`);
    if (ad1.status === 200) check('admin overview lists users without secrets', ad1.d.totals.users >= 1 && ad1.d.users.every(u => !('password' in u) && !('salt' in u)) && ad1.d.weeks.length === 12);
    const em45 = `wsmoke_second_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'Second', email: em45, password: 'secret123' } });
    const lg45 = await call('/api/auth/login', { method: 'POST', body: { email: em45, password: 'secret123' } });
    const ck45 = String((typeof lg45.headers.getSetCookie === 'function' ? lg45.headers.getSetCookie()[0] : lg45.headers.get('set-cookie')) || '').split(';')[0];
    check('a later account is not admin -> 403', (await call('/api/admin/overview', { cookie: ck45 })).status === 403);
    check('me.isAdmin false for later account', (await call('/api/me', { cookie: ck45 })).d.user.isAdmin === false);
    // crypto wallets are the admin's only: a later account can neither read nor write them, the admin still can
    const cw403 = await Promise.all([call('/api/col/cryptoWallets', { cookie: ck45 }), call('/api/col/cryptoWallets', { method: 'POST', cookie: ck45, body: { name: 'x', holdings: [] } }), call('/api/col/cryptoHistory', { cookie: ck45 }), call('/api/col/cryptoTrades', { cookie: ck45 })]);
    check('crypto collections -> 403 for a non-admin account', cw403.every(r => r.status === 403), cw403.map(r => r.status));
    check('crypto collections still open for the admin', (await call('/api/col/cryptoWallets', { cookie })).status === 200);
    check('crypto alert setting -> 403 for a non-admin account', (await call('/api/crypto/alert', { cookie: ck45 })).status === 403);
    check('crypto alert defaults to 10%', (await call('/api/crypto/alert', { cookie })).d.pct === 10);
    check('crypto alert rejects an out-of-range percent', (await call('/api/crypto/alert', { method: 'PATCH', cookie, body: { pct: 150 } })).status === 400);
    check('crypto alert saves a new percent', (await call('/api/crypto/alert', { method: 'PATCH', cookie, body: { pct: 15 } })).d.pct === 15);
    check('anonymous admin -> 401', (await call('/api/admin/overview')).status === 401);
    if (ad1.status === 200) {
      const sec = (await call('/api/admin/overview', { cookie })).d.users.find(u => u.email === em45);
      const lo = await call(`/api/admin/users/${sec.id}/logout`, { method: 'POST', cookie, body: {} });
      check('admin force-logout closes the other user\'s sessions', lo.status === 200 && lo.d.closed >= 1 && !(await call('/api/me', { cookie: ck45 })).d.user);
      const lg2 = await call('/api/auth/login', { method: 'POST', body: { email: em45, password: 'secret123' } });
      const ck2 = String((typeof lg2.headers.getSetCookie === 'function' ? lg2.headers.getSetCookie()[0] : lg2.headers.get('set-cookie')) || '').split(';')[0];
      const dis = await call(`/api/admin/users/${sec.id}/disable`, { method: 'POST', cookie, body: { disabled: true } });
      check('disable -> session dead, login refused 403', dis.status === 200 && !(await call('/api/me', { cookie: ck2 })).d.user && (await call('/api/auth/login', { method: 'POST', body: { email: em45, password: 'secret123' } })).status === 403);
      check('admin cannot disable self', (await call(`/api/admin/users/${ad1.d.users.find(u => u.admin).id}/disable`, { method: 'POST', cookie, body: { disabled: true } })).status === 400);
      await call(`/api/admin/users/${sec.id}/disable`, { method: 'POST', cookie, body: { disabled: false } });
      check('re-enabled user can log in again', (await call('/api/auth/login', { method: 'POST', body: { email: em45, password: 'secret123' } })).status === 200);
      check('non-admin cannot use admin actions', (await call(`/api/admin/users/${sec.id}/logout`, { method: 'POST', cookie: ck2, body: {} })).status !== 200);
      const lg3 = await call('/api/auth/login', { method: 'POST', body: { email: em45, password: 'secret123' } });
      const ck3 = String((typeof lg3.headers.getSetCookie === 'function' ? lg3.headers.getSetCookie()[0] : lg3.headers.get('set-cookie')) || '').split(';')[0];
      const sm = await call('/api/admin/message', { method: 'POST', cookie, body: { to: [sec.id], text: 'سلام، نسخهٔ تازه آمد' } });
      const inb = (await call('/api/me', { cookie: ck3 })).d.user.msgs;
      check('admin message reaches the user inbox', sm.status === 200 && sm.d.n === 1 && inb.length === 1 && inb[0].text === 'سلام، نسخهٔ تازه آمد', JSON.stringify(inb));
      await call(`/api/messages/${inb[0].id}/read`, { method: 'POST', cookie: ck3, body: {} });
      check('read message leaves the inbox', (await call('/api/me', { cookie: ck3 })).d.user.msgs.length === 0);
      check('non-admin cannot send messages', (await call('/api/admin/message', { method: 'POST', cookie: ck3, body: { to: 'all', text: 'x' } })).status === 403);
      check('empty message refused', (await call('/api/admin/message', { method: 'POST', cookie, body: { to: 'all', text: '  ' } })).status === 400);
      const all = await call('/api/admin/message', { method: 'POST', cookie, body: { to: 'all', text: 'به همه' } });
      check('broadcast skips the admin, logged in sentMsgs', all.status === 200 && all.d.n >= 1 && (await call('/api/admin/overview', { cookie })).d.sentMsgs[0].text === 'به همه' && (await call('/api/me', { cookie })).d.user.msgs.length === 0);
    }
    // v52: courses & students — dues from payments, withdrawn students owe nothing
    const co52 = (await call('/api/col/courses', { method: 'POST', cookie, body: { name: 'نما ۱', price: 100000000 } })).d;
    const due = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    await call('/api/col/students', { method: 'POST', cookie, body: { courseId: co52.id, name: 'علی', fee: 100000000, dueDate: due, payments: [{ id: 'a', kind: 'deposit', amount: 30000000 }, { id: 'b', kind: 'installment', amount: 20000000 }] } });
    await call('/api/col/students', { method: 'POST', cookie, body: { courseId: co52.id, name: 'سارا', fee: 100000000, dueDate: due, status: 'withdrawn', payments: [{ id: 'c', kind: 'deposit', amount: 30000000 }] } });
    await call('/api/col/students', { method: 'POST', cookie, body: { courseId: co52.id, name: 'رضا', fee: 100000000, dueDate: due, payments: [{ id: 'd', kind: 'deposit', amount: 100000000 }] } });
    const du52 = (await call('/api/courses/due', { cookie })).d.items;
    check('course dues: only students still owing, with the right remaining', du52.length === 1 && du52[0].name === 'علی' && du52[0].remaining === 50000000 && du52[0].course === 'نما ۱', JSON.stringify(du52));
    await call('/api/me', { method: 'PATCH', cookie, body: { modules: { courses: true } } });
    const mo52 = (await call('/api/me', { cookie })).d.user.modules;
    check('modules: courses kept, CRM is opt-in (off unless crmOn)', mo52.courses === true && mo52.crmOn === false);
    await call('/api/me', { method: 'PATCH', cookie, body: { modules: { vocab: false, habits: false } } });
    const moVh = (await call('/api/me', { cookie })).d.user.modules;
    check('modules: vocab and habits can be switched off', moVh.vocab === false && moVh.habits === false && moVh.courses === true);
    await call('/api/me', { method: 'PATCH', cookie, body: { modules: { vocab: true, habits: true, courses: true } } });
    { const t0 = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(new Date()), y0 = new Date(Date.parse(t0 + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10), n0 = new Date(Date.parse(t0 + 'T12:00:00Z') + 5 * 864e5).toISOString().slice(0, 10);
      const pr = (await call('/api/col/projects', { method: 'POST', cookie, body: { name: 'سایت', color: '#60a5fa' } })).d, pa = (await call('/api/col/projects', { method: 'POST', cookie, body: { name: 'قدیمی', archived: true } })).d;
      const c1 = (await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pr.id, title: 'امروزی', col: 'todo', due: t0, prio: 'h' } })).d;
      await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pr.id, title: 'عقب', col: 'doing', due: y0 } });
      await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pr.id, title: 'تمام', col: 'done', due: y0 } });
      await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pr.id, title: 'بعدا', col: 'todo', due: n0 } });
      await call('/api/col/cards', { method: 'POST', cookie, body: { projectId: pa.id, title: 'بایگانی', col: 'todo', due: t0 } });
      const pd = (await call('/api/projects/due', { cookie })).d.items;
      check('project dues: today + overdue, not done/archived/future, with project name+colour', pd.length === 2 && pd[0].title === 'عقب' && pd[1].title === 'امروزی' && pd[1].project === 'سایت' && pd[1].color === '#60a5fa', JSON.stringify(pd));
      const cf = (await call(`/api/calendar/feed?from=${y0}&to=${n0}`, { cookie })).d.items.filter(x => x.kind === 'card');
      check('calendar feed includes open project cards on their due date', cf.length === 3 && cf.every(x => x.source === 'lifeos'), JSON.stringify(cf));
      await call(`/api/col/cards/${c1.id}`, { method: 'PATCH', cookie, body: { col: 'done', doneAt: Date.now() } });
      check('ticked card leaves the due list', (await call('/api/projects/due', { cookie })).d.items.length === 1);
    }
    { // Project dossier: contract, finance and procurement records stay isolated per project/user.
      const p = (await call('/api/col/projects', { method: 'POST', cookie, body: { name: 'پروندهٔ پروژه', projectCode: 'P-1405', contractNo: 'C-12' } })).d;
      const ct = await call('/api/col/projectContracts', { method: 'POST', cookie, body: { projectId: p.id, contractName: 'قرارداد نما', amount: 5000000 } });
      const fn = await call('/api/col/projectFinancials', { method: 'POST', cookie, body: { projectId: p.id, title: 'پیش‌پرداخت', kind: 'expense', amount: 700000 } });
      const sp = await call('/api/col/projectSupplies', { method: 'POST', cookie, body: { projectId: p.id, title: 'سنگ', category: 'مصالح', quantity: 2, unit: 'تن', unitPrice: 300000 } });
      const pp = await call('/api/col/projectProcesses', { method: 'POST', cookie, body: { projectId: p.id, department: 'فنی', title: 'ابعادبرداری دقیق', status: 'todo' } });
      const got = (await call('/api/col/projectContracts', { cookie })).d.items;
      check('project dossier stores contract, financial, supply, and process records', ct.status === 201 && fn.status === 201 && sp.status === 201 && pp.status === 201 && got.some(x => x.id === ct.d.id && x.projectId === p.id && x.amount === 5000000), JSON.stringify({ ct: ct.status, fn: fn.status, sp: sp.status, pp: pp.status }));
      const repeatProcess = await call('/api/col/projectProcesses', { method: 'POST', cookie, body: { projectId: p.id, department: 'فنی', title: 'ابعادبرداری دقیق', status: 'done' } });
      const projectProcesses = (await call('/api/col/projectProcesses', { cookie })).d.items.filter(x => x.projectId === p.id && x.department === 'فنی' && x.title === 'ابعادبرداری دقیق');
      check('project process seed cannot undo an already ticked stage', repeatProcess.status === 200 && repeatProcess.d.id === pp.d.id && repeatProcess.d.status === 'done' && projectProcesses.length === 1, JSON.stringify({ repeatProcess, projectProcesses }));
      // batch seed from the app (useCol.addMany): real rows, deduped, never a junk {items:[…]} row, never undoes a tick
      const seeded = await call('/api/col/projectProcesses', { method: 'POST', cookie, body: { items: [{ projectId: p.id, department: 'فنی', title: 'ابعادبرداری دقیق', status: 'todo' }, { projectId: p.id, department: 'اجرا', title: 'شروع نصب — پنجره', status: 'done', note: 'از ردیف قدیمی' }] } });
      const afterSeed = (await call('/api/col/projectProcesses', { cookie })).d.items.filter(x => x.projectId === p.id);
      check('process batch seed creates real rows and keeps existing ticks', seeded.status === 201 && seeded.d.items.length === 2 && seeded.d.items[0].id === pp.d.id && afterSeed.find(x => x.id === pp.d.id).status === 'done' && afterSeed.some(x => x.title === 'شروع نصب — پنجره' && x.note === 'از ردیف قدیمی') && !afterSeed.some(x => Array.isArray(x.items)), JSON.stringify(seeded.d));
      const rem = (await call('/api/reminders', { method: 'POST', cookie, body: { title: 'یادآوری مرحله', date: '2030-01-01', time: '09:00' } })).d;
      await call(`/api/col/projectProcesses/${pp.d.id}`, { method: 'PATCH', cookie, body: { reminderId: rem.id } });
      const delP = await call(`/api/col/projects/${p.id}`, { method: 'DELETE', cookie });
      const left = {}; for (const k of ['projects', 'projectContracts', 'projectFinancials', 'projectSupplies', 'projectProcesses']) left[k] = (await call(`/api/col/${k}`, { cookie })).d.items.filter(x => (x.projectId || x.id) === p.id).length;
      const remLeft = ((await call('/api/reminders?from=2029-12-01&to=2030-02-01', { cookie })).d.items || []).filter(x => x.id === rem.id).length;
      check('deleting a project removes its contract, statements, supplies, stages and stage reminders in one request', delP.status === 200 && !!rem.id && Object.values(left).every(n => n === 0) && remLeft === 0, JSON.stringify({ delP: delP.status, left, remLeft, rem: rem.id }));
    }
    { // v63: course sessions from start date + weekdays, cancel pushes later, move changes date
      const cs = (await call('/api/col/courses', { method: 'POST', cookie, body: { name: 'کلاس', startDate: '2030-01-05', sessions: 4, days: [6, 2], time: '18:00' } })).d; // 2030-01-05 is Saturday
      const feed = async () => (await call('/api/calendar/feed?from=2030-01-01&to=2030-02-28', { cookie })).d.items.filter(x => x.kind === 'session' && x.courseId === cs.id).map(x => x.date + ' ' + x.time);
      const f1 = await feed();
      check('sessions generated on class weekdays', JSON.stringify(f1) === JSON.stringify(['2030-01-05 18:00', '2030-01-08 18:00', '2030-01-12 18:00', '2030-01-15 18:00']), JSON.stringify(f1));
      await call(`/api/col/courses/${cs.id}`, { method: 'PATCH', cookie, body: { skip: ['2030-01-08'], moves: { '2030-01-12': { date: '2030-01-13', time: '10:00' } } } });
      const f2 = await feed();
      check('cancelled session shifts the rest, moved session keeps its number', JSON.stringify(f2) === JSON.stringify(['2030-01-05 18:00', '2030-01-13 10:00', '2030-01-15 18:00', '2030-01-19 18:00']), JSON.stringify(f2));
    }
    { // v65: vocab progress stored per user in its own kv row + summary
      check('vocab: empty state at first', (await call('/api/vocab', { cookie })).d.state === null);
      const t0 = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(new Date()), y = new Date(Date.parse(t0 + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
      const st = { cards: { apple: { b: 2, due: Date.now() - 1000 }, facade: { b: 6, due: Date.now() + 9e9 }, cladding: { b: 3, due: Date.now() + 9e7 } }, settings: { dailyNew: 10 }, days: { [t0]: { r: 5, n: 3 }, [y]: { r: 2, n: 0 } } };
      check('vocab: save -> 200', (await call('/api/vocab', { method: 'PUT', cookie, body: { state: st } })).status === 200);
      check('vocab: read back', Object.keys((await call('/api/vocab', { cookie })).d.state.cards).length === 3);
      const sm = (await call('/api/vocab/summary', { cookie })).d.summary;
      check('vocab summary: due/new/learning/mastered/streak', sm.due === 1 && sm.newLeft === 7 && sm.learning === 2 && sm.mastered === 1 && sm.streak === 2, JSON.stringify(sm));
      check('vocab summary: no hard word before any «نمی‌دانستم»', (await call('/api/vocab/summary?hard=1', { cookie })).d.hard === null);
      check('vocab summary: hard word only when asked', !('hard' in (await call('/api/vocab/summary', { cookie })).d) || (await call('/api/vocab/summary', { cookie })).d.hard === undefined);
      { // morning brief on Telegram carries one random hard word
        await call('/api/vocab', { method: 'PUT', cookie, body: { state: { ...st, cards: { ...st.cards, abandon: { b: 1, bad: 2, due: 0 } } } } });
        await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777002' } });
        const sent = [], realFetch = globalThis.fetch, realAssets = env.ASSETS;
        env.TELEGRAM_BOT_TOKEN = 'TEST';
        env.ASSETS = { fetch: async r => new URL(r.url).pathname === '/vocab/words.json' ? new Response(JSON.stringify([['abandon', ['ترک کردن'], 0, 'A1', 'فعل', 0, 'They abandon the car.', 0, 9, 'ماشین را رها می‌کنند.']])) : new Response('not found', { status: 404 }) };
        globalThis.fetch = async (url, init) => {
          if (String(url).includes('api.telegram.org')) { if (typeof init.body === 'string') sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); }
          return new Response('{}', { status: 404 });
        };
        try { await worker.fetch(new Request('https://worker-smoke.local/api/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 777002, type: 'private' }, from: { id: 777002 }, text: '/صبح' } }) }), env, { waitUntil() {} }); }
        finally { globalThis.fetch = realFetch; env.ASSETS = realAssets; delete env.TELEGRAM_BOT_TOKEN; }
        const hm = sent.find(m => /🧠 واژهٔ سخت/.test(m.text || ''));
        check('telegram morning brief: random hard word with meaning + example', !!hm && /🧠 واژهٔ سخت: abandon فعل — ترک کردن/.test(hm.text) && /They abandon the car/.test(hm.text), JSON.stringify(sent.map(m => m.text)).slice(-300));
        check('hard word message has a «یاد گرفتم» button', !!hm && hm.reply_markup.inline_keyboard[0][0].callback_data === 'vl:abandon');
        globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: {} }), { headers: { 'content-type': 'application/json' } }); env.TELEGRAM_BOT_TOKEN = 'TEST';
        try { await worker.fetch(new Request('https://worker-smoke.local/api/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ update_id: 2, callback_query: { id: 'q1', from: { id: 777002 }, data: 'vl:abandon', message: { message_id: 5, chat: { id: 777002 }, text: 'x' } } }) }), env, { waitUntil() {} }); }
        finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; }
        const learned = (await call('/api/vocab', { cookie })).d.state.cards.abandon;
        check('«یاد گرفتم» in Telegram masters the word and drops it from hard words', learned.b === 6 && learned.bad === 0 && (await call('/api/vocab/summary?hard=1', { cookie })).d.hard === null, JSON.stringify(learned));
        check('POST /api/vocab/learned: unknown word -> 404', (await call('/api/vocab/learned', { method: 'POST', cookie, body: { w: 'nope-xyz' } })).status === 404);
        check('POST /api/vocab/learned: known word -> 200', (await call('/api/vocab/learned', { method: 'POST', cookie, body: { w: 'apple' } })).status === 200 && (await call('/api/vocab', { cookie })).d.state.cards.apple.b === 6);
        const realAssets2 = env.ASSETS;
        env.ASSETS = { fetch: async r => new URL(r.url).pathname === '/vocab/words.json' ? new Response(JSON.stringify([['abandon', ['ترک کردن'], 0, 'B1']])) : new Response('', { status: 404 }) };
        const st1 = await call('/api/vocab/star', { method: 'POST', cookie, body: { w: 'Abandon' } });
        check('POST /api/vocab/star: a word from a reading passage is starred in the language app (case-insensitive)', st1.status === 200 && st1.d.w === 'abandon' && st1.d.added === true && (await call('/api/vocab', { cookie })).d.state.stars.includes('abandon'), JSON.stringify(st1.d));
        check('POST /api/vocab/star: second time -> already starred', (await call('/api/vocab/star', { method: 'POST', cookie, body: { w: 'abandon' } })).d.added === false);
        check('POST /api/vocab/star: not in the deck -> 404; not a word -> 400', (await call('/api/vocab/star', { method: 'POST', cookie, body: { w: 'zzqx' } })).status === 404 && (await call('/api/vocab/star', { method: 'POST', cookie, body: { w: '<b>x' } })).status === 400);
        env.ASSETS = realAssets2;
      }
      check('vocab: bad payload refused', (await call('/api/vocab', { method: 'PUT', cookie, body: { state: { cards: [] } } })).status === 400);
      check('vocab: anonymous 401', (await call('/api/vocab')).status === 401);
      check('db row stays small (vocab not inside main db)', !JSON.stringify((await call('/api/me', { cookie })).d).includes('cladding'));
    }
    { // v64: fee reminders due within 2 days + monthly course report text
      const t0 = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(new Date()), plus = n => new Date(Date.parse(t0 + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
      const cr = (await call('/api/col/courses', { method: 'POST', cookie, body: { name: 'گزارشی', price: 100 } })).d;
      await call('/api/col/students', { method: 'POST', cookie, body: { courseId: cr.id, name: 'نزدیک', phone: '09121234567', fee: 1000000, dueDate: plus(1), payments: [{ id: 'q1', kind: 'deposit', amount: 400000, date: t0 }] } });
      await call('/api/col/students', { method: 'POST', cookie, body: { courseId: cr.id, name: 'دور', fee: 1000000, dueDate: plus(9), payments: [] } });
      await call('/api/col/students', { method: 'POST', cookie, body: { courseId: cr.id, name: 'تسویه', fee: 1000000, dueDate: plus(1), payments: [{ id: 'q2', kind: 'full', amount: 1000000, date: t0 }] } });
      const rep = (await call('/api/courses/report?prev=0', { cookie })).d;
      check('fee reminders: only owing students due within 2 days', rep.fees.includes('نزدیک') && !rep.fees.includes('دور') && !rep.fees.includes('تسویه'), JSON.stringify(rep.fees));
      check('monthly course report lists course, received and owing', /گزارشی/.test(rep.text) && /دریافتی/.test(rep.text) && /بدهکار/.test(rep.text), rep.text);
      const me64 = (await call('/api/me', { method: 'PATCH', cookie, body: { tgFeeRemindOn: false } }), (await call('/api/me', { cookie })).d.user);
      check('fee reminder toggle saved', me64.tgFeeRemindOn === false && me64.tgCoursesMonthlyOn === true);
    }
    const upc = await call('/api/movies/upcoming', { cookie });
    check('upcoming episodes -> 200 with lists', upc.status === 200 && Array.isArray(upc.d.upcoming) && Array.isArray(upc.d.recent));
    const recs = await call('/api/movies/recommendations?type=series', { cookie });
    check('recommendations without seeds -> 200 with message (no crash)', recs.status === 200 && Array.isArray(recs.d.items));
  }
  const applied = await call('/api/transactions/recategorize', { method: 'POST', cookie, body: { apply: true } });
  check('recategorize apply -> 200', applied.status === 200 && applied.d && applied.d.applied === true);
  const reverted = await call('/api/transactions/recategorize', { method: 'POST', cookie, body: { revert: true } });
  check('recategorize revert -> 200', reverted.status === 200 && typeof reverted.d.reverted === 'number');

  console.log('\n[W3] core CRUD across domains (broad ReferenceError net)');
  const task = (await call('/api/tasks', { method: 'POST', cookie, body: { title: 'w-t1', date: today() } })).d;
  check('task create -> 201', !!task.id);
  check('task patch -> 200', (await call(`/api/tasks/${task.id}`, { method: 'PATCH', cookie, body: { done: true } })).status === 200);
  check('task delete -> 200', (await call(`/api/tasks/${task.id}`, { method: 'DELETE', cookie })).status === 200);
  check('transactions list -> 200', (await call(`/api/transactions?from=2000-01-01&to=2030-01-01`, { cookie })).status === 200);
  const accA = (await call('/api/accounts', { method: 'POST', cookie, body: { name: 'WA', openingBalance: 1000 } })).d;
  const accB = (await call('/api/accounts', { method: 'POST', cookie, body: { name: 'WB', openingBalance: 0 } })).d;
  check('accounts create -> 201', !!accA.id && !!accB.id);
  check('transfer -> 201', (await call('/api/transfers', { method: 'POST', cookie, body: { fromAccount: 'WA', toAccount: 'WB', amount: 400 } })).status === 201);
  check('budgets save -> 201', (await call('/api/budgets', { method: 'POST', cookie, body: { category: 'خوراک', limit: 500, month: today().slice(0, 7) } })).status === 201);
  { const g = await call('/api/debts', { method: 'POST', cookie, body: { person: 'گرفته‌شده', amount: 300, type: 'payable', date: '2026-09-01' } });
    check('debt keeps the lend/borrow date, defaults to today without one', g.d.date === '2026-09-01' && (await call('/api/debts', { method: 'POST', cookie, body: { person: 'بی‌تاریخ', amount: 1, type: 'payable', date: 'bad' } })).d.date === today());
    check('debt date editable', (await call(`/api/debts/${g.d.id}`, { method: 'PATCH', cookie, body: { date: '2026-08-15' } })).d.date === '2026-08-15'); }
  const debt = (await call('/api/debts', { method: 'POST', cookie, body: { person: 'W', amount: 100, type: 'payable' } })).d;
  check('debt settle -> 200 + expense tx', (await call(`/api/debts/${debt.id}/settle`, { method: 'POST', cookie, body: { account: 'WA' } })).d.transaction.kind === 'expense');
  { // market prices: when TGJU is down, the last good prices are served (marked stale, with their time)
    const realFetch = globalThis.fetch, realNow = Date.now; let down = false;
    globalThis.fetch = async (url, init) => { const u = String(url); if (u.includes('call.tgju.org')) { if (down) throw new Error('down'); return new Response(JSON.stringify({ current: { price_dollar_rl: { p: '1,000,000', d: '0', dp: 0 } } }), { headers: { 'content-type': 'application/json' } }); } return realFetch(url, init); };
    try {
      const ok1 = await call('/api/tgju', { cookie });
      down = true; Date.now = () => realNow() + 10 * 60 * 1000; // cache (5 min) has expired
      const ok2 = await call('/api/tgju', { cookie });
      check('market prices: a TGJU outage keeps the last good prices (stale + time), no error', ok1.status === 200 && ok2.status === 200 && ok2.d.stale === true && ok2.d.items.price_dollar_rl.p === 1000000 && ok2.d.ts === ok1.d.ts, JSON.stringify([ok1.status, ok2.status, ok2.d]).slice(0, 200));
    } finally { globalThis.fetch = realFetch; Date.now = realNow; }
  }
  { // installments with a varying amount: matched by ±6% and a window around the due date, from any account
    const loan = (await call('/api/debts', { method: 'POST', cookie, body: { person: 'وام تست', amount: 1000000, type: 'payable' } })).d;
    const plan = (await call('/api/subscriptions', { method: 'POST', cookie, body: { name: 'قسط تست', amount: 77000, cycle: 'monthly', kind: 'install', nextDate: daysAgo(-2), count: 3, paidCount: 1, debtId: loan.id } })).d;
    check('installment plan keeps kind, count, paidCount and the linked debt', plan.kind === 'install' && plan.count === 3 && plan.paidCount === 1 && plan.debtId === loan.id, JSON.stringify(plan));
    const near = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'پرداخت تست قسط', amount: 77500, kind: 'expense', account: 'WB', date: daysAgo(0) } })).d;
    const subs = async () => (await call('/api/subscriptions', { cookie })).d.items.find(x => x.id === plan.id), debtNow = async () => (await call('/api/debts', { cookie })).d.items.find(x => x.id === loan.id);
    let s = await subs(), dbt = await debtNow();
    check('a bank/user expense within ±6% near the due date pays the installment (any account, amount differs a little)', near.installmentId === plan.id && near.instNo === 2 && near.category === 'قسط وام' && s.paidCount === 2 && s.nextDate > daysAgo(-2) && s.paidSum === 77500 && dbt.amount === 1000000 - 77500 && s.debtLeft === dbt.amount, JSON.stringify([near, s.paidCount, s.nextDate, dbt && dbt.amount]));
    const far = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'خرید', amount: 90000, kind: 'expense', date: daysAgo(0) } })).d;
    check('an amount outside ±6% is not an installment', !far.installmentId);
    await call(`/api/transactions/${near.id}`, { method: 'DELETE', cookie });
    s = await subs(); dbt = await debtNow();
    check('deleting the paying row undoes it: count, due date and the debt come back', s.paidCount === 1 && s.nextDate === daysAgo(-2) && dbt.amount === 1000000 && !(s.payments || []).length, JSON.stringify([s.paidCount, s.nextDate, dbt && dbt.amount]));
    // «پرداخت شد» by hand links a bank row that is already there
    await call(`/api/subscriptions/${plan.id}`, { method: 'DELETE', cookie });
    const bankRow = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'انتقالی (بانک ملی)', amount: 76800, kind: 'expense', date: daysAgo(1) } })).d;
    const plan2 = (await call('/api/subscriptions', { method: 'POST', cookie, body: { name: 'قسط دو', amount: 77000, cycle: 'monthly', kind: 'install', nextDate: daysAgo(-1), count: 1 } })).d;
    const pay = await call(`/api/subscriptions/${plan2.id}/pay`, { method: 'POST', cookie, body: {} });
    const linked = (await call(`/api/transactions?from=${daysAgo(3)}&to=${daysAgo(-3)}`, { cookie })).d.items.find(x => x.id === bankRow.id);
    check('«پرداخت شد» on an installment links the bank row already there; the last one finishes the plan', pay.status === 200 && pay.d.linkedTx === bankRow.id && linked.installmentId === plan2.id && pay.d.finished === true && /قسط/.test(pay.d.line), JSON.stringify(pay.d).slice(0, 300));
    check('a finished plan no longer catches payments', !(await call('/api/transactions', { method: 'POST', cookie, body: { title: 'خرید تست قسط', amount: 77000, kind: 'expense', date: daysAgo(0) } })).d.installmentId);
  }
  { // one door for every transaction: cloudflare/lib/ledger.js (recordTx)
    const fs = require('fs'), path = require('path'), dir = path.join(__dirname, '..', 'cloudflare', 'lib');
    const pushers = fs.readdirSync(dir).filter(f => f.endsWith('.js') && f !== 'ledger.js').filter(f => /transactions\.push\(/.test(fs.readFileSync(path.join(dir, f), 'utf8'))).concat(/transactions\.push\(/.test(fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8')) ? ['worker.js'] : []);
    check('ledger: no route pushes a transaction itself — everything goes through recordTx', pushers.length === 0, pushers.join(', '));
    const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk(env);
    const db = { users: [{ id: 'L1', autoPassThrough: true }], transactions: [], catRules: [] }, u = db.users[0];
    const r1 = H.recordTx(db, u, { title: '  نان   تازه ', amount: '12500.6', kind: 'expense' });
    check('ledger: fills id/user/date/account, integer amount, trims title, guesses the category', r1 && r1.id && r1.userId === 'L1' && r1.amount === 12501 && r1.title === 'نان تازه' && r1.account === 'بدون حساب' && /^\d{4}-\d{2}-\d{2}$/.test(r1.date) && r1.category === 'خوراک' && Array.isArray(r1.tags) && db.transactions.length === 1, JSON.stringify(r1));
    check('ledger: a non-positive amount is refused (nothing stored)', H.recordTx(db, u, { title: 'x', amount: 0 }) === null && H.recordTx(db, u, { title: 'x', amount: 'abc' }) === null && db.transactions.length === 1);
    const p1 = H.recordTx(db, u, { title: 'حواله ساتنا (علی)', amount: 10, kind: 'income' }, { autoRules: true }), p2 = H.recordTx(db, u, { title: 'حواله ساتنا (علی)', amount: 10, kind: 'income' }), p3 = H.recordTx(db, u, { title: 'حواله ساتنا (علی)', amount: 10, kind: 'income', passThrough: false }, { autoRules: true });
    check('ledger: the pass-through rule runs only for user/bank rows (autoRules) and an explicit choice wins', p1.passThrough === true && p1.passBy === 'rule' && !p2.passThrough && !('passThrough' in p3));
    check('ledger: a given category is kept; the user id string form works', H.recordTx(db, 'L1', { title: 'قسط', amount: 5, category: 'قسط وام' }).category === 'قسط وام');
  }
  { // «عبوری» (pass-through): out of income/expense, rule preview/apply/undo, bulk edit, note, title guard, matcher
    const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk(env);
    const mkTx = async (o) => (await call('/api/transactions', { method: 'POST', cookie, body: { date: '2031-03-10', account: 'WA', ...o } })).d;
    const real = await mkTx({ title: 'نان تازه', amount: 1000, kind: 'expense' }), inc = await mkTx({ title: 'حقوق ماه', amount: 9000, kind: 'income' });
    const p1 = await mkTx({ title: 'حواله ساتنا (علی)', amount: 500000, kind: 'income' }), p2 = await mkTx({ title: 'انتقال پل (بنام رضا)', amount: 300000, kind: 'expense' }), fee = await mkTx({ title: 'کارمزد ساتنا (علی)', amount: 100, kind: 'expense' });
    const fin = async () => (await call('/api/finance?from=2031-03-01&to=2031-03-31', { cookie })).d;
    let f = await fin();
    check('before the rule: transfers count as income/expense', f.income === 509000 && f.expense === 301100 && !f.passCount, JSON.stringify(f));
    const pv = await call('/api/transactions/passthrough', { method: 'POST', cookie, body: {} });
    check('pass-through preview lists person-to-person transfers (not the fee, not real spending)', pv.d.count >= 2 && pv.d.inSum >= 500000 && pv.d.outSum >= 300000 && pv.d.auto === false && pv.d.sample.length > 0, JSON.stringify(pv.d));
    const ap = await call('/api/transactions/passthrough', { method: 'POST', cookie, body: { apply: true } });
    f = await fin();
    check('applying the rule moves them out of income/expense and reports them separately', ap.d.applied >= 2 && f.income === 9000 && f.expense === 1100 && f.passIn === 500000 && f.passOut === 300000 && f.passCount === 2 && f.categories['نان'] === undefined, JSON.stringify(f));
    const bud = (await call('/api/budgets?month=2031-03', { cookie })).d;
    check('budget spent ignores pass-through', bud.totalSpent === 1100, JSON.stringify(bud).slice(0, 200));
    const auto = await mkTx({ title: 'دریافت ساتنا (بنام ز)', amount: 777000, kind: 'income' });
    check('after applying, new matching rows are flagged automatically (rule marker kept)', auto.passThrough === true && auto.passBy === 'rule');
    const un = await call(`/api/transactions/${p1.id}`, { method: 'PATCH', cookie, body: { passThrough: false } });
    const pv2 = await call('/api/transactions/passthrough', { method: 'POST', cookie, body: {} });
    check('un-flagging one row sticks (the rule does not flag it again)', un.d.passThrough === undefined && un.d.passManual === true && pv2.d.count === 0 && (await fin()).passIn === 777000);
    const rv = await call('/api/transactions/passthrough', { method: 'POST', cookie, body: { revert: true } });
    check('undo removes the rule-made flags', rv.d.reverted >= 2 && (await fin()).passCount === 0);
    // bulk
    const bk = await call('/api/transactions/bulk', { method: 'POST', cookie, body: { ids: [real.id, inc.id, 'nope'], patch: { category: 'خوراک', passThrough: true } } });
    const afterBk = (await call('/api/transactions?from=2031-03-01&to=2031-03-31', { cookie })).d.items.find(x => x.id === real.id);
    check('bulk: category + pass-through on the selected rows only', bk.d.changed === 2 && bk.d.selected === 2 && afterBk.category === 'خوراک' && afterBk.catManual && afterBk.passThrough === true, JSON.stringify(bk.d));
    check('bulk: unknown account → 400, empty selection → 400', (await call('/api/transactions/bulk', { method: 'POST', cookie, body: { ids: [real.id], patch: { account: 'ناموجود' } } })).status === 400 && (await call('/api/transactions/bulk', { method: 'POST', cookie, body: { ids: [] } })).status === 400);
    const del = await call('/api/transactions/bulk', { method: 'POST', cookie, body: { ids: [p2.id, fee.id, auto.id], delete: true } });
    check('bulk delete removes only the selected rows', del.d.deleted === 3 && !(await call('/api/transactions?from=2031-03-01&to=2031-03-31', { cookie })).d.items.some(x => [p2.id, fee.id, auto.id].includes(x.id)));
    // single edit: note + title edited flag
    const ed = await call(`/api/transactions/${real.id}`, { method: 'PATCH', cookie, body: { title: 'نان و پنیر', note: '  با کارت  ' } });
    check('edit keeps a note and remembers the title was edited by hand', ed.d.title === 'نان و پنیر' && ed.d.note === '  با کارت  '.slice(0, 500) && ed.d.titleEdited === true, JSON.stringify(ed.d));
    // statement re-import must not overwrite an edited title
    const ref = 'GUARD-' + Date.now();
    await call('/api/transactions/import-bank/commit', { method: 'POST', cookie, body: { account: 'WA', items: [{ date: '2031-04-02', title: 'خرید فروشگاه الف', amount: 4200, kind: 'expense', bankRef: ref }] } });
    const imp = (await call('/api/transactions?from=2031-04-01&to=2031-04-30', { cookie })).d.items.find(x => x.bankRef === ref);
    await call(`/api/transactions/${imp.id}`, { method: 'PATCH', cookie, body: { title: 'خرید نان (ویرایش من)' } });
    const re = await call('/api/transactions/import-bank/commit', { method: 'POST', cookie, body: { account: 'WA', items: [{ date: '2031-04-02', title: 'خرید فروشگاه الف', amount: 4200, kind: 'expense', bankRef: ref }] } });
    check('re-importing the statement keeps a hand-edited title', re.d.updated === 0 && (await call('/api/transactions?from=2031-04-01&to=2031-04-30', { cookie })).d.items.find(x => x.bankRef === ref).title === 'خرید نان (ویرایش من)', JSON.stringify(re.d));
    // statement matcher: opposite direction is not a duplicate; categories
    const mt = (have, row) => H.matchBankStatementItems([row], have).items[0].duplicate || false;
    const row = { date: '2026-11-17', amount: 1000, kind: 'expense', title: 'x' };
    check('matcher: same-day same-amount row of the OTHER direction is not a duplicate; same kind / transfer is', mt([{ date: '2026-11-17', amount: 1000, kind: 'income' }], row) === false && mt([{ date: '2026-11-17', amount: 1000, kind: 'expense' }], row) === true && mt([{ date: '2026-11-17', amount: 1000, kind: 'transfer' }], row) === true);
    check('category: «خرید اینترنتی» is not a bill; internet bundles / bare «اینترنت» are', H.suggestCategoryKeyword('خرید اینترنتی') == null && H.suggestCategoryKeyword('خرید بسته اینترنت') === 'قبض' && H.suggestCategoryKeyword('اینترنت') === 'قبض');
    check('pass-through rule: «انتقالی (بانک ملی)» (to the bank itself, e.g. a loan installment) and «قسط/وام» are real spending; an interbank «حواله پایا (بانک X)» still is pass-through', !H.isPassThroughTitle('انتقالی (بانک ملی)') && !H.isPassThroughTitle('پرداخت قسط وام') && H.isPassThroughTitle('حواله پایا (بانک پاسارگاد)') && H.isPassThroughTitle('انتقالی (علی)'));
    check('category rules: «کارمزد»/«انتقال پل»/«حواله ساتنا» titles are generic (never learned)', ['کارمزد', 'انتقال پل', 'حواله ساتنا'].every(k => H.catKeyGeneric(H.catKey(k))));
    const oi = await mkTx({ title: 'خرید اینترنتی', amount: 3300, kind: 'expense', category: 'قبض' });
    await call(`/api/transactions/${oi.id}`, { method: 'PATCH', cookie, body: {} });
    const fixRes = await call('/api/transactions/recategorize', { method: 'POST', cookie, body: { revert: true, genericLearned: true } });
    const oiAfter = (await call('/api/transactions?from=2031-03-01&to=2031-03-31', { cookie })).d.items.find(x => x.id === oi.id);
    check('«برگرداندن دسته‌بندی گروهی اشتباه» also takes «خرید اینترنتی» out of «قبض»', fixRes.status === 200 && oiAfter.category === 'متفرقه', JSON.stringify([fixRes.d, oiAfter && oiAfter.category]));
  }
  { // the finance page settles with no account: marked settled, no bank transaction (real money comes from the statement)
    const r = (await call('/api/debts', { method: 'POST', cookie, body: { person: 'بی‌حساب-تسویه', amount: 70, type: 'receivable' } })).d;
    const st = await call(`/api/debts/${r.id}/settle`, { method: 'POST', cookie, body: {} });
    const txs = (await call('/api/transactions?from=2000-01-01&to=2100-12-31', { cookie })).d.items || [];
    check('debt settle without account → settled, no transaction', st.status === 200 && st.d.settled && !st.d.transaction && !txs.some(x => /بی‌حساب-تسویه/.test(x.title)));
    const fin = require('fs').readFileSync('src/today/src/finance.jsx', 'utf8');
    check('finance page «تسویه» sends no account', /settle`, \{\}, 'تسویه شد\.'\)/.test(fin));
  }
  const sub = (await call('/api/subscriptions', { method: 'POST', cookie, body: { name: 'Wsub', amount: 50, nextDate: daysAgo(-3) } })).d;
  { const n0 = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter(x => x.title === 'Wsub').length;
    const pr = await call(`/api/subscriptions/${sub.id}/pay`, { method: 'POST', cookie, body: {} });
    const n1 = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter(x => x.title === 'Wsub').length;
    check('subscription pay -> 200, moves the due date, books no second row (the bank row is the real one)', pr.status === 200 && pr.d.nextDate > daysAgo(-3) && n1 === n0, JSON.stringify(pr.d));
    await call(`/api/subscriptions/${sub.id}/pay`, { method: 'POST', cookie, body: { record: true } });
    check('subscription pay with {record:true} still books the expense', (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter(x => x.title === 'Wsub').length === n0 + 1); }
  const rem = (await call('/api/reminders', { method: 'POST', cookie, body: { title: 'w-rem', date: today() } })).d;
  check('reminder -> 201 then 200 on patch', !!rem.id && (await call(`/api/reminders/${rem.id}`, { method: 'PATCH', cookie, body: { done: true } })).status === 200);
  const inbox = (await call('/api/inbox', { method: 'POST', cookie, body: { text: 'w-note' } })).d;
  check('inbox -> 201 then convert -> 200', !!inbox.id && (await call(`/api/inbox/${inbox.id}/convert`, { method: 'POST', cookie, body: { type: 'task' } })).status === 200);
  check('daily PUT/GET round-trip', (await call('/api/daily', { method: 'PUT', cookie, body: { date: today(), mood: 8, water: 500 } })).status === 200
    && (await call(`/api/daily?date=${today()}`, { cookie })).d.item.mood === 8);
  {
    const dd = '2026-01-05';
    await call('/api/daily', { method: 'PUT', cookie, body: { date: dd, mood: 6, userId: 'evil', id: 'evil-id', hacked: 'x' } });
    const it = (await call(`/api/daily?date=${dd}`, { cookie })).d.item;
    check('daily PUT ignores userId/id/unknown fields', it && it.userId !== 'evil' && it.id !== 'evil-id' && it.hacked === undefined && it.mood === 6);
    await call('/api/daily', { method: 'PUT', cookie, body: { date: dd, userId: 'evil', id: 'evil-id' } });
    const it2 = (await call(`/api/daily?date=${dd}`, { cookie })).d.item;
    check('daily PUT update keeps owner and id', it2 && it2.userId === it.userId && it2.id === it.id);
    check('daily PUT rejects a bad date -> 400', (await call('/api/daily', { method: 'PUT', cookie, body: { date: 'zzz', mood: 1 } })).status === 400);
  }
  {
    const acN = 'حساب-تغییرنام-' + Date.now();
    const acc = (await call('/api/accounts', { method: 'POST', cookie, body: { name: acN, openingBalance: 1000 } })).d;
    await call('/api/transactions', { method: 'POST', cookie, body: { title: 'x', amount: 200, kind: 'expense', account: acN } });
    const bal = async n => ((await call('/api/accounts', { cookie })).d.accounts.find(a => a.name === n) || {}).balance;
    check('account balance before rename', await bal(acN) === 800);
    await call(`/api/accounts/${acc.id}`, { method: 'PATCH', cookie, body: { name: acN + '-نو' } });
    check('rename keeps the balance (transactions follow the new name)', await bal(acN + '-نو') === 800);
    check('rename to empty -> 400', (await call(`/api/accounts/${acc.id}`, { method: 'PATCH', cookie, body: { name: '  ' } })).status === 400);
    check('negative expense amount -> 400', (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'neg', amount: -50, kind: 'expense' } })).status === 400);
    check('bad date -> 400', (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'd', amount: 5, date: 'abc' } })).status === 400);
    const rm = (await call('/api/reminders', { method: 'POST', cookie, body: { title: 'rn', date: today(), notes: 'توضیح ۱' } })).d;
    check('reminder keeps notes on create', rm.notes === 'توضیح ۱');
    await call(`/api/reminders/${rm.id}`, { method: 'PATCH', cookie, body: { notes: 'توضیح ۲' } });
    check('reminder notes update', (await call(`/api/reminders?date=${today()}`, { cookie })).d.items.find(x => x.id === rm.id).notes === 'توضیح ۲');
    const cu = (await call('/api/col/customers', { method: 'POST', cookie, body: { name: 'مشتری' } })).d;
    await call('/api/col/deals', { method: 'POST', cookie, body: { title: 'معامله', customerId: cu.id } });
    check('customer with deals cannot be deleted -> 409', (await call(`/api/col/customers/${cu.id}`, { method: 'DELETE', cookie })).status === 409);
    const ve = (await call('/api/col/vehicles', { method: 'POST', cookie, body: { name: 'خودرو' } })).d;
    await call('/api/col/carlogs', { method: 'POST', cookie, body: { vehicleId: ve.id, type: 'fuel', amount: 10 } });
    check('vehicle with logs cannot be deleted -> 409', (await call(`/api/col/vehicles/${ve.id}`, { method: 'DELETE', cookie })).status === 409);
    const ve2 = (await call('/api/col/vehicles', { method: 'POST', cookie, body: { name: 'خودرو۲' } })).d;
    check('vehicle without logs deletes fine', (await call(`/api/col/vehicles/${ve2.id}`, { method: 'DELETE', cookie })).status === 200);
  }
  const t0 = await call('/api/timer/start', { method: 'POST', cookie, body: { title: 'w' } });
  check('timer start/stop', t0.status === 201 && (await call('/api/timer/stop', { method: 'POST', cookie, body: {} })).status === 200);
  const ex = (await call('/api/exercise', { method: 'POST', cookie, body: { type: 'run', minutes: 20 } })).d;
  check('exercise log + delete', !!ex.id && (await call(`/api/exercise/${ex.id}`, { method: 'DELETE', cookie })).status === 200);
  { const e2 = await call('/api/exercise', { method: 'POST', cookie, body: { type: 'دویدن', minutes: 35, km: 5.256, note: 'پارک', date: '2026-01-02' } });
    check('exercise keeps km (2 decimals) + note + date', e2.status === 201 && e2.d.km === 5.26 && e2.d.note === 'پارک' && e2.d.date === '2026-01-02');
    check('exercise: bad minutes / date refused', (await call('/api/exercise', { method: 'POST', cookie, body: { type: 'x', minutes: 5000 } })).status === 400 && (await call('/api/exercise', { method: 'POST', cookie, body: { type: 'x', minutes: 10, date: 'nope' } })).status === 400);
    check('exercise range read', (await call('/api/exercise?from=2026-01-01&to=2026-01-31', { cookie })).d.items.some(x => x.id === e2.d.id));
    await call(`/api/exercise/${e2.d.id}`, { method: 'DELETE', cookie }); }
  check('media-log -> 201', (await call('/api/media-log', { method: 'POST', cookie, body: { source: 'spotify', title: 'wt' } })).status === 201);

  { // password recovery: 6-digit code to the linked Telegram chat, no account probing, sessions reset
    const em = 'reset-' + Date.now() + '@t.com';
    await call('/api/auth/signup', { method: 'POST', body: { name: 'R', email: em, password: 'oldpass1' } });
    const lg = await call('/api/auth/login', { method: 'POST', body: { email: em, password: 'oldpass1' } });
    const ck = String((typeof lg.headers.getSetCookie === 'function' ? lg.headers.getSetCookie()[0] : lg.headers.get('set-cookie')) || '').split(';')[0];
    check('forgot without a bot -> 503', (await call('/api/auth/forgot', { method: 'POST', body: { email: em } })).status === 503);
    await call('/api/me', { method: 'PATCH', cookie: ck, body: { telegramUserId: '880011' } });
    const sent = [], realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST';
    globalThis.fetch = async (url, init) => { if (String(url).includes('api.telegram.org')) { sent.push(JSON.parse(init.body)); return new Response('{"ok":true,"result":{}}'); } return new Response('{}', { status: 404 }); };
    try {
      const f1 = await call('/api/auth/forgot', { method: 'POST', body: { email: em.toUpperCase() } });
      const f2 = await call('/api/auth/forgot', { method: 'POST', body: { email: 'nobody-' + Date.now() + '@t.com' } });
      check('forgot: same answer for known and unknown email', f1.status === 200 && f2.status === 200 && f1.d.message === f2.d.message);
      const msg = sent.find(m => /کد بازیابی/.test(m.text || '')), code = msg && (msg.text.match(/\d{6}/) || [])[0];
      check('forgot: code sent to the linked Telegram chat', !!code && msg.chat_id === '880011', JSON.stringify(sent));
      const wrong = String((Number(code) + 1) % 1000000).padStart(6, '0');
      check('reset: wrong code -> 400', (await call('/api/auth/reset', { method: 'POST', body: { email: em, code: wrong, password: 'newpass1' } })).status === 400);
      const ok = await call('/api/auth/reset', { method: 'POST', body: { email: em, code: code.replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]), password: 'newpass1' } });
      check('reset: right code (Persian digits) -> 200 + new session', ok.status === 200 && /sid=/.test(ok.headers.get('set-cookie') || ''));
      check('reset: old session closed', !(await call('/api/me', { cookie: ck })).d.user);
      check('reset: old password refused, new one works', (await call('/api/auth/login', { method: 'POST', body: { email: em, password: 'oldpass1' } })).status === 401 && (await call('/api/auth/login', { method: 'POST', body: { email: em, password: 'newpass1' } })).status === 200);
      check('reset: code is single-use', (await call('/api/auth/reset', { method: 'POST', body: { email: em, code, password: 'another1' } })).status === 400);
    } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; }
  }
  { // admin locks sections for another user: menu modules forced off + the section's APIs answer 403
    const em = 'locked-' + Date.now() + '@t.com';
    await call('/api/auth/signup', { method: 'POST', body: { name: 'L', email: em, password: 'secret123' } });
    const lg = await call('/api/auth/login', { method: 'POST', body: { email: em, password: 'secret123' } });
    const ck = String((typeof lg.headers.getSetCookie === 'function' ? lg.headers.getSetCookie()[0] : lg.headers.get('set-cookie')) || '').split(';')[0];
    const ov = await call('/api/admin/overview', { cookie }), uid = ov.d.users.find(x => x.email === em).id;
    check('lock: non-admin cannot lock', (await call(`/api/admin/users/${uid}/locks`, { method: 'POST', cookie: ck, body: { locked: ['finance'] } })).status === 403);
    const r = await call(`/api/admin/users/${uid}/locks`, { method: 'POST', cookie, body: { locked: ['finance', 'football', 'bogus'] } });
    check('lock: admin saves valid keys only', r.status === 200 && JSON.stringify(r.d.locked) === '["finance","football"]', JSON.stringify(r.d));
    const me = (await call('/api/me', { cookie: ck })).d.user;
    check('lock: /api/me lists locks and forces those modules off', JSON.stringify(me.lockedModules) === '["finance","football"]' && me.modules.finance === false && me.modules.football === false);
    check('lock: locked API -> 403', (await call('/api/transactions', { cookie: ck })).status === 403 && (await call('/api/accounts', { cookie: ck })).status === 403);
    check('lock: other APIs still open', (await call('/api/tasks', { cookie: ck })).status === 200);
    await call('/api/me', { method: 'PATCH', cookie: ck, body: { modules: { finance: true, notes: true } } });
    check('lock: user cannot switch a locked module back on', (await call('/api/me', { cookie: ck })).d.user.modules.finance === false);
    check('lock: admin overview shows locks', (await call('/api/admin/overview', { cookie })).d.users.find(x => x.id === uid).locked.length === 2);
    await call(`/api/admin/users/${uid}/locks`, { method: 'POST', cookie, body: { locked: [] } });
    check('lock: unlock reopens the API', (await call('/api/transactions', { cookie: ck })).status === 200);
  }
  { // assistant panel: /api/ai/chat adds the current page's own rows (slimmed) to the AI context
    await call('/api/transactions', { method: 'POST', cookie, body: { title: 'قهوه‌ی تست پنل', amount: 1500000, kind: 'expense', category: 'خوراک', date: new Date().toISOString().slice(0, 10) } });
    const seen = [], realFetch = globalThis.fetch;
    env.AI_PROVIDER_API_KEY = 'k'; env.AI_PROVIDER_BASE_URL = 'https://ai.test/v1'; env.AI_MODEL = 'm';
    globalThis.fetch = async (url, init) => { if (String(url).startsWith('https://ai.test/')) { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'پاسخ تست' } }] })); } return realFetch(url, init); };
    try {
      const r = await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'خرج‌هام؟', page: 'finance' } });
      const sys = seen[0] && seen[0].messages[0].content;
      check('assistant: reply + finance page rows in context', r.status === 200 && r.d.reply === 'پاسخ تست' && /قهوه‌ی تست پنل/.test(sys || '') && /"currentPage"/.test(sys || ''), (sys || '').slice(0, 200));
      check('assistant: no ids/userIds leak into context', !/"userId"/.test(sys || ''));
      await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'سلام', page: '<script>' } });
      check('assistant: unknown page adds nothing', !/"currentPage"/.test(seen[1].messages[0].content));
      // bet/poker are visible from any page (the overview), e.g. «روندم در بت چطوره؟» asked on the finance page
      await call('/api/bet', { method: 'POST', cookie, body: { date: new Date().toISOString().slice(0, 10), start: 100, deposit: 0, withdraw: 0, balance: 175 } });
      await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'روندم در بت چطوره؟', page: 'planner' } });
      const ov = seen[2].messages[0].content, j = JSON.parse(ov.slice(ov.indexOf('DATA: ') + 6));
      check('assistant: overview has bet / poker / portfolio / projects from any page', j.overview && j.overview.bet && j.overview.bet.days >= 1 && j.overview.bet.recent.some(x => x.resultUsd === 75) && j.overview.poker && Array.isArray(j.overview.portfolio) && Array.isArray(j.overview.projects), JSON.stringify(j.overview || {}).slice(0, 300));
      check('assistant: overview leaks no ids', !/"userId"|"id":/.test(JSON.stringify(j.overview)));
      // courses page: every student with paid / remaining computed from the payments inside the row
      const crs = await call('/api/col/courses', { method: 'POST', cookie, body: { name: 'دورهٔ تست دستیار', price: 80000000 } });
      await call('/api/col/students', { method: 'POST', cookie, body: { courseId: crs.d.id, name: 'دانشجوی تست دستیار', fee: 80000000, plan: 'installment', payments: [{ id: 'p1', kind: 'deposit', amount: 10000000 }, { id: 'p2', kind: 'installment', amount: 20000000 }] } });
      await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'چند نفر بالای ۴ میلیون تومان مونده؟', page: 'courses' } });
      const cs = seen[seen.length - 1].messages[0].content, cj = JSON.parse(cs.slice(cs.indexOf('DATA: ') + 6)), stu = (cj.currentPage.items.students || []).find(x => x.name === 'دانشجوی تست دستیار');
      check('assistant (courses): student has paid + remaining in rial and the course name', !!stu && stu.paid === 30000000 && stu.remaining === 50000000 && stu.course === 'دورهٔ تست دستیار' && /تومان = ۱۰ ریال/.test(cj.currentPage.items.unit), JSON.stringify(stu));
      check('assistant prompt: toman → rial and no Markdown', /ضربدر ۱۰/.test(cs) && /Markdown/.test(cs));
    } finally { globalThis.fetch = realFetch; delete env.AI_PROVIDER_API_KEY; delete env.AI_PROVIDER_BASE_URL; delete env.AI_MODEL; }
  }
  { // AI without keys (or keys refused): Cloudflare's own model through the AI binding answers
    const realFetch = globalThis.fetch, asked = [];
    env.AI = { run: async (model, input) => { asked.push(model); if (/m2m100/.test(model)) return { translated_text: 'ترجمه' }; return { response: 'پاسخ از Workers AI' }; } };
    env.AI_PROVIDER_API_KEY = 'k'; env.AI_PROVIDER_BASE_URL = 'https://ai.test/v1'; env.AI_MODEL = 'm';
    globalThis.fetch = async (url, init) => String(url).startsWith('https://ai.test/') ? new Response('{"error":"Forbidden"}', { status: 403 }) : realFetch(url, init);
    try {
      const r = await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'سلام', page: 'finance' } });
      check('assistant falls back to Workers AI when the keyed provider refuses', r.status === 200 && r.d.reply === 'پاسخ از Workers AI' && asked.some(m => /llama/.test(m)), JSON.stringify(r.d));
      delete env.AI_PROVIDER_API_KEY; delete env.AI_PROVIDER_BASE_URL; delete env.AI_MODEL;
      const r2 = await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'سلام' } });
      check('assistant works with no key at all when the AI binding exists', r2.status === 200 && r2.d.reply === 'پاسخ از Workers AI', JSON.stringify(r2.d));
      check('a refused provider is skipped for a while (no second 403 round trip)', globalThis.__lifeosAiDown && globalThis.__lifeosAiDown.size >= 1);
    } finally { globalThis.fetch = realFetch; delete env.AI; delete env.AI_PROVIDER_API_KEY; delete env.AI_PROVIDER_BASE_URL; delete env.AI_MODEL; globalThis.__lifeosAiDown && globalThis.__lifeosAiDown.clear(); }
  }
  { // news lives outside the main state (own kv rows), pruned to the newest 2500 per user
    const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk({ ...env });
    const list = [];
    for (let i = 0; i < 3000; i++) list.push({ id: 'n' + i, userId: 'u1', source: 's', url: 'https://x/' + i, createdAt: i, summary: i === 2999 ? 'x'.repeat(900) : 's', saved: i === 5 });
    list.push({ id: 'dup', userId: 'u1', source: 's', url: 'https://x/2999', createdAt: 1 });      // older copy of the newest link, same source
    list.push({ id: 'other-src', userId: 'u1', source: 't', url: 'https://x/2998', createdAt: 2 }); // same link from another source stays
    const { items, changed } = H.pruneNews(list);
    check('news prune: newest 2500 + saved kept, duplicate (same source) dropped, other source kept',
      changed && items.length === 2501 && items.some(x => x.id === 'n5') && items.some(x => x.id === 'n2999') && !items.some(x => x.id === 'dup') && !items.some(x => x.id === 'n100'), String(items.length));
    check('news prune: long summary trimmed', items.find(x => x.id === 'n2999').summary.length <= 300);
    check('news prune: second run changes nothing', H.pruneNews(items).changed === false);
    // storage: chunked rows, read back in order, shrinking deletes the extra rows
    await H.newsWrite('u9', list);
    const back = await H.newsRead('u9'), rows = [...env.DB._store.keys()].filter(k => k.startsWith('news:u9:'));
    check('news storage: written in chunks and read back', back.length === 2501 && rows.length === 5 && back[0].id === 'n2999', rows.length + '/' + back.length);
    await H.newsWrite('u9', back.slice(0, 10));
    check('news storage: shrinking removes extra rows', [...env.DB._store.keys()].filter(k => k.startsWith('news:u9:')).length === 1 && (await H.newsRead('u9')).length === 10);
    // migration: news still inside the state moves out once
    const db = { news: [{ id: 'm1', userId: 'u8', source: 's', url: 'https://m/1', createdAt: 5 }, { id: 'm2', userId: 'u7', source: 's', url: 'https://m/2', createdAt: 6 }] };
    const moved = await H.migrateNewsOut(db);
    check('news migration: moved to per-user rows and emptied in the state', moved && db.news.length === 0 && (await H.newsRead('u8'))[0].id === 'm1' && (await H.newsRead('u7'))[0].id === 'm2');
    check('news migration: nothing to move -> false', (await H.migrateNewsOut(db)) === false);
  }
  { // migration of news still inside the state: old shards removed directly (a state write would exceed D1's 32 MB batch)
    const em = 'newsmig' + Date.now() + '@x.io';
    const su = await call('/api/auth/signup', { method: 'POST', body: { name: 'NewsMig', email: em, password: 'secret123' } });
    const sc = (typeof su.headers.getSetCookie === 'function' ? su.headers.getSetCookie() : [su.headers.get('set-cookie')])[0].split(';')[0];
    const before = new Set(env.DB._store.keys());
    await call('/api/tasks', { method: 'POST', cookie: sc, body: { title: 'x', date: '2026-10-17' } });
    const key = [...env.DB._store.keys()].find(k => !before.has(k) && /^state:v2:u:[^:]+:tasks:\d+$/.test(k)) || [...env.DB._store.keys()].find(k => /^state:v2:u:[^:]+:tasks:\d+$/.test(k) && env.DB._store.get(k).includes('"title":"x"'));
    const uid = key.split(':')[3], shard = `state:v2:u:${uid}:news:0`;
    env.DB._store.set(shard, JSON.stringify([{ id: 'old1', userId: uid, title: 'خبر قدیمی', source: 's', category: 'عمومی', url: 'https://o/1', date: '2026-10-16', createdAt: 1 }]));
    const r = await call('/api/news', { cookie: sc });
    check('news migration (state shard): GET /api/news still returns the old item', r.status === 200 && r.d.items.some(x => x.id === 'old1'), JSON.stringify(r.d).slice(0, 160));
    check('news migration (state shard): old shard removed, item in its own rows', !env.DB._store.has(shard) && [...env.DB._store.keys()].some(k => k === `news:${uid}:0`));
    const r2 = await call('/api/news', { cookie: sc });
    check('news migration (state shard): next read serves from the new rows', r2.status === 200 && r2.d.items.length === 1 && !env.DB._store.has(shard));
  }
  { // vocab tutor: 7 modes, learner profile + weak words in the prompt, validation
    const seen = [], realFetch = globalThis.fetch;
    const noKey = await call('/api/vocab/tutor', { method: 'POST', cookie, body: { mode: 'chat', history: [{ r: 'u', t: 'hi' }] } });
    check('tutor: 503 without any AI', noKey.status === 503, String(noKey.status));
    env.AI_PROVIDER_API_KEY = 'k'; env.AI_PROVIDER_BASE_URL = 'https://ai.test/v1'; env.AI_MODEL = 'm';
    globalThis.fetch = async (url, init) => { if (String(url).startsWith('https://ai.test/')) { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'Hello! How are you?' } }] })); } return realFetch(url, init); };
    try {
      const r = await call('/api/vocab/tutor', { method: 'POST', cookie, body: { mode: 'roleplay', extra: 'restaurant', profile: { level: 'A2', goal: 'IELTS 6.5', minutes: 20 }, context: { weak: ['chemist', 'plaster'], notes: ['Present Perfect'] }, history: [{ r: 'u', t: 'start' }] } });
      const sys = seen[0] && seen[0].messages[0].content, usr = seen[0] && seen[0].messages[1].content;
      check('tutor: reply', r.status === 200 && r.d.reply === 'Hello! How are you?', JSON.stringify(r.d));
      check('tutor: mode + profile + weak words + scenario in system prompt', /Role-play/.test(sys) && /level=A2/.test(sys) && /chemist, plaster/.test(sys) && /restaurant/.test(sys) && /Present Perfect/.test(sys), (sys || '').slice(0, 160));
      check('tutor: conversation sent as transcript', /Learner: start/.test(usr || ''));
      // earlier lessons go into the prompt so a new lesson doesn't repeat them
      seen.length = 0;
      await call('/api/vocab/tutor', { method: 'POST', cookie, body: { mode: 'lesson', context: { lessonNo: 4, focus: 'Food and cooking', doneTopics: ['Daily routine', 'Travel and transport'], doneWords: ['commute', 'itinerary'] }, history: [{ r: 'u', t: 'lesson' }] } });
      const ls = seen[0] && seen[0].messages[0].content;
      check('tutor: lesson number, today\'s theme, earlier themes and taught words in the prompt', /LESSON #4/.test(ls) && /THEME: Food and cooking/.test(ls) && /Daily routine \| Travel and transport/.test(ls) && /commute, itinerary/.test(ls), (ls || '').slice(-300));
      check('tutor: unknown mode -> 400', (await call('/api/vocab/tutor', { method: 'POST', cookie, body: { mode: 'x', history: [{ r: 'u', t: 'hi' }] } })).status === 400);
      check('tutor: last turn must be the learner -> 400', (await call('/api/vocab/tutor', { method: 'POST', cookie, body: { mode: 'chat', history: [{ r: 'a', t: 'hi' }] } })).status === 400);
      check('tutor: needs login', (await call('/api/vocab/tutor', { method: 'POST', body: { mode: 'chat', history: [{ r: 'u', t: 'hi' }] } })).status === 401);
      // conversations follow the user to another device
      const put = await call('/api/vocab/tutor-log', { method: 'PUT', cookie, body: { modes: { chat: { extra: '', hist: [{ r: 'u', t: 'hi' }, { r: 'a', t: 'Hello!' }, { r: 'x', t: '' }] }, evil: { hist: [{ r: 'u', t: 'no' }] } } } });
      const got = await call('/api/vocab/tutor-log', { cookie });
      check('tutor-log: saved and read back (unknown modes / empty turns dropped)', put.status === 200 && put.d.savedAt > 0 && got.d.log && got.d.log.modes.chat.hist.length === 2 && !got.d.log.modes.evil && got.d.log.savedAt === put.d.savedAt, JSON.stringify(got.d));
      const pd = await call('/api/vocab/tutor-log', { method: 'PUT', cookie, body: { modes: { lesson: { day: '2026-10-14', focus: 'Sport', hist: [{ r: 'u', t: 'x' }] } }, done: { lesson: [{ d: '2026-10-13', topic: 'Food', words: ['recipe', 'bake'] }], evil: [{}] } } });
      const gd = (await call('/api/vocab/tutor-log', { cookie })).d.log;
      check('tutor-log: lesson archive (theme + taught words) and the lesson day kept', pd.status === 200 && gd.done.lesson[0].words.join() === 'recipe,bake' && !gd.done.evil && gd.modes.lesson.day === '2026-10-14' && gd.modes.lesson.focus === 'Sport', JSON.stringify(gd).slice(0, 200));
      check('tutor-log: bad body -> 400', (await call('/api/vocab/tutor-log', { method: 'PUT', cookie, body: { modes: [] } })).status === 400);
    } finally { globalThis.fetch = realFetch; delete env.AI_PROVIDER_API_KEY; delete env.AI_PROVIDER_BASE_URL; delete env.AI_MODEL; }
  }
  { // IELTS Writing marked by AI: four criteria, overall band computed server-side, history + delete
    const seen = [], realFetch = globalThis.fetch;
    const essay = Array.from({ length: 70 }, (_, i) => 'word' + i).join(' ');
    check('ielts writing: 503 without any AI', (await call('/api/ielts/writing', { method: 'POST', cookie, body: { task: 'task2', essay } })).status === 503);
    env.AI_PROVIDER_API_KEY = 'k'; env.AI_PROVIDER_BASE_URL = 'https://ai.test/v1'; env.AI_MODEL = 'm';
    const reply = { criteria: { tr: { band: 6.5, feedback: 'خوب' }, cc: { band: 6, feedback: 'x' }, lr: { band: 7.2, feedback: 'x' }, gra: { band: 6, feedback: 'x' } }, strengths: ['a'], improvements: ['b'], mistakes: [{ original: 'he go', fix: 'he goes', why: 'فعل' }, { original: '' }], improved: 'Better.' };
    globalThis.fetch = async (url, init) => { if (String(url).startsWith('https://ai.test/')) { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'Here: ' + JSON.stringify(reply) } }] })); } return realFetch(url, init); };
    try {
      check('ielts writing: under 50 words -> 400', (await call('/api/ielts/writing', { method: 'POST', cookie, body: { task: 'task2', essay: 'too short' } })).status === 400);
      const r = await call('/api/ielts/writing', { method: 'POST', cookie, body: { task: 'task2', question: 'Discuss both views.', essay } });
      // 6.5+6+7(7.2→7)+6 = 25.5/4 = 6.375 → 6.5 (IELTS rounds .25 up to .5)
      check('ielts writing: graded, bands rounded to halves, overall from the mean', r.status === 201 && r.d.overall === 6.5 && r.d.criteria.lr.band === 7 && r.d.words === 70 && r.d.mistakes.length === 1, JSON.stringify(r.d).slice(0, 200));
      const sys = seen[0] && seen[0].messages[0].content, usr = seen[0] && seen[0].messages[1].content;
      check('ielts writing: Task 2 criteria in prompt, question + essay sent', /Task Response/.test(sys) && /Discuss both views/.test(usr) && /word69/.test(usr));
      const t1 = await call('/api/ielts/writing', { method: 'POST', cookie, body: { task: 'task1', essay } });
      check('ielts writing: Task 1 asks for Task Achievement (missing ta -> 502)', t1.status === 502 && /Task Achievement/.test(seen[1].messages[0].content));
      const list = await call('/api/ielts/writing', { cookie });
      check('ielts writing: history', list.d.items.length === 1 && list.d.items[0].id === r.d.id);
      check('ielts writing: delete', (await call(`/api/ielts/writing/${r.d.id}`, { method: 'DELETE', cookie })).status === 200 && (await call('/api/ielts/writing', { cookie })).d.items.length === 0);
      check('ielts writing: needs login', (await call('/api/ielts/writing', { method: 'POST', body: { task: 'task2', essay } })).status === 401);
    } finally { globalThis.fetch = realFetch; delete env.AI_PROVIDER_API_KEY; delete env.AI_PROVIDER_BASE_URL; delete env.AI_MODEL; }
  }
  { // IELTS Listening: import a test (key hidden from the browser), audio via Telegram, server-side marking, review
    const em = 'lt-' + Date.now() + '@t.com';
    await call('/api/auth/signup', { method: 'POST', body: { name: 'L', email: em, password: 'secret123' } });
    const lg = await call('/api/auth/login', { method: 'POST', body: { email: em, password: 'secret123' } });
    const ck = String((typeof lg.headers.getSetCookie === 'function' ? lg.headers.getSetCookie()[0] : lg.headers.get('set-cookie')) || '').split(';')[0];
    env.ADMIN_EMAILS = em; // this block's user manages tests; the shared-library part below switches back
    const T = { id: 'mini-test', title: 'Mini Test', sections: [{ n: 1, title: 'Section 1', range: '1–5', groups: [
      { title: 'Q1', instr: 'Choose', questions: [{ n: 1, q: 'Which?', options: [{ k: 'A', t: 'a' }, { k: 'B', t: 'b' }] }] },
      { title: 'Q2-3', instr: 'Complete', lines: ['Name: [2]', 'Cost: £ [3]'] },
      { title: 'Q4-5', instr: 'Pick TWO', pick: [4, 5], options: [{ k: 'A', t: 'x' }, { k: 'B', t: 'y' }, { k: 'C', t: 'z' }] }] }],
      key: { 1: ['B'], 2: ['Prescott'], 3: ['65', 'sixty five'], 4: { anyOf: ['A', 'C'], group: [4, 5] }, 5: { anyOf: ['A', 'C'], group: [4, 5] } },
      tape: [{ section: 1, lines: ['W: My name is Prescott.'] }], evidence: { 2: 'W: My name is Prescott.' } };
    check('listening: bad test refused (key misses a question)', (await call('/api/ielts/exams/tests', { method: 'POST', cookie: ck, body: { ...T, key: { 1: ['B'] } } })).status === 400);
    const add = await call('/api/ielts/exams/tests', { method: 'POST', cookie: ck, body: T });
    check('listening: test imported', add.status === 201 && add.d.total === 5 && add.d.audio === null, JSON.stringify(add.d));
    const pub = await call('/api/ielts/exams/tests/mini-test', { cookie: ck });
    check('listening: browser copy has no key / tapescript / evidence', pub.status === 200 && !pub.d.key && !pub.d.tape && !pub.d.evidence && pub.d.hasAudio === false);
    const up = (bytes, type) => worker.fetch(new Request('https://worker-smoke.local/api/ielts/exams/tests/mini-test/audio', { method: 'POST', headers: { cookie: ck, 'content-type': type }, body: bytes }), env, {});
    check('listening: audio upload without a Telegram bot -> 503', (await up(new Uint8Array([1, 2, 3]), 'audio/mpeg')).status === 503);
    await call('/api/me', { method: 'PATCH', cookie: ck, body: { telegramUserId: '880077' } });
    const realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST'; let sentTo = null;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/sendDocument')) { sentTo = init.body.get('chat_id'); return new Response(JSON.stringify({ ok: true, result: { document: { file_id: 'FID1' } } })); }
      if (u.includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/a.mp3' } }));
      if (u.includes('/file/botTEST/docs/a.mp3')) return new Response(new Uint8Array([9, 8, 7]));
      return realFetch(url, init);
    };
    try {
      check('listening: non-audio upload refused', (await up(new Uint8Array([1]), 'text/plain')).status === 400);
      const ok = await up(new Uint8Array([1, 2, 3, 4]), 'audio/mpeg');
      check('listening: audio stored in the user\'s Telegram chat', ok.status === 200 && sentTo === '880077');
      // live Telegram answers an mp3 sendDocument with result.audio (no result.document)
      const fakeTg = globalThis.fetch;
      globalThis.fetch = async (url, init) => String(url).includes('/sendDocument') ? new Response(JSON.stringify({ ok: true, result: { audio: { file_id: 'FID-AUDIO' } } })) : fakeTg(url, init);
      const asAudio = await up(new Uint8Array([5, 6]), 'audio/mpeg');
      check('listening: an mp3 Telegram files as «audio» still counts as uploaded', asAudio.status === 200 && (await call('/api/ielts/exams', { cookie: ck })).d.tests.find(t => t.id === 'mini-test').audio.size === 2, String(asAudio.status));
      globalThis.fetch = fakeTg;
      await up(new Uint8Array([1, 2, 3, 4]), 'audio/mpeg');
      const get = await worker.fetch(new Request('https://worker-smoke.local/api/ielts/exams/tests/mini-test/audio', { headers: { cookie: ck } }), env, {});
      const bytes = new Uint8Array(await get.arrayBuffer());
      check('listening: audio streamed back from Telegram', get.status === 200 && /audio\/mpeg/.test(get.headers.get('content-type')) && bytes.join() === '9,8,7');
      const anon = await worker.fetch(new Request('https://worker-smoke.local/api/ielts/exams/tests/mini-test/audio'), env, {});
      check('listening: audio needs login', anon.status === 401);
    } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; }
    const at = await call('/api/ielts/exams/attempts', { method: 'POST', cookie: ck, body: { testId: 'mini-test', answers: { 1: 'b', 2: 'prescott.', 3: 'sixty-five', 4: 'C', 5: 'C' } } });
    check('listening: marked on the server (case, number words, pick group counts a letter once)', at.status === 201 && at.d.raw === 4 && at.d.total === 5 && at.d.results.find(r => r.n === 5).ok === false && at.d.evidence[2] && at.d.tape.length === 1, JSON.stringify(at.d && at.d.results));
    const list = await call('/api/ielts/exams', { cookie: ck });
    check('listening: overview has the test, best band and the attempt (Telegram file id not sent to the browser)', list.d.tests[0].attempts === 1 && list.d.tests[0].best === at.d.band && list.d.attempts[0].id === at.d.id && list.d.tests[0].audio && !list.d.tests[0].audio.tgId);
    const rv = await call(`/api/ielts/exams/attempts/${at.d.id}`, { cookie: ck });
    check('listening: review re-marks a past attempt', rv.status === 200 && rv.d.raw === 4 && rv.d.results.length === 5);
    check('listening: other users can\'t see it', (await call('/api/ielts/exams/tests/mini-test', { cookie })).status === 404 && (await call(`/api/ielts/exams/attempts/${at.d.id}`, { cookie })).status === 404);
    // reading: passages required, single-passage practice grades only that passage, highlights kept with the attempt
    const R = { id: 'mini-read', skill: 'reading', module: 'academic', title: 'Mini Reading', sections: [
      { n: 1, title: 'Passage 1', range: '1–2', passage: { title: 'P1', paragraphs: [{ text: 'Fire was a gift.' }] }, groups: [{ title: 'Q1-2', choices: ['TRUE', 'FALSE', 'NOT GIVEN'], questions: [{ n: 1, q: 'a' }, { n: 2, q: 'b' }] }] },
      { n: 2, title: 'Passage 2', range: '3', passage: { title: 'P2', paragraphs: [{ text: 'Zoos.' }] }, groups: [{ title: 'Q3', table: { rows: [['Style', '[3]']] } }] }],
      key: { 1: ['TRUE'], 2: ['NOT GIVEN'], 3: ['Modernism'] } };
    check('reading: a passage without text is refused', (await call('/api/ielts/exams/tests', { method: 'POST', cookie: ck, body: { ...R, sections: [{ ...R.sections[0], passage: null }, R.sections[1]] } })).status === 400);
    const radd = await call('/api/ielts/exams/tests', { method: 'POST', cookie: ck, body: R });
    check('reading: imported with skill, module and per-passage counts', radd.status === 201 && radd.d.skill === 'reading' && radd.d.module === 'academic' && radd.d.total === 3);
    check('reading: no audio for a reading test', (await up(new Uint8Array([1]), 'audio/mpeg').then(() => worker.fetch(new Request('https://worker-smoke.local/api/ielts/exams/tests/mini-read/audio', { method: 'POST', headers: { cookie: ck, 'content-type': 'audio/mpeg' }, body: new Uint8Array([1]) }), env, {}))).status === 400);
    const rp = await call('/api/ielts/exams/attempts', { method: 'POST', cookie: ck, body: { testId: 'mini-read', parts: [1], answers: { 1: 'TRUE', 3: 'modernism' }, seconds: 600, marks: [{ s: 1, p: 0, a: 0, b: 4, note: 'zoo' }, { bad: 1 }] } });
    check('reading: one passage marked alone (table gap, case-insensitive), highlights kept', rp.status === 201 && rp.d.total === 1 && rp.d.raw === 1 && rp.d.skill === 'reading' && rp.d.parts.join() === '1' && rp.d.marks.length === 1 && rp.d.seconds === 600, JSON.stringify(rp.d).slice(0, 200));
    const rf = await call('/api/ielts/exams/attempts', { method: 'POST', cookie: ck, body: { testId: 'mini-read', answers: { 1: 'TRUE', 2: 'NOT GIVEN', 3: 'Modernism' } } });
    const rl = await call('/api/ielts/exams', { cookie: ck });
    check('reading: full test 3/3 -> band 9; best band ignores single-passage practice', rf.d.raw === 3 && rf.d.band === 9 && rl.d.tests.find(t => t.id === 'mini-read').best === 9 && rl.d.tests.find(t => t.id === 'mini-read').attempts === 2);
    delete env.ADMIN_EMAILS; // admin = the first account again (the main test user)
    check('only the admin imports tests', (await call('/api/ielts/exams/tests', { method: 'POST', cookie: ck, body: { ...R, id: 'mine-x' } })).status === 403);
    // shared library: only the admin adds/moves/deletes; every user sees and takes the test
    const S = { ...R, id: 'shared-read', title: 'Shared Reading' };
    check('shared: a normal user can\'t add for everyone', (await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie: ck, body: S })).status === 403);
    const sh = await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie, body: S });
    const seen = await call('/api/ielts/exams', { cookie: ck });
    const st = seen.d.tests.find(t => t.id === 'shared-read');
    check('shared: admin adds it, other users see it as shared', sh.status === 201 && sh.d.shared === true && st && st.shared && !st.mine && seen.d.admin === false, JSON.stringify(sh.d).slice(0, 120));
    const sat = await call('/api/ielts/exams/attempts', { method: 'POST', cookie: ck, body: { testId: 'shared-read', answers: { 1: 'TRUE' } } });
    check('shared: other users take it, results are their own', sat.status === 201 && sat.d.raw === 1 && (await call('/api/ielts/exams', { cookie: ck })).d.tests.find(t => t.id === 'shared-read').attempts === 1 && (await call('/api/ielts/exams', { cookie })).d.tests.find(t => t.id === 'shared-read').attempts === 0);
    check('shared: other users can\'t delete or move it', (await call('/api/ielts/exams/tests/shared-read', { method: 'DELETE', cookie: ck })).status === 403 && (await call('/api/ielts/exams/tests/shared-read', { method: 'PATCH', cookie: ck, body: { shared: false } })).status === 403);
    const back = await call('/api/ielts/exams/tests/shared-read', { method: 'PATCH', cookie, body: { shared: false } });
    check('shared: admin moves it back to their own list; others no longer see it', back.status === 200 && back.d.mine && !(await call('/api/ielts/exams', { cookie: ck })).d.tests.some(t => t.id === 'shared-read') && (await call('/api/ielts/exams/tests/shared-read', { cookie })).status === 200);
    await call('/api/ielts/exams/tests/shared-read', { method: 'DELETE', cookie });
    // Writing tasks and Speaking cards from the books: no key, shared, no attempts or audio
    const W = { id: 'book-w', skill: 'writing', module: 'academic', book: 1, test: 1, title: 'Book Writing', tasks: [{ task: 'task1', prompt: 'The chart shows…', image: 'data:image/webp;base64,AAAA', data: 'bars 40, 38', model: 'The chart shows…' }, { task: 'task2', prompt: 'Why do we need music?' }] };
    check('writing: a task without prompt is refused', (await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie, body: { ...W, tasks: [{ task: 'task1' }] } })).status === 400);
    check('writing: an image that is not a data URL is refused', (await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie, body: { ...W, tasks: [{ task: 'task1', prompt: 'x', image: 'https://evil.example/x.png' }] } })).status === 400);
    const wa = await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie, body: W });
    const wg = await call('/api/ielts/exams/tests/book-w', { cookie: ck });
    check('writing: admin adds book tasks; others read them with the chart and model answer', wa.status === 201 && wa.d.skill === 'writing' && wa.d.total === 2 && wa.d.module === 'academic' && wg.status === 200 && wg.d.tasks.length === 2 && wg.d.tasks[0].image && wg.d.tasks[0].model, JSON.stringify(wa.d).slice(0, 160));
    check('writing: no keyed attempt and no audio', (await call('/api/ielts/exams/attempts', { method: 'POST', cookie: ck, body: { testId: 'book-w', answers: {} } })).status === 400 && (await worker.fetch(new Request('https://worker-smoke.local/api/ielts/exams/tests/book-w/audio', { method: 'POST', headers: { cookie, 'content-type': 'audio/mpeg' }, body: new Uint8Array([1]) }), env, {})).status === 400);
    const SP = { id: 'book-s', skill: 'speaking', book: 1, title: 'Book Speaking', cards: [{ title: 'The excursion', text: 'Ask about the trip.', ask: ['cost', 'meals'], notes: 'Bus provided.' }] };
    check('speaking: a card without text is refused', (await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie, body: { ...SP, cards: [{ title: 'x' }] } })).status === 400);
    const sa = await call('/api/ielts/exams/tests?shared=1', { method: 'POST', cookie, body: SP });
    check('speaking: admin adds cards; everyone sees them', sa.status === 201 && sa.d.skill === 'speaking' && sa.d.total === 1 && (await call('/api/ielts/exams', { cookie: ck })).d.tests.some(t => t.id === 'book-s' && t.skill === 'speaking'));
    await call('/api/ielts/exams/tests/book-w', { method: 'DELETE', cookie }); await call('/api/ielts/exams/tests/book-s', { method: 'DELETE', cookie });
    env.ADMIN_EMAILS = em;
    check('listening: delete test removes its attempts', (await call('/api/ielts/exams/tests/mini-test', { method: 'DELETE', cookie: ck })).status === 200 && !(await call('/api/ielts/exams', { cookie: ck })).d.attempts.some(a => a.testId === 'mini-test'));
    delete env.ADMIN_EMAILS;
  }
  { // work-time log: manual entries, validation, edit, timer start/stop
    const a = await call('/api/time', { method: 'POST', cookie, body: { title: 'گزارش پروژه', minutes: 95, date: '2026-02-03', projectId: 'p1' } });
    check('time: manual entry', a.status === 201 && a.d.minutes === 95 && a.d.projectId === 'p1');
    check('time: bad minutes/date refused', (await call('/api/time', { method: 'POST', cookie, body: { title: 'x', minutes: 3000 } })).status === 400 && (await call('/api/time', { method: 'POST', cookie, body: { title: 'x', minutes: 10, date: '3 feb' } })).status === 400);
    check('time: edit minutes', (await call(`/api/time/${a.d.id}`, { method: 'PATCH', cookie, body: { minutes: 120 } })).d.minutes === 120 && (await call(`/api/time/${a.d.id}`, { method: 'PATCH', cookie, body: { minutes: -5 } })).status === 400);
    const r = await call('/api/time?from=2026-02-01&to=2026-02-28', { cookie });
    check('time: range read + total', r.d.items.some(x => x.id === a.d.id) && r.d.total >= 120);
    await call('/api/timer/cancel', { method: 'POST', cookie });
    check('timer: start -> running -> stop logs an entry', (await call('/api/timer/start', { method: 'POST', cookie, body: { title: 'تایمر تست' } })).status === 201 && !!(await call('/api/timer', { cookie })).d.timer && (await call('/api/timer/stop', { method: 'POST', cookie, body: {} })).d.minutes >= 1 && (await call('/api/timer', { cookie })).d.timer === null);
    await call(`/api/time/${a.d.id}`, { method: 'DELETE', cookie });
  }
  { // news sources from sites that block bots: known official feed (NYT), else Google News limited to the site
    const rss = t => `<?xml version="1.0"?><rss><channel><title>${t}</title><item><title>${t} one</title><link>https://x.test/1</link><guid>${t}-1</guid></item><item><title>${t} two</title><link>https://x.test/2</link><guid>${t}-2</guid></item></channel></rss>`;
    const realFetch = globalThis.fetch, asked = [];
    globalThis.fetch = async (url) => { const u = String(url); asked.push(u);
      if (u.startsWith('https://rss.nytimes.com/services/xml/rss/nyt/World.xml')) return new Response(rss('NYT > World News'));
      if (u.startsWith('https://news.google.com/rss/search')) return new Response(rss('"site:reuters.com" - Google News'));
      if (u.startsWith('https://news.google.com/rss/topics/')) return new Response(rss('World - Latest - Google News'));
      if (/reuters\.com|nytimes\.com/.test(u)) return new Response('blocked', { status: 401 });
      return new Response('nope', { status: 404 }); };
    try {
      const ny = await call('/api/news/sources', { method: 'POST', cookie, body: { url: 'https://www.nytimes.com/international/' } });
      check('nytimes.com/international -> official World feed', ny.status === 201 && ny.d.url.includes('nyt/World.xml') && ny.d.added === 2, JSON.stringify(ny.d));
      const rt = await call('/api/news/sources', { method: 'POST', cookie, body: { url: 'https://www.reuters.com' } });
      check('reuters.com (401) -> Google News for site:reuters.com', rt.status === 201 && rt.d.url.includes('news.google.com/rss/search') && rt.d.url.includes('reuters.com') && rt.d.name === 'reuters.com (Google News)' && rt.d.added === 2, JSON.stringify(rt.d));
      const gt = await call('/api/news/sources', { method: 'POST', cookie, body: { url: 'https://news.google.com/topics/CAAqJggKIiBDQkFT?hl=en-US&gl=US&ceid=US%3Aen' } });
      { // Google never answers Cloudflare: the feed comes through rss2json and the source remembers that
        const rf = globalThis.fetch;
        globalThis.fetch = async (url) => { const u = String(url);
          if (u.startsWith('https://api.rss2json.com/v1/api.json?rss_url=')) return new Response(JSON.stringify({ status: 'ok', feed: { title: 'Tech - Latest - Google News' }, items: [{ title: 'via proxy one', link: 'https://n.test/1', guid: 'p1', description: '<b>x</b>' }, { title: 'via proxy two', link: 'https://n.test/2', guid: 'p2' }] }));
          if (u.startsWith('https://news.google.com/')) throw new DOMException('timeout', 'AbortError');
          return new Response('nope', { status: 404 }); };
        try {
          const px = await call('/api/news/sources', { method: 'POST', cookie, body: { url: 'https://news.google.com/topics/TECHID?hl=en-US' } });
          check('Google News through rss2json: proxy flag, items, readable name', px.status === 201 && px.d.proxy === 'rss2json' && px.d.added === 2 && px.d.name === 'Tech - Latest (Google News)', JSON.stringify(px.d));
          const sy = await call('/api/news/sync', { method: 'POST', cookie });
          check('proxy source syncs through the proxy too', sy.d.results.find(r => r.source === 'Tech - Latest (Google News)').ok === true);
          if (px.d && px.d.id) await call(`/api/news/sources/${px.d.id}`, { method: 'DELETE', cookie });
        } finally { globalThis.fetch = rf; }
      }
      check('a Google News topic page -> its /rss/topics feed', gt.status === 201 && gt.d.url.startsWith('https://news.google.com/rss/topics/CAAqJggKIiBDQkFT?hl=en-US'), JSON.stringify(gt.d));
      if (gt.d && gt.d.id) await call(`/api/news/sources/${gt.d.id}`, { method: 'DELETE', cookie });
      for (const x of [ny.d, rt.d]) if (x && x.id) await call(`/api/news/sources/${x.id}`, { method: 'DELETE', cookie });
    } finally { globalThis.fetch = realFetch; }
  }
  { // Tehran-exchange stock (Persian ticker) is priced in rial, not multiplied by the dollar rate; buys are editable
    const t1 = await call('/api/investments/tx', { method: 'POST', cookie, body: { assetType: 'stock', symbol: 'عیارتست', type: 'buy', quantity: 2919, price: 600000 } });
    check('Persian stock ticker -> currency IRR', t1.status === 201 && t1.d.currency === 'IRR');
    const us = await call('/api/investments/tx', { method: 'POST', cookie, body: { assetType: 'stock', symbol: 'AAPLT', type: 'buy', quantity: 1, price: 200 } });
    check('Latin stock ticker -> USD unless chosen', us.d.currency === 'USD' && (await call('/api/investments/tx', { method: 'POST', cookie, body: { assetType: 'stock', symbol: 'XYZT', type: 'buy', quantity: 1, price: 5, currency: 'IRR' } })).d.currency === 'IRR');
    const ed = await call(`/api/investments/tx/${t1.d.id}`, { method: 'PATCH', cookie, body: { quantity: 3000, price: 610000 } });
    check('investment buy editable', ed.d.quantity === 3000 && ed.d.price === 610000);
    for (const sym of ['عیارتست', 'AAPLT', 'XYZT']) for (const t of (await call(`/api/investments/tx?symbol=${encodeURIComponent(sym)}`, { cookie })).d.items) await call(`/api/investments/tx/${t.id}`, { method: 'DELETE', cookie });
  }
  { // Tehran-exchange live price from TSETMC (symbol search → closing price), Persian Kaf/Yeh variants matched
    const realFetch = globalThis.fetch, asked = [];
    globalThis.fetch = async (url) => { const u = String(url); asked.push(u);
      if (u.startsWith('https://www.shakhesban.com/')) return new Response('down', { status: 503 }); // first source down -> TSETMC fallback
      if (u.includes('/Instrument/GetInstrumentSearch/')) return new Response(JSON.stringify({ instrumentSearch: [{ insCode: '111', lVal18AFC: 'شكيميا', lVal30: 'شیمیایی' }, { insCode: '222', lVal18AFC: 'شکیمیاح', lVal30: 'حق' }] }));
      if (u.includes('/ClosingPrice/GetClosingPriceInfo/111')) return new Response(JSON.stringify({ closingPriceInfo: { pDrCotVal: 6830, pClosing: 6830 } }));
      return new Response('nope', { status: 404 }); };
    try {
      await call('/api/investments/tx', { method: 'POST', cookie, body: { assetType: 'stock', symbol: 'شکیمیا', type: 'buy', quantity: 533, price: 5941 } });
      const r = await call('/api/investments/price/refresh', { method: 'POST', cookie, body: { symbol: 'شکیمیا', assetType: 'stock' } });
      check('TSE price refresh: exact symbol (Kaf/Yeh-insensitive), rial', r.status === 200 && r.d.price === 6830 && r.d.currency === 'IRR' && asked.some(u => u.includes('GetClosingPriceInfo/111')), JSON.stringify(r.d));
      const pf = await call('/api/portfolio', { cookie });
      const h = (pf.d.items || pf.d.holdings || []).find(x => x.symbol === 'شکیمیا');
      check('portfolio uses the live TSE price', !!h && h.currentPrice === 6830 && h.currency === 'IRR', JSON.stringify(h));
      globalThis.fetch = async () => new Response(JSON.stringify({ instrumentSearch: [] }));
      const miss = await call('/api/investments/price/refresh', { method: 'POST', cookie, body: { symbol: 'ناموجود', assetType: 'stock' } });
      check('TSE unknown symbol -> 502 with a Persian message', miss.status === 502 && /پیدا نشد/.test(miss.d.error));
    } finally { globalThis.fetch = realFetch; }
    for (const t of (await call(`/api/investments/tx?symbol=${encodeURIComponent('شکیمیا')}`, { cookie })).d.items) await call(`/api/investments/tx/${t.id}`, { method: 'DELETE', cookie });
  }
  { // shakhesban.com row parsing: exact symbol, halted duplicate skipped, last price (5th cell) else closing (8th)
    const realFetch = globalThis.fetch;
    const row = (sym, kind, last, close) => `<tr data-symbol="${sym}"><td>${sym}</td><td><span>نام ${sym}</span></td><td>${kind}</td><td>بورس</td><td>${last}</td><td>x</td><td>x</td><td>${close}</td></tr>`;
    globalThis.fetch = async () => new Response(`<table>${row('عیار', 'نمادهای متوقف شده', '-', '700,000')}${row('عیارx', 'صندوق ها', '1', '1')}${row('عیار', 'صندوق ها', '719,038', '718,739')}</table>`);
    try {
      const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk(env);
    { // varzesh3 table: a team playing now (extra live badge / extra cell in its row) must not drop out of the standings
      const tr = (r, name, extra, pre) => `<tr class="x"><td>${r}</td><td></td><td><a href="/football/team/${r}/t"><img src="/l${r}.png" alt=""/><span>${name}</span>${extra}</a></td>${pre}<td>8</td><td>4</td><td>4</td><td>0</td><td>10<!-- -->-<!-- -->${r}</td><td>${10 - r}</td><td>${20 - r}</td></tr>`;
      const st = H.parseVarzesh3Standings(`<table><caption>جدول</caption>${tr(1, 'تراکتور', '', '')}${tr(2, 'پرسپولیس', '<span class="live">زنده</span>', '')}${tr(3, 'استقلال', '', '<td><i class="live"></i></td>')}</table>`);
      check('varzesh3 standings keep live-badged rows (Persepolis) with the right columns', st.length === 3 && st[1].team === 'پرسپولیس' && st[1].pts === 18 && st[1].ga === 2 && st[2].played === 8 && st[2].gd === 7, JSON.stringify(st));
    }
    { // Iran's office week: office errands on Thursday/Friday get a warning; other errands don't
      const fri = '2026-10-09', thu = '2026-10-08', sat = '2026-10-10';
      check('office errand on Friday/Thursday is flagged, not on Saturday or for a non-office errand', /جمعه/.test(H.officeDayWarning(fri, 'رفتن به بانک')) && /پنجشنبه/.test(H.officeDayWarning(thu, 'دفترخانه برای وکالت')) && !H.officeDayWarning(sat, 'رفتن به بانک') && !H.officeDayWarning(fri, 'خرید نان') && /شنبه تا چهارشنبه/.test(H.IRAN_WEEK_NOTE));
    }
      const r = await H.fetchTsePrice('عیار');
      check('shakhesban: exact symbol, live row, last price', r.price === 719038 && r.closing === 718739, JSON.stringify(r));
      const rf = await call('/api/investments/price/refresh', { method: 'POST', cookie, body: { symbol: 'عیار', assetType: 'stock' } });
      const ph = (await call('/api/investments/price-history', { cookie })).d.items.filter(x => x.symbol === 'عیار');
      check('«قیمت از بورس» also saves the day\'s close (one row per day)', rf.status === 200 && ph.length === 1 && ph[0].price === 718739 && ph[0].date === today(), JSON.stringify({ rf: rf.d, ph }));
      await call('/api/investments/price/refresh', { method: 'POST', cookie, body: { symbol: 'عیار', assetType: 'stock' } });
      check('a second fetch the same day updates that row instead of adding one', (await call('/api/investments/price-history', { cookie })).d.items.filter(x => x.symbol === 'عیار').length === 1);
    } finally { globalThis.fetch = realFetch; }
  }
  { // broker order-history import (easytrader «تاریخچه سفارشات»): filled orders only, Jalali dates, openings, dedupe
    const XLSX = require('xlsx');
    const ws = XLSX.utils.aoa_to_sheet([['تاریخ', 'ساعت', 'سمت سفارش', 'نماد', 'حجم کل', 'قیمت', 'حجم انجام شده', 'وضعیت'],
      ['1405/07/12', '12:35:02', 'خرید', 'سیلورت', 6532, 13910, 6532, 'انجام شده'],
      ['1405/07/08', '12:43:55', 'خرید', 'شكيمياتست', 1800, 5919, 533, 'بخشی انجام و مابقی منقضی شده'],
      ['1405/07/06', '12:05:39', 'فروش', 'تابانت', 3696, 21150, 3696, 'انجام شده'],
      ['1405/05/27', '11:54:36', 'خرید', 'سیلورت', 3294, 531110, 0, 'ویرایش']]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'x');
    const b64 = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })).toString('base64');
    const pv = await call('/api/investments/import-orders/preview', { method: 'POST', cookie, body: { fileBase64: b64, fileType: 'xlsx' } });
    const tab = pv.d && pv.d.symbols && pv.d.symbols.find(x => x.symbol === 'تابانت');
    check('broker preview: 3 filled orders, Jalali→ISO, Kaf/Yeh normalised, sold-before-bought noticed', pv.status === 200 && pv.d.count === 3 && pv.d.trades[0].date === '2026-09-28' && pv.d.trades.some(t => t.symbol === 'شکیمیاتست' && t.quantity === 533) && tab.heldBefore === 3696, JSON.stringify(pv.d).slice(0, 300));
    { // two capped exports: the older file adds earlier orders, the order in both counts once
      const ws2 = XLSX.utils.aoa_to_sheet([['تاریخ', 'ساعت', 'سمت سفارش', 'نماد', 'حجم کل', 'قیمت', 'حجم انجام شده', 'وضعیت'],
        ['1405/07/06', '12:05:39', 'فروش', 'تابانت', 3696, 21150, 3696, 'انجام شده'],
        ['1405/06/01', '10:00:00', 'خرید', 'تابانت', 3696, 20000, 3696, 'انجام شده']]);
      const wb2 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb2, ws2, 'x');
      const b64b = Buffer.from(XLSX.write(wb2, { type: 'buffer', bookType: 'xlsx' })).toString('base64');
      const m = await call('/api/investments/import-orders/preview', { method: 'POST', cookie, body: { files: [{ fileBase64: b64, fileType: 'xlsx' }, { fileBase64: b64b, fileType: 'xlsx' }] } });
      const t2 = m.d.symbols && m.d.symbols.find(x => x.symbol === 'تابانت');
      check('broker preview with 2 files: merged, overlap once, no opening needed', m.status === 200 && m.d.files === 2 && m.d.count === 4 && t2.heldBefore === 0 && m.d.trades[0].date === '2026-08-23', JSON.stringify(m.d).slice(0, 300));
    }
    const imp = await call('/api/investments/import-orders', { method: 'POST', cookie, body: { trades: pv.d.trades, openings: [{ symbol: 'تابانت', quantity: 3696, price: 20000, date: '2026-09-27' }], replace: true } });
    check('broker import: trades + opening written', imp.status === 200 && imp.d.added === 4, JSON.stringify(imp.d));
    const again = await call('/api/investments/import-orders', { method: 'POST', cookie, body: { trades: pv.d.trades } });
    check('broker import again without replace: same orders skipped', again.d.added === 0 && again.d.skipped === 3);
    const pf = (await call('/api/portfolio', { cookie })).d; const all = pf.items || pf.holdings || [];
    check('holdings after import: bought kept, sold-out closed with realized P/L', all.find(h => h.symbol === 'سیلورت')?.quantity === 6532 && all.find(h => h.symbol === 'تابانت')?.realizedPnl === 3696 * 1150);
    for (const sym of ['سیلورت', 'شکیمیاتست', 'تابانت']) for (const t of (await call(`/api/investments/tx?symbol=${encodeURIComponent(sym)}`, { cookie })).d.items) await call(`/api/investments/tx/${t.id}`, { method: 'DELETE', cookie });
  }
  { // «امروز در تاریخ» in Persian without AI keys: Google's free endpoint, else MyMemory
    const realFetch = globalThis.fetch, hit = [];
    globalThis.fetch = async (url, init) => { const u = String(url); hit.push(u.split('?')[0]);
      if (u.includes('wikipedia.org')) return new Response(JSON.stringify({ events: [{ year: 2016, text: 'Hurricane Matthew kills nearly 900.' }, { year: 2001, text: 'Two planes collide in Milan.' }] }), { headers: { 'content-type': 'application/json' } });
      if (u.includes('translate.googleapis.com')) return new Response('<html>sorry</html>', { status: 302 });
      if (u.includes('mymemory')) { const q = new URL(u).searchParams.get('q'); return new Response(JSON.stringify({ responseData: { translatedText: /Matthew/.test(q) ? 'طوفان متیو نزدیک ۹۰۰ نفر را کشت.' : 'دو هواپیما در میلان برخورد کردند.' } }), { headers: { 'content-type': 'application/json' } }); }
      return realFetch(url, init); };
    try {
      const r = await call('/api/calendar/on-this-day?fa=1&date=2026-10-09', { cookie });
      check('on-this-day translated without AI (Google refused → MyMemory)', r.status === 200 && r.d.lang === 'fa' && r.d.events.length === 2 && /متیو/.test(r.d.events[0].text) && !r.d.events.some(e => e.en), JSON.stringify(r.d).slice(0, 300));
    } finally { globalThis.fetch = realFetch; }
  }
  { // Telegram Excel import picks the statement's own account (a بانک ملی file must not land in بلو)
    const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk(env);
    const db = { accounts: [{ userId: 'u', name: 'بلو' }, { userId: 'u', name: 'بانک ملی' }, { userId: 'u', name: 'ملت حقوق' }, { userId: 'u', name: 'قدیمی', archived: true }] };
    const pick = o => { const r = H.statementAccount(db, 'u', o); return r.account ? r.account.name : 'ERR'; };
    { // bank SMS → the right account: Melli SMS (Persian or Arabic ی/ک, or a «بانک ملی» line the Shortcut prepends) go to «ملی», Blu stays Blu
      const dbS = { accounts: [{ userId: 'u', name: 'بلو بانک' }, { userId: 'u', name: 'ملی' }] };
      const accOf = t => { const a = H.parseLifeText(t).find(x => x.type === 'transaction'); return a ? (H.bankSmsAccount(dbS, 'u', a.bankName) || {}).name + '|' + a.kind + '|' + a.amount : 'none'; };
      check('bank SMS: «بانک ملی ایران» withdrawal → ملی', accOf('بانک ملی ایران\nبرداشت:1,500,000\nحساب:01*****01\nمانده:9,000,000\n1405/08/28-12:30') === 'ملی|expense|1500000');
      check('bank SMS: Arabic «بانك ملي» deposit → ملی', accOf('بانك ملي ايران\nواريز:2,000,000\nمانده:11,000,000\n1405/08/28-13:10') === 'ملی|income|2000000');
      check('bank SMS: a prepended «بانک ملی» line → ملی; Blu SMS still → بلو بانک', accOf('بانک ملی\nبرداشت پول\nمبلغ 250,000 ریال از حساب شما کسر شد\n1405/08/28') === 'ملی|expense|250000' && accOf('بلو\nبرداشت پول\nحمیدرضا عزیز، 10,560,000 ریال از حساب شما پرید.\nموجودی: 2,406,466,090 ریال\n۱۹:۵۴\n۱۴۰۵.۰۷.۰۹') === 'بلو بانک|expense|10560000');
      // real Melli layout (numbers made up): label:±amount / حساب / مانده / Jalali MMDD-HH:MM without a year
      const ml = (txt) => H.parseLifeText(txt).find(x => x.type === 'transaction');
      const jNow = H.tehranJalaliParts(), jd = (m, d) => H.jalaliToGregorianIso(m > jNow.m ? jNow.y - 1 : jNow.y, m, d); // expected date for a «MMDD» SMS received today
      const m1 = ml('بانك ملي ايران\nساتنا:-3,000,000\nحساب:12345\nمانده:4,000,000\n0826-12:15'), m2 = ml('بانك ملي ايران\n-54,000\nحساب:12345\nمانده:3,946,000\n0826-12:18');
      const m3 = ml('بانك ملي ايران\nسود:+17,000\nحساب:12345\nمانده:600,000\n0517-24:00'), m4 = ml('بانك ملي ايران\nانتقالي:+5,000,000\nحساب:12345\nمانده:9,000,000\n0720-09:03');
      check('Melli SMS: «ساتنا:-…» → expense titled «ساتنا» (pass-through), balance, Jalali MMDD date, time', m1 && m1.kind === 'expense' && m1.amount === 3000000 && m1.title === 'ساتنا' && H.isPassThroughTitle(m1.title) && m1.balance === 4000000 && m1.date === jd(8, 26) && m1.time === '12:15' && m1.bankName === 'ملی', JSON.stringify(m1));
      check('Melli SMS: a bare «-54,000» is a withdrawal; «سود:+» is real income at 23:59; «انتقالی:+» is pass-through income', m2 && m2.kind === 'expense' && m2.title === 'برداشت' && m3 && m3.kind === 'income' && m3.title === 'سود' && !H.isPassThroughTitle(m3.title) && m3.date === jd(5, 17) && m3.time === '23:59' && m4 && m4.kind === 'income' && H.isPassThroughTitle(m4.title) && m4.date === jd(7, 20), JSON.stringify([m2, m3, m4]));
      check('Melli SMS: a month still ahead of today belongs to last year (Esfand → last year while it is earlier in the year); a Shortcut-added first line is tolerated', ml('بانك ملي ايران\nسود:+1\nحساب:1\nمانده:1\n1225-24:00')?.date === jd(12, 25) && ml('بانک ملی\nبانك ملي ايران\nساتنا:-1,000\nحساب:1\nمانده:1\n0826-12:15')?.title === 'ساتنا');
      check('Melli SMS: «کد … را جهت ورود به بام» and «ورود به بام» are not transactions', H.isNonTxSms('بانک ملی\nکد 22726 را جهت ورود به بام وارد نمایید.\n@baambank.ir #22726') && H.isNonTxSms('بانک ملی\nورود به بام\n1405/08/25-11:54'));
    }
    check('statement account: file name «…ملی…» / melli_ → بانک ملی', pick({ fileName: 'صورتحساب ملی آبان.xlsx' }) === 'بانک ملی' && pick({ fileName: 'melli_1405.xlsx' }) === 'بانک ملی');
    check('statement account: sheet header «بانک ملی ایران» → بانک ملی; «کد ملی» alone is not a bank', pick({ fileName: 's.xlsx', rows: [['بانک ملی ایران'], ['کد ملی', '1']] }) === 'بانک ملی' && pick({ fileName: 's.xlsx', rows: [['کد ملی', '1']] }) === 'ERR');
    check('statement account: caption wins; unknown caption refuses', pick({ fileName: 'blu.xlsx', caption: 'ملی' }) === 'بانک ملی' && pick({ fileName: 'x.xlsx', caption: 'پاسارگاد' }) === 'ERR');
    check('statement account: «بانک سامان» → بلو; months (شهریور/دی ماه) are not banks', pick({ fileName: 'x.xlsx', rows: [['بانک سامان']] }) === 'بلو' && pick({ fileName: 'shahrivar.xlsx' }) === 'ERR' && pick({ fileName: 'دی ماه.xlsx' }) === 'ERR');
    check('statement account: bank without an account / unknown file with several accounts → asks instead of guessing', pick({ fileName: 'tejarat.xlsx' }) === 'ERR' && pick({ fileName: 'a.xlsx' }) === 'ERR' && H.statementAccount({ accounts: [{ userId: 'u', name: 'بلو' }] }, 'u', { fileName: 'a.xlsx' }).account?.name === 'بلو');
    // the export's own layout, with no bank name anywhere (Melli/sadad export named by account number only)
    const melliRows = [[], ['', 'نام و نام خانوادگی:', 'نمونه'], ['', 'شماره حساب:', '0100000000001', 'تاریخ و ساعت دانلود:', '1405/08/28 12:00'], ['', 'از تاریخ:', '1404/08/28'], [],
      ['ردیف', 'تاریخ', 'زمان', 'شعبه', 'نوع', 'مبلغ', 'شماره پیگیری', 'اطلاعات تکمیلی', 'شرح', 'توضیحات', 'مانده', 'کانال تراکنش'], ['1', '1405/08/26', '12:00:00', 'شعبه (1)', 'برداشت', '1,000', 'X1', '', 'حواله ساتنا', '', '5,000', 'TELLER']];
    const mp = H.statementAccount(db, 'u', { fileName: '0100000000001-14040828-14050828.xlsx', rows: melliRows });
    check('statement account: a Melli export with no bank name is recognised by its layout, and its account number is read', mp.account?.name === 'بانک ملی' && mp.how === 'format' && mp.acctNo === '0100000000001', JSON.stringify(mp));
    const bluRows = [['تاریخ', 'شرح', 'نوع تراکنش', 'برداشت', 'واریز', 'شماره سند'], ['1405/07/14', 'خرید', 'خرید', '1,000', '', 'D1']];
    const lb = H.statementLatestBalance([...melliRows, ['2', '1405/08/26', '11:59:00', 'شعبه (1)', 'واریز', '2,000', 'X2', '', 'واریز', '', '6,000', 'TELLER'], ['3', '1405/08/20', '09:00:00', 'شعبه (1)', 'واریز', '1', 'X3', '', 'x', '', '9,999', 'TELLER']]);
    check('statement balance: the «مانده» of the newest row (date + time) is read as the bank balance', lb && lb.balance === 5000 && lb.date === '2026-11-17' && lb.time === '12:00', JSON.stringify(lb));
    check('statement balance: a file without a «مانده» column gives none', H.statementLatestBalance(bluRows) === null);
    check('statement account: the Blu layout (نوع تراکنش + شماره سند) → بلو', pick({ fileName: 'export.xlsx', rows: bluRows }) === 'بلو');
    const dbNo = { accounts: [{ userId: 'u', name: 'حساب اصلی', statementNo: '0100000000001' }, { userId: 'u', name: 'دوم' }] };
    check('statement account: a remembered account number wins (any bank, any account name)', H.statementAccount(dbNo, 'u', { fileName: 'x.xlsx', rows: melliRows }).account?.name === 'حساب اصلی' && H.statementAccount(dbNo, 'u', { fileName: 'x.xlsx', rows: melliRows }).how === 'number');
  }
  { // Blu «انتقال به سپرده (بنام …)» = money to a person, not a transfer between own accounts
    const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk(env);
    const rows = [['تاریخ', 'شرح', 'نوع تراکنش', 'برداشت', 'واریز', 'شماره سند'], ['1405/07/14', 'انتقال به سپرده (بنام فاطمه صیفی خانی)', 'انتقال به سپرده', '500,000', '', 'D1'], ['1405/07/14', 'دریافت از سپرده (بنام شمسی ساکی)', 'دریافت از سپرده', '', '200,000', 'D2']];
    let parsed = null; try { parsed = H.parseBankStatementRows(rows, 'IRR'); } catch (e) { parsed = e.message; }
    const out = Array.isArray(parsed) && parsed.find(x => /فاطمه/.test(x.title)), inn = Array.isArray(parsed) && parsed.find(x => /شمسی/.test(x.title));
    check('bank import: «انتقال به سپرده» → expense in «انتقال», «دریافت از سپرده» → income not counted as income', out && out.kind === 'expense' && out.category === 'انتقال' && inn && inn.kind === 'income' && inn.notIncome === true, JSON.stringify(parsed).slice(0, 300));
    const db = { _meta: {}, transactions: [{ kind: 'transfer', account: 'بلو بانک', toAccount: 'سپرده‌های بانکی', amount: 5 }, { kind: 'transfer', account: 'سپرده‌های بانکی', toAccount: 'بلو بانک', amount: 7 }, { kind: 'transfer', account: 'بلو بانک', toAccount: 'کارت اصلی', amount: 9 }] };
    H.fixDepositTransfers(db);
    const [a, b, c] = db.transactions;
    check('old deposit «transfers» fixed once: out → expense, in → income on the real account, real transfers untouched', a.kind === 'expense' && !a.toAccount && a.account === 'بلو بانک' && b.kind === 'income' && b.account === 'بلو بانک' && b.notIncome && c.kind === 'transfer' && db._meta.depositXferFixed && H.fixDepositTransfers(db) === false, JSON.stringify(db));
  }
  { // bank statement Excel sent to the Telegram bot → transactions in finance; the same file again only reports duplicates
    const XLSX = require('xlsx'), ws = XLSX.utils.aoa_to_sheet([['تاریخ', 'شرح', 'نوع تراکنش', 'برداشت', 'واریز', 'شماره سند'], ['1405/07/14', 'خرید فروشگاه تست تلگرام', 'خرید', '1,250,000', '', 'TGX1'], ['1405/07/15', 'واریز حقوق تست تلگرام', 'واریز', '', '9,000,000', 'TGX2']]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S1');
    const xbuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777004' } });
    const sent = [], realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST';
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/s.xlsx' } }), { headers: { 'content-type': 'application/json' } });
      if (u.includes('/file/botTEST/documents/s.xlsx')) return new Response(xbuf);
      if (u.includes('api.telegram.org')) { if (init && typeof init.body === 'string') sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); }
      return new Response('{}', { status: 404 });
    };
    const send = (n, document, caption) => worker.fetch(new Request('https://worker-smoke.local/api/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ update_id: 900 + n, message: { message_id: n, date: 1, chat: { id: 777004, type: 'private' }, from: { id: 777004 }, document, ...(caption ? { caption } : {}) } }) }), env, { waitUntil() {} });
    try {
      await send(0, { file_id: 'F1', file_name: 'statement.xlsx', file_size: xbuf.length }); // several accounts, no bank named → asks
      await send(1, { file_id: 'F1', file_name: 'statement.xlsx', file_size: xbuf.length }, 'WB');
      await send(2, { file_id: 'F1', file_name: 'statement.xlsx', file_size: xbuf.length }, 'WB');
      await send(3, { file_id: 'F2', file_name: 'note.pdf', file_size: 100 });
    } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } }); }
    const tx = (await call('/api/transactions?from=2000-01-01&to=2100-12-31', { cookie })).d, list = (tx.items || []).filter(x => /^TGX/.test(x.bankRef || ''));
    check('telegram Excel statement → 2 transactions (expense + income), titled by «شرح»', list.length === 2 && list.some(x => x.title === 'خرید فروشگاه تست تلگرام') && list.some(x => x.kind === 'expense' && x.amount === 1250000) && list.some(x => x.kind === 'income' && x.amount === 9000000), JSON.stringify(list).slice(0, 300));
    const texts = sent.map(m => m.text || '');
    check('telegram Excel without caption/bank (several accounts) imports nothing and asks for the account', /چیزی ثبت نشد/.test(texts[0]) && /کپشن/.test(texts[0]), texts[0]);
    check('telegram Excel goes to the account named in the caption', list.length === 2 && list.every(x => x.account === 'WB') && /حساب: WB/.test(texts[1]), JSON.stringify(list.map(x => x.account)));
    texts.shift();
    check('telegram Excel import replies with counts, the repeat finds only duplicates', /تراکنش تازه: ۲/.test(texts[0]) && /تراکنش تازه: ۰/.test(texts[1]), JSON.stringify(texts).slice(0, 400));
    check('telegram non-Excel document gets a «send Excel» hint', /فایل Excel/.test(texts[2] || ''), texts[2]);
  }
  { // broker «پرتفوی» Excel (one row per holding) → holdings synced, on the site (preview + apply) and from Telegram
    const XLSX = require('xlsx');
    const head = ['نام نماد', 'تاریخ آخرین تراکنش و رویداد', 'تعداد دارایی', 'تعداد سهام جایزه', 'تعداد حق تقدم', 'ارزش فعلی', 'آخرین قیمت', 'درصد آخرین قیمت', ' قیمت پایانی', 'قیمت میانگین خرید در آخرین دوره با لحاظ کارمزد', 'توضیح نماد'];
    const mk = rowsIn => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...rowsIn]), 'Sheet1'); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }); };
    const buf1 = mk([['پرتفتست', 14050904, 2847, 0, 0, 0, 701393, -0.88, 698342, 537448.479, 'صندوق تست'], ['پرتفدو', 14050902, 28000, 0, 0, 0, 11370, -2.37, 11434, 12923.322, 'نقره تست']]);
    await call('/api/investments/tx', { method: 'POST', cookie, body: { assetType: 'stock', symbol: 'پرتفدو', type: 'buy', quantity: 100, price: 9000, currency: 'IRR', date: '2026-01-01' } });
    await call('/api/investments/tx', { method: 'POST', cookie, body: { assetType: 'stock', symbol: 'پرتفسه', type: 'buy', quantity: 5, price: 1000, currency: 'IRR', date: '2026-01-01' } });
    const pv = await call('/api/investments/import-portfolio', { method: 'POST', cookie, body: { fileBase64: buf1.toString('base64'), dryRun: true } });
    const act = Object.fromEntries((pv.d.items || []).map(x => [x.symbol, x.action]));
    check('portfolio file preview: new / update / missing, nothing saved', pv.status === 200 && act['پرتفتست'] === 'new' && act['پرتفدو'] === 'update' && pv.d.missing.some(x => x.symbol === 'پرتفسه'), JSON.stringify(pv.d).slice(0, 300));
    const ap = await call('/api/investments/import-portfolio', { method: 'POST', cookie, body: { fileBase64: buf1.toString('base64'), closeMissing: true } });
    const pf = (await call('/api/portfolio', { cookie })).d, H1 = (pf.items || []).find(x => x.symbol === 'پرتفتست'), H2 = (pf.items || []).find(x => x.symbol === 'پرتفدو'), H3 = (pf.items || []).find(x => x.symbol === 'پرتفسه');
    check('portfolio file applied: counts, average and day price from the file', ap.status === 200 && H1 && H1.quantity === 2847 && Math.round(H1.avgCost) === 537448 && H1.currentPrice === 701393 && H2 && H2.quantity === 28000 && H2.currentPrice === 11370, JSON.stringify([H1, H2]).slice(0, 300));
    check('portfolio file: a holding missing from the file is closed when asked', !H3 || H3.quantity === 0, JSON.stringify(H3));
    const again = await call('/api/investments/import-portfolio', { method: 'POST', cookie, body: { fileBase64: buf1.toString('base64'), dryRun: true } });
    check('portfolio file a second time → all unchanged', again.d.updated === 0 && again.d.unchanged === 2, JSON.stringify(again.d.items));
    // Telegram: the same kind of file sent to the bot updates the portfolio and replies with a summary
    const buf2 = mk([['پرتفتست', 14050905, 3000, 0, 0, 0, 702000, 0, 0, 540000, '']]);
    await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777005' } });
    const sent = [], realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST';
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/p.xlsx' } }), { headers: { 'content-type': 'application/json' } });
      if (u.includes('/file/botTEST/documents/p.xlsx')) return new Response(buf2);
      if (u.includes('api.telegram.org')) { if (init && typeof init.body === 'string') sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); }
      return new Response('{}', { status: 404 });
    };
    try { await worker.fetch(new Request('https://worker-smoke.local/api/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ update_id: 990, message: { message_id: 1, date: 1, chat: { id: 777005, type: 'private' }, from: { id: 777005 }, document: { file_id: 'P1', file_name: 'Portfolio-export.xlsx', file_size: buf2.length } } }) }), env, { waitUntil() {} }); }
    finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } }); }
    const H4 = ((await call('/api/portfolio', { cookie })).d.items || []).find(x => x.symbol === 'پرتفتست'), txt = (sent[0] || {}).text || '';
    check('telegram portfolio Excel updates holdings and replies with a summary', H4 && H4.quantity === 3000 && Math.round(H4.avgCost) === 540000 && /پرتفوی بورس به‌روز شد/.test(txt) && /پرتفدو/.test(txt) && /در فایل نبود/.test(txt), txt.slice(0, 300));
  }
  { // TSE prices only during market hours (Sat–Wed 08:55–13:00 Tehran)
    {
      const { makeHelpers: mkL } = await require('./load-worker').loadWorkerModule(); const HL = mkL(env), ago = h => new Date(Date.now() - h * 3600e3).toISOString();
      const settled = HL.settleStaleLive([{ status: 'live', date: ago(4), score: '2 - 1' }, { status: 'live', date: ago(1) }, { status: 'upcoming', date: ago(5) }, { status: 'live', date: null }]);
      check('a match still flagged live 4 h after kick-off is shown as finished', settled[0].status === 'finished' && settled[0].score === '2 - 1');
      check('a match 1 h in stays live; other statuses and undated rows are untouched', settled[1].status === 'live' && settled[2].status === 'upcoming' && settled[3].status === 'live');
    }
    const { makeHelpers: mk } = await require('./load-worker').loadWorkerModule(); const H = mk(env), at = s => new Date(s);
    check('TSE hours: Sunday 10:00 Tehran open, 14:00 closed, Thursday closed', H.tseMarketOpen(at('2026-10-11T06:30:00Z')) && !H.tseMarketOpen(at('2026-10-11T10:30:00Z')) && !H.tseMarketOpen(at('2026-10-08T06:30:00Z')));
  }
  { // /api/bundle: several GETs in one round trip, same answers as asking one by one; bad paths refused per entry
    const one = (await call('/api/accounts', { cookie })).d, b = await call('/api/bundle?p=' + encodeURIComponent('/api/accounts') + '&p=' + encodeURIComponent('/api/finance?from=2026-01-01&to=2026-12-31') + '&p=' + encodeURIComponent('/api/auth/logout') + '&p=' + encodeURIComponent('https://evil.example/x'), { cookie });
    check('bundle -> 200 with one entry per path', b.status === 200 && b.d.items.length === 4, JSON.stringify(b.d).slice(0, 200));
    check('bundle entry equals the single request', JSON.stringify(b.d.items[0].body) === JSON.stringify(one) && b.d.items[1].status === 200);
    check('bundle refuses auth routes and outside URLs', b.d.items[2].status === 400 && b.d.items[3].status === 400);
    check('bundle needs a session', (await call('/api/bundle?p=' + encodeURIComponent('/api/accounts'))).status === 401);
  }
  console.log('\n[W4] telegram link + spotify/youtube guards');
  check('link telegram id -> 200', (await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '123456789' } })).status === 200);
  check('telegramUserId round-trips on /api/me', (await call('/api/me', { cookie })).d.user.telegramUserId === '123456789');
  const integ = await call('/api/integrations', { cookie });
  check('integrations shows telegram connected', integ.d.telegram.connected === true && integ.d.telegram.userId === '123456789');
  check('project report PDF -> 503 without bot token (no network)', (await call('/api/projects/report-pdf', { method: 'POST', cookie, body: { filename: 'r.pdf', data: 'data:application/pdf;base64,JVBERi0=' } })).status === 503);
  {
    const em2 = 'tg-steal-' + Date.now() + '@example.com';
    const su2 = await call('/api/auth/signup', { method: 'POST', body: { name: 'Thief', email: em2, password: 'secret123' } });
    const ck2 = (typeof su2.headers.getSetCookie === 'function' ? su2.headers.getSetCookie() : [su2.headers.get('set-cookie')])[0].split(';')[0];
    const steal = await call('/api/me', { method: 'PATCH', cookie: ck2, body: { telegramUserId: '123456789' } });
    check('telegram id of another account cannot be taken over -> 409', steal.status === 409);
    check('victim stays linked after takeover attempt', (await call('/api/me', { cookie })).d.user.telegramUserId === '123456789');
  }
  check('unlink telegram -> 200', (await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } })).status === 200);
  check('spotify connect -> 503 (no creds, pre-network)', (await call('/api/integrations/spotify/connect', { cookie })).status === 503);
  check('youtube connect -> 503 (no creds, pre-network)', (await call('/api/integrations/youtube/connect', { cookie })).status === 503);
  check('spotify recent -> 400 when unconnected', (await call('/api/integrations/spotify/recent', { cookie })).status === 400);

  console.log('\n[W5] movies + TMDB validation order');
  const mov = (await call('/api/movies', { method: 'POST', cookie, body: { title: 'W', type: 'movie', status: 'completed', rating: 5, durationMinutes: 100, date: today() } })).d;
  check('movie create -> 201', !!mov.id);
  check('movie stats -> 200', (await call('/api/movies/stats', { cookie })).d.totalMinutes === 100);
  check('TMDB search without q -> 400 (not 503)', (await call('/api/movies/tmdb/search', { cookie })).status === 400);
  check('TMDB import without ids -> 400 (not 503)', (await call('/api/movies/from-tmdb', { method: 'POST', cookie, body: {} })).status === 400);

  console.log('\n[W6] ai + dashboard + finance surfaces');
  await call('/api/me', { method: 'PATCH', cookie, body: { tgAiOn: false } });
  const meAi = (await call('/api/me', { cookie })).d.user;
  check('Telegram AI note: setting saved, and the app knows no AI key is configured', meAi.tgAiOn === false && meAi.aiConfigured === false);
  await call('/api/me', { method: 'PATCH', cookie, body: { tgAiOn: true } });
  {
    // the «✨» AI note on Telegram reports, against a fake OpenAI-compatible provider
    const { makeHelpers } = await require('./load-worker').loadWorkerModule();
    const H = makeHelpers({ ...env, AI_PROVIDER_API_KEY: 'k', AI_PROVIDER_BASE_URL: 'https://ai.test/v1', AI_MODEL: 'm' });
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (url, o) => String(url).startsWith('https://ai.test/') ? new Response(JSON.stringify({ choices: [{ message: { content: 'امروز روی پروژه تمرکز کن.' } }] }), { headers: { 'content-type': 'application/json' } }) : realFetch(url, o);
      const withNote = await H.withAiNote({}, '📋 برنامه امروز', 'morning');
      check('Telegram AI note is appended under the report', withNote.startsWith('📋 برنامه امروز') && withNote.includes('✨ امروز روی پروژه تمرکز کن.'), withNote);
      check('Telegram AI note respects the setting', (await H.withAiNote({ tgAiOn: false }, 'x', 'evening')) === 'x');
      globalThis.fetch = async (url, o) => { if (String(url).startsWith('https://ai.test/')) throw new Error('down'); return realFetch(url, o); };
      check('Telegram report still goes out when the AI provider fails', (await H.withAiNote({}, 'گزارش', 'evening')) === 'گزارش');
    } finally { globalThis.fetch = realFetch; }
  }
  // «دفتر و مرور»: Jalali-month life review, wins, decision journal
  const lrJ = (await call('/api/life-review?period=jmonthly&key=1405-07', { cookie })).d;
  check('life-review jmonthly 1405-07 covers Mehr (2026-09-23 … 2026-10-22)', lrJ && lrJ.stats && lrJ.stats.from === '2026-09-23' && lrJ.stats.to === '2026-10-22', JSON.stringify(lrJ && lrJ.stats));
  const lrJ12 = (await call('/api/life-review?period=jmonthly&key=1404-12', { cookie })).d;
  check('life-review jmonthly Esfand ends the day before Nowruz', lrJ12.stats.from === '2026-02-20' && lrJ12.stats.to === '2026-03-20', JSON.stringify(lrJ12.stats));
  await call('/api/life-review', { method: 'PUT', cookie, body: { period: 'jmonthly', periodKey: '1405-07', reflection: 'ماه خوبی بود' } });
  check('life-review reflection saved per Jalali month', (await call('/api/life-review?period=jmonthly&key=1405-07', { cookie })).d.reflection === 'ماه خوبی بود');
  const win = (await call('/api/wins', { method: 'POST', cookie, body: { text: 'قرارداد بسته شد', date: today() } })).d;
  check('wins: add + list', !!win.id && (await call('/api/wins', { cookie })).d.items.some(w => w.id === win.id));
  check('wins: delete', (await call(`/api/wins/${win.id}`, { method: 'DELETE', cookie })).status === 200 && !(await call('/api/wins', { cookie })).d.items.some(w => w.id === win.id));
  const dec = (await call('/api/decisions', { method: 'POST', cookie, body: { title: 'خرید ماشین', decision: 'صبر تا بهار', reviewDate: today() } })).d;
  const decP = (await call(`/api/decisions/${dec.id}`, { method: 'PATCH', cookie, body: { outcome: 'درست بود' } })).d;
  check('decisions: add + record the outcome', decP.outcome === 'درست بود' && decP.decision === 'صبر تا بهار');
  await call(`/api/decisions/${dec.id}`, { method: 'DELETE', cookie });
  const wPrev = (await call('/api/ai/process', { method: 'POST', cookie, body: { text: 'فردا ساعت ۵ تماس با بانک', preview: true } })).d;
  check('ai/process preview returns actions without saving', wPrev.preview === true && wPrev.actions.length > 0 && !wPrev.done);
  const pv = async text => (await call('/api/ai/process', { method: 'POST', cookie, body: { text, preview: true } })).d.actions || [];
  const remA = (await pv('یادم بنداز پنجشنبه قبض برق')).find(x => x.type === 'reminder');
  check('reminder title drops the «یادم بنداز» command words', remA && remA.title === 'قبض برق', remA && remA.title);
  const serA = (await pv('دیدم بریکینگ بد فصل ۲ قسمت ۳')).find(x => x.type === 'series');
  check('series title drops a leading «دیدم»', serA && serA.title === 'بریکینگ بد' && serA.season === 2 && serA.episode === 3, serA && serA.title);
  check('ai/process bank msg -> 200 with actions', ((await call('/api/ai/process', { method: 'POST', cookie, body: { text: '۵۰ هزار ناهار' } })).d.done || []).length > 0);
  check('suggest-category -> 200', (await call('/api/ai/suggest-category', { method: 'POST', cookie, body: { title: 'ناهار رستوران' } })).d.category === 'خوراک');
  check('correlations -> 200', (await call('/api/ai/correlations?days=30', { cookie })).status === 200);
  check('tomorrow-priorities -> 200', (await call('/api/ai/tomorrow-priorities', { cookie })).status === 200);
  check('ai/chat -> 503 with no key', (await call('/api/ai/chat', { method: 'POST', cookie, body: { message: 'hi' } })).status === 503);
  const wRep = await call('/api/ai/report?period=weekly', { cookie });
  check('ai/report with no key -> 200 stats, report null', wRep.status === 200 && wRep.d.aiOff === true && wRep.d.data.period === 'weekly');
  const dash = await call(`/api/dashboard?date=${today()}`, { cookie });
  check('dashboard -> 200 with shape', dash.status === 200 && Array.isArray(dash.d.tasks) && Array.isArray(dash.d.transactions));
  check('finance -> 200', (await call(`/api/finance?month=${today().slice(0, 7)}`, { cookie })).status === 200);
  check('insights -> 200', (await call('/api/insights', { cookie })).status === 200);
  check('search -> 200', (await call('/api/search?q=w', { cookie })).status === 200);
  const csv = await call('/api/transactions/export?from=2000-01-01&to=2030-01-01', { cookie });
  check('CSV export -> 200 csv', csv.status === 200 && (csv.headers.get('content-type') || '').includes('csv'));

  console.log('\n[W7] portfolio + football + long tail (GET sweep: any 500 fails)');
  check('invest buy -> 201', (await call('/api/investments/tx', { method: 'POST', cookie, body: { symbol: 'BTC', assetType: 'crypto', type: 'buy', quantity: 1, price: 100, date: today() } })).status === 201);
  check('portfolio -> 200', (await call('/api/portfolio', { cookie })).status === 200);
  check('portfolio history -> 200', (await call('/api/portfolio/history?days=30', { cookie })).status === 200);
  const alert = (await call('/api/investments/alerts', { method: 'POST', cookie, body: { symbol: 'BTC', condition: 'price_above', value: 150 } })).d;
  check('alert create + delete', !!alert.id && (await call(`/api/investments/alerts/${alert.id}`, { method: 'DELETE', cookie })).status === 200);
  check('stock refresh -> 503 (no key, pre-network)', (await call('/api/investments/price/refresh', { method: 'POST', cookie, body: { symbol: 'AAPL', assetType: 'stock' } })).status === 503);
  const match = (await call('/api/football/matches', { method: 'POST', cookie, body: { home: 'A', away: 'B', date: today() } })).d;
  check('football match + accuracy', !!match.id && (await call('/api/football/accuracy', { cookie })).status === 200);
  const freeFootballLeagues = (await call('/api/football/remote/free/leagues', { cookie })).d.items;
  check('football catalog has Europa + AFC Elite on the deployed artifact',
    freeFootballLeagues.some(l => l.id === 'uefa.europa') &&
    freeFootballLeagues.some(l => l.id === 'afc.champions' && l.name === 'لیگ نخبگان آسیا'));
  check('football fixtures -> 503 (no key, pre-network)', (await call('/api/football/remote/fixtures', { cookie })).status === 503);
  const sweeps = [
    '/api/habits', '/api/habits/history?from=2020-01-01&to=2030-01-01', '/api/weekly-review?from=' + today() + '&to=' + today(),
    '/api/news', '/api/news/sources', '/api/news/weekly-summary', '/api/contacts', '/api/learning', '/api/bookmarks',
    '/api/shopping', '/api/trips', '/api/documents', '/api/goals?period=monthly', '/api/wins', '/api/decisions',
    '/api/life-review?period=monthly&key=' + today().slice(0, 7), '/api/one-year-ago', '/api/media-log',
    '/api/timer', '/api/exercise?from=' + today() + '&to=' + today(), '/api/days?from=' + today() + '&to=' + today(),
    '/api/reminders', '/api/investments/tx', '/api/investments/alerts',
  ];
  for (const p of sweeps) {
    const r = await call(p, { cookie });
    check(`GET ${p.split('?')[0]} -> 200`, r.status === 200);
  }
  const habit = (await call('/api/habits', { method: 'POST', cookie, body: { name: 'wh' } })).d;
  check('habit toggle -> 200', !!habit.id && (await call(`/api/habits/${habit.id}/toggle`, { method: 'POST', cookie, body: { date: today() } })).status === 200);
  {
    // explicit done is idempotent: a repeated / stale click can no longer untick a day
    const hd = '2026-01-10', set = done => call(`/api/habits/${habit.id}/toggle`, { method: 'POST', cookie, body: { date: hd, done } });
    const a1 = (await set(true)).d, a2 = (await set(true)).d, a3 = (await set(false)).d;
    check('habit toggle with done:true twice stays done, done:false clears', a1.done === true && a2.done === true && a3.done === false, JSON.stringify([a1, a2, a3]));
    {
      // hidden reminder copies (tasks with isReminder, made by quick capture) never show as overdue
      const probe = (await call('/api/tasks', { method: 'POST', cookie, body: { title: 'probe' } })).d;
      const key = [...env.DB._store.keys()].find(k => k.includes(':tasks:') && env.DB._store.get(k).includes(probe.id));
      const rows = JSON.parse(env.DB._store.get(key)); rows.push({ id: 'shadow-rem', userId: probe.userId || rows.find(r => r.id === probe.id).userId, title: '🔔 تولد', date: '2020-01-01', deadline: '2020-01-01', done: false, isReminder: true }); env.DB._store.set(key, JSON.stringify(rows));
      const wr = (await call('/api/weekly-review?from=' + today() + '&to=' + today(), { cookie })).d;
      check('weekly review overdue skips hidden reminder copies', !JSON.stringify(wr).includes('shadow-rem'), JSON.stringify(wr).slice(0, 200));
    }
    const timed = (await call('/api/habits', { method: 'POST', cookie, body: { name: 'آب ۳۰ روزه', days: 30, startDate: '2026-10-01' } })).d;
    const cleared = (await call(`/api/habits/${timed.id}`, { method: 'PATCH', cookie, body: { days: 0 } })).d;
    check('habit with a length keeps days + startDate; days:0 makes it open-ended', timed.days === 30 && timed.startDate === '2026-10-01' && cleared.days === undefined, JSON.stringify([timed, cleared]));
  }
  const shop = (await call('/api/shopping', { method: 'POST', cookie, body: { title: 'ws' } })).d;
  check('shopping buy -> 200', !!shop.id && (await call(`/api/shopping/${shop.id}/buy`, { method: 'POST', cookie, body: { price: 10 } })).status === 200);
  const trip = (await call('/api/trips', { method: 'POST', cookie, body: { destination: 'WT' } })).d;
  check('trip + checklist', !!trip.id && (await call(`/api/trips/${trip.id}/checklist`, { method: 'POST', cookie, body: { text: 'w' } })).status === 201);
  const doc = (await call('/api/documents', { method: 'POST', cookie, body: { title: 'wd', type: 'warranty' } })).d;
  check('document create -> 201', !!doc.id);
  check('document attach -> 503 (no bot token, pre-network)', (await call(`/api/documents/${doc.id}/attach`, { method: 'POST', cookie, body: { image: 'data:image/png;base64,iVBORw0KGgo=' } })).status === 503);
  check('backup-to-telegram -> 503 (no bot token, pre-network)', (await call('/api/backup/telegram', { method: 'POST', cookie, body: {} })).status === 503);

  // [W8] «درآمد لحاظ نشود» روی خودِ آرتیفکت دیپلوی‌شده. این helper تازه است، یعنی دقیقاً
  // همان کلاس باگی که یک‌بار پروداکشن را ۵۰۰ کرد (هلپر تعریف‌شده ولی export‌نشده) این‌جا
  // هم پوشش داده می‌شود: اگر isIncomeTx در یکی از دو فهرست جا بیفتد، /api/finance و
  // PATCH این‌جا قرمز می‌شوند، نه روی سرور واقعی.
  console.log('\n[W8] notIncome on the deployed artifact (helper must be exported)');
  await call('/api/accounts', { method: 'POST', cookie, body: { name: 'W8', openingBalance: 0 } });
  const w8income = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'حقوق W8', amount: 9_000_000, kind: 'income', category: 'درآمد', account: 'W8', date: today() } })).d;
  const w8pass = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'انتقال W8', amount: 2_500_000, kind: 'income', category: 'درآمد', account: 'W8', date: today() } })).d;
  const fin1 = (await call(`/api/finance?month=${today().slice(0, 7)}`, { cookie })).d;
  check('finance counts both receives before opting out', fin1.income >= 11_500_000 && fin1.incomeOffCount === 0);
  const off = await call(`/api/transactions/${w8pass.id}`, { method: 'PATCH', cookie, body: { notIncome: true } });
  check('PATCH notIncome:true -> 200 on the worker (isIncomeTx route path works)', off.status === 200 && off.d && off.d.notIncome === true);
  const fin2 = (await call(`/api/finance?month=${today().slice(0, 7)}`, { cookie })).d;
  check('finance income drops by exactly the opted-out amount', fin1.income - fin2.income === 2_500_000);
  check('opted-out amount is reported, not silently dropped', fin2.incomeOffCount === 1 && fin2.incomeOffSum === 2_500_000);
  const accs = (await call('/api/accounts', { cookie })).d;
  const w8acc = (accs.accounts || []).find(a => a.name === 'W8');
  check('account balance still holds the real money (9M + 2.5M)', w8acc && Math.round(w8acc.balance) === 11_500_000);
  const rows = (await call(`/api/transactions?from=${today()}&to=${today()}`, { cookie })).d;
  check('the flag round-trips through GET /api/transactions', (rows.items || []).find(x => x.id === w8pass.id)?.notIncome === true);
  const w8salary = (rows.items || []).find(x => x.id === w8income.id);
  check('a normal receive keeps no flag', w8salary && w8salary.notIncome === undefined);

  // [W9] ریال/تومان روی خودِ آرتیفکت دیپلوی‌شده. stripBalanceNotes/stripRefNumbers تازه‌اند:
  // اگر از فهرست exportها جا بیفتند، مسیر پیامک بانکی روی Cloudflare می‌شکند در حالی که
  // `node server.js` سالم است — همان کلاس باگی که این فایل برایش نوشته شده.
  console.log('\n[W9] rial-native amounts (تومان ×10, ریال as typed) + balance guard on the deployed artifact');
  const w9ids = async () => new Set((((await call(`/api/transactions?from=${today()}&to=${today()}`, { cookie })).d.items) || []).map(x => x.id));
  const w9parse = async (text) => {
    const before = await w9ids();
    const res = await call('/api/ai/process', { method: 'POST', cookie, body: { text } });
    const items = ((await call(`/api/transactions?from=${today()}&to=${today()}`, { cookie })).d.items) || [];
    return { status: res.status, actions: (res.d && res.d.actions) || [], created: items.filter(x => !before.has(x.id)) };
  };
  const w9sms = await w9parse('۲۴بلو انتقال پل حمیدرضا عزیز 15,000,000 ریال از حساب شما پرید. موجودی: 3,879,270,699 ریال 15:40 1405.06.23');
  check('worker: reported SMS keeps 15,000,000 ریال as 15,000,000 rial (no divide)', w9sms.status === 200 && w9sms.actions.length === 1 && w9sms.actions[0].amount === 15_000_000, JSON.stringify(w9sms.actions));
  const w9smsRows = ((await call('/api/transactions?month=2026-09', { cookie })).d.items || []).filter(x => x.source === 'sms' && x.date === '2026-09-14'); // the SMS's own date (1405.06.23), not today
  check('worker: stored row carries the rial amount, never the balance', w9sms.created.length === 0 && w9smsRows.length === 1 && w9smsRows[0].amount === 15_000_000, JSON.stringify(w9smsRows));
  const w9bal = await w9parse('موجودی: 3,879,270,699 ریال');
  check('worker: balance-only text creates nothing (stripBalanceNotes must be exported)', w9bal.status === 200 && w9bal.actions.length === 0 && w9bal.created.length === 0);
  const w9ref = await w9parse('شناسه پرداخت ۱۲۳۴۵۶۷۸۹۰');
  check('worker: reference-number-only text creates nothing (stripRefNumbers must be exported)', w9ref.status === 200 && w9ref.actions.length === 0 && w9ref.created.length === 0);
  const w9composite = await w9parse('مبلغ: ۱۵٬۰۰۰٬۰۰۰ تومان\nبابت: نظافت منزل\nتاریخ: Sep 14, 2026 at 23:29\n\nبلو\nانتقال پل\nحمیدرضا عزیز، 15,000,000 ریال از حساب شما پرید.\nموجودی: 3,879,270,699 ریال');
  check('worker: user\'s real combined message -> 15,000,000 rial (the bank line wins), title=نظافت منزل', w9composite.actions.length === 1 && w9composite.actions[0].amount === 15_000_000 && w9composite.actions[0].title === 'نظافت منزل', JSON.stringify(w9composite.actions));
  const w9before = await w9parse('ریال ۱۵,۰۰۰,۰۰۰ انتقال به حمیدرضا');
  check('worker: «ریال» written before the number is also kept as rial', w9before.actions.length === 1 && w9before.actions[0].amount === 15_000_000);
  const w9toman = await w9parse('خرید ۱۵,۰۰۰,۰۰۰ تومان');
  check('worker: تومان amounts are converted to rial (×10)', w9toman.actions.length === 1 && w9toman.actions[0].amount === 150_000_000);

  // [W10] یادآوری سرِ ماه + مطابقت صورتحساب روی خودِ آرتیفکت دیپلوی‌شده.
  // matchBankStatementItems / ensureStatementReminder / jalaliMonthLabel توابع تازه‌اند:
  // اگر از فهرست exportها یا از makeHelpers جا بیفتند، این مسیرها روی Cloudflare ۵۰۰
  // می‌شوند در حالی که `node server.js` سالم است (همان باگی که این فایل شکار می‌کند).
  console.log('\n[W10] monthly reminder + statement reconciliation on the deployed artifact');
  {
    const w10email = `wsmoke_rem_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'W10', email: w10email, password: 'secret123' } });
    const w10login = await call('/api/auth/login', { method: 'POST', body: { email: w10email, password: 'secret123' } });
    const c10 = String((typeof w10login.headers.getSetCookie === 'function' ? w10login.headers.getSetCookie()[0] : w10login.headers.get('set-cookie')) || '').split(';')[0];
    const w10check = async (date) => (await call('/api/reminders/statement-check', { method: 'POST', cookie: c10, body: date ? { date } : {} })).d;
    const w10csv = ['تاریخ,شرح,واریز,برداشت,شماره سند',
      '1405/06/23,نظافت منزل,0,"1,500,000",9001',
      '1405/06/21,خرید نان,0,"500,000",9002',
      '1405/06/25,واریز حقوق,"12,000,000",0,9003'].join('\n');
    const w10preview = async (csv) => (await call('/api/transactions/import-bank/preview', { method: 'POST', cookie: c10, body: { fileType: 'csv', filename: 'bank.csv', fileBase64: Buffer.from('\ufeff' + csv, 'utf8').toString('base64') } })).d;

    // Bank Melli export: one «مبلغ» column, direction in «نوع», counterparty inside «توضیحات», names doubled
    const melli = (await w10preview(['نام و نام خانوادگی:,مزلقانی حمیدرضا', 'از تاریخ:,1404/08/07,تا تاریخ:,1405/08/06', '',
      'ردیف,تاریخ,زمان,شعبه,نوع,مبلغ,شماره پیگیری,اطلاعات تکمیلی,شرح,توضیحات,مانده',
      '1,1405/08/05,18:19:46,تمرکز اسناد,برداشت,"120,000",BCG1,x,كارمزد پايا,,"72,702,681,480"',
      '2,1405/08/05,18:19:45,تمرکز اسناد,برداشت,"2,000,000,000",BCG1,x,حواله پايا اينترنتي,"بانک طرف مقابل : بانک سامان،  نام کامل طرف مقابل : سحر ميثاقي سحر ميثاقي،  کد رهگیری : 1",',
      '3,1405/08/04,13:16:38,پايا,واریز,"1,000,000,000",ACH2,x,حواله پايا,"نام کامل طرف مقابل : فردين حصارفولادي، شماره شبا : IR1",',
      '4,1405/08/04,12:00:00,پايا,برداشت,"500,000,000",ACH3,x,حواله پايا اينترنتي,"نام کامل طرف مقابل : حميدرضا مزلقاني حميدرضا مزلقاني، شماره شبا : IR2",'].join('\n'))) || {};
    const mi = melli.items || [];
    const viaRows = (await call('/api/transactions/import-bank/preview', { method: 'POST', cookie: c10, body: { fileType: 'xlsx', filename: 'm.xls', rows: [['نام و نام خانوادگی:', 'مزلقانی حمیدرضا'], [], ['ردیف', 'تاریخ', 'نوع', 'مبلغ', 'شرح', 'توضیحات'], ['1', '1405/08/05', 'برداشت', '120,000', 'كارمزد پايا', '']] } })).d || {};
    {
      const blu = (await call('/api/transactions', { method: 'POST', cookie: c10, body: { title: 'دریافت پایا', amount: 777_000_000, kind: 'income', account: 'بلو بانک', date: '2026-02-05' } })).d;
      const rowsT = [['ردیف', 'تاریخ', 'نوع', 'مبلغ', 'شرح'], ['1', '1404/11/16', 'برداشت', '777,000,000', 'حواله پايا اينترنتي']];
      const forMelli = (await call('/api/transactions/import-bank/preview', { method: 'POST', cookie: c10, body: { fileType: 'xlsx', rows: rowsT, account: 'ملی' } })).d || {};
      check('worker: a same-day same-amount row in ANOTHER account is not a duplicate (other leg of a transfer)', !!blu && forMelli.items?.length === 1 && !forMelli.items[0].duplicate, JSON.stringify(forMelli.items));
      const rowsSame = [['ردیف', 'تاریخ', 'نوع', 'مبلغ', 'شرح'], ['1', '1404/11/16', 'واریز', '777,000,000', 'دریافت پایا']];
      const forBlu = (await call('/api/transactions/import-bank/preview', { method: 'POST', cookie: c10, body: { fileType: 'xlsx', rows: rowsSame, account: 'بلو بانک' } })).d || {};
      check('worker: the same row in the SAME account is still caught as a duplicate', forBlu.items?.[0]?.duplicate === true, JSON.stringify(forBlu.items));
      const forBluOpp = (await call('/api/transactions/import-bank/preview', { method: 'POST', cookie: c10, body: { fileType: 'xlsx', rows: rowsT, account: 'بلو بانک' } })).d || {};
      check('worker: an opposite-direction row (same day, same amount) in the same account is a different transaction, not a duplicate', forBluOpp.items?.[0]?.duplicate === false, JSON.stringify(forBluOpp.items));
      await call('/api/transactions/' + blu.id, { method: 'DELETE', cookie: c10 });
    }
    {
      const set = (await call('/api/me', { method: 'PATCH', cookie: c10, body: { financeCats: { added: ['اینترنت', 'اینترنت', ' <b>'], hidden: ['پوشاک', 'متفرقه'] } } })).d;
      const got = (await call('/api/me', { cookie: c10 })).d.user.financeCats;
      check('worker: own finance categories are saved (deduped, cleaned; «متفرقه» cannot be hidden)', JSON.stringify(got.added) === JSON.stringify(['اینترنت', 'b']) && JSON.stringify(got.hidden) === JSON.stringify(['پوشاک']), JSON.stringify([set, got]));
    }
    check('worker: bank preview accepts the sheet rows read in the browser (no file upload)', (viaRows.items || []).length === 1 && viaRows.items[0].amount === 120_000 && viaRows.items[0].kind === 'expense', JSON.stringify(viaRows).slice(0, 300));
    check('worker: Bank Melli statement (single «مبلغ» column + «نوع») is read', mi.length === 4 && mi[0].kind === 'expense' && mi[0].amount === 120_000 && mi[1].amount === 2_000_000_000 && mi[2].kind === 'income' && mi[2].amount === 1_000_000_000, JSON.stringify(melli).slice(0, 400));
    check('worker: Melli rows are titled by «شرح» + counterparty (doubled name once, Persian ی/ک)', mi[1] && mi[1].title === 'حواله پایا اینترنتی (سحر میثاقی)' && mi[2].title === 'حواله پایا (فردین حصارفولادی)' && mi[0].title === 'کارمزد پایا', mi.map(x => x.title).join(' | '));
    check('worker: a Melli transfer to the account holder\'s own name is «انتقال», not spending', mi[3] && mi[3].category === 'انتقال' && mi[1].category !== 'انتقال', JSON.stringify(mi[3]));

    const w10first = await w10check('2026-09-23');
    check('worker: 1st of the month -> bank-statement reminder for the previous month', w10first.created === 1 && w10first.month === 'شهریور' && !!w10first.reminder && w10first.reminder.auto === 'bank-import:1405-06', JSON.stringify(w10first));
    const w10again = await w10check('2026-09-23');
    check('worker: the reminder is not duplicated on a second check', w10again.created === 0 && !!w10again.reminder && w10again.reminder.id === w10first.reminder.id, JSON.stringify(w10again));
    const w10mid = await w10check('2026-09-10');
    check('worker: mid-month check does nothing', w10mid.created === 0 && w10mid.checked === false, JSON.stringify(w10mid));

    const w10manual = (await call('/api/transactions', { method: 'POST', cookie: c10, body: { title: 'نظافت منزل', amount: 1_500_000, kind: 'expense', account: 'بدون حساب', date: '2026-09-14' } })).d;
    check('worker: manual row recorded for the reconciliation test (rial, same scale as the file)', !!w10manual && w10manual.amount === 1_500_000);
    const w10p1 = await w10preview(w10csv);
    check('worker: preview skips the already-entered row (1 already / 2 new)', w10p1.newCount === 2 && w10p1.alreadyCount === 1, JSON.stringify({ n: w10p1.newCount, a: w10p1.alreadyCount, d: w10p1.duplicateCount }));
    check('worker: فایل ریالی بدون تبدیل می‌ماند (1,500,000 ریال = 1,500,000 rial)', (w10p1.items || [])[0]?.amount === 1_500_000, JSON.stringify((w10p1.items || []).map(x => [x.title, x.amount])));
    const w10c1 = (await call('/api/transactions/import-bank/commit', { method: 'POST', cookie: c10, body: { items: w10p1.items, account: 'بدون حساب' } })).d;
    check('worker: commit imports only the missing rows', w10c1.imported === 2 && w10c1.skippedExisting === 1, JSON.stringify(w10c1));
    const w10rows = ((await call(`/api/transactions?from=2026-01-01&to=2026-12-31`, { cookie: c10 })).d.items || []);
    check('worker: the manual row was not duplicated', w10rows.filter(x => x.title === 'نظافت منزل').length === 1, JSON.stringify(w10rows.map(x => [x.title, x.amount])));
    const w10p2 = await w10preview(w10csv);
    const w10c2 = (await call('/api/transactions/import-bank/commit', { method: 'POST', cookie: c10, body: { items: w10p2.items, account: 'بدون حساب' } })).d;
    check('worker: re-uploading the same statement adds nothing', w10p2.newCount === 0 && w10c2.imported === 0 && w10c2.skippedExisting === 3, JSON.stringify({ p: w10p2.newCount, c: w10c2 }));
    await call('/api/transactions', { method: 'POST', cookie: c10, body: { title: 'تاکسی', amount: 700_000, kind: 'expense', account: 'بدون حساب', date: '2026-09-13' } });
    const w10near = await w10preview('تاریخ,شرح,واریز,برداشت,شماره سند\n1405/06/21,تاکسی,0,"700,000",7777');
    check('worker: a row one day off an existing row is flagged near-duplicate, not dropped', w10near.nearDuplicateCount === 1 && (w10near.items || [])[0]?.nearDuplicate === true && w10near.newCount === 1, JSON.stringify(w10near));
  }

  // [W11] پوکر/بت روی خودِ آرتیفکت: متن پوکر/بت نباید تراکنش بسازد. (هم هلپر تازه‌ی
  // parseGambleText باید در هر دو نسخه یکی باشد، هم مسیر /api/ai/process روی ورکر.)
  console.log('\n[W11] poker/bet messages never become transactions (deployed artifact)');
  {
    const w11email = `wsmoke_gamble_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'W11', email: w11email, password: 'secret123' } });
    const w11login = await call('/api/auth/login', { method: 'POST', body: { email: w11email, password: 'secret123' } });
    const c11 = String((typeof w11login.headers.getSetCookie === 'function' ? w11login.headers.getSetCookie()[0] : w11login.headers.get('set-cookie')) || '').split(';')[0];
    const say11 = async (text) => (await call('/api/ai/process', { method: 'POST', cookie: c11, body: { text } })).d;
    const rows11 = async () => ((await call('/api/transactions?from=2026-01-01&to=2026-12-31', { cookie: c11 })).d.items) || [];
    const pk11 = async () => ((await call('/api/poker', { cookie: c11 })).d.items) || [];

    const w11s = await say11('پوکر خانه دوستان ۵۰ میلیون ورودی ۴۲ میلیون خروجی');
    check('worker: poker text creates no transaction', (await rows11()).length === 0, JSON.stringify(await rows11()));
    check('worker: poker text becomes a poker session (50M in / 42M out)', (w11s.actions || [])[0]?.type === 'poker' && w11s.actions[0].buyIn === 50_000_000 && w11s.actions[0].cashOut === 42_000_000, JSON.stringify(w11s.actions));
    check('worker: the session is stored in the poker panel data', (await pk11()).length === 1 && (await pk11())[0].cashOut === 42_000_000);
    const w11b = await say11('بت ۵۰ میلیون واریز کردم');
    check('worker: bet text creates no transaction', (await rows11()).length === 0 && (w11b.done || []).some(x => /Inbox/.test(x)), JSON.stringify(w11b.done));
    const w11c = await say11('خرید نان ۵۰۰ هزار');
    check('worker: normal expense text still works', (w11c.actions || []).length === 1 && (await rows11()).length === 1 && (await rows11())[0].amount === 500_000, JSON.stringify(w11c.actions));
  }

  // [W12] بخش «بت» روی آرتیفکت دیپلوی‌شده: هلپرهای تازه (betRollup/betAutoStart/betDaysOf)
  // باید در هر دو فهرست export باشند، وگرنه مسیر /api/bet روی کلودفلر ۵۰۰ می‌شود.
  console.log('\n[W12] bet ledger on the deployed artifact (USD, one row per day)');
  {
    const w12email = `wsmoke_bet_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'W12', email: w12email, password: 'secret123' } });
    const w12login = await call('/api/auth/login', { method: 'POST', body: { email: w12email, password: 'secret123' } });
    const c12 = String((typeof w12login.headers.getSetCookie === 'function' ? w12login.headers.getSetCookie()[0] : w12login.headers.get('set-cookie')) || '').split(';')[0];
    const put12 = async (body) => (await call('/api/bet', { method: 'POST', cookie: c12, body })).d;
    const w12base = await put12({ date: '2026-09-09', balance: 500 });
    check('worker: the very first entry is a baseline (no phantom win)', w12base.day.result === 0 && w12base.day.start === 500, JSON.stringify(w12base.day));
    await call(`/api/bet/${w12base.day.id}`, { method: 'DELETE', cookie: c12 });
    const w12a = await put12({ date: '2026-09-10', deposit: 100, balance: 120 });
    const w12b = await put12({ date: '2026-09-11', balance: 95 });
    const w12c = await put12({ date: '2026-09-12', deposit: 50, balance: 160 });
    check('worker: day results are computed correctly (+20, −25, +15)', w12a.day.result === 20 && w12b.day.result === -25 && w12b.day.start === 120 && w12c.day.result === 15, JSON.stringify([w12a.day.result, w12b.day.start, w12b.day.result, w12c.day.result]));
    const w12m = await call('/api/bet?month=2026-09', { cookie: c12 });
    check('worker: monthly stats (profit / wins / losses / win-rate)', w12m.d.stats.days === 3 && w12m.d.stats.profit === 10 && w12m.d.stats.wins === 2 && w12m.d.stats.losses === 1 && w12m.d.stats.winRate === 67, JSON.stringify(w12m.d.stats));
    const w12bad = await call('/api/bet', { method: 'POST', cookie: c12, body: { date: '2026-09-13' } });
    check('worker: balance is required (400)', w12bad.status === 400);
    const w12rows = ((await call('/api/transactions?from=2026-01-01&to=2026-12-31', { cookie: c12 })).d.items) || [];
    check('worker: the bet ledger never creates a transaction', w12rows.length === 0, JSON.stringify(w12rows.length));
    const w12del = await call(`/api/bet/${w12c.day.id}`, { method: 'DELETE', cookie: c12 });
    const w12m2 = await call('/api/bet?month=2026-09', { cookie: c12 });
    check('worker: deleting a day works and recomputes', w12del.d.ok === true && w12m2.d.stats.days === 2 && w12m2.d.stats.profit === -5, JSON.stringify(w12m2.d.stats));
    // the bet balance can also be typed as text (one row per day, never a transaction)
    const w12today = (typeof today === 'function') ? today() : new Date().toISOString().slice(0, 10);
    const w12s0 = (await call('/api/bet', { cookie: c12 })).d.suggestedStart;
    const w12t1 = await call('/api/ai/process', { method: 'POST', cookie: c12, body: { text: 'بت موجودی ۳۰۰ دلار' } });
    const w12r1 = await call('/api/bet', { cookie: c12 });
    const w12row = ((w12r1.d && w12r1.d.items) || []).find(x => x.date === w12today);
    check('worker: typing the bet balance logs today (betDay action, start auto-filled from yesterday)',
      !!((w12t1.d && w12t1.d.actions) || []).find(x => x.type === 'betDay') && !!w12row && w12row.balance === 300 && w12row.start === w12s0 && w12row.result === 300 - w12s0,
      JSON.stringify({ actions: w12t1.d && w12t1.d.actions, row: w12row }));
    await call('/api/ai/process', { method: 'POST', cookie: c12, body: { text: 'بت موجودی ۳۵۰ دلار' } });
    const w12r2 = await call('/api/bet', { cookie: c12 });
    const w12rowsT = ((w12r2.d && w12r2.d.items) || []).filter(x => x.date === w12today);
    const w12tx = ((await call('/api/transactions?from=2026-01-01&to=2026-12-31', { cookie: c12 })).d.items) || [];
    check('worker: the second text of the same day updates it (+$50, still one row, no transactions)',
      w12rowsT.length === 1 && w12rowsT[0].balance === 350 && w12rowsT[0].result === 350 - w12s0 && w12tx.length === 0,
      JSON.stringify({ rows: w12rowsT, tx: w12tx.length }));
  }

  // [W12b] «بت ریالی»: a second, separate bet ledger (currency IRR); the dollar ledger must not see it, and vice versa
  console.log('\n[W12b] rial bet ledger (separate from the dollar one)');
  {
    const em = `wsmoke_betr_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'BR', email: em, password: 'secret123' } });
    const lg = await call('/api/auth/login', { method: 'POST', body: { email: em, password: 'secret123' } });
    const cr = String((typeof lg.headers.getSetCookie === 'function' ? lg.headers.getSetCookie()[0] : lg.headers.get('set-cookie')) || '').split(';')[0];
    const put = async (body) => (await call('/api/bet', { method: 'POST', cookie: cr, body })).d;
    const usdOf = async () => (await call('/api/bet?month=2026-09', { cookie: cr })).d, irrOf = async () => (await call('/api/bet?month=2026-09&currency=IRR', { cookie: cr })).d;
    await put({ date: '2026-09-10', start: 100, balance: 120, usdRate: 1000000 });
    const r0 = await put({ date: '2026-09-10', currency: 'IRR', balance: 50000000 });
    check('rial ledger: its first day is a baseline and does not take the dollar balance as «داشتم»', r0.day.start === 50000000 && r0.day.result === 0 && r0.day.currency === 'IRR', JSON.stringify(r0.day));
    const r1 = await put({ date: '2026-09-11', currency: 'IRR', deposit: 10000000, balance: 75000000 });
    check('rial ledger: next day starts from its own balance; a deposit is not a win (75−50−10 = +15M)', r1.day.start === 50000000 && r1.day.result === 15000000 && r1.suggestedStart === 75000000, JSON.stringify(r1));
    const [ub, rb] = [await usdOf(), await irrOf()];
    check('the two ledgers never mix (same date in both, own items / stats / next start)', ub.items.length === 1 && ub.stats.profit === 20 && ub.suggestedStart === 120 && ub.items[0].currency === 'USD' && rb.currency === 'IRR' && rb.items.length === 2 && rb.stats.profit === 15000000 && rb.suggestedStart === 75000000, JSON.stringify([ub, rb]));
    const pt = (await call(`/api/bet/${r1.day.id}`, { method: 'PATCH', cookie: cr, body: { balance: 40000000 } })).d;
    check('editing a rial day answers with the rial ledger', pt.day && pt.day.result === -20000000 && pt.stats.days === 2, JSON.stringify(pt));
    const bun = (await call('/api/bundle?p=' + encodeURIComponent('/api/bet') + '&p=' + encodeURIComponent('/api/bet?currency=IRR'), { cookie: cr })).d;
    check('bundle keeps ?currency', bun.items[0].body.items.length === 1 && bun.items[1].body.items.length === 2, JSON.stringify(bun).slice(0, 200));
    // typed text: rial words → rial ledger, دلار → dollar ledger
    const td = today(), txt = async (text) => (await call('/api/ai/process', { method: 'POST', cookie: cr, body: { text } })).d;
    await txt('بت موجودی ۵ میلیون تومان'); await txt('بت موجودی ۲ هزار دلار');
    const [u2, i2] = [(await call('/api/bet', { cookie: cr })).d.items.filter(x => x.date === td), (await call('/api/bet?currency=IRR', { cookie: cr })).d.items.filter(x => x.date === td)];
    check('text: «… میلیون تومان» goes to the rial ledger, «… دلار» to the dollar one', i2.length === 1 && i2[0].balance === 50000000 && u2.length === 1 && u2[0].balance === 2000, JSON.stringify([u2, i2]));
    const fs = (await call('/api/fun/status', { cookie: cr })).d;
    check('month status counts the rial ledger in rial (no rate applied)', fs.betRial === i2[0].result && fs.net === fs.poker + fs.betRial + fs.betUsd * fs.rate, JSON.stringify(fs));
    await call(`/api/bet/${r1.day.id}`, { method: 'DELETE', cookie: cr });
    check('deleting a rial day leaves the dollar ledger alone', (await irrOf()).stats.days === 1 && (await usdOf()).stats.days === 1);
    check('rial bets create no transaction either', (((await call('/api/transactions?from=2026-01-01&to=2027-12-31', { cookie: cr })).d.items) || []).length === 0);
  }

  // [W13] «دلار» روی آرتیفکت دیپلوی‌شده: بدون نماد و بدون قیمت، هر دلار = ۱ دلار
  console.log('\n[W13] portfolio: dollar holding on the deployed artifact (amount only)');
  {
    const w13email = `wsmoke_usd_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'W13', email: w13email, password: 'secret123' } });
    const w13login = await call('/api/auth/login', { method: 'POST', body: { email: w13email, password: 'secret123' } });
    const c13 = String((typeof w13login.headers.getSetCookie === 'function' ? w13login.headers.getSetCookie()[0] : w13login.headers.get('set-cookie')) || '').split(';')[0];
    const w13buy = (body) => call('/api/investments/tx', { method: 'POST', cookie: c13, body });
    const w13pf = () => call('/api/portfolio', { cookie: c13 });

    const w13a = await w13buy({ assetType: 'dollar', quantity: 500 });
    const w13p1 = await w13pf();
    const w13usd = (w13p1.d.items || []).find(x => x.assetType === 'dollar');
    check('worker: a dollar holding needs only an amount (price fixed at $1)',
      w13a.status === 201 && !!w13usd && w13usd.currentPrice === 1 && w13usd.marketValue === 500 && w13usd.unrealizedPnl === 0,
      JSON.stringify(w13usd && { qty: w13usd.quantity, price: w13usd.currentPrice, val: w13usd.marketValue }));
    await w13buy({ assetType: 'dollar', quantity: 250 });
    const w13p2 = await w13pf();
    const w13rows = (w13p2.d.items || []).filter(x => x.assetType === 'dollar');
    check('worker: buying again merges into one dollar row (750)', w13rows.length === 1 && w13rows[0].quantity === 750, JSON.stringify(w13rows.map(x => x.quantity)));
    const w13bad = await w13buy({ assetType: 'dollar' });
    check('worker: an empty dollar amount is a 400 with a dollar-specific message', w13bad.status === 400 && /دلار/.test((w13bad.d && w13bad.d.error) || ''), JSON.stringify(w13bad.d));
    const w13crypto = await w13buy({ assetType: 'crypto', symbol: 'BTC', quantity: 1 });
    check('worker: crypto still requires a price (shortcut is dollar-only)', w13crypto.status === 400, String(w13crypto.status));
  }

  console.log('\n[W14] Google Calendar routes on the deployed Worker artifact');
  {
    const wt = await call('/api/tasks', { method: 'POST', cookie, body: { title: 'Worker calendar task', date: '2026-09-20', startTime: '08:30', durationMinutes: 45 } });
    const wr = await call('/api/reminders', { method: 'POST', cookie, body: { title: 'Worker calendar reminder', date: '2026-09-21' } });
    const ws = await call('/api/integrations/google-calendar/status', { cookie });
    check('worker: calendar status route is present and reports missing server config safely', ws.status === 200 && ws.d.configured === false && ws.d.connected === false && ws.d.writeMode === 'dedicated-calendar', JSON.stringify(ws.d));
    const wf = await call('/api/calendar/feed?from=2026-09-19&to=2026-09-22', { cookie });
    check('worker: calendar feed returns local timed tasks and all-day reminders while Google is disconnected', wf.status === 200 && wf.d.connected === false && wf.d.items.some(x => x.id === 'task:' + wt.d.id && x.time === '08:30' && x.allDay === false) && wf.d.items.some(x => x.id === 'reminder:' + wr.d.id && x.allDay === true), JSON.stringify(wf.d));
    const wc = await call('/api/integrations/google-calendar/connect', { cookie });
    check('worker: OAuth connect fails closed with a clear 503 when secrets are absent', wc.status === 503 && /Google Calendar/.test(wc.d.error || ''), JSON.stringify(wc.d));
    const wy = await call('/api/integrations/google-calendar/sync', { method: 'POST', cookie, body: {} });
    check('worker: manual sync requires a connected account', wy.status === 400 && /وصل/.test(wy.d.error || ''), JSON.stringify(wy.d));
  }

  console.log('\n[W17] personal-site bridge: scoped tokens + /api/ext/*');
  {
    const ext = async (p, { method = 'GET', token, body = null } = {}) => {
      const headers = {};
      if (token) headers.authorization = 'Bearer ' + token;
      let b; if (body !== null) { headers['content-type'] = 'application/json'; b = JSON.stringify(body); }
      const res = await worker.fetch(new Request('https://worker-smoke.local' + p, { method, headers, body: b }), env, {});
      const text = await res.text(); let d = null; try { d = text ? JSON.parse(text) : null; } catch (e) {}
      if (res.status === 500) check(`no 500 on ${method} ${p}`, false, String(text).slice(0, 160));
      return { status: res.status, d };
    };
    check('site tokens need a session', (await call('/api/site-tokens')).status === 401);
    const mk = await call('/api/site-tokens', { method: 'POST', cookie, body: { label: 'seyfikhani.ir', scopes: ['projects', 'courses'] } });
    const token = mk.d && mk.d.token;
    check('create site token -> 201 + plaintext token once', mk.status === 201 && /^lfs_[0-9a-f]{64}$/.test(token || ''), JSON.stringify(mk.d));
    const listed = await call('/api/site-tokens', { cookie });
    check('token list never returns the token or its hash', listed.status === 200 && listed.d.items.length >= 1 && !JSON.stringify(listed.d).includes(token) && !JSON.stringify(listed.d).includes('"hash"'));
    check('ext without token -> 401', (await ext('/api/ext/me')).status === 401);
    check('ext with a cookie but no token -> 401', (await call('/api/ext/me', { cookie })).status === 401);
    check('ext with a wrong token -> 401', (await ext('/api/ext/me', { token: 'lfs_' + '0'.repeat(64) })).status === 401);
    const viaHeader = await worker.fetch(new Request('https://worker-smoke.local/api/ext/me', { headers: { 'x-lifeos-token': token } }), env, {});
    check('token also accepted via X-LifeOS-Token (hosts that drop Authorization)', viaHeader.status === 200);
    const meR = await ext('/api/ext/me', { token });
    check('ext /me -> scopes', meR.status === 200 && meR.d.scopes.includes('projects') && meR.d.scopes.includes('courses'), JSON.stringify(meR.d));

    // projects: both directions share one record
    const proj = await ext('/api/ext/col/projects', { method: 'POST', token, body: { name: 'نمای ویلا لواسان', client: 'آقای الف' } });
    check('site creates a project -> 201', proj.status === 201 && proj.d.id && !('userId' in proj.d), JSON.stringify(proj.d));
    const inApp = (await call('/api/col/projects', { cookie })).d.items.find(x => x.id === proj.d.id);
    check('…and LifeOS sees it', !!inApp && inApp.client === 'آقای الف');
    await call('/api/col/projects/' + proj.d.id, { method: 'PATCH', cookie, body: { deadline: '2026-12-01' } });
    const back = (await ext('/api/ext/col/projects', { token })).d.items.find(x => x.id === proj.d.id);
    check('LifeOS edit shows on the site', back && back.deadline === '2026-12-01');
    check('site cannot read finance collections without the projectFiles scope', (await ext('/api/ext/col/projectFinancials', { token })).status === 403);
    check('site cannot reach non-allowlisted collections', (await ext('/api/ext/col/health', { token })).status === 403);
    check('site cannot reach normal APIs with the token', (await ext('/api/transactions', { token })).status === 401);
    { // the panel's report letterhead (logo) through the proxy: same fields as /api/report-brand, validated the same way
      const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
      const put = await ext('/api/ext/report-brand', { method: 'PATCH', token, body: { logo: png } });
      check('site saves the report logo', put.status === 200 && put.d.logo === png && (await ext('/api/ext/report-brand', { token })).d.logo === png);
      check('site logo must be an image data URL', (await ext('/api/ext/report-brand', { method: 'PATCH', token, body: { logo: 'javascript:alert(1)' } })).status === 400);
      check('logo saved by the site shows in LifeOS too', (await call('/api/report-brand', { cookie })).d.logo === png);
      await ext('/api/ext/report-brand', { method: 'PATCH', token, body: { logo: '' } });
    }
    const card = await ext('/api/ext/col/cards', { method: 'POST', token, body: { projectId: proj.d.id, title: 'نقشه‌های اجرایی', col: 'todo' } });
    check('site adds a kanban card', card.status === 201);
    const pg = (await ext('/api/ext/col/cards?offset=0&limit=1', { token })).d;
    check('ext lists page with ?offset=&limit=', pg.items.length === 1 && pg.total >= 1, JSON.stringify(pg));
    check('card under a foreign/unknown project is refused', (await ext('/api/ext/col/cards', { method: 'POST', token, body: { projectId: 'nope', title: 'x' } })).status === 400);
    check('project with children cannot be deleted from the site', (await ext('/api/ext/col/projects/' + proj.d.id, { method: 'DELETE', token })).status === 409);

    // process stage reminder → real db.reminders row
    const stage = await ext('/api/ext/col/projectProcesses', { method: 'POST', token, body: { projectId: proj.d.id, department: 'فنی', title: 'ابعادبرداری دقیق', status: 'todo' } });
    // same calls ProjectsPage makes: POST /api/reminders (no projectId) then PATCH the stage with reminderId
    const sr0 = await ext('/api/ext/reminders', { method: 'POST', token, body: { title: 'یادآوری پروژهٔ x: ابعادبرداری دقیق', date: today(), whenLabel: today(), notes: 'مسئول: ملینا' } });
    await ext('/api/ext/col/projectProcesses/' + stage.d.id, { method: 'PATCH', token, body: { reminderDate: today(), reminderId: sr0.d.id } });
    const sr = (await call('/api/reminders', { cookie })).d.items.find(r => r.id === sr0.d.id);
    check('stage reminder from the site is a real LifeOS reminder (time defaults to 09:00)', sr0.status === 201 && !!sr && sr.time === '09:00', JSON.stringify(sr0.d));
    check('ext can PATCH a reminder referenced by a stage', (await ext('/api/ext/reminders/' + sr.id, { method: 'PATCH', token, body: { date: '2027-01-01' } })).status === 200);
    const appRem = (await call('/api/reminders', { method: 'POST', cookie, body: { title: 'private', date: today(), time: '10:00' } })).d;
    check('ext cannot touch an unrelated LifeOS reminder', (await ext('/api/ext/reminders/' + appRem.id, { method: 'DELETE', token })).status === 404);
    check('ext reminder list does not leak unrelated reminders', !(await ext('/api/ext/reminders', { token })).d.items.some(r => r.id === appRem.id));
    const batch = await ext('/api/ext/col/projectProcesses', { method: 'POST', token, body: { items: [{ projectId: proj.d.id, department: 'فنی', title: 'ابعادبرداری دقیق' }, { projectId: proj.d.id, department: 'فنی', title: 'تهیه نقشهٔ شاپ' }, { projectId: 'nope', department: 'فنی', title: 'x' }] } });
    check('batch insert dedupes stages and skips foreign parents', batch.status === 201 && batch.d.items.length === 2 && batch.d.items[0].id === stage.d.id, JSON.stringify(batch.d));
    // concurrent saves on one collection (slow panel proxy + retries) must not overwrite each other
    const many = (await ext('/api/ext/col/projectProcesses', { method: 'POST', token, body: { items: [1, 2, 3, 4, 5].map(n => ({ projectId: proj.d.id, department: 'اجرا', title: 'race ' + n, status: 'todo' })) } })).d.items;
    await Promise.all([...many.map(x => ext('/api/ext/col/projectProcesses/' + x.id, { method: 'PATCH', token, body: { status: 'done' } })),
      call('/api/col/projectProcesses/' + many[0].id, { method: 'PATCH', cookie, body: { note: 'هم‌زمان' } }),
      ext('/api/ext/col/projectProcesses', { method: 'POST', token, body: { projectId: proj.d.id, department: 'اجرا', title: 'race new' } })]);
    const raced = (await ext('/api/ext/col/projectProcesses', { token })).d.items;
    check('concurrent stage saves all survive (rows + fields merged)', many.every(x => raced.find(y => y.id === x.id)?.status === 'done') && raced.find(y => y.id === many[0].id)?.note === 'هم‌زمان' && raced.some(y => y.title === 'race new'), JSON.stringify(raced.filter(y => String(y.title).startsWith('race')).map(y => [y.title, y.status, y.note])));

    {
      // crypto: the hourly cron prices the admin's wallets, adds a history point and sends a Telegram alert on a big 24h move
      for (const d of (await call('/api/col/cryptoHistory', { cookie })).d.items) await call('/api/col/cryptoHistory/' + d.id, { method: 'DELETE', cookie });
      await call('/api/col/cryptoHistory', { method: 'POST', cookie, body: { day: 'test', points: [{ t: new Date(Date.now() - 30 * 3600e3).toISOString(), total: 1000, wallets: {} }] } });
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777003' } });
      const sent = [], realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST';
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.coingecko.com/api/v3/simple/price')) return new Response(JSON.stringify({ ethereum: { usd: 4000 } }), { headers: { 'content-type': 'application/json' } });
        if (String(url).includes('api.telegram.org')) { if (typeof init.body === 'string') sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); }
        return new Response('{}', { status: 404 });
      };
      try { const waits = []; await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: p => waits.push(p) }); await Promise.allSettled(waits); }
      finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; }
      const pts = (await call('/api/col/cryptoHistory', { cookie })).d.items.flatMap(d => d.points || []), fresh = pts.find(p => Date.now() - Date.parse(p.t) < 60e3);
      check('crypto cron adds a priced history point', !!fresh && fresh.total >= 6000 && !fresh.est, JSON.stringify(fresh));
      const msg = sent.find(m => /کیف‌پول‌های کریپتو/.test(m.text || ''));
      check('crypto cron sends a Telegram alert on a big 24h move', !!msg && msg.chat_id === '777003' && /📈/.test(msg.text) && /\$1,000/.test(msg.text), JSON.stringify(sent.map(m => m.text)).slice(0, 300));
      check('crypto alert reports when it last fired', !!(await call('/api/crypto/alert', { cookie })).d.lastAlertAt);
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } });
    }
    {
      // series: the cron re-reads TVMaze so newly aired episodes show up (the stats used to stay frozen at add time)
      const realFetch = globalThis.fetch, day = n => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
      let future = 7;
      const eps = () => [1, 2, 3, 4].map(n => ({ season: 1, number: n, airdate: n <= 2 ? day(-10) : day(n === 3 ? future : 30) }));
      const sent = []; env.TELEGRAM_BOT_TOKEN = 'TEST';
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777004' } });
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.telegram.org')) { if (typeof init.body === 'string') sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); }
        return String(url).includes('api.tvmaze.com/shows/9901') ? new Response(JSON.stringify({ id: 9901, name: 'Cron Show', status: 'Running', _embedded: { episodes: eps() } }), { headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 404 });
      };
      let sid, manual;
      try {
        const add = await call('/api/movies/from-tvmaze', { method: 'POST', cookie, body: { tvmazeId: 9901, status: 'watching', currentSeason: 1, currentEpisode: 2 } });
        sid = add.d.id;
        check('series added with 2 aired of 4', add.status === 201 && add.d.seasonEpisodes[1].aired === 2, JSON.stringify(add.d.seasonEpisodes));
        future = -1; // episode 3 has aired since
        const waits = []; await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: p => waits.push(p) }); await Promise.allSettled(waits);
        future = -2; manual = await call('/api/series/refresh', { method: 'POST', cookie });
        await worker.fetch(new Request('https://worker-smoke.local/api/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ update_id: 9901, callback_query: { id: 'qs', from: { id: 777004 }, data: 'sw:' + sid, message: { message_id: 7, chat: { id: 777004 }, text: 'x' } } }) }), env, { waitUntil() {} });
        const off = await call('/api/me', { method: 'PATCH', cookie, body: { tgSeriesOn: false } }), meOff = (await call('/api/me', { cookie })).d.user;
        check('series Telegram alerts can be switched off', off.status === 200 && meOff.tgSeriesOn === false, JSON.stringify(meOff && meOff.tgSeriesOn));
        await call('/api/me', { method: 'PATCH', cookie, body: { tgSeriesOn: true } });
      } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } }); }
      const tg = sent.find(m => /Cron Show/.test(m.text || ''));
      check('cron sends Telegram on a newly aired episode', !!tg && tg.chat_id === '777004' && /یک قسمت تازه/.test(tg.text), JSON.stringify(sent.map(m => m.text)).slice(0, 300));
      check('new-episode alert carries a «دیدم» button', !!tg && tg.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === 'sw:' + sid, JSON.stringify(tg && tg.reply_markup));
      const ans = sent.find(m => m.callback_query_id === 'qs');
      check('«دیدم» button answers with the recorded episode', !!ans && /قسمت ۳/.test(ans.text), JSON.stringify(ans));
      check('manual series refresh endpoint refreshes now', manual.status === 200 && manual.d.refreshed >= 1, JSON.stringify(manual.d));
      const row = (await call('/api/movies', { cookie })).d.items?.find?.(x => x.id === sid) || ((await call('/api/movies', { cookie })).d || []).find?.(x => x.id === sid);
      check('cron refreshes aired episodes; «دیدم» moves to the new one', !!row && row.seasonEpisodes[1].aired === 3 && row.airedInSeason === 3 && row.currentEpisode === 3 && row.tvRefreshedAt > 0, JSON.stringify(row && [row.seasonEpisodes, row.airedInSeason]));
      await call('/api/movies/' + sid, { method: 'DELETE', cookie });
    }
    {
      // «Euphoria (US)» without a TVMaze id, and «The Killing (US)» stuck on an empty wrong match → found by name + country, poster filled
      const realFetch = globalThis.fetch, J = o => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
      const ep = [{ season: 1, number: 1, airdate: '2020-01-01' }, { season: 1, number: 2, airdate: '2020-01-08' }];
      globalThis.fetch = async url => {
        const u = String(url);
        if (u.includes('/search/shows?q=Euphoria')) return J([{ show: { id: 28827, name: 'Euphoria', premiered: '2012-11-30', network: { country: { code: 'IL' } } } }, { show: { id: 28826, name: 'Euphoria', premiered: '2019-06-16', network: { country: { code: 'US' } } } }]);
        if (u.includes('/search/shows?q=The%20Killing')) return J([{ show: { id: 35, name: 'The Killing', premiered: '2011-04-03', network: { country: { code: 'US' } } } }]);
        if (u.includes('/shows/28826?')) return J({ id: 28826, name: 'Euphoria', status: 'Running', image: { medium: 'https://static.tvmaze.com/e.jpg' }, _embedded: { episodes: ep } });
        if (u.includes('/shows/35?')) return J({ id: 35, name: 'The Killing', status: 'Ended', image: { medium: 'https://static.tvmaze.com/k.jpg' }, _embedded: { episodes: ep } });
        if (u.includes('/shows/56346?')) return J({ id: 56346, name: 'The Killing', status: 'In Development', _embedded: { episodes: [] } });
        return new Response('{}', { status: 404 });
      };
      const a = await call('/api/movies', { method: 'POST', cookie, body: { title: 'Euphoria (US)', type: 'series', status: 'watching' } });
      const b = await call('/api/movies', { method: 'POST', cookie, body: { title: 'The Killing (US)', type: 'series', status: 'watching' } });
      await call('/api/movies/' + b.d.id, { method: 'PATCH', cookie, body: { tvmazeId: 56346 } });
      let rr; try { rr = await call('/api/series/refresh', { method: 'POST', cookie }); } finally { globalThis.fetch = realFetch; }
      const all = (await call('/api/movies', { cookie })).d.items || [], A = all.find(x => x.id === a.d.id), B = all.find(x => x.id === b.d.id);
      check('«Title (US)» is found on TVMaze by name + country, with poster', !!A && String(A.tvmazeId) === '28826' && A.posterUrl === 'https://static.tvmaze.com/e.jpg' && A.seasonEpisodes?.[1]?.aired === 2, JSON.stringify(A && [A.tvmazeId, A.posterUrl, A.seasonEpisodes]));
      check('an empty wrong TVMaze match is replaced by the right show', !!B && String(B.tvmazeId) === '35' && B.seasonEpisodes?.[1]?.total === 2, JSON.stringify(B && [B.tvmazeId, B.seasonEpisodes]) + JSON.stringify(rr && rr.d));
      for (const x of [A, B]) if (x) await call('/api/movies/' + x.id, { method: 'DELETE', cookie });
    }
    // free reminder tied to a project, then delivered by the real cron → Telegram path
    check('reminder tied to an unknown project is refused', (await ext('/api/ext/reminders', { method: 'POST', token, body: { projectId: 'nope', title: 'x', date: today(), time: '10:00' } })).status === 400);
    const tz = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(Date.now() - 2 * 60e3));
    const rr = await ext('/api/ext/reminders', { method: 'POST', token, body: { projectId: proj.d.id, title: 'تماس با کارفرما', date: today(), time: tz, notes: 'از سایت' } });
    check('site reminder -> 201 and listed for the site', rr.status === 201 && (await ext('/api/ext/reminders', { token })).d.items.some(r => r.id === rr.d.id), JSON.stringify(rr.d));
    check('site reminder appears in LifeOS reminders', (await call('/api/reminders', { cookie })).d.items.some(r => r.id === rr.d.id));
    // reminder set 2 min ago, skipped just after Tehran midnight (it would land on today's 23:58, still ahead)
    if (tz < '23:55') {
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777001' } });
      const sent = [], realFetch = globalThis.fetch;
      env.TELEGRAM_BOT_TOKEN = 'TEST';
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.telegram.org')) { if (typeof init.body === 'string') sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); }
        return new Response('{}', { status: 404 });
      };
      try { const waits = []; await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: p => waits.push(p) }); await Promise.allSettled(waits); }
      finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; }
      const msg = sent.find(m => /تماس با کارفرما/.test(m.text || ''));
      check('cron sends the site-made reminder to Telegram', !!msg && msg.chat_id === '777001' && /از سایت/.test(msg.text), JSON.stringify(sent.map(m => m.text)).slice(0, 300));
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } });
    }
    check('site deletes its reminder', (await ext('/api/ext/reminders/' + rr.d.id, { method: 'DELETE', token })).status === 200);

    // project report PDF → Telegram, uploaded in pieces
    {
      const pdf = Buffer.from('%PDF-1.4\n' + 'x'.repeat(5000)).toString('base64'), half = Math.ceil(pdf.length / 2), up = 'a1b2c3d4e5f60718';
      for (const [n, data] of [[0, pdf.slice(0, half)], [1, pdf.slice(half)]]) await ext('/api/ext/report-chunk', { method: 'POST', token, body: { uploadId: up, n, total: 2, data } });
      const noTg = await ext('/api/ext/report-send', { method: 'POST', token, body: { uploadId: up, total: 2, filename: 'r.pdf' } });
      check('report-send without Telegram linked -> 503 and pieces are cleaned up', noTg.status === 503 && ![...env.DB._store.keys()].some(k => k.includes(up)), JSON.stringify(noTg.d));
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777002' } });
      const sentDocs = [], realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST';
      globalThis.fetch = async (url, init) => { if (String(url).includes('sendDocument')) { sentDocs.push(init.body); return new Response(JSON.stringify({ ok: true, result: {} }), { headers: { 'content-type': 'application/json' } }); } return new Response('{}', { status: 404 }); };
      try {
        for (const [n, data] of [[1, pdf.slice(half)], [0, pdf.slice(0, half)]]) await ext('/api/ext/report-chunk', { method: 'POST', token, body: { uploadId: up, n, total: 2, data } });
        const ok2 = await ext('/api/ext/report-send', { method: 'POST', token, body: { uploadId: up, total: 2, filename: 'گزارش.pdf', caption: 'test' } });
        check('report pieces (any order) are joined and sent to Telegram as one PDF', ok2.status === 200 && sentDocs.length === 1 && ![...env.DB._store.keys()].some(k => k.includes(up)), JSON.stringify(ok2.d));
        const bad = await ext('/api/ext/report-send', { method: 'POST', token, body: { uploadId: 'ffffffffffffffff', total: 1 } });
        check('report-send with missing pieces -> 400', bad.status === 400);
      } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } }); }
    }

    // instant form notice → Telegram
    {
      const noTg = await ext('/api/ext/notify', { method: 'POST', token, body: { text: 'فرم تماس' } });
      check('notify without Telegram linked -> 503', noTg.status === 503 && /تلگرام در LifeOS وصل نیست/.test(noTg.d.error), JSON.stringify(noTg.d));
      check('notify with empty text -> 400', (await ext('/api/ext/notify', { method: 'POST', token, body: { text: ' \r\n ' } })).status === 400);
      check('notify GET -> 405', (await ext('/api/ext/notify', { token })).status === 405);
      await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777003' } });
      const sentMsgs = [], realFetch = globalThis.fetch; env.TELEGRAM_BOT_TOKEN = 'TEST';
      globalThis.fetch = async (url, init) => { if (String(url).includes('sendMessage')) { sentMsgs.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { 'content-type': 'application/json' } }); } return new Response('{}', { status: 404 }); };
      try {
        const ok3 = await ext('/api/ext/notify', { method: 'POST', token, body: { text: '  درخواست مشاوره\r\nنام: سارا  ' } });
        const m = sentMsgs[0] || {};
        check('notify sends the text instantly to the token owner on Telegram', ok3.status === 200 && ok3.d.ok === true && sentMsgs.length === 1 && m.chat_id === '777003' && m.text === 'درخواست مشاوره\nنام: سارا' && m.disable_web_page_preview === true, JSON.stringify([ok3.d, m]));
        await ext('/api/ext/notify', { method: 'POST', token, body: { text: 'x'.repeat(5000) } });
        check('notify caps text at 3900 chars', (sentMsgs[1] || {}).text?.length === 3900);
      } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } }); }
    }

    // bank SMS (iPhone Shortcut) → transaction; bankSms scope only
    {
      const sms = 'بلو\nبرداشت پول\nحمیدرضا عزیز، 10,560,000 ریال از حساب شما پرید.\nموجودی: 2,406,466,090 ریال\n۱۹:۵۴\n۱۴۰۵.۰۷.۰۹';
      check('bank-sms without bankSms scope -> 403', (await ext('/api/ext/bank-sms', { method: 'POST', token, body: { text: sms } })).status === 403);
      const smsTok = (await call('/api/site-tokens', { method: 'POST', cookie, body: { label: 'iPhone', scopes: ['bankSms'] } })).d.token;
      check('bankSms-only token cannot read projects', (await ext('/api/ext/col/projects', { token: smsTok })).status === 403);
      check('bank-sms GET -> 405', (await ext('/api/ext/bank-sms', { token: smsTok })).status === 405);
      check('bank-sms empty -> 400', (await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: '  ' } })).status === 400);
      const r1 = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: sms } });
      const tx = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter(t => /پرید|برداشت|بلو/.test(t.title || '') || t.amount === 1056000 || t.amount === 10560000);
      check('bank-sms records one expense (balance ignored, date from SMS)', r1.status === 201 && tx.length === 1 && tx[0].kind === 'expense' && tx[0].date === '2026-10-01', JSON.stringify([r1.d, tx]));
      { // reply to the «📩 پیامک بانک ثبت شد» Telegram message → what the transaction was for (title, #tags, category)
        await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: '777006' } });
        const sentMsgs = [], realFetch = globalThis.fetch; let mid = 500; env.TELEGRAM_BOT_TOKEN = 'TEST';
        globalThis.fetch = async (url, init) => { if (String(url).includes('sendMessage')) { const b = JSON.parse(init.body); sentMsgs.push({ ...b, message_id: ++mid }); return new Response(JSON.stringify({ ok: true, result: { message_id: mid } }), { headers: { 'content-type': 'application/json' } }); } return new Response('{}', { status: 404 }); };
        const hook = (n, text, replyTo) => worker.fetch(new Request('https://worker-smoke.local/api/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ update_id: 7000 + n, message: { message_id: 9000 + n, date: 1, chat: { id: 777006, type: 'private' }, from: { id: 777006 }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } }) }), env, {});
        const byAmt = amt => async () => (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find(t => t.amount === amt);
        try {
          const smsA = 'بلو\nبرداشت پول\nحمیدرضا عزیز، 31,000 ریال از حساب شما پرید.\nموجودی: 5,000,000 ریال\n۱۰:۱۱\n۱۴۰۵.۰۸.۲۸', smsB = 'بلو\nبرداشت پول\nحمیدرضا عزیز، 42,000 ریال از حساب شما پرید.\nموجودی: 4,958,000 ریال\n۱۰:۲۲\n۱۴۰۵.۰۸.۲۸';
          const ra = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: smsA } });
          const mA = sentMsgs.find(m => /ریپلای/.test(m.text || '') && /۳۱٬?۰۰۰/.test(m.text || ''));
          check('each new bank SMS is sent to Telegram as its own message that asks «بابت چی بود؟» (reply)', ra.status === 201 && !!mA, JSON.stringify(sentMsgs.map(m => m.text)).slice(0, 300));
          const txA = await byAmt(31000)();
          check('the Telegram message id is stored on the transaction', txA && txA.tgMsgId === mA.message_id, JSON.stringify(txA));
          await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: smsB } });
          const mB = sentMsgs.filter(m => /ریپلای/.test(m.text || '')).pop(), txB0 = await byAmt(42000)();
          check('a second SMS gets a different Telegram message id', txB0 && mB.message_id !== mA.message_id && txB0.tgMsgId === mB.message_id);
          const n0 = sentMsgs.length;
          await hook(1, 'بابت سفر کیش #قضا #سفر_کیش', mA.message_id);
          const labA = await byAmt(31000)(), ack = sentMsgs.slice(n0).find(m => /ثبت شد: «بابت سفر کیش»/.test(m.text || ''));
          check('reply → title = the text without #tags, #words become tags, bank wording kept in smsTitle', labA.title === 'بابت سفر کیش' && JSON.stringify(labA.tags) === JSON.stringify(['قضا', 'سفر کیش']) && labA.smsTitle && labA.smsTitle !== labA.title && labA.labeledAt, JSON.stringify(labA));
          check('the bot confirms in the chat as a reply to the user message', !!ack && ack.reply_to_message_id === 9001, JSON.stringify(sentMsgs.slice(n0).map(m => m.text)));
          check('only the replied-to transaction changed', (await byAmt(42000)()).title === txB0.title && !(await byAmt(42000)()).labeledAt);
          await hook(2, 'نان و شیر', mB.message_id);
          const labB = await byAmt(42000)();
          check('reply with plain text → title; a keyword guesses the category (خوراک)', labB.title === 'نان و شیر' && labB.category !== 'متفرقه', JSON.stringify(labB));
          await hook(3, 'اصلاح: ناهار', mB.message_id);
          check('replying again relabels', (await byAmt(42000)()).title === 'اصلاح: ناهار');
          await hook(4, 'یک پیام معمولی', 123456789);
          check('a reply to some other message is not treated as a label', (await byAmt(31000)()).title === 'بابت سفر کیش' && (await byAmt(42000)()).title === 'اصلاح: ناهار');
          // a big queue (> 5) stays one summary message: nothing to reply to individually
          const many = Array.from({ length: 7 }, (_, i) => `بلو\nبرداشت پول\nحمیدرضا عزیز، ${1000 + i * 111} ریال از حساب شما پرید.\nموجودی: ${3000000 - i} ریال\n۱۱:۰${i}\n۱۴۰۵.۰۸.۲۹`).join('\n###\n');
          const n1 = sentMsgs.length;
          await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: many } });
          check('more than 5 SMS in one go → a single summary message, no per-transaction reply links', sentMsgs.slice(n1).length === 1 && !/ریپلای/.test(sentMsgs[n1].text || '') && !(await byAmt(1111)()).tgMsgId, JSON.stringify(sentMsgs.slice(n1).map(m => (m.text || '').slice(0, 80))));
        } finally { globalThis.fetch = realFetch; delete env.TELEGRAM_BOT_TOKEN; await call('/api/me', { method: 'PATCH', cookie, body: { telegramUserId: null } }); }
      }
      const r2 = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: sms } });
      check('same SMS twice is ignored', r2.status === 200 && r2.d.duplicate === true && (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter(t => t.id === (tx[0] || {}).id || (t.amount === (tx[0] || {}).amount && t.date === '2026-10-01')).length === 1, JSON.stringify(r2.d));
      check('non-transaction text -> 422, nothing else applied', (await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'کار خرید نان' } })).status === 422 && !(await call('/api/tasks', { cookie })).d.items?.some?.(t => t.title === 'خرید نان'));
      const login = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بلو\nحمیدرضا عزیز خوش آمدید.\n13:35:57\n1405.07.12' } });
      check('login/welcome SMS is ignored quietly (200, nothing recorded)', login.status === 200 && login.d.ignored === true, JSON.stringify(login.d));
      const before = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.length;
      const otp = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بلو\nبفرمایید رمز پویا\nرمز: 482913\nمبلغ: 6,123,000 ریال\nپذیرنده: فروشگاه\n۱۴۰۵.۰۸.۰۲' } });
      const ad = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بلو روی رفیقت دو برابر حساب کن ، هدیه دعوت از دوستان به بلو یا بلوجونیور 300,000 ریال https://blubank.com/services/referral/' } });
      check('OTP («رمز پویا») and ad-with-link SMS record nothing', otp.status < 300 && ad.status < 300 && (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.length === before, JSON.stringify([otp.status, otp.d, ad.status, ad.d]));
      const sms2 = 'بلو\nبرداشت پول\nحمیدرضا عزیز، 313,131 ریال از حساب شما پرید.\nموجودی: 2,440,911,747 ریال\n۱۳:۴۴\n۱۴۰۵.۰۷.۱۲';
      const q = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: sms + '\n###\n' + sms2 + '\n###\nبلو\nحمیدرضا عزیز خوش آمدید.\n###\n' } });
      const qtx = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter(t => t.date === '2026-10-04' && t.kind === 'expense' && /برداشت/.test(t.title || ''));
      check('queue file: new SMS recorded, old one skipped as duplicate, welcome ignored', q.status === 200 && q.d.ok && q.d.recorded === 1 && q.d.duplicates === 1 && q.d.ignored === 1 && qtx.length === 1, JSON.stringify([q.d, qtx]));
      for (const t of [...qtx, tx[0]].filter(Boolean)) await call('/api/transactions/' + t.id, { method: 'DELETE', cookie });
    }

    // bank SMS → SMS account: Blu interest/piggy formats, first SMS syncs the balance, a missing SMS shows as a gap, reconcile books it
    {
      const smsTok = (await call('/api/site-tokens', { method: 'POST', cookie, body: { label: 'iPhone2', scopes: ['bankSms'] } })).d.token;
      const acc = (await call('/api/accounts', { method: 'POST', cookie, body: { name: 'حساب پیامک تست', type: 'bank', openingBalance: 0 } })).d;
      check('mark SMS account', (await call('/api/accounts/' + acc.id, { method: 'PATCH', cookie, body: { sms: true } })).d.sms === true);
      const s1 = 'بلو\nخرید\nحمیدرضا عزیز، 1,000,000 ریال از حساب شما پرید.\nموجودی: 9,000,000 ریال\n۱۰:۰۰\n۱۴۰۵.۰۷.۱۴';
      const s3 = 'بلو\nسود\nحمیدرضا عزیز، 50,000 ریال سود به حساب شما نشست.\nموجودی: 7,050,000 ریال\n۱۲:۰۰\n۱۴۰۵.۰۷.۱۵';
      const r = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: s3 + '\n###\n' + s1 } });
      const mine = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter((t) => t.account === acc.name);
      const sud = mine.find((t) => t.amount === 50000);
      check('interest SMS is income on the SMS account', !!sud && sud.kind === 'income' && sud.title === 'سود' && sud.date === '2026-10-07', JSON.stringify([r.d, mine]));
      let a1 = (await call('/api/accounts', { cookie })).d.accounts.find((x) => x.id === acc.id);
      check('first SMS syncs balance; skipped SMS (2,000,000) shows as gap', a1.smsBalance === 7050000 && a1.smsDiff === -2000000 && a1.balance === 9050000, JSON.stringify([r.d, a1]));
      check('gap is reported back', (r.d.notes || []).some((n) => /جا افتاده/.test(n)), JSON.stringify(r.d));
      const rc = await call('/api/accounts/' + acc.id + '/reconcile', { method: 'POST', cookie });
      a1 = (await call('/api/accounts', { cookie })).d.accounts.find((x) => x.id === acc.id);
      check('reconcile books the gap as an expense', rc.status === 201 && rc.d.transaction.amount === 2000000 && rc.d.transaction.kind === 'expense' && a1.smsDiff === 0 && a1.balance === 7050000, JSON.stringify([rc.d, a1]));
      const pig = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بلو\nحمیدرضا عزیز، 3,000,000 ریال از قلک شما به حساب شما منتقل شد.\nموجودی: 10,050,000 ریال\n۱۳:۰۰\n۱۴۰۵.۰۷.۱۵' } });
      a1 = (await call('/api/accounts', { cookie })).d.accounts.find((x) => x.id === acc.id);
      const pt = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find((t) => t.toAccount === acc.name && t.amount === 3000000);
      check('piggy-bank SMS is a transfer into the account, balance stays in sync', pig.status === 201 && pt && pt.kind === 'transfer' && a1.smsDiff === 0, JSON.stringify([pig.d, pt, a1]));
      const bill = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: '###\nبلو\nپرداخت قبض\nحمیدرضا عزیز، 1,325,000 ریال بابت پرداخت قبض تلفن همراه از حساب شما پرید.\nموجودی: 8,725,000 ریال\n۱۴:۰۶\n۱۴۰۵.۰۷.۱۶' } });
      const bt = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find((t) => t.amount === 1325000);
      a1 = (await call('/api/accounts', { cookie })).d.accounts.find((x) => x.id === acc.id);
      check('Blu bill SMS («ریال بابت … از حساب شما پرید»): SMS account, clean title, date, balance in sync', bill.status === 201 && bt && bt.account === acc.name && bt.kind === 'expense' && bt.title === 'پرداخت قبض تلفن همراه' && bt.date === '2026-10-08' && a1.smsDiff === 0, JSON.stringify([bill.d, bt, a1]));
      const again = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بلو\nپرداخت قبض\nحمیدرضا عزیز،  1,325,000 ریال بابت پرداخت قبض تلفن همراه از حساب شما پرید.\nموجودی: 8,725,000 ریال\n۱۴:۰۶\n۱۴۰۵.۰۷.۱۶\n' } });
      check('same SMS with slightly different text is a duplicate (amount+date+time+balance)', again.d.duplicate === true && (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter((t) => t.amount === 1325000).length === 1, JSON.stringify(again.d));
      // Refah: «حساب۲۱۴۸۷۱۶۲۹ / کارت-۱٬۰۱۱٬۱۰۰ / مانده…» — the account number is not the amount; goes to a «رفاه» account when there is one
      const refahAcc = (await call('/api/accounts', { method: 'POST', cookie, body: { name: 'بانک رفاه', type: 'bank', openingBalance: 0 } })).d;
      const refah = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بانک رفاه\nحساب214871629\nکارت-1,011,100\nمانده75,356,163\n1405/07/17\n17:18' } });
      const rt = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find((t) => t.amount === 1011100);
      check('Refah SMS: signed card line is the amount (not the account number), lands on the «رفاه» account', refah.status === 201 && rt && rt.kind === 'expense' && rt.account === 'بانک رفاه' && rt.date === '2026-10-09' && !(await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.some((t) => t.amount === 214871629), JSON.stringify([refah.d, rt]));
      if (rt) await call('/api/transactions/' + rt.id, { method: 'DELETE', cookie });
      await call('/api/accounts/' + refahAcc.id, { method: 'PATCH', cookie, body: { archived: true } });
      const bad = await ext('/api/ext/bank-sms', { method: 'POST', token: smsTok, body: { text: 'بانک\nبرداشت وجه انجام شد' } });
      const inb = (await call('/api/inbox', { cookie })).d;
      check('unreadable bank SMS lands in Inbox', bad.status === 422 && JSON.stringify(inb).includes('برداشت وجه انجام شد'), JSON.stringify([bad.d]));
      for (const t of (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.filter((t) => t.account === acc.name || t.toAccount === acc.name)) await call('/api/transactions/' + t.id, { method: 'DELETE', cookie });
      await call('/api/accounts/' + acc.id, { method: 'PATCH', cookie, body: { archived: true, sms: false } });
    }

    // learn-by-title: generic bank titles must not spread one category to every store
    {
      const mk = async (title) => (await call('/api/transactions', { method: 'POST', cookie, body: { title, amount: 1000, category: 'متفرقه', date: '2026-10-02' } })).d;
      const a = await mk('خرید از فروشگاه 111222'), b = await mk('خرید از فروشگاه 333444');
      const r = (await call('/api/transactions/' + a.id, { method: 'PATCH', cookie, body: { category: 'هدیه', learn: true } })).d;
      const bb = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find(t => t.id === b.id);
      check('generic title: only the edited one changes', r.learnSkipped === true && !r.learned && bb.category === 'متفرقه', JSON.stringify([r, bb]));
      const c = await mk('اسنپ 12'), e = await mk('اسنپ 98');
      const r2 = (await call('/api/transactions/' + c.id, { method: 'PATCH', cookie, body: { category: 'حمل و نقل', learn: true } })).d;
      check('specific title still learns its look-alikes', r2.learned === 1 && !!r2.learnBatch, JSON.stringify(r2));
      const u = (await call('/api/transactions/recategorize', { method: 'POST', cookie, body: { revert: true, learnBatch: r2.learnBatch } })).d;
      const ee = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find(t => t.id === e.id), cc = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.find(t => t.id === c.id);
      check('undo of a learn batch restores look-alikes only', u.reverted === 1 && ee.category === 'متفرقه' && cc.category === 'حمل و نقل', JSON.stringify([u, ee, cc]));
      check('genericLearned revert -> 200', (await call('/api/transactions/recategorize', { method: 'POST', cookie, body: { revert: true, genericLearned: true } })).status === 200);
      for (const t of [a, b, c, e]) await call('/api/transactions/' + t.id, { method: 'DELETE', cookie });
    }

    // courses + students + payments
    const course = await ext('/api/ext/col/courses', { method: 'POST', token, body: { name: 'دورهٔ نما ۱', price: 50000000, sessions: 8 } });
    const stu = await ext('/api/ext/col/students', { method: 'POST', token, body: { courseId: course.d.id, name: 'سارا', phone: '09120000000', fee: 50000000, payments: [], attendance: [] } });
    check('site adds course + student', course.status === 201 && stu.status === 201);
    const pay = await ext('/api/ext/students/' + stu.d.id + '/payments', { method: 'POST', token, body: { kind: 'deposit', amount: 10000000, toFinance: true } });
    const txId = pay.d && pay.d.payments && pay.d.payments[0] && pay.d.payments[0].txId;
    const txs = (await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items;
    check('payment with toFinance mirrors an «آموزش» income in LifeOS', pay.status === 201 && txs.some(t => t.id === txId && t.category === 'آموزش' && t.kind === 'income' && t.amount === 10000000), JSON.stringify(pay.d));
    await ext('/api/ext/students/' + stu.d.id + '/payments/' + pay.d.payments[0].id, { method: 'DELETE', token });
    // CoursesPage path: /api/transactions → only «آموزش» rows are reachable
    const tx2 = await ext('/api/ext/transactions', { method: 'POST', token, body: { title: 'قسط شهریه', amount: 5000000, kind: 'income', category: 'خوراک', date: today() } });
    check('ext transaction is forced into «آموزش»', tx2.status === 201 && tx2.d.category === 'آموزش' && tx2.d.amount === 5000000, JSON.stringify(tx2.d));
    const food = (await call('/api/transactions', { method: 'POST', cookie, body: { title: 'نان', amount: 1000, category: 'خوراک' } })).d;
    check('ext cannot edit a non-education transaction', (await ext('/api/ext/transactions/' + food.id, { method: 'PATCH', token, body: { amount: 1 } })).status === 404);
    check('ext deletes its education transaction', (await ext('/api/ext/transactions/' + tx2.d.id, { method: 'DELETE', token })).status === 200);
    check('deleting the payment removes its transaction', !(await call('/api/transactions?from=0000-01-01&to=9999-12-31', { cookie })).d.items.some(t => t.id === txId));
    await call('/api/col/students/' + stu.d.id, { method: 'PATCH', cookie, body: { attendance: [1, 2] } });
    check('LifeOS attendance edit shows on the site', ((await ext('/api/ext/col/students', { token })).d.items.find(s => s.id === stu.d.id) || {}).attendance.join() === '1,2');

    // contract/finance/supply need the projectFiles scope; contract end date → renewal reminder
    const full = (await call('/api/site-tokens', { method: 'POST', cookie, body: { scopes: ['projects', 'projectFiles'] } })).d.token;
    const ctr = await ext('/api/ext/col/projectContracts', { method: 'POST', token: full, body: { projectId: proj.d.id, contractNo: 'C-7', contractEndDate: '2027-03-20', amount: 9000000000 } });
    check('projectFiles token: contract saved', ctr.status === 201 && ctr.d.contractNo === 'C-7', JSON.stringify(ctr.d));
    check('projectFiles token reaches financials + supplies', (await ext('/api/ext/col/projectFinancials', { method: 'POST', token: full, body: { projectId: proj.d.id, statementNo: 1, amount: 100 } })).status === 201 && (await ext('/api/ext/col/projectSupplies', { token: full })).status === 200);

    // token scope + revoke
    const onlyCourses = (await call('/api/site-tokens', { method: 'POST', cookie, body: { scopes: ['courses'] } })).d.token;
    check('courses-only token cannot read projects', (await ext('/api/ext/col/projects', { token: onlyCourses })).status === 403);
    const tid = (await call('/api/site-tokens', { cookie })).d.items.find(t => token.startsWith(t.prefix)).id;
    check('revoke token -> 200', (await call('/api/site-tokens/' + tid, { method: 'DELETE', cookie })).status === 200);
    check('revoked token -> 401', (await ext('/api/ext/me', { token })).status === 401);
  }

  console.log('\n[W16] the login gate vs Cloudflare\'s extensionless asset URLs');
  {
    // Cloudflare serves static assets with "clean" URLs: `/x.html` answers 307 →
    // `/x` and `/x` is what actually gets served. That means one page view reaches
    // the Worker gate TWICE, and the second time the path has no extension — so the
    // gate must treat both forms of the login page as public, or an anonymous
    // visitor spins in a redirect loop (and the console script's check 1 used to
    // call the healthy rewrite a failure, which is what this section pins).
    const fileFor = (q) => path.join(ROOT, 'public', q === '/' ? 'index.html' : q.replace(/^\//, ''));
    const readIfFile = (f) => (fs.existsSync(f) && fs.statSync(f).isFile() ? fs.readFileSync(f) : null);
    const htmlRes = (buf) => new Response(buf, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const cfAssets = {
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (p.endsWith('.html')) {
          const clean = p === '/index.html' ? '/' : p.slice(0, -'.html'.length);
          const target = clean === '/' ? fileFor('/') : fileFor(clean) + '.html';
          if (readIfFile(target) !== null) return new Response(null, { status: 307, headers: { location: clean } });
        }
        const own = readIfFile(fileFor(p));
        if (own !== null) return htmlRes(own);
        const viaClean = path.extname(p) ? null : readIfFile(fileFor(p) + '.html');
        return viaClean === null ? new Response('not found', { status: 404 }) : htmlRes(viaClean);
      },
    };
    const w16env = Object.assign({}, env, { ASSETS: cfAssets });
    async function w16hop(w, p, cookie) {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      let url = 'https://worker-smoke.local' + p;
      let res = await w.fetch(new Request(url, { headers }), w16env, {});
      const chain = [p];
      for (let i = 0; i < 6 && res.status >= 300 && res.status < 400; i++) {
        const loc = res.headers.get('location');
        if (!loc) break;
        url = new URL(loc, url).toString();
        chain.push(new URL(url).pathname);
        res = await w.fetch(new Request(url, { headers }), w16env, {});
      }
      const text = await res.text();
      return { status: res.status, chain, text, looping: res.status >= 300 && res.status < 400 };
    }
    const w16anon = await w16hop(worker, '/newtab.html', null);
    check('worker: an anonymous /newtab.html lands on the login page through the rewrite (no loop)',
      !w16anon.looping && w16anon.status === 200 && /id="fEmail"/.test(w16anon.text)
        && w16anon.chain.join(' ') === '/newtab.html /design/login-page.html /design/login-page',
      JSON.stringify({ chain: w16anon.chain, status: w16anon.status }));
    const w16login = await w16hop(worker, '/design/login-page', null);
    check('worker: the extensionless login URL is public too, so the rewrite has nowhere to loop',
      !w16login.looping && w16login.status === 200 && /id="fEmail"/.test(w16login.text),
      JSON.stringify({ chain: w16login.chain, status: w16login.status }));
    const w16email = `wsmoke_gate_${Date.now()}@example.com`;
    await call('/api/auth/signup', { method: 'POST', body: { name: 'W16', email: w16email, password: 'secret123' } });
    const w16lg = await call('/api/auth/login', { method: 'POST', body: { email: w16email, password: 'secret123' } });
    const c16 = String((typeof w16lg.headers.getSetCookie === 'function' ? w16lg.headers.getSetCookie()[0] : w16lg.headers.get('set-cookie')) || '').split(';')[0];
    const w16auth = await w16hop(worker, '/newtab.html', c16);
    check('worker: with a session the rewrite is harmless and the real newtab is served',
      !w16auth.looping && w16auth.status === 200 && /id="qIn"/.test(w16auth.text)
        && w16auth.chain.join(' ') === '/newtab.html /newtab',
      JSON.stringify({ chain: w16auth.chain, status: w16auth.status }));
    // IELTS Atlas (public/ielts/) is a personal-use question bank: anonymous visitors must never reach it
    for (const q of ['/ielts/index.html', '/ielts/lifeos-stats.json', '/ielts/assets/generated/reading-exams/manifest.js']) {
      const an = await w16hop(worker, q, null);
      check(`worker: anonymous ${q} -> login page`, !an.looping && an.chain[1] === '/design/login-page.html' && /id="fEmail"/.test(an.text), JSON.stringify(an.chain));
    }
    if (fs.existsSync(path.join(ROOT, 'public', 'ielts', 'index.html'))) {
      const ie = await w16hop(worker, '/ielts/index.html', c16);
      check('worker: with a session /ielts/ serves the Persian IELTS app', ie.status === 200 && /i18n-fa\.js/.test(ie.text), JSON.stringify({ chain: ie.chain, status: ie.status }));
    }
    const w16gateLine = "const isPublic = /^\\/design\\/login-page(\\.html)?$/.test(url.pathname)";
    const srcs = require('./load-worker').workerSources();
    if (!srcs['worker.js'].includes(w16gateLine)) throw new Error('the isPublic line changed shape — update this guard');
    const w16broken = (await require('./load-worker').loadWorkerModule(x => ({ ...x, 'worker.js': x['worker.js'].replace(w16gateLine, "const isPublic = /^\\/design\\/login-page\\.html$/.test(url.pathname)") }))).default;
    const w16loop = await w16hop(w16broken, '/newtab.html', null);
    check('[W16] teeth: a gate that only knows /design/login-page.html loops every anonymous visitor',
      w16loop.looping, JSON.stringify(w16loop.chain));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
