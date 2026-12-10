import mongoose from 'mongoose';
import { NextTermSetting, Result, Subject, serialize, serializeMany } from '../config/db.js';
import { calculateStudentPosition } from './grading.js';
import { subjectSupportsClass } from './subject-level.js';

const JUNIOR_SUBJECT_ORDER = [
  'Mathematics',
  'English Language',
  'Intermediate Science',
  'Social and Citizenship Education',
  'Business Studies',
  'Agricultural Science',
  'Digital Technology',
  'Physical and Health Education',
  'Home Economics',
];

export async function getOrderedSubjectsForClass(className) {
  const subjects = await Subject.find();
  const ordered = JUNIOR_SUBJECT_ORDER
    .map((name) => subjects.find((item) => item.subject_name === name))
    .filter(Boolean);
  const remaining = subjects.filter((item) => !JUNIOR_SUBJECT_ORDER.includes(item.subject_name));
  return serializeMany(
    [...ordered, ...remaining].filter((subject) => subjectSupportsClass(subject, className))
  );
}

export async function buildStudentResultSheet({ student, sessionId, termId }) {
  const studentId = student._id || student.id;
  const rows = (await Result.find({
    student_id: studentId,
    session_id: new mongoose.Types.ObjectId(sessionId),
    term_id: new mongoose.Types.ObjectId(termId)
  })
    .populate('subject_id')
    .populate('session_id')
    .populate('term_id'))
    .map((row) => ({
      ...serialize(row),
      subject_name: row.subject_id?.subject_name,
      session_name: row.session_id?.session_name,
      term_name: row.term_id?.term_name
    }))
    .sort((a, b) => (a.subject_name || '').localeCompare(b.subject_name || ''));

  const totalScore = rows.reduce((sum, row) => sum + Number(row.total || 0), 0);
  const averageScore = rows.length ? Number((totalScore / rows.length).toFixed(2)) : 0;
  const position = await calculateStudentPosition(sessionId, termId, studentId);
  const subjects = await getOrderedSubjectsForClass(student.class_id?.class_name);
  const nextTermSetting = await NextTermSetting.findOne({ key: 'next_term_start' });

  return {
    results: rows,
    subjects,
    summary: {
      totalScore,
      averageScore,
      position,
      attendance: rows[0]?.attendance ?? null,
      principalRemark: rows[0]?.principal_remark ?? null
    },
    nextTermStart: nextTermSetting?.value || ''
  };
}
