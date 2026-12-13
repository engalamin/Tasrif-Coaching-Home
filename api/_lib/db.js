'use strict';
// Database adapter: Supabase (PostgREST) in production, JSON file for local dev/tests.
const fs = require('fs');
const path = require('path');

function supabaseAdapter(url, key) {
  const base = url.replace(/\/+$/, '') + '/rest/v1';
  const hdr = { apikey: key, 'Content-Type': 'application/json' };
  if (key.startsWith('eyJ')) hdr.Authorization = 'Bearer ' + key;
  async function call(method, p, body, extra) {
    const r = await fetch(base + p, { method, headers: Object.assign({}, hdr, extra || {}), body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await r.text();
    if (!r.ok) { const e = new Error('db_error ' + r.status + ' ' + t.slice(0, 200)); e.db = true; throw e; }
    return t ? JSON.parse(t) : null;
  }
  const enc = encodeURIComponent;
  return {
    kind: 'supabase',
    async list(col, o) {
      o = o || {};
      const out = []; let off = 0; const page = 1000;
      for (;;) {
        let q = '/docs?select=id,data&col=eq.' + enc(col);
        if (o.where) for (const k of Object.keys(o.where)) q += '&data->>' + k + '=eq.' + enc(String(o.where[k]));
        if (o.idGte) q += '&id=gte.' + enc(o.idGte);
        if (o.idLte) q += '&id=lte.' + enc(o.idLte);
        q += '&order=id.asc&limit=' + page + '&offset=' + off;
        const rows = await call('GET', q);
        for (const r of rows) out.push({ id: r.id, data: r.data });
        if (rows.length < page) break;
        off += page;
        if (o.limit && out.length >= o.limit) break;
      }
      return o.limit ? out.slice(0, o.limit) : out;
    },
    async get(col, id) {
      const rows = await call('GET', '/docs?select=data&col=eq.' + enc(col) + '&id=eq.' + enc(id) + '&limit=1');
      return rows && rows[0] ? rows[0].data : null;
    },
    async put(col, id, data) {
      await call('POST', '/docs?on_conflict=col,id', [{ col, id, data, updated_at: new Date().toISOString() }], { Prefer: 'resolution=merge-duplicates,return=minimal' });
    },
    async putMany(items) {
      for (let i = 0; i < items.length; i += 200) {
        await call('POST', '/docs?on_conflict=col,id', items.slice(i, i + 200).map(x => ({ col: x.col, id: x.id, data: x.data, updated_at: new Date().toISOString() })), { Prefer: 'resolution=merge-duplicates,return=minimal' });
      }
    },
    async del(col, id) { await call('DELETE', '/docs?col=eq.' + enc(col) + '&id=eq.' + enc(id), undefined, { Prefer: 'return=minimal' }); },
    async delOlder(col, iso) { await call('DELETE', '/docs?col=eq.' + enc(col) + '&updated_at=lt.' + enc(iso), undefined, { Prefer: 'return=minimal' }); },
    async next(k) {
      try {
        const v = await call('POST', '/rpc/next_counter', { k });
        return Number(v);
      } catch (e) {
        const cur = (await this.get('counters', 'main')) || {};
        cur[k] = (cur[k] || 0) + 1;
        await this.put('counters', 'main', cur);
        return cur[k];
      }
    },
    async setCounter(k, n) {
      try { await call('POST', '/rpc/set_counter', { k, n }); }
      catch (e) { const cur = (await this.get('counters', 'main')) || {}; cur[k] = Math.max(cur[k] || 0, n); await this.put('counters', 'main', cur); }
    }
  };
}

function fileAdapter(file) {
  let T = { docs: {}, counters: {} };
  try { T = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
  const flush = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(T)); };
  const key = (c, i) => c + '\u0001' + i;
  return {
    kind: 'file',
    async list(col, o) {
      o = o || {};
      let rows = [];
      for (const k of Object.keys(T.docs)) {
        const [c, id] = k.split('\u0001');
        if (c !== col) continue;
        const d = T.docs[k].data;
        if (o.where && !Object.keys(o.where).every(w => String(d[w]) === String(o.where[w]))) continue;
        if (o.idGte && id < o.idGte) continue;
        if (o.idLte && id > o.idLte) continue;
        rows.push({ id, data: JSON.parse(JSON.stringify(d)) });
      }
      rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return o.limit ? rows.slice(0, o.limit) : rows;
    },
    async get(col, id) { const r = T.docs[key(col, id)]; return r ? JSON.parse(JSON.stringify(r.data)) : null; },
    async put(col, id, data) { T.docs[key(col, id)] = { data: JSON.parse(JSON.stringify(data)), t: Date.now() }; flush(); },
    async putMany(items) { for (const x of items) T.docs[key(x.col, x.id)] = { data: JSON.parse(JSON.stringify(x.data)), t: Date.now() }; flush(); },
    async del(col, id) { delete T.docs[key(col, id)]; flush(); },
    async delOlder(col, iso) { const lim = Date.parse(iso); for (const k of Object.keys(T.docs)) if (k.split('\u0001')[0] === col && T.docs[k].t < lim) delete T.docs[k]; flush(); },
    async next(k) { T.counters[k] = (T.counters[k] || 0) + 1; flush(); return T.counters[k]; },
    async setCounter(k, n) { T.counters[k] = Math.max(T.counters[k] || 0, n); flush(); }
  };
}

let inst = null;
function getDb() {
  if (inst) return inst;
  const prod = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) inst = supabaseAdapter(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  else if (!prod && process.env.DB_FILE) inst = fileAdapter(process.env.DB_FILE);
  else throw new Error('Database not configured (set SUPABASE_URL and SUPABASE_SERVICE_KEY)');
  return inst;
}
function resetDb() { inst = null; }
module.exports = { getDb, resetDb };
