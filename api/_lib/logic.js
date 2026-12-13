'use strict';
// Server-side copies of fee + result calculations (used by the student portal).
const num = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
const dhakaNow = () => new Date(Date.now() + 6 * 3600e3);
const todayISO = () => dhakaNow().toISOString().slice(0, 10);
const thisMonth = () => todayISO().slice(0, 7);
function monthsRange(a, b) {
  const out = []; if (!a || !b || a > b) return out;
  let [y, m] = a.split('-').map(Number); const [y2, m2] = b.split('-').map(Number);
  while (y < y2 || (y === y2 && m <= m2)) { out.push(y + '-' + String(m).padStart(2, '0')); m++; if (m > 12) { m = 1; y++; } if (out.length > 600) break; }
  return out;
}
const jm = s => (s.joinDate || todayISO()).slice(0, 7);
const lastBill = s => (s.active === false && s.endMonth) ? s.endMonth : thisMonth();
const feeOf = s => Math.max(0, num(s.monthlyFee) - num(s.discount));
const billFor = (s, m) => feeOf(s) + (m === jm(s) ? num(s.admissionFee) : 0);

function statement(s, payments) {
  const end = lastBill(s);
  const months = monthsRange(jm(s), end);
  const rows = months.map(m => {
    const bill = billFor(s, m);
    const paid = payments.filter(p => p.month === m).reduce((a, p) => a + num(p.amount), 0);
    return { month: m, bill, paid, due: bill - paid };
  });
  const billed = rows.reduce((a, r) => a + r.bill, 0);
  const paid = payments.reduce((a, p) => a + num(p.amount), 0);
  return { rows, billed, paid, due: Math.max(0, billed - paid), advance: Math.max(0, paid - billed) };
}

const GRADES = [[80, 'A+', 5], [70, 'A', 4], [60, 'A-', 3.5], [50, 'B', 3], [40, 'C', 2], [33, 'D', 1]];
function gradeOf(v, full, pass) {
  if (v < pass) return { l: 'F', p: 0 };
  const pc = full ? v * 100 / full : 0;
  for (const g of GRADES) if (pc >= g[0]) return { l: g[1], p: g[2] };
  return { l: 'F', p: 0 };
}
const gpaLetter = g => g >= 5 ? 'A+' : g >= 4 ? 'A' : g >= 3.5 ? 'A-' : g >= 3 ? 'B' : g >= 2 ? 'C' : g >= 1 ? 'D' : 'F';
function examResult(ex, mk) {
  mk = mk || {};
  let total = 0, full = 0, pts = 0, entered = 0, fail = false;
  const subs = Array.isArray(ex.subjects) ? ex.subjects : [];
  const rows = subs.map(sub => {
    const raw = mk[sub.id], has = raw !== undefined && raw !== null && raw !== '';
    const v = has ? num(raw) : null; full += num(sub.full);
    let g = { l: 'F', p: 0 };
    if (has) { entered++; total += v; g = gradeOf(v, num(sub.full), num(sub.pass)); }
    if (g.l === 'F') fail = true;
    pts += g.p;
    return { name: sub.name, full: num(sub.full), pass: num(sub.pass), v, grade: g.l, point: g.p };
  });
  const n = subs.length || 1;
  const gpa = fail ? 0 : Math.round(pts / n * 100) / 100;
  return { rows, total, full, gpa, fail, entered, grade: fail ? 'F' : gpaLetter(gpa), status: entered === 0 ? 'Pending' : fail ? 'Fail' : 'Pass' };
}
// position of one student without exposing others' marks
function position(ex, marksByStudent, students, sid) {
  const list = students.filter(s => s.batchId === ex.batchId && (s.active !== false || marksByStudent[s.id])).map(s => ({ s, r: examResult(ex, marksByStudent[s.id]) }));
  list.sort((a, b) => ((a.r.entered === 0) - (b.r.entered === 0)) || (a.r.fail - b.r.fail) || (b.r.gpa - a.r.gpa) || (b.r.total - a.r.total) || (a.s.name || '').localeCompare(b.s.name || ''));
  let pos = 0, mine = null;
  list.forEach(x => { x.pos = x.r.entered > 0 ? ++pos : null; if (x.s.id === sid) mine = x.pos; });
  return { position: mine, of: list.filter(x => x.r.entered > 0).length };
}
module.exports = { num, todayISO, thisMonth, monthsRange, statement, examResult, position, dhakaNow };
