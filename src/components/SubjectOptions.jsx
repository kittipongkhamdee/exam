// SubjectOptions.jsx — <option>s of a <select>, under one <optgroup> per
// ภาคเรียน/ปีการศึกษา. TermOptions takes any rows (exam sets, รอบสอบ, ...);
// the default export is the "เลือกวิชา" version, each option showing
// รหัสวิชา ชื่อวิชา (ชั้น/ห้อง). `getClassLabel` lets a picker that merges rooms
// show just the ชั้น.

import { formatGradeRoom } from '../lib/format';
import { groupByTerm, subjectTitle } from '../lib/subject-term';

export function TermOptions({ items, getSubject, getLabel }) {
  return groupByTerm(items, getSubject).map(g => (
    <optgroup key={g.key} label={g.label}>
      {g.items.map(item => <option key={item.id} value={item.id}>{getLabel(item)}</option>)}
    </optgroup>
  ));
}

export default function SubjectOptions({ subjects, getClassLabel = s => formatGradeRoom(s.grade_level, s.room) }) {
  return <TermOptions items={subjects} getLabel={s => `${subjectTitle(s)} (ชั้น ${getClassLabel(s)})`} />;
}
