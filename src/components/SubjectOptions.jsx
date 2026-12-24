// SubjectOptions.jsx — the <option>s of a "เลือกวิชา" <select>, under one
// <optgroup> per ภาคเรียน/ปีการศึกษา, each showing รหัสวิชา ชื่อวิชา (ชั้น/ห้อง).
// `getClassLabel` lets a picker that merges rooms show just the ชั้น.

import { formatGradeRoom } from '../lib/format';
import { groupByTerm, subjectTitle } from '../lib/subject-term';

export default function SubjectOptions({ subjects, getClassLabel = s => formatGradeRoom(s.grade_level, s.room) }) {
  return groupByTerm(subjects).map(g => (
    <optgroup key={g.key} label={g.label}>
      {g.items.map(s => (
        <option key={s.id} value={s.id}>{subjectTitle(s)} (ชั้น {getClassLabel(s)})</option>
      ))}
    </optgroup>
  ));
}
