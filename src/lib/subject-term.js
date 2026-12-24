// subject-term.js — labels and grouping for วิชา pickers.
//
// `subjects` is owned by the ปพ.5 system, which stores one row per course,
// per ห้อง, per term (academic_year e.g. "2568" + semester 1/2), and copies
// a course into the next term under the same subject_code. So a name alone
// (or even name + ชั้น) doesn't identify a row: show the code, and group by
// term.

import { formatGradeRoom } from './format';

function hasTerm(s) {
  return s?.academic_year != null && s.academic_year !== '';
}

export function termKey(s) {
  return hasTerm(s) ? `${s.academic_year}/${s.semester ?? ''}` : '';
}

export function termLabel(s) {
  if (!hasTerm(s)) return 'ไม่ระบุภาคเรียน';
  return s.semester ? `ภาคเรียนที่ ${s.semester}/${s.academic_year}` : `ปีการศึกษา ${s.academic_year}`;
}

// Newest term first; rows without a term last.
function compareTermDesc(a, b) {
  return (hasTerm(b) - hasTerm(a))
    || (Number(b?.academic_year) || 0) - (Number(a?.academic_year) || 0)
    || (Number(b?.semester) || 0) - (Number(a?.semester) || 0);
}

export function subjectTitle(s) {
  return [s?.subject_code, s?.subject_name].filter(Boolean).join(' ');
}

// "ว21103 เทคโนโลยี (ชั้น ม.1/2)"
export function subjectWithClass(s) {
  return `${subjectTitle(s)} (ชั้น ${formatGradeRoom(s?.grade_level, s?.room)})`;
}

/**
 * Splits rows into one bucket per term, newest first, keeping each term's
 * rows in the order they came in. getSubject finds a row's subject when the
 * row isn't one itself (e.g. an exam set's `subjects` embed).
 * @returns {Array<{ key: string, label: string, items: any[] }>}
 */
export function groupByTerm(items, getSubject = item => item) {
  const groups = new Map();
  for (const item of [...items].sort((a, b) => compareTermDesc(getSubject(a), getSubject(b)))) {
    const s = getSubject(item);
    const key = termKey(s);
    if (!groups.has(key)) groups.set(key, { key, label: termLabel(s), items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}
