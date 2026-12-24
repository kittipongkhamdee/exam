// bank-db.js
//
// Supabase data-access helpers for the AI-assisted question bank feature:
//
//   bank_questions  (id, subject_id, indicator_id, difficulty, num_choices,
//                     question_text, choices jsonb, correct_choice,
//                     explanation, source, created_by, created_at)
//
// RLS on bank_questions follows the same pattern as omr_quizzes: the owning
// teacher (subjects.user_id = auth.uid()) can manage their own rows, admins
// (is_admin()) can manage everything. listMyBankQuestions still adds an
// explicit subjects.user_id filter on top of RLS — same reasoning as
// omr-db.js's listMyQuizzes: an admin session must not see every teacher's
// bank in what's meant to be "my own" here.
//
// indicators is a separate, pre-populated reference table (the national
// core curriculum's ตัวชี้วัดระหว่างทาง/ปลายทาง) keyed by subject_group +
// grade_level (text, e.g. "วิทยาศาสตร์และเทคโนโลยี" / "ม.1"), not by
// subject_id — a subject's matching indicators are looked up by that text
// pair rather than a foreign key, since the same indicator applies to every
// teacher's "ม.1" subject in that learning area.
//
// bank_questions.image_path optionally points at an object in the private
// bank-question-images bucket ({teacherUid}/...), mirroring omr-scan-photos.
// Only questions with source = 'manual' may carry an image — AI can't draw
// an accurate diagram, so the picker UI hides the upload control for
// source = 'ai' rows entirely rather than relying on this module to enforce
// it.

const BANK_IMAGE_BUCKET = 'bank-question-images';

/**
 * Upload an image for a manually-created bank question and return the
 * storage path to save on the row's image_path column.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{ userId: string, blob: Blob, contentType: string }} args
 */
export async function uploadBankQuestionImage(supabase, { userId, blob, contentType }) {
  const ext = contentType === 'image/png' ? 'png' : 'jpg';
  const path = `${userId}/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage.from(BANK_IMAGE_BUCKET).upload(path, blob, { contentType });
  if (error) throw error;
  return path;
}

/**
 * Get a temporary signed URL for a bank question's image.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} path
 * @param {number} [expiresIn]
 */
export async function getBankQuestionImageUrl(supabase, path, expiresIn = 3600) {
  const { data, error } = await supabase.storage.from(BANK_IMAGE_BUCKET).createSignedUrl(path, expiresIn);
  if (error) throw error;
  return data.signedUrl;
}

/**
 * Delete a bank question's image from storage (e.g. when it's replaced or
 * removed from an edit form).
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} path
 */
export async function deleteBankQuestionImage(supabase, path) {
  if (!path) return;
  const { error } = await supabase.storage.from(BANK_IMAGE_BUCKET).remove([path]);
  if (error) throw error;
}

/**
 * List every subject the caller teaches, for the bank's subject picker.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 */
export async function listMySubjects(supabase) {
  const { data: { user } } = await supabase.auth.getUser();
  const { data, error } = await supabase
    .from('subjects')
    .select('id, subject_name, subject_code, subject_group, subject_type, grade_level, room, academic_year, semester')
    .eq('user_id', user?.id ?? '')
    .order('grade_level', { ascending: true })
    .order('room', { ascending: true });
  if (error) throw error;
  return data;
}

// indicators.grade_level is text like "ม.1".."ม.6", plus a combined
// "ม.4-6" for subjects taught across all three upper-secondary years.
function indicatorGradeLevels(subjectGradeLevel) {
  const levels = [`ม.${subjectGradeLevel}`];
  if (['4', '5', '6'].includes(String(subjectGradeLevel))) levels.push('ม.4-6');
  return levels;
}

/**
 * List the core-curriculum indicators matching a subject's learning area,
 * subject type, and grade level, for the "เลือกตัวชี้วัด" step of AI
 * question generation. `indicators` rows carry both a subject_group AND a
 * subject_type/subject_code — a รายวิชาพื้นฐาน (core) row's indicators are
 * keyed by subject_group + grade_level alone, but a วิชาเพิ่มเติม
 * (elective) row's indicators are keyed by its own specific subject_code
 * instead, since electives sharing a broad subject_group (e.g. a computing
 * elective filed under "วิทยาศาสตร์และเทคโนโลยี") do NOT share that whole
 * learning area's indicators — matching on subject_group alone would also
 * pull in every unrelated core indicator in that area (e.g. biology
 * ตัวชี้วัด showing up for a spreadsheet-program elective). subject_type
 * null (legacy rows predating this field) is treated as รายวิชาพื้นฐาน,
 * matching how every other pre-existing subject already behaved.
 * `kind` optionally narrows to ตัวชี้วัดระหว่างทาง or ปลายทาง —
 * indicators.kind's only two allowed values.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{ subject_group: string, subject_type?: string, subject_code?: string, grade_level: string }} subject
 * @param {{ kind?: 'ระหว่างทาง'|'ปลายทาง' }} [opts]
 */
export async function listIndicatorsForSubject(supabase, subject, opts = {}) {
  let query = supabase
    .from('indicators')
    .select('id, standard_code, indicator_code, indicator_text, kind')
    .in('grade_level', indicatorGradeLevels(subject.grade_level));
  query = subject.subject_type === 'วิชาเพิ่มเติม'
    ? query.eq('subject_type', 'วิชาเพิ่มเติม').eq('subject_code', subject.subject_code)
    : query.eq('subject_type', 'รายวิชาพื้นฐาน').eq('subject_group', subject.subject_group);
  if (opts.kind) query = query.eq('kind', opts.kind);
  const { data, error } = await query.order('indicator_code', { ascending: true });
  if (error) throw error;
  return data;
}

/**
 * List a subject's learning units from the teacher's own assessment plan
 * (หน่วยการเรียนรู้ในแผนการวัดและประเมินผล — the same eval_plan_units data
 * the ปพ.5 system's unit-planning screen writes), each with whatever
 * core-curriculum indicator(s) the teacher already linked to it via
 * eval_plan_unit_indicators. For a วิชาเพิ่มเติม unit — which can't link
 * to `indicators` at all, since that table only holds รายวิชาพื้นฐาน rows
 * — the unit simply comes back with an empty indicators array, and the
 * caller falls back to the unit's own name as a free-text topic (in
 * practice this is where a school's own ผลการเรียนรู้ for an elective
 * ends up, since there's nowhere else to record it).
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} subjectId
 */
export async function listEvalPlanUnitsForSubject(supabase, subjectId) {
  const { data, error } = await supabase
    .from('eval_plan_units')
    .select(`
      id, seq, unit_name, hours, weight,
      eval_plan_unit_indicators ( indicators ( id, indicator_code, indicator_text, kind ) )
    `)
    .eq('subject_id', subjectId)
    .order('seq', { ascending: true });
  if (error) throw error;
  return (data || []).map(u => ({
    id: u.id,
    seq: u.seq,
    unit_name: u.unit_name,
    hours: u.hours,
    weight: u.weight,
    indicators: (u.eval_plan_unit_indicators || []).map(x => x.indicators).filter(Boolean),
  }));
}

/**
 * List this teacher's saved bank questions, newest first, each with its
 * subject and (if any) source indicator attached.
 *
 * opts.subjectIds (plural) is how a caller pools the bank across every
 * ห้อง teaching the same course — bank_questions is still stored one row
 * per subjects.id (one per ห้อง), but a subject_code identifies "the same
 * course, different ห้อง" (see BankTool.jsx/ExamSetTool.jsx's own
 * sameCodeRooms), so a caller that's already resolved a subject's sibling
 * ห้อง ids can pass all of them here to read them as one shared pool,
 * without this module needing to know how that grouping was computed.
 * opts.subjectId (singular) still exact-matches one row, for a caller that
 * genuinely wants only that ห้อง's own questions.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{ subjectId?: string, subjectIds?: string[] }} [opts]
 */
export async function listMyBankQuestions(supabase, opts = {}) {
  const { data: { user } } = await supabase.auth.getUser();
  let query = supabase
    .from('bank_questions')
    .select(`
      id, subject_id, indicator_id, difficulty, num_choices, question_text, choices, correct_choice, explanation, source, image_path, created_at, group_id,
      subjects!inner ( subject_name, subject_code, grade_level, room, academic_year, semester, user_id ),
      indicators ( indicator_code, indicator_text ),
      bank_question_groups ( label )
    `)
    .eq('subjects.user_id', user?.id ?? '')
    .order('created_at', { ascending: false });
  if (opts.subjectIds?.length) query = query.in('subject_id', opts.subjectIds);
  else if (opts.subjectId) query = query.eq('subject_id', opts.subjectId);
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

/**
 * Save a batch of drafted questions (AI-generated or hand-written) into the
 * bank. Each item carries its own subject_id/indicator_id since a single
 * generation run can span more than one selected indicator.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {Array<{
 *   subject_id: string, indicator_id?: number|null, difficulty: string,
 *   question_text: string, choices: string[], correct_choice: number,
 *   explanation?: string, source?: 'ai'|'manual', image_path?: string|null,
 * }>} questions
 * @returns {Promise<Array<{id: string}>>} the newly inserted rows' ids, in the same order as `questions`
 */
export async function saveBankQuestions(supabase, questions) {
  const { data: { user } } = await supabase.auth.getUser();
  const rows = questions.map(q => ({
    subject_id: q.subject_id,
    indicator_id: q.indicator_id || null,
    difficulty: q.difficulty,
    num_choices: q.choices.length,
    question_text: q.question_text,
    choices: q.choices,
    correct_choice: q.correct_choice,
    explanation: q.explanation || '',
    source: q.source || 'ai',
    image_path: q.source === 'manual' ? (q.image_path || null) : null,
    created_by: user.id,
  }));
  const { data, error } = await supabase.from('bank_questions').insert(rows).select('id');
  if (error) throw error;
  return data;
}

/**
 * Update one saved bank question's editable fields.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} id
 * @param {{ question_text: string, choices: string[], correct_choice: number, explanation?: string, image_path?: string|null, difficulty?: string }} patch
 */
export async function updateBankQuestion(supabase, id, patch) {
  const { error } = await supabase.from('bank_questions').update({
    question_text: patch.question_text,
    choices: patch.choices,
    num_choices: patch.choices.length,
    correct_choice: patch.correct_choice,
    explanation: patch.explanation || '',
    image_path: patch.image_path || null,
    difficulty: patch.difficulty || 'medium',
  }).eq('id', id);
  if (error) throw error;
}

/**
 * Delete one bank question.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} id
 */
export async function deleteBankQuestion(supabase, id) {
  const { error } = await supabase.from('bank_questions').delete().eq('id', id);
  if (error) throw error;
}

/**
 * Create a "กลุ่มคำถามต่อเนื่อง" (passage/stimulus-based question cluster —
 * e.g. one reading passage feeding several dependent questions) and assign
 * it to the given bank_questions in one step. Any of questionIds that
 * already belonged to a different group is moved into this new one instead
 * — a teacher regrouping a mixed selection always ends up with one group,
 * never a dangling mix.
 *
 * Grouped questions stay ungraded/independent everywhere else in the app —
 * the only place group membership matters is the online exam's per-student
 * shuffle (see start_exam_attempt), which treats every question sharing a
 * group_id as one atomic unit: shuffled together as a block (when
 * shuffle_questions is on) but never split apart or reordered relative to
 * each other, using their online_exam_set_questions.seq (the order the
 * teacher built the ชุดข้อสอบ in) to fix their relative order within the
 * group.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{ subjectId: string, label?: string, questionIds: string[] }} args
 * @returns {Promise<string>} the new group's id
 */
export async function createBankQuestionGroup(supabase, { subjectId, label = '', questionIds }) {
  const { data: { user } } = await supabase.auth.getUser();
  const { data, error } = await supabase
    .from('bank_question_groups')
    .insert({ subject_id: subjectId, label: label.trim(), created_by: user.id })
    .select('id')
    .single();
  if (error) throw error;
  const { error: assignError } = await supabase.from('bank_questions').update({ group_id: data.id }).in('id', questionIds);
  if (assignError) throw assignError;
  return data.id;
}

/**
 * Take the given bank_questions out of whatever group they're in (a no-op
 * for a question that isn't grouped). Pass every member of a group to
 * dissolve it entirely, or just one to remove that question alone.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string[]} questionIds
 */
export async function removeBankQuestionsFromGroup(supabase, questionIds) {
  const { error } = await supabase.from('bank_questions').update({ group_id: null }).in('id', questionIds);
  if (error) throw error;
}
