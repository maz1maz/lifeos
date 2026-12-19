// My Atlas offline drafts: memories written without a connection wait here
// (this device's localStorage only — never the service worker cache) and are
// sent later with their client_key, so the server never stores one twice.
import { api } from './life-core';

const KEY = 'lifeos-atlas-outbox', DRAFT = 'lifeos-atlas-memdraft', EVT = 'lifeos:atlas-outbox';
const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const write = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };

export const pending = () => (read(KEY) || []).filter(x => x && x.client_key && x.body);
const save = list => { write(KEY, list.length ? list : null); window.dispatchEvent(new Event(EVT)); };

// a network failure (offline, DNS, dropped) — not a validation error from the server
export const isNetworkError = e => !navigator.onLine || e instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(e?.message || '');

export const enqueue = (client_key, body) => {
  const list = pending().filter(x => x.client_key !== client_key);
  list.push({ client_key, body, queued_at: new Date().toISOString() });
  save(list);
};
export const drop = client_key => save(pending().filter(x => x.client_key !== client_key));

let flushing = null;
// send every waiting memory; keeps the ones that still fail
export const flush = () => flushing || (flushing = (async () => {
  let sent = 0, error = '';
  for (const it of pending()) {
    try {
      await api('/api/admin/atlas/memories', { method: 'POST', body: JSON.stringify({ ...it.body, client_key: it.client_key }) });
      drop(it.client_key); sent++;
    } catch (e) {
      if (isNetworkError(e)) break;          // still offline: try again later
      error = e.message;                     // the server refused this one: leave it for the user to see
    }
  }
  flushing = null;
  return { sent, left: pending().length, error };
})());

export const onOutbox = fn => { window.addEventListener(EVT, fn); return () => window.removeEventListener(EVT, fn); };

// the unsent text of a new memory that is still open in the editor
export const loadDraft = () => read(DRAFT);
export const saveDraft = m => write(DRAFT, m);
export const clearDraft = () => write(DRAFT, null);
