'use strict';
const crypto = require('crypto');

const USER_RE = /^[a-z0-9._-]{3,30}$/;
function normUser(u) { return String(u == null ? '' : u).trim().toLowerCase(); }
function validUser(u) { return USER_RE.test(u); }
function validPass(p) { return typeof p === 'string' && p.length >= 8 && p.length <= 128; }

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return 's1$' + salt.toString('base64') + '$' + h.toString('base64');
}
function verifyPassword(pw, stored) {
  try {
    const [v, s, h] = String(stored).split('$');
    if (v !== 's1') return false;
    const salt = Buffer.from(s, 'base64'), want = Buffer.from(h, 'base64');
    const got = crypto.scryptSync(String(pw), salt, want.length, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(got, want);
  } catch (e) { return false; }
}
const DUMMY = hashPassword('dummy-password-for-timing');

function secret() {
  const s = process.env.SESSION_SECRET || '';
  const prod = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
  if (s.length >= 32) return s;
  if (prod) throw new Error('SESSION_SECRET (min 32 chars) is required');
  return 'dev-only-secret-dev-only-secret-0123456789';
}
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

const SESSION_SECS = 12 * 3600;
function makeToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ u: user.username, r: user.role, tv: user.tv || 0, iat: now, exp: now + SESSION_SECS }));
  const sig = b64u(crypto.createHmac('sha256', secret()).update(p).digest());
  return p + '.' + sig;
}
function readToken(tok) {
  try {
    const [p, sig] = String(tok).split('.');
    if (!p || !sig) return null;
    const want = crypto.createHmac('sha256', secret()).update(p).digest();
    const got = unb64u(sig);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const d = JSON.parse(unb64u(p).toString('utf8'));
    if (!d || typeof d.exp !== 'number' || d.exp < Math.floor(Date.now() / 1000)) return null;
    return d;
  } catch (e) { return null; }
}
function parseCookies(h) {
  const o = {};
  String(h || '').split(';').forEach(x => { const i = x.indexOf('='); if (i > 0) o[x.slice(0, i).trim()] = x.slice(i + 1).trim(); });
  return o;
}
function cookieHeader(val, secure, maxAge) {
  return 'tch_session=' + val + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + (secure ? '; Secure' : '');
}
function randomPassword() {
  const al = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = ''; const b = crypto.randomBytes(10);
  for (let i = 0; i < 10; i++) s += al[b[i] % al.length];
  return s;
}
function randomId() { return crypto.randomBytes(9).toString('hex'); }
module.exports = { normUser, validUser, validPass, hashPassword, verifyPassword, DUMMY, makeToken, readToken, parseCookies, cookieHeader, randomPassword, randomId, SESSION_SECS };
