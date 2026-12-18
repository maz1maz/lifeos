// In-process stand-ins for the My Atlas bindings, used by test/atlas-smoke.js and test/worker-host.js:
//  - makeSqliteD1(): a real SQLite database (node:sqlite) behind the D1 prepared-statement API, with the
//    migrations in cloudflare/migrations/ applied, so the atlas SQL runs against a real engine.
//  - makeR2(): an in-memory R2 bucket (put/get with ranges/head/delete).
const fs = require('fs');
const path = require('path');

function loadSqlite() {
  // node:sqlite prints one ExperimentalWarning on first use; keep test output clean
  const orig = process.emitWarning;
  process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : orig.call(process, w, ...a));
  try { return require('node:sqlite'); } finally { process.emitWarning = orig; }
}

function makeSqliteD1(file = ':memory:') {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file);
  const dir = path.join(__dirname, '..', 'cloudflare', 'migrations');
  db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY)');
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.sql')).sort()) {
    if (db.prepare('SELECT name FROM d1_migrations WHERE name=?').get(f)) continue;
    db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
  }
  const plain = r => (r ? { ...r } : null);
  const fix = p => p.map(v => (v === undefined ? (() => { throw new Error('D1_TYPE_ERROR: undefined bind'); })() : typeof v === 'boolean' ? (v ? 1 : 0) : v));
  function stmt(sql, params = []) {
    return {
      _sql: sql, _params: params,
      bind(...p) { return stmt(sql, fix(p)); },
      async first(col) { const r = plain(db.prepare(sql).get(...params)); return col && r ? r[col] : r; },
      async all() { return { results: db.prepare(sql).all(...params).map(plain), success: true }; },
      async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(r.changes) } }; },
      _exec() { return /^\s*(SELECT|WITH)/i.test(sql) ? { results: db.prepare(sql).all(...params).map(plain), success: true } : (db.prepare(sql).run(...params), { results: [], success: true }); },
    };
  }
  return {
    _db: db,
    prepare(sql) { return stmt(sql); },
    async batch(list) {
      db.exec('BEGIN');
      try { const out = list.map(s => s._exec()); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    async exec(sql) { db.exec(sql); return { count: 1 }; },
  };
}

function makeR2() {
  const store = new Map();
  const toBytes = async v => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(await new Response(v).arrayBuffer()));
  return {
    _store: store,
    async put(key, value, opts = {}) { const bytes = await toBytes(value); store.set(key, { bytes, httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} }); return { key, size: bytes.length }; },
    async head(key) { const o = store.get(key); return o ? { key, size: o.bytes.length, httpMetadata: o.httpMetadata, httpEtag: '"' + o.bytes.length + '"' } : null; },
    async get(key, opts = {}) {
      const o = store.get(key); if (!o) return null;
      let bytes = o.bytes, range;
      if (opts.range) {
        const off = opts.range.suffix != null ? Math.max(0, o.bytes.length - opts.range.suffix) : opts.range.offset || 0;
        const len = opts.range.length != null ? opts.range.length : o.bytes.length - off;
        bytes = o.bytes.subarray(off, off + len); range = { offset: off, length: bytes.length };
      }
      return { key, size: o.bytes.length, body: bytes, range, httpMetadata: o.httpMetadata, httpEtag: '"' + o.bytes.length + '"', arrayBuffer: async () => bytes.slice().buffer };
    },
    async delete(key) { for (const k of [].concat(key)) store.delete(k); },
  };
}

module.exports = { makeSqliteD1, makeR2 };
