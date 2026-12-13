'use strict';
const crypto = require('crypto');
const { getDb } = require('./_lib/db');
const A = require('./_lib/auth');
const P = require('./_lib/policy');
const L = require('./_lib/logic');

const MAX_BODY = 4.4 * 1024 * 1024;
const MAX_FILE = 3 * 1000 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const J = o => JSON.stringify(o);

class HttpError extends Error { constructor(code, msg, extra) { super(msg); this.code = code; this.extra = extra; } }
const bad = (m, x) => new HttpError(400, m, x);
const forbidden = m => new HttpError(403, m || 'Not allowed');

function send(res, code, obj, headers) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (headers) for (const k of Object.keys(headers)) res.setHeader(k, headers[k]);
  res.end(J(obj));
}
async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') return JSON.parse(req.body);
    if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString('utf8'));
    return req.body;
  }
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw new HttpError(413, 'Request too large'); chunks.push(c); }
  const t = Buffer.concat(chunks).toString('utf8');
  return t ? JSON.parse(t) : {};
}
const isSecure = req => !/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(String(req.headers.host || ''));
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || 'ip').split(',')[0].trim().slice(0, 60).replace(/[^A-Za-z0-9.:_-]/g, '_');
const pub = u => ({ username: u.username, role: u.role, name: u.name || '', studentId: u.studentId || null, disabled: !!u.disabled, mustChange: !!u.mustChange, createdAt: u.createdAt || null, lastLogin: u.lastLogin || null });

async function audit(db, user, action, detail) {
  try {
    const id = new Date().toISOString().replace(/[-:.TZ]/g, '') + '-' + A.randomId().slice(0, 6);
    await db.put('audit', id, { ts: new Date().toISOString(), by: user ? user.username : '-', role: user ? user.role : '-', action, detail: String(detail || '').slice(0, 300) });
  } catch (e) { /* never block on audit */ }
}

// ---------- login throttling ----------
async function lockedFor(db, key) {
  const d = await db.get('loginattempts', key);
  return d && d.until && d.until > Date.now() ? d.until : 0;
}
async function bump(db, key, limit) {
  const now = Date.now();
  let d = (await db.get('loginattempts', key)) || { n: 0, first: now };
  if (now - d.first > LOCK_MS) d = { n: 0, first: now };
  d.n++;
  if (d.n >= limit) d.until = now + LOCK_MS;
  await db.put('loginattempts', key, d);
}

async function authed(req, db) {
  const tok = A.parseCookies(req.headers.cookie).tch_session;
  const t = tok && A.readToken(tok);
  if (!t) throw new HttpError(401, 'Please sign in');
  const u = await db.get('users', t.u);
  if (!u || u.disabled || (u.tv || 0) !== t.tv || u.role !== t.r) throw new HttpError(401, 'Please sign in again');
  return u;
}

function sanitizeName(n) { return String(n || '').replace(/[^\w.\- ()]/g, '_').slice(0, 80) || 'file'; }
const MAGIC = [
  ['image/jpeg', b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/png', b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ['image/webp', b => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP'],
  ['application/pdf', b => b.slice(0, 5).toString() === '%PDF-']
];
function sniff(buf) { for (const [m, f] of MAGIC) if (buf.length > 12 && f(buf)) return m; return null; }

async function delBlob(db, id, kind) { const b = typeof id === 'string' ? await db.get('blobs', id) : null; if (b && b.kind === kind) await db.del('blobs', id); }
async function allUsersByStudent(db) { const rows = await db.list('users'); const m = {}; rows.forEach(r => { if (r.data.studentId) m[r.data.studentId] = r.data; }); return m; }

// ---------- handlers ----------
const H = {};

H.status = async (ctx) => {
  const admins = await ctx.db.list('users', { where: { role: 'admin' }, limit: 1 });
  const s = (await ctx.db.get('settings', 'main')) || {};
  return { setupNeeded: admins.length === 0, name: s.name || 'Tasrif Coaching Home', logo: s.logo || '' };
};

H.setup = async (ctx, b) => {
  const { db } = ctx;
  const admins = await db.list('users', { where: { role: 'admin' }, limit: 1 });
  if (admins.length) throw forbidden('Setup already done');
  if (await lockedFor(db, 'ip:setup:' + ctx.ip)) throw new HttpError(429, 'Too many attempts. Try again later.');
  const want = process.env.SETUP_KEY || (process.env.VERCEL || process.env.NODE_ENV === 'production' ? '' : 'dev-setup');
  if (!want) throw new HttpError(500, 'SETUP_KEY is not configured on the server');
  const a = Buffer.from(String(b.setupKey || '')), w = Buffer.from(want);
  if (a.length !== w.length || !crypto.timingSafeEqual(a, w)) { await bump(db, 'ip:setup:' + ctx.ip, 10); throw forbidden('Wrong setup key'); }
  const username = A.normUser(b.username);
  if (!A.validUser(username)) throw bad('Username: 3-30 letters/numbers (a-z 0-9 . _ -)');
  if (!A.validPass(b.password)) throw bad('Password must be at least 8 characters');
  const u = { username, role: 'admin', name: String(b.name || 'Admin').slice(0, 60), hash: A.hashPassword(b.password), tv: 0, createdAt: new Date().toISOString(), mustChange: false };
  await db.put('users', username, u);
  const s = (await db.get('settings', 'main'));
  if (!s) await db.put('settings', 'main', { name: String(b.coaching || 'Tasrif Coaching Home').slice(0, 80), lang: 'en' });
  await audit(db, u, 'setup', 'first admin created');
  return { ok: true };
};

H.login = async (ctx, b) => {
  const { db } = ctx;
  const username = A.normUser(b.username), pw = String(b.password == null ? '' : b.password);
  const uk = 'u:' + username.slice(0, 40).replace(/[^a-z0-9._-]/g, '_'), ik = 'ip:' + ctx.ip;
  if (await lockedFor(db, uk) || await lockedFor(db, ik)) throw new HttpError(429, 'Too many failed attempts. Please wait 15 minutes and try again.');
  const u = A.validUser(username) ? await db.get('users', username) : null;
  const ok = A.verifyPassword(pw, u ? u.hash : A.DUMMY) && u && !u.disabled;
  if (!ok) {
    await bump(db, uk, 6); await bump(db, ik, 40);
    await audit(db, null, 'login_failed', username.slice(0, 40));
    throw new HttpError(401, 'Wrong user ID or password');
  }
  await db.del('loginattempts', uk);
  const fresh = await db.get('users', username);
  if (!fresh || fresh.disabled || (fresh.tv || 0) !== (u.tv || 0)) throw new HttpError(401, 'Wrong user ID or password');
  fresh.lastLogin = new Date().toISOString();
  await db.put('users', username, fresh);
  await audit(db, u, 'login', '');
  ctx.setCookie(A.cookieHeader(A.makeToken(u), isSecure(ctx.req), A.SESSION_SECS));
  return { user: pub(u) };
};

H.logout = async (ctx) => { ctx.setCookie(A.cookieHeader('', isSecure(ctx.req), 0)); return { ok: true }; };
H.me = async (ctx) => ({ user: pub(ctx.user), today: L.todayISO() });

H.changePassword = async (ctx, b) => {
  const u = ctx.user, ck = 'u:' + u.username;
  if (await lockedFor(ctx.db, ck)) throw new HttpError(429, 'Too many attempts. Please wait 15 minutes.');
  if (!A.verifyPassword(String(b.old || ''), u.hash)) { await bump(ctx.db, ck, 6); throw bad('Current password is wrong'); }
  if (!A.validPass(b.new)) throw bad('New password must be at least 8 characters');
  if (b.new === b.old) throw bad('New password must be different');
  u.hash = A.hashPassword(b.new); u.tv = (u.tv || 0) + 1; u.mustChange = false;
  await ctx.db.put('users', u.username, u);
  await audit(ctx.db, u, 'password_changed', '');
  ctx.setCookie(A.cookieHeader(A.makeToken(u), isSecure(ctx.req), A.SESSION_SECS));
  return { ok: true };
};

const staffOnly = ctx => { if (ctx.user.role !== 'admin' && ctx.user.role !== 'staff') throw forbidden(); };
const adminOnly = ctx => { if (ctx.user.role !== 'admin') throw forbidden('Admin only'); };
const toMap = rows => { const o = {}; rows.forEach(r => { o[r.id] = r.data; }); return o; };

H.load = async (ctx, b) => {
  staffOnly(ctx); const { db, user } = ctx; const part = b.part;
  if (part === 'core') {
    const [settings, batches, students, exams, homework] = await Promise.all([db.get('settings', 'main'), db.list('batches'), db.list('students'), db.list('exams'), db.list('homework')]);
    return { settings: settings || {}, batches: toMap(batches), students: toMap(students), exams: toMap(exams), homework: toMap(homework) };
  }
  if (part === 'money') {
    const [payments, marks, submissions] = await Promise.all([db.list('payments'), db.list('marks'), db.list('submissions')]);
    const out = { payments: toMap(payments), marks: toMap(marks), submissions: toMap(submissions) };
    if (user.role === 'admin') out.expenses = toMap(await db.list('expenses'));
    return out;
  }
  if (part === 'att') {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(b.from || '') ? b.from : '0000-00-00';
    const to = /^\d{4}-\d{2}-\d{2}$/.test(b.to || '') ? b.to : '9999-99-99';
    return { attendance: toMap(await db.list('attendance', { idGte: from, idLte: to + '|~' })) };
  }
  throw bad('Unknown part');
};

H.photos = async (ctx, b) => {
  staffOnly(ctx);
  const ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 60).filter(x => typeof x === 'string' && P.ID_RE.test(x));
  const rows = await Promise.all(ids.map(id => ctx.db.get('photos', id)));
  const out = {}; ids.forEach((id, i) => { if (rows[i]) out[id] = rows[i].d; });
  return { photos: out };
};

H.next = async (ctx, b) => {
  staffOnly(ctx);
  if (!['pay', 'stu', 'vch'].includes(b.k)) throw bad('bad counter');
  if (b.k === 'vch') adminOnly(ctx);
  return { n: await ctx.db.next(b.k) };
};
H.setCounters = async (ctx, b) => {
  adminOnly(ctx);
  for (const k of ['pay', 'stu', 'vch']) { const n = Math.floor(L.num(b[k])); if (n > 0) await ctx.db.setCounter(k, n); }
  return { ok: true };
};

H.sync = async (ctx, b) => {
  staffOnly(ctx); const { db, user } = ctx;
  const ops = Array.isArray(b.ops) ? b.ops : null;
  if (!ops || !ops.length || ops.length > 100) throw bad('1-100 operations per request');
  const seen = new Set();
  for (const o of ops) { const k = o.c + '|' + o.id; if (seen.has(k)) throw bad('duplicate operation'); seen.add(k); }
  const olds = await Promise.all(ops.map(o => (P.SYNC_COLS.includes(o.c) && typeof o.id === 'string' && P.ID_RE.test(o.id)) ? db.get(o.c, o.id) : null));
  const denied = [], plan = [];
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    const doc = o.doc === undefined ? null : o.doc;
    const r = await P.check(db, user, o.c, o.id, doc === null ? null : JSON.parse(JSON.stringify(doc)), olds[i]);
    if (r.err) denied.push({ c: o.c, id: o.id, err: r.err }); else plan.push({ c: o.c, id: o.id, doc: r.doc, old: olds[i] });
  }
  if (denied.length) { await audit(db, user, 'denied', denied.slice(0, 3).map(d => d.c + ':' + d.err).join('; ')); throw new HttpError(403, denied[0].err, { denied }); }
  const puts = plan.filter(p => p.doc !== null).map(p => ({ col: p.c, id: p.id, data: p.doc }));
  if (puts.length) await db.putMany(puts);
  for (const p of plan) if (p.doc === null) {
    await db.del(p.c, p.id);
    if (p.c === 'homework') { // remove its submissions + files
      const subs = await db.list('submissions', { where: { hwId: p.id } });
      for (const s of subs) { for (const f of (s.data.files || [])) await delBlob(db, f.id, 'sub'); await db.del('submissions', s.id); }
      for (const f of ((p.old && p.old.files) || [])) await delBlob(db, f.id, 'hw');
    }
  }
  const NOISY = ['marks', 'attendance', 'photos', 'submissions'];
  let noisy = 0;
  for (const p of plan) {
    if (NOISY.includes(p.c)) { noisy++; continue; }
    const kind = p.doc === null ? 'delete' : p.old ? 'update' : 'create';
    let d = p.c + ' ' + kind + ' ' + p.id;
    if (p.c === 'students' && p.doc) {
      if (p.old && L.num(p.old.discount) !== L.num(p.doc.discount)) d += ' DISCOUNT ' + L.num(p.old.discount) + '→' + L.num(p.doc.discount);
      if (!p.old && L.num(p.doc.discount)) d += ' DISCOUNT 0→' + L.num(p.doc.discount);
      if (p.old && L.num(p.old.monthlyFee) !== L.num(p.doc.monthlyFee)) d += ' FEE ' + L.num(p.old.monthlyFee) + '→' + L.num(p.doc.monthlyFee);
      d += ' (' + String(p.doc.name || '').slice(0, 30) + ')';
    }
    if (p.c === 'payments' && p.doc) d += ' ৳' + L.num(p.doc.amount);
    if (p.c === 'exams' && p.doc && p.old && p.old.published !== p.doc.published) d += ' published=' + !!p.doc.published;
    await audit(db, user, 'data', d);
  }
  if (noisy) await audit(db, user, 'data', noisy + ' marks/attendance/photo/review record(s) saved');
  return { ok: true, n: plan.length };
};

// ---------- users (admin) ----------
H.users = async (ctx) => { adminOnly(ctx); return { users: (await ctx.db.list('users')).map(r => pub(r.data)).sort((a, b) => a.username < b.username ? -1 : 1) }; };

async function createUser(db, by, o) {
  const username = A.normUser(o.username);
  if (!A.validUser(username)) throw bad('User ID: 3-30 characters (a-z, 0-9, dot, dash, underscore)');
  if (!['admin', 'staff', 'student'].includes(o.role)) throw bad('Bad role');
  if (await db.get('users', username)) throw bad('This user ID already exists');
  const password = o.password ? String(o.password) : A.randomPassword();
  if (!A.validPass(password)) throw bad('Password must be at least 8 characters');
  const u = { username, role: o.role, name: String(o.name || '').slice(0, 60), hash: A.hashPassword(password), tv: 0, mustChange: true, createdAt: new Date().toISOString(), createdBy: by.username };
  if (o.role === 'student') u.studentId = o.studentId;
  await db.put('users', username, u);
  await audit(db, by, 'user_created', username + ' (' + o.role + ')');
  return { username, password };
}
H.userCreate = async (ctx, b) => {
  adminOnly(ctx);
  if (b.role === 'student') {
    const s = typeof b.studentId === 'string' ? await ctx.db.get('students', b.studentId) : null;
    if (!s) throw bad('Student not found');
    if ((await ctx.db.list('users', { where: { studentId: b.studentId } })).length) throw bad('This student already has a login');
    if (!b.name) b.name = s.name;
  }
  return await createUser(ctx.db, ctx.user, b);
};
H.userReset = async (ctx, b) => {
  adminOnly(ctx);
  const u = await ctx.db.get('users', A.normUser(b.username));
  if (!u) throw bad('User not found');
  const password = b.password ? String(b.password) : A.randomPassword();
  if (!A.validPass(password)) throw bad('Password must be at least 8 characters');
  u.hash = A.hashPassword(password); u.tv = (u.tv || 0) + 1; u.mustChange = true;
  await ctx.db.put('users', u.username, u);
  await ctx.db.del('loginattempts', 'u:' + u.username);
  await audit(ctx.db, ctx.user, 'password_reset', u.username);
  return { username: u.username, password };
};
H.userSet = async (ctx, b) => {
  adminOnly(ctx);
  const u = await ctx.db.get('users', A.normUser(b.username));
  if (!u) throw bad('User not found');
  if (u.username === ctx.user.username && b.disabled) throw bad('You cannot disable yourself');
  if (b.name !== undefined) u.name = String(b.name).slice(0, 60);
  if (b.disabled !== undefined) { u.disabled = !!b.disabled; u.tv = (u.tv || 0) + 1; }
  await ctx.db.put('users', u.username, u);
  await audit(ctx.db, ctx.user, 'user_updated', u.username + (b.disabled !== undefined ? (u.disabled ? ' disabled' : ' enabled') : ''));
  return { user: pub(u) };
};
H.userDelete = async (ctx, b) => {
  adminOnly(ctx);
  const username = A.normUser(b.username);
  if (username === ctx.user.username) throw bad('You cannot delete yourself');
  const u = await ctx.db.get('users', username);
  if (!u) throw bad('User not found');
  await ctx.db.del('users', username);
  await audit(ctx.db, ctx.user, 'user_deleted', username);
  return { ok: true };
};
H.bulkStudentLogins = async (ctx, b) => {
  adminOnly(ctx); const { db } = ctx;
  const students = (await db.list('students')).map(r => r.data).filter(s => s.active !== false);
  const have = await allUsersByStudent(db);
  const wanted = Array.isArray(b.studentIds) ? new Set(b.studentIds) : null;
  const out = [];
  for (const s of students) {
    if (have[s.id] || (wanted && !wanted.has(s.id))) continue;
    let base = String(s.roll || s.name || 'student').toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (base.length < 3) base = ('stu' + base);
    base = base.slice(0, 24);
    let username = base, i = 1;
    while (await db.get('users', username)) { username = base + '.' + (++i); if (i > 50) { username = 's' + A.randomId().slice(0, 8); break; } }
    const r = await createUser(db, ctx.user, { username, role: 'student', studentId: s.id, name: s.name });
    out.push({ studentId: s.id, name: s.name, roll: s.roll || '', username: r.username, password: r.password });
  }
  return { created: out };
};
H.audit = async (ctx, b) => {
  adminOnly(ctx);
  const since = new Date(Date.now() - 90 * 86400e3).toISOString().replace(/[-:.TZ]/g, '');
  const rows = await ctx.db.list('audit', { idGte: since });
  return { audit: rows.slice(-400).reverse().map(r => r.data) };
};

// ---------- files ----------
H.uploadFile = async (ctx, b) => {
  const { db, user } = ctx;
  const kind = b.kind;
  if (kind === 'hw') { staffOnly(ctx); } else if (kind === 'sub') { if (user.role !== 'student') throw forbidden(); } else throw bad('bad kind');
  if (typeof b.d !== 'string' || b.d.length > MAX_FILE * 4 / 3 + 100) throw bad('File too large (max 3 MB)');
  const buf = Buffer.from(b.d, 'base64');
  if (!buf.length || buf.length > MAX_FILE) throw bad('File too large (max 3 MB)');
  const mime = sniff(buf);
  if (!mime) throw bad('Only JPG, PNG, WEBP images or PDF files are allowed');
  const rec = { kind, name: sanitizeName(b.name), mime, size: buf.length, d: b.d, owner: user.username, ts: new Date().toISOString() };
  if (kind === 'sub') {
    const key = 'up:' + user.studentId + ':' + L.todayISO();
    const q = (await db.get('loginattempts', key)) || { n: 0 };
    if (q.n >= 20) throw new HttpError(429, 'Daily upload limit reached');
    q.n++; q.first = Date.now(); await db.put('loginattempts', key, q);
    rec.studentId = user.studentId;
  } else { rec.batchId = String(b.batchId || ''); if (!(await db.get('batches', rec.batchId))) throw bad('Batch not found'); }
  const id = A.randomId() + A.randomId();
  await db.put('blobs', id, rec);
  return { file: { id, name: rec.name, size: rec.size, mime } };
};

async function download(ctx, id, res) {
  const { db, user } = ctx;
  if (!/^[a-f0-9]{36}$/.test(id)) throw bad('bad id');
  const f = await db.get('blobs', id);
  if (!f) throw new HttpError(404, 'Not found');
  if (user.role === 'student') {
    const me = await db.get('students', user.studentId);
    const okSub = f.kind === 'sub' && f.studentId === user.studentId;
    const okHw = f.kind === 'hw' && me && f.batchId === me.batchId;
    if (!okSub && !okHw) throw new HttpError(404, 'Not found');
  }
  const buf = Buffer.from(f.d, 'base64');
  res.statusCode = 200;
  res.setHeader('Content-Type', f.mime);
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Content-Disposition', (f.mime === 'application/pdf' ? 'attachment' : 'inline') + '; filename="' + f.name.replace(/"/g, '') + '"');
  res.end(buf);
}

// ---------- student portal ----------
H.portal = async (ctx) => {
  const { db, user } = ctx;
  if (user.role !== 'student') throw forbidden();
  const s = await db.get('students', user.studentId);
  if (!s) throw new HttpError(404, 'Your student record was not found. Please contact the office.');
  const [settings, batch, pays, exams, hws, subs] = await Promise.all([
    db.get('settings', 'main'), db.get('batches', s.batchId),
    db.list('payments', { where: { studentId: s.id } }),
    db.list('exams', { where: { batchId: s.batchId } }),
    db.list('homework', { where: { batchId: s.batchId } }),
    db.list('submissions', { where: { studentId: s.id } })
  ]);
  const payments = pays.map(r => r.data);
  const st = L.statement(s, payments);
  const receipts = {};
  payments.forEach(p => { const k = p.no || p.id; (receipts[k] = receipts[k] || { no: p.no, date: p.date, method: p.method || '', note: p.note || '', total: 0, items: [] }); receipts[k].total += L.num(p.amount); receipts[k].items.push({ month: p.month, amount: L.num(p.amount) }); });
  const examList = exams.map(r => r.data).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const schedule = examList.map(e => ({ id: e.id, name: e.name, date: e.date, time: e.time || '', room: e.room || '', syllabus: e.syllabus || '', subjects: (e.subjects || []).map(x => ({ name: x.name, full: L.num(x.full) })) }));
  const results = [];
  for (const e of examList.filter(x => x.published)) {
    const mks = await db.list('marks', { where: { examId: e.id } });
    const by = {}; mks.forEach(m => { by[m.data.studentId] = m.data.v; });
    const classmates = (await db.list('students', { where: { batchId: e.batchId } })).map(r => r.data);
    const r = L.examResult(e, by[s.id]);
    if (!r.entered) continue;
    const pos = L.position(e, by, classmates, s.id);
    results.push({ exam: { id: e.id, name: e.name, date: e.date }, result: r, position: pos.position, of: pos.of });
  }
  const subMap = {}; subs.forEach(r => { subMap[r.data.hwId] = r.data; });
  const homework = hws.map(r => r.data).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).map(h => {
    const sub = subMap[h.id];
    return { id: h.id, title: h.title, desc: h.desc || '', subject: h.subject || '', due: h.due || '', createdAt: h.createdAt || '', files: h.files || [], submission: sub ? { note: sub.note || '', files: sub.files || [], submittedAt: sub.submittedAt, late: !!sub.late, feedback: sub.feedback || '', score: sub.score === undefined ? '' : sub.score, reviewedAt: sub.reviewedAt || '' } : null };
  });
  const month = L.thisMonth();
  const att = await db.list('attendance', { idGte: month + '-01', idLte: month + '-31|~' });
  let tot = 0, pres = 0; const days = [];
  att.forEach(r => { if (r.id.split('|')[1] !== s.batchId) return; const v = r.data.v && r.data.v[s.id]; if (v) { tot++; if (v !== 'A') pres++; days.push({ date: r.id.split('|')[0], v }); } });
  days.sort((a, b) => b.date < a.date ? -1 : 1);
  return {
    today: L.todayISO(),
    coaching: { name: (settings && settings.name) || 'Tasrif Coaching Home', address: (settings && settings.address) || '', phone: (settings && settings.phone) || '' },
    profile: { name: s.name, roll: s.roll || '', guardian: s.guardian || '', phone: s.phone || '', joinDate: s.joinDate || '', batch: batch ? { name: batch.name, schedule: batch.schedule || '', days: batch.days || '', time: batch.time || '' } : null, username: user.username, hasPhoto: !!s.hasPhoto, monthlyFee: L.num(s.monthlyFee), discount: L.num(s.discount), admissionFee: L.num(s.admissionFee) },
    fees: { statement: st, receipts: Object.values(receipts).sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.no || 0) - (a.no || 0)), currentMonth: month },
    schedule, results, homework,
    attendance: { month, total: tot, present: pres, percent: tot ? Math.round(pres * 100 / tot) : null, days: days.slice(0, 31) }
  };
};
H.myPhoto = async (ctx) => {
  if (ctx.user.role !== 'student') throw forbidden();
  const p = await ctx.db.get('photos', ctx.user.studentId);
  return { photo: p ? p.d : '' };
};
H.submitHomework = async (ctx, b) => {
  const { db, user } = ctx;
  if (user.role !== 'student') throw forbidden();
  const s = await db.get('students', user.studentId);
  const hw = typeof b.hwId === 'string' && P.ID_RE.test(b.hwId) ? await db.get('homework', b.hwId) : null;
  if (!s || !hw || hw.batchId !== s.batchId) throw new HttpError(404, 'Homework not found');
  const id = hw.id + '|' + s.id;
  const old = await db.get('submissions', id);
  if (old && old.reviewedAt) throw bad('This submission has already been reviewed and is locked');
  const ids = (Array.isArray(b.fileIds) ? b.fileIds : []).slice(0, 3);
  const files = [];
  for (const fid of ids) {
    const f = typeof fid === 'string' && /^[a-f0-9]{36}$/.test(fid) ? await db.get('blobs', fid) : null;
    if (!f || f.kind !== 'sub' || f.studentId !== s.id) throw bad('Invalid file');
    files.push({ id: fid, name: f.name, size: f.size, mime: f.mime });
  }
  const note = String(b.note || '').slice(0, 1000);
  if (!files.length && !note.trim()) throw bad('Add a note or attach a file');
  if (old) for (const f of (old.files || [])) if (!files.find(x => x.id === f.id)) await delBlob(db, f.id, 'sub');
  const today = L.todayISO();
  const doc = { id, hwId: hw.id, studentId: s.id, note, files, submittedAt: new Date().toISOString(), late: !!(hw.due && today > hw.due) };
  await db.put('submissions', id, doc);
  await audit(db, user, 'homework_submitted', hw.title + ' / ' + s.roll);
  return { ok: true };
};

const PUBLIC = new Set(['status', 'login', 'setup']);
const ALLOW_WHEN_MUST_CHANGE = new Set(['me', 'logout', 'changePassword']);

module.exports = async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://x');
    let db;
    try { db = getDb(); } catch (e) { console.error(e.message); return send(res, 503, { error: 'Server is not configured yet' }); }
    const cookies = [];
    const ctx = { req, res, db, ip: clientIp(req), setCookie: c => cookies.push(c) };
    const sendC = (code, obj) => send(res, code, obj, cookies.length ? { 'Set-Cookie': cookies } : null);

    if (req.method === 'GET') {
      const dl = url.searchParams.get('download');
      if (!dl) return send(res, 405, { error: 'Method not allowed' });
      ctx.user = await authed(req, db);
      if (ctx.user.mustChange) return send(res, 403, { error: 'Please change your password first' });
      return await download(ctx, dl, res);
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    const ct = String(req.headers['content-type'] || '');
    if (!/^application\/json/i.test(ct) || req.headers['x-tch'] !== '1') return send(res, 400, { error: 'Bad request' });
    const origin = req.headers.origin;
    if (origin) { let ok = false; try { ok = new URL(origin).host === req.headers.host; } catch (e) {} if (!ok) return send(res, 403, { error: 'Cross-site request blocked' }); }
    let body;
    try { body = await readBody(req); } catch (e) { if (e instanceof HttpError) throw e; return send(res, 400, { error: 'Bad JSON' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Bad request' });
    const action = String(body.action || '');
    const fn = Object.prototype.hasOwnProperty.call(H, action) ? H[action] : null;
    if (!fn) return send(res, 404, { error: 'Unknown action' });
    if (!PUBLIC.has(action)) {
      ctx.user = await authed(req, db);
      if (ctx.user.mustChange && !ALLOW_WHEN_MUST_CHANGE.has(action)) return send(res, 403, { error: 'Please change your password first', mustChange: true });
    }
    const out = await fn(ctx, body);
    return sendC(200, out);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.code, Object.assign({ error: e.message }, e.extra || {}));
    console.error('API error:', e && e.stack || e);
    return send(res, e && e.db ? 503 : 500, { error: 'Server error. Please try again.' });
  }
};
