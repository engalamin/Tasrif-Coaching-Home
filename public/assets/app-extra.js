/* Admin / Staff app: server sync, roles, users, homework, activity log, backup.
   Everything here talks to /api. The server re-checks every permission, so hiding a button is only a courtesy. */
let ROLE = 'staff', ME = null, ATT_FROM = '0000-00-00';
const LOADED_DAYS = {};
const isAdmin = () => ROLE === 'admin';
const api = TCH.api;
const STAFF_TABS = ['dashboard', 'students', 'attendance', 'exams', 'fees', 'payments', 'reminders', 'docs', 'homework'];

async function nextN(k) { return (await api('next', { k })).n; }

/* ---------------- document model <-> app state ---------------- */
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
function hash(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return str.length + ':' + h; }
const sigOf = (k, d) => k.startsWith('photos|') ? hash(d.d) : canon(d);
const clone = o => JSON.parse(JSON.stringify(o));

function toDocs(st) {
  st = st || S;
  const o = {};
  const set = clone(st.settings || {}); delete set.pin; delete set.lang; delete set.dark;
  o['settings|main'] = set;
  st.batches.forEach(b => { o['batches|' + b.id] = clone(b); });
  st.students.forEach(s => {
    const d = clone(s); delete d.photo; d.hasPhoto = !!(s.photo || s.hasPhoto);
    o['students|' + s.id] = d;
    if (s.photo) o['photos|' + s.id] = { d: s.photo };
  });
  st.payments.forEach(p => { o['payments|' + p.id] = clone(p); });
  st.expenses.forEach(e => { o['expenses|' + e.id] = clone(e); });
  st.exams.forEach(e => { o['exams|' + e.id] = clone(e); });
  st.homework.forEach(h => { o['homework|' + h.id] = clone(h); });
  st.submissions.forEach(x => { o['submissions|' + x.id] = clone(x); });
  for (const e in st.marks) for (const s in st.marks[e]) {
    const v = st.marks[e][s];
    if (v && Object.keys(v).length) o['marks|' + e + '|' + s] = { v: clone(v), examId: e, studentId: s };
  }
  for (const d in st.attendance) for (const b in st.attendance[d]) {
    if (st.attendance[d][b]) o['attendance|' + d + '|' + b] = { v: clone(st.attendance[d][b]), date: d, batchId: b };
  }
  return o;
}
const vals = m => Object.keys(m || {}).map(k => m[k]);
function buildState(L) {
  const n = blank();
  n.settings = Object.assign(n.settings, L.core.settings || {});
  n.batches = vals(L.core.batches);
  n.students = vals(L.core.students);
  n.exams = vals(L.core.exams);
  n.homework = vals(L.core.homework);
  n.payments = vals(L.mon.payments);
  n.expenses = vals(L.mon.expenses);
  n.submissions = vals(L.mon.submissions);
  for (const id in (L.mon.marks || {})) { const i = id.indexOf('|'), e = id.slice(0, i), s = id.slice(i + 1); (n.marks[e] = n.marks[e] || {})[s] = L.mon.marks[id].v; }
  for (const id in (L.att.attendance || {})) { const i = id.indexOf('|'), d = id.slice(0, i), b = id.slice(i + 1); (n.attendance[d] = n.attendance[d] || {})[b] = L.att.attendance[id].v; }
  n.expenses.sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.no || 0) - (b.no || 0));
  return n;
}
async function fetchAll(fullAtt) {
  const from = fullAtt ? '0000-00-00' : new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const [core, mon, att] = await Promise.all([api('load', { part: 'core' }), api('load', { part: 'money' }), api('load', { part: 'att', from })]);
  return { core, mon, att, from };
}
function applyLoaded(L) {
  const keep = {}; S.students.forEach(s => { if (s.photo) keep[s.id] = s.photo; });
  const n = buildState(L);
  n.students.forEach(s => { if (keep[s.id]) s.photo = keep[s.id]; });
  S = n; ATT_FROM = L.from;
  LAST = {}; const cur = toDocs(); for (const k in cur) LAST[k] = sigOf(k, cur[k]);
}

/* ---------------- saving ---------------- */
let LAST = {}, dirty = false, flushing = false, flushTimer = null, retryTimer = null;
function setSync(st) {
  const t = document.getElementById('syncTxt'), c = document.getElementById('syncChip'); if (!t) return;
  const m = { saving: ['Saving…', 'bi-cloud-arrow-up'], saved: ['Saved to server', 'bi-cloud-check'], error: ['Not saved — retrying', 'bi-cloud-slash'] }[st];
  t.textContent = m[0]; c.firstElementChild.className = 'bi ' + m[1]; c.classList.toggle('text-warning', st === 'error');
}
function syncSchedule() { dirty = true; setSync('saving'); clearTimeout(flushTimer); flushTimer = setTimeout(flush, 500); }
const pending = () => dirty || flushing;
function diffOps() {
  const cur = toDocs(), ops = [], sigs = {};
  for (const k in cur) { const sg = sigOf(k, cur[k]); sigs[k] = sg; if (LAST[k] !== sg) { const i = k.indexOf('|'); ops.push({ k, c: k.slice(0, i), id: k.slice(i + 1), doc: cur[k] }); } }
  for (const k in LAST) if (!(k in cur)) { const i = k.indexOf('|'); ops.push({ k, c: k.slice(0, i), id: k.slice(i + 1), doc: null }); }
  return { ops, sigs };
}
async function flush() {
  if (flushing) { dirty = true; return; }
  flushing = true;
  try {
    while (dirty) {
      dirty = false;
      const { ops, sigs } = diffOps();
      let batch = [], size = 0;
      const send = async () => {
        if (!batch.length) return;
        await api('sync', { ops: batch.map(o => ({ c: o.c, id: o.id, doc: o.doc })) });
        batch.forEach(o => { if (o.doc === null) delete LAST[o.k]; else LAST[o.k] = sigs[o.k]; });
        batch = []; size = 0;
      };
      for (const o of ops) { const sz = o.doc ? JSON.stringify(o.doc).length : 60; if (batch.length >= 100 || size + sz > 2.4e6) await send(); batch.push(o); size += sz; }
      await send();
    }
    setSync('saved');
  } catch (e) {
    if (e.status === 403 || e.status === 400 || e.status === 413) {
      dirty = false; toast(e.message || 'Not allowed', 'danger'); setSync('error');
      flushing = false; await reloadFromServer();
    } else if (e.status !== 401) { dirty = true; setSync('error'); clearTimeout(retryTimer); retryTimer = setTimeout(flush, 6000); }
  } finally { flushing = false; }
}
async function reloadFromServer() {
  try { applyLoaded(await fetchAll()); render(); loadPhotos(); setSync('saved'); toast('Data reloaded from the server', 'info'); } catch (e) { }
}
window.addEventListener('beforeunload', e => { if (pending()) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (document.hidden && dirty) flush(); });

async function refresh() {
  const ae = document.activeElement;
  if (document.hidden || pending() || document.getElementById('appModal').classList.contains('show') || (ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && document.getElementById('content').contains(ae))) return;
  try {
    const before = LAST;
    applyLoaded(await fetchAll());
    let changed = Object.keys(before).length !== Object.keys(LAST).length;
    if (!changed) for (const k in LAST) if (before[k] !== LAST[k]) { changed = true; break; }
    if (changed) render();
    loadPhotos();
  } catch (e) { }
}
async function loadPhotos() {
  const ids = S.students.filter(s => s.hasPhoto && !s.photo).map(s => s.id);
  if (!ids.length) return;
  for (let i = 0; i < ids.length; i += 40) {
    try {
      const r = await api('photos', { ids: ids.slice(i, i + 40) });
      for (const id in r.photos) { const s = student(id); if (s && !s.photo) { s.photo = r.photos[id]; LAST['photos|' + id] = hash(r.photos[id]); } }
    } catch (e) { break; }
  }
  if ((tab === 'students' || tab === 'docs') && !document.getElementById('appModal').classList.contains('show')) render();
}
async function pickAttDate(d) {
  if (!d) return; window._attDate = d;
  if (d < ATT_FROM && !LOADED_DAYS[d]) {
    try {
      const r = await api('load', { part: 'att', from: d, to: d });
      for (const id in r.attendance) {
        const i = id.indexOf('|'), dd = id.slice(0, i), b = id.slice(i + 1);
        (S.attendance[dd] = S.attendance[dd] || {})[b] = r.attendance[id].v;
        const doc = { v: clone(r.attendance[id].v), date: dd, batchId: b }; LAST['attendance|' + id] = canon(doc);
      }
      LOADED_DAYS[d] = 1;
    } catch (e) { toast(e.message, 'danger'); }
  }
  rAttendance();
}
function togglePublish(id) {
  const e = examOf(id); if (!e) return;
  e.published = !e.published; save(); render();
  toast(e.published ? 'Result is now visible to students' : 'Result hidden from students', 'success');
}

/* ---------------- password ---------------- */
function pwModal() {
  showModal(`<div class="modal-header"><h5 class="modal-title">🔑 Change password</h5><button class="btn-close" data-bs-dismiss="modal"></button></div>
  <div class="modal-body"><div class="row g-3">
   <div class="col-12"><label class="form-label">Current password</label><input type="password" id="pw_old" class="form-control" autocomplete="current-password"></div>
   <div class="col-12"><label class="form-label">New password <span class="text-muted small">(min 8 characters)</span></label><input type="password" id="pw_new" class="form-control" autocomplete="new-password"></div>
   <div class="col-12"><label class="form-label">Repeat new password</label><input type="password" id="pw_new2" class="form-control" autocomplete="new-password"></div>
   <div class="col-12 text-danger small" id="pw_err"></div>
  </div></div><div class="modal-footer"><button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" onclick="savePw()">Save password</button></div>`);
}
async function savePw() {
  const e = id => document.getElementById(id).value, er = document.getElementById('pw_err');
  if (e('pw_new') !== e('pw_new2')) { er.textContent = 'Passwords do not match'; return; }
  try { await api('changePassword', { old: e('pw_old'), new: e('pw_new') }); hideModal(); toast('Password changed', 'success'); } catch (x) { er.textContent = x.message; }
}

/* ---------------- Homework ---------------- */
const fileLink = f => `<a class="small d-inline-block me-2" target="_blank" rel="noopener" href="/api?download=${encodeURIComponent(f.id)}"><i class="bi ${/pdf/.test(f.mime || '') ? 'bi-file-earmark-pdf' : 'bi-image'}"></i> ${esc(f.name)}</a>`;
const canEditHw = h => isAdmin() || h.createdBy === ME.username;
function rHomework() {
  const fb = window._hb || '';
  const list = S.homework.filter(h => !fb || h.batchId === fb).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  C().innerHTML = `<div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
    <div class="d-flex gap-2 align-items-center"><select class="form-select" style="width:auto" onchange="window._hb=this.value;rHomework()"><option value="">All batches</option>${S.batches.map(b => `<option value="${b.id}" ${fb === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>
    <button class="btn btn-primary" onclick="hwModal()"><i class="bi bi-plus-lg"></i> New homework</button></div>
  ${list.length ? `<div class="row g-3">${list.map(h => {
    const studs = batchStudents(h.batchId), subs = S.submissions.filter(x => x.hwId === h.id), rev = subs.filter(x => x.reviewedAt).length;
    const over = h.due && h.due < todayISO();
    return `<div class="col-md-6 col-xl-4"><div class="card border-0 shadow-sm h-100"><div class="card-body">
      <div class="d-flex justify-content-between gap-2"><h5 class="fw-bold mb-1">${esc(h.title)}</h5><span class="badge text-bg-primary align-self-start">${esc((batchOf(h.batchId) || {}).name || '—')}</span></div>
      <div class="small text-muted mb-2">${h.subject ? esc(h.subject) + ' · ' : ''}Due: <b class="${over ? 'text-danger' : ''}">${esc(h.due || '—')}</b> · by ${esc(h.createdBy || '—')}</div>
      ${h.desc ? `<div class="small mb-2" style="white-space:pre-wrap">${esc(h.desc)}</div>` : ''}
      ${(h.files || []).length ? `<div class="mb-2">${h.files.map(fileLink).join('')}</div>` : ''}
      <div class="row text-center g-2 mb-3"><div class="col-4"><div class="fs-5 fw-bold">${subs.length}/${studs.length}</div><div class="small text-muted">Submitted</div></div><div class="col-4"><div class="fs-5 fw-bold">${rev}</div><div class="small text-muted">Reviewed</div></div><div class="col-4"><div class="fs-5 fw-bold">${subs.filter(x => x.late).length}</div><div class="small text-muted">Late</div></div></div>
      <div class="d-flex flex-wrap gap-2"><button class="btn btn-sm btn-primary" onclick="hwSubs('${h.id}')"><i class="bi bi-inboxes"></i> Submissions</button>
      ${canEditHw(h) ? `<button class="btn btn-sm btn-outline-secondary" onclick="hwModal('${h.id}')"><i class="bi bi-pencil"></i></button><button class="btn btn-sm btn-outline-danger" onclick="delHw('${h.id}')"><i class="bi bi-trash"></i></button>` : ''}</div>
    </div></div></div>`;
  }).join('')}</div>` : `<div class="card border-0 shadow-sm"><div class="card-body">${empty('📚', 'No homework yet. Create one — students will see it in their portal.')}</div></div>`}`;
}
function hwModal(id) {
  if (!S.batches.length) { toast('Create a batch first', 'warning'); return; }
  const h = id ? S.homework.find(x => x.id === id) : { title: '', subject: '', desc: '', batchId: window._hb || S.batches[0].id, due: '', files: [] };
  window._hwKeep = clone(h.files || []); window._hwNew = [];
  showModal(`<div class="modal-header"><h5 class="modal-title">${id ? 'Edit' : 'New'} homework</h5><button class="btn-close" data-bs-dismiss="modal"></button></div>
  <div class="modal-body"><div class="row g-3">
   <div class="col-12"><label class="form-label">Title *</label><input id="h_title" class="form-control" value="${esc(h.title)}" placeholder="e.g. Algebra — Exercise 3.2"></div>
   <div class="col-6"><label class="form-label">Batch</label><select id="h_batch" class="form-select" ${id ? 'disabled' : ''}>${S.batches.map(b => `<option value="${b.id}" ${b.id === h.batchId ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>
   <div class="col-6"><label class="form-label">Subject</label><input id="h_subj" class="form-control" value="${esc(h.subject || '')}"></div>
   <div class="col-6"><label class="form-label">Submit by</label><input type="date" id="h_due" class="form-control" value="${esc(h.due || '')}"></div>
   <div class="col-12"><label class="form-label">Instructions</label><textarea id="h_desc" rows="4" class="form-control">${esc(h.desc || '')}</textarea></div>
   <div class="col-12"><label class="form-label">Attachments <span class="text-muted small">(images or PDF, max 3 MB each)</span></label>
    <div id="h_keep" class="mb-2"></div><input type="file" id="h_files" class="form-control" multiple accept="image/*,application/pdf" onchange="hwPick(this)"><div id="h_newlist" class="small text-muted mt-1"></div></div>
   <div class="col-12 text-danger small" id="h_err"></div>
  </div></div><div class="modal-footer"><button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="h_save" onclick="saveHw('${id || ''}')"><i class="bi bi-check2"></i> Save</button></div>`);
  hwKeepRender();
}
function hwKeepRender() { document.getElementById('h_keep').innerHTML = window._hwKeep.map((f, i) => `<span class="badge text-bg-light border me-1">${esc(f.name)} <a href="#" class="text-danger text-decoration-none" onclick="window._hwKeep.splice(${i},1);hwKeepRender();return false">✕</a></span>`).join(''); }
async function hwPick(inp) {
  const list = document.getElementById('h_newlist'), er = document.getElementById('h_err'); er.textContent = '';
  for (const f of [...inp.files]) {
    if (window._hwKeep.length + window._hwNew.length >= 5) { er.textContent = 'Maximum 5 attachments'; break; }
    try { window._hwNew.push(await TCH.prepFile(f)); } catch (e) { er.textContent = f.name + ': ' + e.message; }
  }
  inp.value = ''; list.textContent = window._hwNew.length ? 'To upload: ' + window._hwNew.map(f => f.name).join(', ') : '';
}
async function saveHw(id) {
  const v = i => document.getElementById(i).value.trim(), er = document.getElementById('h_err'), btn = document.getElementById('h_save');
  if (!v('h_title')) { er.textContent = 'Title is required'; return; }
  btn.disabled = true; er.textContent = '';
  try {
    const batchId = id ? S.homework.find(x => x.id === id).batchId : v('h_batch'), files = window._hwKeep.slice();
    for (const f of window._hwNew) { const r = await api('uploadFile', { kind: 'hw', name: f.name, d: f.d, batchId }); files.push(r.file); }
    const data = { title: v('h_title'), subject: v('h_subj'), desc: document.getElementById('h_desc').value.trim(), due: v('h_due'), files };
    if (id) Object.assign(S.homework.find(x => x.id === id), data);
    else S.homework.push(Object.assign({ id: uid(), batchId, createdAt: new Date().toISOString(), createdBy: ME.username }, data));
    save(); hideModal(); render(); toast('Homework saved', 'success');
  } catch (e) { er.textContent = e.message; btn.disabled = false; }
}
function delHw(id) {
  if (!confirm('Delete this homework and all student submissions for it?')) return;
  S.homework = S.homework.filter(h => h.id !== id); S.submissions = S.submissions.filter(x => x.hwId !== id); save(); render(); toast('Homework deleted');
}
function hwSubs(id) {
  const h = S.homework.find(x => x.id === id); if (!h) return;
  const studs = batchStudents(h.batchId).sort((a, b) => (a.roll || '').localeCompare(b.roll || ''));
  showModal(`<div class="modal-header"><h5 class="modal-title">📥 Submissions <small class="text-muted">${esc(h.title)}</small></h5><button class="btn-close" data-bs-dismiss="modal"></button></div>
  <div class="modal-body">${studs.length ? studs.map(s => {
    const x = S.submissions.find(y => y.hwId === id && y.studentId === s.id);
    if (!x) return `<div class="d-flex justify-content-between border rounded-3 p-2 mb-2"><div><b>${esc(s.name)}</b> <span class="text-muted small">${esc(s.roll || '')}</span></div><span class="badge text-bg-secondary align-self-center">Not submitted</span></div>`;
    return `<div class="border rounded-3 p-2 mb-2"><div class="d-flex justify-content-between flex-wrap gap-1"><div><b>${esc(s.name)}</b> <span class="text-muted small">${esc(s.roll || '')}</span></div>
      <div>${x.late ? '<span class="badge text-bg-warning me-1">Late</span>' : ''}<span class="badge ${x.reviewedAt ? 'text-bg-success' : 'text-bg-primary'}">${x.reviewedAt ? 'Reviewed' : 'Submitted'}</span></div></div>
      <div class="small text-muted">${esc((x.submittedAt || '').replace('T', ' ').slice(0, 16))}</div>
      ${x.note ? `<div class="my-1" style="white-space:pre-wrap">${esc(x.note)}</div>` : ''}
      <div class="mb-2">${(x.files || []).map(fileLink).join('')}</div>
      <div class="row g-2"><div class="col-4 col-md-2"><input type="number" class="form-control form-control-sm" placeholder="Score" id="sc_${s.id}" value="${x.score === undefined ? '' : esc(x.score)}"></div>
      <div class="col-8 col-md-8"><input class="form-control form-control-sm" placeholder="Feedback for the student" id="fb_${s.id}" value="${esc(x.feedback || '')}"></div>
      <div class="col-12 col-md-2"><button class="btn btn-sm btn-success w-100" onclick="saveReview('${id}','${s.id}')">Save</button></div></div></div>`;
  }).join('') : empty('👨‍🎓', 'No active students in this batch.')}</div>
  <div class="modal-footer"><button class="btn btn-light" data-bs-dismiss="modal">Close</button></div>`, 'lg');
}
function saveReview(hid, sid) {
  const x = S.submissions.find(y => y.hwId === hid && y.studentId === sid); if (!x) return;
  const sc = document.getElementById('sc_' + sid).value;
  x.score = sc === '' ? '' : num(sc); x.feedback = document.getElementById('fb_' + sid).value.trim();
  x.reviewedAt = new Date().toISOString(); x.reviewedBy = ME.username;
  save(); toast('Review saved — student can see it now', 'success'); hwSubs(hid);
}

/* ---------------- Users & Access (admin) ---------------- */
let USERS = [];
async function rUsers() {
  C().innerHTML = '<div class="text-center text-muted py-5"><div class="spinner-border spinner-border-sm"></div></div>';
  try { USERS = (await api('users')).users; } catch (e) { C().innerHTML = `<div class="alert alert-danger">${esc(e.message)}</div>`; return; }
  const sn = id => (student(id) || {}).name || '—';
  const noLogin = S.students.filter(s => s.active !== false && !USERS.some(u => u.studentId === s.id)).length;
  C().innerHTML = `<div class="alert alert-info d-flex gap-2"><i class="bi bi-shield-lock-fill fs-5"></i><div><b>Who can do what</b><br>
    <b>Admin</b> — everything, including discounts, editing/deleting records, expenses, users and backups.<br>
    <b>Staff / Teacher</b> — admit students (no discount), collect fees, attendance (today), enter new marks, homework. <u>Cannot</u> give discounts or edit/delete.<br>
    <b>Student</b> — sees only their own results, payments, dues, exam schedule and homework.</div></div>
  <div class="d-flex flex-wrap gap-2 mb-3"><button class="btn btn-primary" onclick="userModal()"><i class="bi bi-person-plus"></i> Create user</button>
   <button class="btn btn-success" onclick="bulkLogins()"><i class="bi bi-people"></i> Create logins for all students${noLogin ? ' (' + noLogin + ')' : ''}</button></div>
  <div class="card border-0 shadow-sm"><div class="card-body"><div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead><tr><th>User ID</th><th>Name</th><th>Role</th><th>Last login</th><th>Status</th><th class="text-end">Actions</th></tr></thead><tbody>
  ${USERS.map(u => `<tr><td><b>${esc(u.username)}</b></td><td>${esc(u.name || '')}${u.studentId ? `<div class="small text-muted">Student: ${esc(sn(u.studentId))}</div>` : ''}</td>
   <td><span class="badge ${u.role === 'admin' ? 'text-bg-danger' : u.role === 'staff' ? 'text-bg-primary' : 'text-bg-success'}">${u.role}</span></td>
   <td class="small">${u.lastLogin ? esc(u.lastLogin.replace('T', ' ').slice(0, 16)) : '<span class="text-muted">never</span>'}${u.mustChange ? '<div class="text-warning">must set new password</div>' : ''}</td>
   <td>${u.disabled ? '<span class="badge text-bg-secondary">Disabled</span>' : '<span class="badge text-bg-success-subtle text-success-emphasis">Active</span>'}</td>
   <td class="text-end text-nowrap"><button class="btn btn-sm btn-outline-primary" title="Reset password" onclick="resetUser('${esc(u.username)}')"><i class="bi bi-key"></i></button>
   ${u.username !== ME.username ? `<button class="btn btn-sm btn-outline-warning" title="${u.disabled ? 'Enable' : 'Disable'}" onclick="toggleUser('${esc(u.username)}',${!u.disabled})"><i class="bi ${u.disabled ? 'bi-unlock' : 'bi-lock'}"></i></button>
   <button class="btn btn-sm btn-outline-danger" title="Delete" onclick="deleteUser('${esc(u.username)}')"><i class="bi bi-trash"></i></button>` : '<span class="badge text-bg-light border">you</span>'}</td></tr>`).join('')}
  </tbody></table></div></div></div>`;
}
function userModal() {
  const free = S.students.filter(s => s.active !== false && !USERS.some(u => u.studentId === s.id)).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  showModal(`<div class="modal-header"><h5 class="modal-title">➕ Create user</h5><button class="btn-close" data-bs-dismiss="modal"></button></div>
  <div class="modal-body"><div class="row g-3">
   <div class="col-12"><label class="form-label">Role</label><select id="u_role" class="form-select" onchange="document.getElementById('u_stu').style.display=this.value==='student'?'block':'none'"><option value="staff">Staff / Teacher</option><option value="student">Student</option><option value="admin">Admin</option></select></div>
   <div class="col-12" id="u_stu" style="display:none"><label class="form-label">Student</label><select id="u_sid" class="form-select"><option value="">— select —</option>${free.map(s => `<option value="${s.id}">${esc(s.name)} (${esc(s.roll || '')})</option>`).join('')}</select></div>
   <div class="col-12"><label class="form-label">Full name</label><input id="u_name" class="form-control"></div>
   <div class="col-6"><label class="form-label">User ID *</label><input id="u_id" class="form-control" autocapitalize="off" placeholder="e.g. rahim.sir"></div>
   <div class="col-6"><label class="form-label">Password <span class="text-muted small">(blank = auto)</span></label><input id="u_pw" class="form-control" autocomplete="off"></div>
   <div class="col-12 small text-muted">The user must choose their own new password the first time they sign in. You will see the password only once — write it down or print it.</div>
   <div class="col-12 text-danger small" id="u_err"></div>
  </div></div><div class="modal-footer"><button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" onclick="saveUser()">Create</button></div>`);
}
async function saveUser() {
  const v = i => document.getElementById(i).value.trim(), role = v('u_role'), er = document.getElementById('u_err');
  const d = { role, username: v('u_id'), name: v('u_name'), password: v('u_pw') || undefined };
  if (role === 'student') { d.studentId = v('u_sid'); if (!d.studentId) { er.textContent = 'Select a student'; return; } if (!d.username) { const s = student(d.studentId); d.username = String(s.roll || s.name).toLowerCase().replace(/[^a-z0-9._-]/g, ''); } }
  try { const r = await api('userCreate', d); showCreds([{ name: d.name || (student(d.studentId) || {}).name || r.username, username: r.username, password: r.password, role }], 'User created'); } catch (e) { er.textContent = e.message; }
}
function showCreds(list, title) {
  window._creds = list;
  showModal(`<div class="modal-header"><h5 class="modal-title">🔐 ${esc(title)}</h5><button class="btn-close" data-bs-dismiss="modal"></button></div>
  <div class="modal-body"><div class="alert alert-warning py-2 small"><i class="bi bi-exclamation-triangle"></i> These passwords are shown <b>only once</b> (the server keeps only an encrypted form). Print or copy them now. Each user will be asked to set a new password at first sign-in.</div>
  <div class="table-responsive"><table class="table table-sm"><thead><tr><th>Name</th><th>User ID</th><th>Temporary password</th></tr></thead><tbody>${list.map(c => `<tr><td>${esc(c.name)}${c.roll ? '<div class="small text-muted">' + esc(c.roll) + '</div>' : ''}</td><td><code>${esc(c.username)}</code></td><td><code class="fs-6">${esc(c.password)}</code></td></tr>`).join('')}</tbody></table></div></div>
  <div class="modal-footer"><button class="btn btn-outline-secondary" onclick="copyCreds()"><i class="bi bi-clipboard"></i> Copy</button><button class="btn btn-outline-secondary" onclick="credsCSV()"><i class="bi bi-filetype-csv"></i> CSV</button><button class="btn btn-primary" onclick="printCreds()"><i class="bi bi-printer"></i> Print login slips</button></div>`, 'lg');
  if (tab === 'users') rUsers();
}
function copyCreds() { const t = window._creds.map(c => `${c.name}\nUser ID: ${c.username}\nPassword: ${c.password}`).join('\n\n'); (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast('Copied', 'success'), () => toast('Copy failed — select and copy manually', 'warning')); }
function credsCSV() { dl('logins-' + todayISO() + '.csv', csvOf([['Name', 'Roll', 'User ID', 'Temporary password'], ...window._creds.map(c => [c.name, c.roll || '', c.username, c.password])]), 'text/csv'); }
function printCreds() {
  const url = location.origin + '/';
  printHTML(`<div style="padding:6mm">${window._creds.map(c => `<div class="cred-slip"><div style="text-align:center;font-weight:700;font-size:14px">${esc(S.settings.name)}</div><div style="text-align:center;color:#64748b;font-size:10px;margin-bottom:6px">Secure Portal Login</div>
   <div><b>${esc(c.name)}</b>${c.roll ? ' · ' + esc(c.roll) : ''}</div><div>Website: <b>${esc(url)}</b></div><div>User ID: <b style="font-size:14px">${esc(c.username)}</b></div><div>Password: <b style="font-size:14px">${esc(c.password)}</b></div>
   <div style="font-size:10px;color:#64748b;margin-top:4px">Please change your password after the first sign-in. Do not share it with anyone.</div></div>`).join('')}</div>`, 'login-slips');
}
async function bulkLogins() {
  if (!confirm('Create a login for every active student who does not have one yet?\nEach student gets an auto-generated temporary password.')) return;
  try { const r = await api('bulkStudentLogins', {}); if (!r.created.length) { toast('Every active student already has a login', 'info'); return; } showCreds(r.created.map(c => Object.assign({ role: 'student' }, c)), r.created.length + ' student logins created'); } catch (e) { toast(e.message, 'danger'); }
}
async function resetUser(u) {
  if (!confirm('Reset the password of "' + u + '"? Their current session will end immediately.')) return;
  try { const r = await api('userReset', { username: u }); showCreds([{ name: (USERS.find(x => x.username === u) || {}).name || u, username: r.username, password: r.password }], 'Password reset'); } catch (e) { toast(e.message, 'danger'); }
}
async function toggleUser(u, dis) { try { await api('userSet', { username: u, disabled: dis }); toast(dis ? 'User disabled' : 'User enabled', 'success'); rUsers(); } catch (e) { toast(e.message, 'danger'); } }
async function deleteUser(u) { if (!confirm('Delete user "' + u + '" permanently?')) return; try { await api('userDelete', { username: u }); toast('User deleted'); rUsers(); } catch (e) { toast(e.message, 'danger'); } }

/* ---------------- Activity log (admin) ---------------- */
async function rAudit() {
  C().innerHTML = '<div class="text-center text-muted py-5"><div class="spinner-border spinner-border-sm"></div></div>';
  try {
    const rows = (await api('audit')).audit;
    const cls = a => /DISCOUNT/.test(a.detail) ? 'table-warning' : a.action === 'denied' || a.action === 'login_failed' ? 'table-danger' : '';
    C().innerHTML = `<div class="d-flex justify-content-between mb-3"><div class="text-muted">Who did what — the last ${rows.length} actions (up to 90 days). Discounts and blocked attempts are highlighted.</div><button class="btn btn-outline-secondary btn-sm" onclick="rAudit()"><i class="bi bi-arrow-clockwise"></i> Refresh</button></div>
    <div class="card border-0 shadow-sm"><div class="card-body"><div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead><tr><th>Time</th><th>User</th><th>Action</th><th>Details</th></tr></thead><tbody>
    ${rows.map(a => `<tr class="${cls(a)}"><td class="text-nowrap small">${esc(new Date(a.ts).toLocaleString('en-GB'))}</td><td>${esc(a.by)} <span class="small text-muted">${esc(a.role)}</span></td><td><span class="badge text-bg-light border">${esc(a.action)}</span></td><td class="small">${esc(a.detail)}</td></tr>`).join('')}
    </tbody></table></div></div></div>`;
  } catch (e) { C().innerHTML = `<div class="alert alert-danger">${esc(e.message)}</div>`; }
}

/* ---------------- Backup / restore (admin) ---------------- */
async function exportFull() {
  try {
    toast('Preparing full backup…', 'info');
    const n = buildState(await fetchAll(true));
    const ids = n.students.filter(s => s.hasPhoto).map(s => s.id), byId = {}; n.students.forEach(s => { byId[s.id] = s; });
    for (let i = 0; i < ids.length; i += 40) { const r = await api('photos', { ids: ids.slice(i, i + 40) }); for (const id in r.photos) byId[id].photo = r.photos[id]; }
    n.students.forEach(s => delete s.hasPhoto);
    n.counters = { pay: Math.max(0, ...n.payments.map(p => num(p.no))) + 1, stu: n.students.length + 1, vch: Math.max(0, ...n.expenses.map(e => num(e.no))) + 1 };
    S.settings.lastBackup = todayISO(); save();
    n.settings.lastBackup = todayISO();
    dl('tasrif-backup-' + todayISO() + '.json', JSON.stringify(n, null, 2), 'application/json');
    toast('Backup downloaded (file attachments of homework are not included)', 'success');
    if (tab === 'dashboard' || tab === 'data') render();
  } catch (e) { toast('Backup failed: ' + e.message, 'danger'); }
}
function importFull(inp) {
  const f = inp.files[0]; if (!f) return; const r = new FileReader();
  r.onload = async () => {
    try {
      const d = JSON.parse(r.result); if (!d || !Array.isArray(d.students)) throw new Error('Invalid backup file');
      if (!confirm('Replace ALL current data on the server with this backup?\n(Users and logins are not touched.)')) return;
      const n = Object.assign(blank(), d);
      n.settings = Object.assign(blank().settings, d.settings || {}); delete n.settings.pin; delete n.settings.lang; delete n.settings.dark;
      ['batches', 'students', 'payments', 'expenses', 'exams'].forEach(k => { n[k] = Array.isArray(d[k]) ? d[k] : []; });
      n.attendance = d.attendance || {}; n.marks = d.marks || {};
      n.homework = Array.isArray(d.homework) ? d.homework : S.homework; n.submissions = Array.isArray(d.submissions) ? d.submissions : S.submissions;
      const c = Object.assign({ pay: 1, stu: 1, vch: 1 }, d.counters || {});
      n.expenses.slice().sort((a, b) => (a.date || '').localeCompare(b.date || '')).forEach(e => { if (!e.no) e.no = c.vch++; });
      toast('Importing… please wait', 'info');
      S = n; save(); await flush();
      await api('setCounters', { pay: Math.max(num(c.pay) - 1, ...n.payments.map(p => num(p.no)), 0), stu: Math.max(num(c.stu) - 1, n.students.length), vch: Math.max(num(c.vch) - 1, ...n.expenses.map(e => num(e.no)), 0) });
      buildNav(); render(); toast('Backup restored to the server', 'success');
    } catch (e) { toast(e.message || 'Invalid backup file', 'danger'); }
  };
  r.readAsText(f); inp.value = '';
}

/* ---------------- start ---------------- */
async function boot() {
  const bootEl = document.getElementById('boot');
  try {
    ME = (await api('me')).user; ROLE = ME.role;
    if (ROLE === 'student') { location.replace('/student'); return; }
    if (ME.mustChange) { location.replace('/'); return; }
  } catch (e) { if (e.status === 401) return; bootEl.innerHTML = '<div class="text-danger">Cannot reach the server. Please refresh.</div>'; return; }
  TABS = TABS_ALL.filter(t => isAdmin() || STAFF_TABS.includes(t[0]));
  try { applyLoaded(await fetchAll()); } catch (e) { bootEl.innerHTML = '<div class="text-danger">' + esc(e.message) + '</div>'; return; }
  document.getElementById('whoName').textContent = ME.name || ME.username;
  document.getElementById('whoRole').textContent = ROLE === 'admin' ? 'Admin' : 'Staff';
  bootEl.remove();
  buildNav(); render(); loadPhotos(); setSync('saved');
  TCH.idleLogout(30);
  setInterval(refresh, 60000);
}
boot();
