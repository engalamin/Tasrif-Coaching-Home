'use strict';
// Server-enforced permission rules for writes made through "sync".
const { todayISO, num } = require('./logic');

const SYNC_COLS = ['settings', 'batches', 'students', 'photos', 'payments', 'expenses', 'exams', 'marks', 'attendance', 'homework', 'submissions'];
const ID_RE = /^[A-Za-z0-9_.:|\-]{1,100}$/;
const MAX_DOC = 300 * 1024, MAX_PHOTO = 450 * 1024;

const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (isObj(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
const same = (a, b) => canon(a) === canon(b);
function onlyChanged(doc, old, allowed) {
  const keys = new Set([...Object.keys(doc), ...Object.keys(old)]);
  for (const k of keys) if (!allowed.includes(k) && !same(doc[k], old[k])) return k;
  return null;
}
const deny = m => ({ err: m });
function badKeys(v, d) {
  if (d > 12) return true;
  if (Array.isArray(v)) return v.some(x => badKeys(x, d + 1));
  if (isObj(v)) return Object.keys(v).some(k => k === '__proto__' || k === 'constructor' || k === 'prototype' || badKeys(v[k], d + 1));
  return false;
}

async function check(db, user, c, id, doc, old) {
  if (!SYNC_COLS.includes(c)) return deny('collection not allowed');
  if (typeof id !== 'string' || !ID_RE.test(id)) return deny('bad id');
  const role = user.role;
  if (role !== 'admin' && role !== 'staff') return deny('forbidden');
  const del = doc === null;
  if (!del) {
    if (!isObj(doc) || badKeys(doc, 0)) return deny('bad document');
    doc = JSON.parse(JSON.stringify(doc));
    const size = JSON.stringify(doc).length;
    if (size > (c === 'photos' ? MAX_PHOTO : MAX_DOC)) return deny('document too large');
    if (c !== 'marks' && c !== 'attendance' && c !== 'settings' && c !== 'photos') doc = Object.assign({}, doc, { id });
  }
  const admin = role === 'admin';

  // ---- shape validation (everyone) ----
  if (!del) {
    if (c === 'payments') { if (!(num(doc.amount) > 0) || !doc.studentId || !/^\d{4}-\d{2}$/.test(String(doc.month || ''))) return deny('invalid payment'); }
    if (c === 'students') { for (const k of ['monthlyFee', 'discount', 'admissionFee']) if (doc[k] !== undefined && !(isFinite(num(doc[k])) && num(doc[k]) >= 0)) return deny('invalid amount'); }
    if (c === 'marks' || c === 'attendance') {
      if (!isObj(doc.v)) return deny('invalid document');
      const parts = id.split('|'); if (parts.length !== 2) return deny('bad id');
      if (c === 'marks') { doc.examId = parts[0]; doc.studentId = parts[1]; } else { doc.date = parts[0]; doc.batchId = parts[1]; }
    }
    if (c === 'exams' || c === 'homework') { if (!doc.batchId) return deny('batch required'); if (c === 'homework' && !String(doc.title || '').trim()) return deny('title required'); }
    if (c === 'photos') { if (typeof doc.d !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(doc.d)) return deny('invalid photo'); }
  }
  if (c === 'exams' && !del) doc.published = doc.published === true;
  if (c === 'payments' && !del) doc.by = user.username;
  if (c === 'expenses' && !del) doc.by = user.username;
  if (c === 'homework' && !del && !old) doc.createdBy = user.username;
  if (c === 'homework' && !del && old) doc.createdBy = old.createdBy;

  if (c === 'homework' && !del) {
    const files = Array.isArray(doc.files) ? doc.files.slice(0, 5) : [];
    const clean = [];
    for (const f of files) {
      const b = f && typeof f.id === 'string' && /^[a-f0-9]{36}$/.test(f.id) ? await db.get('blobs', f.id) : null;
      if (!b || b.kind !== 'hw' || (!admin && b.owner !== user.username)) return deny('invalid attachment');
      clean.push({ id: f.id, name: b.name, size: b.size, mime: b.mime });
    }
    doc.files = clean;
  }
  if (admin) {
    if (c === 'payments' && !del && old) doc.by = old.by || user.username;
    return { doc };
  }

  // ---- staff ----
  switch (c) {
    case 'students': {
      if (del) return deny('only admin can delete students');
      if (!old) {
        const b = await db.get('batches', String(doc.batchId));
        if (!b) return deny('batch not found');
        doc.discount = 0; doc.monthlyFee = num(b.monthlyFee); doc.admissionFee = num(b.admissionFee);
        doc.active = true; delete doc.endMonth; doc.joinDate = todayISO();
        return { doc };
      }
      const k = onlyChanged(doc, old, ['lastReminded', 'hasPhoto']);
      if (k) return deny('only admin can edit students (' + k + ')');
      if (old.hasPhoto && !doc.hasPhoto) return deny('only admin can edit students');
      return { doc };
    }
    case 'photos': return !del && !old ? { doc } : deny('only admin can change photos');
    case 'payments': return !del && !old ? { doc } : deny('only admin can edit or delete payments');
    case 'exams': {
      if (del) return deny('only admin can delete exams');
      if (!old) { doc.published = false; return { doc }; }
      const k = onlyChanged(doc, old, ['published']);
      return k ? deny('only admin can edit exams (' + k + ')') : { doc };
    }
    case 'marks': {
      if (del) return deny('only admin can delete marks');
      if (old) for (const k of Object.keys(old.v || {})) { if (!same(doc.v[k], old.v[k])) return deny('only admin can change saved marks'); }
      const rest = onlyChanged(doc, old || {}, ['v']);
      if (rest && old) return deny('invalid marks edit');
      return { doc };
    }
    case 'attendance': {
      if (del) return deny('only admin can delete attendance');
      const date = id.split('|')[0];
      if (date !== todayISO()) return deny('staff can mark attendance for today only');
      return { doc };
    }
    case 'homework': {
      if (del) return old && old.createdBy === user.username ? { doc: null } : deny('you can delete only your own homework');
      if (old && old.createdBy !== user.username) return deny('you can edit only your own homework');
      return { doc };
    }
    case 'submissions': {
      if (del || !old) return deny('not allowed');
      const k = onlyChanged(doc, old, ['feedback', 'score', 'reviewedBy', 'reviewedAt']);
      if (k) return deny('not allowed (' + k + ')');
      doc.reviewedBy = user.username;
      return { doc };
    }
    default: return deny('only admin can change this');
  }
}
module.exports = { check, SYNC_COLS, ID_RE, isObj };
