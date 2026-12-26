// Renders data-heavy React components to HTML in Node (esbuild bundle + react-dom/server) with real-looking data.
// Catches what the other suites can't: a component that throws while rendering (the page then stays blank/black),
// e.g. a variable removed in one place and still used in another. No browser needed, so it runs in CI before deploy.
const path = require('path');
const fs = require('fs');
const os = require('os');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed++; console.log('  ✓', name); } else { failed++; console.error('  ✗', name, detail ? `— ${detail}` : ''); } };

(async () => {
  console.log('\n[render] React components render with data');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifeos-render-'));
  const entry = path.join(dir, 'entry.jsx');
  fs.writeFileSync(entry, `
    import { renderToString } from 'react-dom/server';
    import { createElement as h } from 'react';
    import { FunOverview, PfTrend } from ${JSON.stringify(path.join(ROOT, 'src/today/src/fun.jsx'))};
    import { BetFields, betBody } from ${JSON.stringify(path.join(ROOT, 'src/today/src/finance.jsx'))};
    export { renderToString, h, FunOverview, PfTrend, BetFields, betBody };
  `);
  const out = path.join(dir, 'bundle.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty', '.woff2': 'empty' },
    nodePaths: [path.join(ROOT, 'node_modules')], define: { 'import.meta.env.DEV': 'false' },
  });
  global.window = global.window || { location: { search: '' }, matchMedia: () => ({ matches: false }) };
  global.localStorage = { getItem: () => null, setItem: () => {} };
  const { renderToString, h, FunOverview, PfTrend, BetFields, betBody } = require(out);

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(new Date());
  const day = n => { const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  const poker = [[40, 5e6, 9e6], [20, 6e6, 2e6], [9, 4e6, 12e6], [2, 5e6, 1e6]].map(([n, i, o], k) => ({ id: 'p' + k, date: day(n), buyIn: i, cashOut: o, createdAt: k }));
  const bet = [[30, 100, 160], [5, 160, 90]].map(([n, s, b], k) => ({ id: 'b' + k, date: day(n), start: s, deposit: 0, withdraw: 0, balance: b, result: b - s, usdRate: 1000000 }));
  const monthStart = today.slice(0, 8) + '01';
  const betRial = [[25, 5e7, 8e7, 0, 0], [4, 8e7, 6e7, 1e7, 5e6]].map(([n, s, b, dep, wd], k) => ({ id: 'r' + k, date: day(n), start: s, deposit: dep, withdraw: wd, balance: b, result: b - s - dep + wd, currency: 'IRR' }));
  for (const mode of ['all', 'poker', 'bet', 'betr']) {
    for (const [label, p, b, r] of [['poker + both bets', poker, bet, betRial], ['poker + dollar bet', poker, bet, []], ['rial bet only', [], [], betRial], ['poker only', poker, [], []], ['nothing', [], [], []]]) {
      let html = '', err = '';
      try { html = renderToString(h(FunOverview, { poker: p, bet: b, betRial: r, usdRate: 1000000, monthFrom: monthStart, monthTo: today, mode })); } catch (e) { err = e.stack || e.message; }
      check(`FunOverview renders · ${mode} · ${label}`, !err && html.length > 50, err.split('\n').slice(0, 3).join(' | '));
    }
  }
  // a past month (ranges count back from its end)
  { let err = ''; try { renderToString(h(FunOverview, { poker, bet, usdRate: 1000000, monthFrom: day(60), monthTo: day(35), mode: 'all' })); } catch (e) { err = e.message; } check('FunOverview renders for a past month', !err, err); }
  const snaps = [5, 3, 1, 0].map(n => ({ date: day(n), value: 1e9 + n * 1e7, cost: 9e8, est: n > 1 }));
  for (const to of [undefined, day(2)]) { let err = ''; try { renderToString(h(PfTrend, { snaps, to })); } catch (e) { err = e.message; } check(`PfTrend renders${to ? ' (past month)' : ''}`, !err, err); }

  // rial bet form: amounts can be typed in toman; always stored in rial. The dollar form has no unit switch.
  {
    const form = o => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
    const t = betBody(form({ unit: 'toman', date: '2026-12-02', start: '', deposit: '29800000', withdraw: '', balance: '29800000', note: '' }));
    check('bet form: toman ×10 → rial, an empty «داشتم» is left out', t.deposit === 298000000 && t.balance === 298000000 && t.withdraw === 0 && t.start === undefined, JSON.stringify(t));
    const r = betBody(form({ unit: 'rial', start: '5', deposit: '0', withdraw: '0', balance: '298000000' })), d = betBody(form({ start: '100', deposit: '', withdraw: '', balance: '120.5' }));
    check('bet form: rial and dollar amounts are stored as typed', r.balance === 298000000 && r.start === 5 && d.balance === 120.5 && d.start === 100, JSON.stringify([r, d]));
    const get = global.localStorage.getItem; global.localStorage.getItem = () => 'toman';
    const irr = renderToString(h(BetFields, { cur: 'IRR', row: { start: 298000000 } })), usd = renderToString(h(BetFields, { cur: 'USD', row: { start: 120 } }));
    global.localStorage.getItem = get;
    check('bet form: a stored rial amount is prefilled in toman; no unit switch for dollars', /value="29,800,000"/.test(irr) && /name="unit"/.test(irr) && /value="120"/.test(usd) && !/name="unit"/.test(usd), irr.slice(0, 300));
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nRender smoke: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
