import { Router } from 'express';
import { Result, serialize, Student, Subject, Session, Term, Class } from '../config/db.js';
import { computeClassPositions } from '../utils/ranking.js';
import mongoose from 'mongoose';
import { authenticate, requireRole } from '../middleware/auth.js';
import { normalizeScore } from '../utils/grading.js';
import { logActivity } from '../utils/activity.js';
import { subjectSupportsClass } from '../utils/subject-level.js';
import { generateCsvTemplate } from '../utils/csv.js';
import { createXlsxWorkbook } from '../utils/xlsxWorkbook.js';

const router = Router();
router.use(authenticate, requireRole('admin'));

// Download a server-generated workbook containing every class in a school section.
router.get('/download-workbook', async (req, res, next) => {
  try {
    const { sessionId, termId, level, classId } = req.query;
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Select a valid session and term.' });
    }
    if (!['all', 'class'].includes(level) || (level === 'class' && !mongoose.Types.ObjectId.isValid(classId))) {
      return res.status(400).json({ message: 'Select a class or choose all classes.' });
    }
    const [session, term, classes] = await Promise.all([
      Session.findById(sessionId).lean(),
      Term.findById(termId).lean(),
      Class.find().lean()
    ]);
    if (!session || !term) return res.status(404).json({ message: 'The selected session or term was not found.' });

    const levelClasses = classes
      .filter((item) => level === 'class' ? String(item._id) === String(classId) : /^(JSS|SS)\s*[1-3]$/i.test(item.class_name.trim()))
      .sort((a, b) => a.class_name.localeCompare(b.class_name, undefined, { numeric: true }));
    if (!levelClasses.length) return res.status(404).json({ message: 'No classes were found for this section.' });
    if (level === 'class' && !/^(JSS|SS)\s*[1-3]$/i.test(levelClasses[0].class_name.trim())) {
      return res.status(400).json({ message: 'Select a JSS1–JSS3 or SS1–SS3 class.' });
    }

    const sheets = [];
    for (const klass of levelClasses) {
      const classLevel = /^(SS)\s*[1-3]$/i.test(klass.class_name.trim()) ? 'senior' : 'junior';
      const subjects = await Subject.find({ class_levels: classLevel }).sort({ subject_name: 1 }).lean();
      const students = await Student.find({ class_id: klass._id }).sort({ last_name: 1, first_name: 1, admission_number: 1 }).lean();
      const studentIds = students.map((student) => student._id);
      const records = studentIds.length ? await Result.find({
        student_id: { $in: studentIds }, session_id: session._id, term_id: term._id
      }).lean() : [];
      const byStudent = new Map(students.map((student) => [String(student._id), new Map()]));
      for (const record of records) byStudent.get(String(record.student_id))?.set(String(record.subject_id), record);

      const rows = students.map((student) => {
        const scores = subjects.map((subject) => byStudent.get(String(student._id))?.get(String(subject._id)));
        const present = scores.map((record) => record && Number(record.total)).filter(Number.isFinite);
        return {
          student,
          scores,
          total: present.reduce((sum, value) => sum + value, 0),
          average: present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null
        };
      });
      const rankOrder = [...rows].sort((a, b) => b.total - a.total || `${a.student.last_name} ${a.student.first_name}`.localeCompare(`${b.student.last_name} ${b.student.first_name}`));
      let rank = 0;
      let previousTotal = null;
      const positions = new Map();
      rankOrder.forEach((row, index) => {
        if (row.total !== previousTotal) rank = index + 1;
        previousTotal = row.total;
        positions.set(String(row.student._id), row.total > 0 ? rank : '');
      });

      const headers = ['S/N', 'Matric Number', 'Name', 'Class', ...subjects.map((subject) => subject.subject_name), 'Total', 'Average', 'Position'];
      const sheetRows = [
        ['AN-NAHEEM ACADEMY'],
        [`Session: ${session.session_name}    Term: ${term.term_name}`],
        [klass.class_name],
        headers
      ];
      rows.forEach(({ student, scores, total, average }, index) => {
        sheetRows.push([
          index + 1,
          String(student.admission_number || ''),
          `${student.last_name} ${student.first_name}`.trim(),
          klass.class_name,
          ...scores.map((record) => record && Number.isFinite(Number(record.total)) ? Number(record.total) : null),
          total,
          average === null ? null : Number(average.toFixed(2)),
          positions.get(String(student._id))
        ]);
      });
      sheets.push({ name: klass.class_name, rows: sheetRows });
    }

    const safeSession = session.session_name.replace(/[^a-z0-9-]/gi, '-');
    const termIndex = ['first', 'second', 'third'].findIndex((word) => term.term_name.toLowerCase().includes(word));
    const safeTerm = termIndex >= 0
      ? `Term${termIndex + 1}`
      : term.term_name.replace(/[^a-z0-9-]/gi, '-').replace(/-+/g, '');
    const filename = `${level === 'class' ? levelClasses[0].class_name.replace(/\s+/g, '') : 'All_Classes'}_Results_${safeSession}_${safeTerm}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(createXlsxWorkbook(sheets)));
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// Download CSV Template (blank or pre-filled with real students)
// -------------------------------------------------------------
router.get('/csv-template', async (req, res, next) => {
  try {
    const { sessionId, termId, classId, includeStudents } = req.query;
    const shouldIncludeStudents = includeStudents === 'true' || includeStudents === '1' || includeStudents === true;

    let students = [];
    let subjects = [];
    let className = 'JSS 1';

    if (shouldIncludeStudents) {
      const studentFilter = classId && mongoose.Types.ObjectId.isValid(classId) ? { class_id: classId } : {};
      students = await Student.find(studentFilter)
        .populate('class_id')
        .sort({ admission_number: 1 });
    }
    if (classId && mongoose.Types.ObjectId.isValid(classId)) {
      const selectedClass = await Class.findById(classId).select('class_name');
      className = selectedClass?.class_name || className;
    }

    subjects = await Subject.find().sort({ subject_name: 1 });

    const csvContent = generateCsvTemplate({
      students,
      subjects,
      includeStudents: shouldIncludeStudents,
      className
    });

    const filename = shouldIncludeStudents ? 'results_template_with_students.csv' : 'results_upload_sample.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvContent);
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// Bulk upload or update results for a single student (admin only)
// -------------------------------------------------------------
router.post('/bulk', async (req, res, next) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const {
      studentId,
      sessionId,
      termId,
      scores = [],
      attendance = null,
      principalRemark = null,
      principal_remark: principalRemarkSnake = null,
      attendance: attendanceSnake = null
    } = req.body;

    // ---------- basic validation ----------
    if (!studentId || !sessionId || !termId) {
      return res.status(400).json({ message: 'Missing required studentId, sessionId or termId' });
    }
    if (![studentId, sessionId, termId].every((value) => mongoose.Types.ObjectId.isValid(value))) {
      return res.status(400).json({ message: 'Invalid studentId, sessionId or termId' });
    }
    if (!Array.isArray(scores)) {
      return res.status(400).json({ message: 'Scores must be an array' });
    }
    // Detect duplicate subjectIds in the payload
    const subjectIds = scores.map((score) => String((score.subjectId ?? score.subject_id) || '')).filter(Boolean);
    const duplicates = subjectIds.filter((id, i) => subjectIds.indexOf(id) !== i);
    if (duplicates.length) {
      return res.status(400).json({ message: 'Duplicate subjectId entries detected', duplicates });
    }
    const invalidSubject = scores.find((raw) => !mongoose.Types.ObjectId.isValid(raw.subjectId ?? raw.subject_id));
    if (invalidSubject) {
      return res.status(400).json({ message: 'Invalid subjectId in score payload' });
    }

    const student = await Student.findById(studentId).populate('class_id');
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    const requestedSubjectIds = [...new Set(scores.map((raw) => String(raw.subjectId ?? raw.subject_id)))];
    const requestedSubjects = await Subject.find({ _id: { $in: requestedSubjectIds } });
    if (requestedSubjects.length !== requestedSubjectIds.length) {
      return res.status(400).json({ message: 'One or more selected subjects could not be found' });
    }
    const unavailableSubject = requestedSubjects.find(
      (subject) => !subjectSupportsClass(subject, student.class_id?.class_name)
    );
    if (unavailableSubject) {
      return res.status(400).json({
        message: `${unavailableSubject.subject_name} is not assigned to ${student.class_id?.class_name || 'this class'}`
      });
    }

    // Prepare bulk operations
    const ops = scores.map((raw) => {
      // Normalise field names (frontend may send snake_case)
      const score = {
        firstCa: raw.first_ca ?? raw.firstCa ?? raw.firstCA,
        secondCa: raw.second_ca ?? raw.secondCa ?? raw.secondCA,
        exam: raw.exam ?? raw.examination,
        subjectId: raw.subjectId ?? raw.subject_id
      };
      const calculated = normalizeScore(score);
      return {
        updateOne: {
          filter: {
            student_id: new mongoose.Types.ObjectId(studentId),
            subject_id: new mongoose.Types.ObjectId(score.subjectId),
            session_id: new mongoose.Types.ObjectId(sessionId),
            term_id: new mongoose.Types.ObjectId(termId)
          },
          update: {
            $set: {
              first_ca: String(score.firstCa ?? calculated.firstCa),
              second_ca: String(score.secondCa ?? calculated.secondCa),
              exam: String(score.exam ?? calculated.exam),
              total: calculated.total,
              grade: calculated.grade,
              remark: calculated.remark,
              attendance: (attendance ?? attendanceSnake ?? '') === '' ? null : (attendance ?? attendanceSnake),
              principal_remark: principalRemark ?? principalRemarkSnake ?? null
            }
          },
          upsert: true
        }
      };
    });

    if (ops.length) {
      await Result.bulkWrite(ops, { session });
    }

    // Always update attendance and principal_remark on existing rows for this
    // student/session/term — even when no score changes were submitted.
    const remarkValue = principalRemark ?? principalRemarkSnake ?? undefined;
    const attendanceValue = (attendance ?? attendanceSnake ?? '') === '' ? null : (attendance ?? attendanceSnake);

    const metaUpdateFields = {};
    if (remarkValue !== undefined) metaUpdateFields.principal_remark = remarkValue;
    if (attendance !== undefined || attendanceSnake !== undefined) {
      metaUpdateFields.attendance = attendanceValue;
    }

    if (Object.keys(metaUpdateFields).length) {
      await Result.updateMany(
        {
          student_id: new mongoose.Types.ObjectId(studentId),
          session_id: new mongoose.Types.ObjectId(sessionId),
          term_id: new mongoose.Types.ObjectId(termId)
        },
        { $set: metaUpdateFields },
        { session }
      );
    }

    await logActivity('Admin', `Uploaded results for student #${studentId}`);
    await session.commitTransaction();
    res.json({ message: 'Results saved successfully' });
  } catch (error) {
    await session.abortTransaction();
    next(error);
  } finally {
    session.endSession();
  }
});

// -------------------------------------------------------------
// Update all results for a student (alias/handler for PUT /results/student/:studentId)
// -------------------------------------------------------------
router.put('/student/:studentId', async (req, res, next) => {
  const { studentId } = req.params;
  const sessionId = req.body.sessionId || req.query.sessionId;
  const termId = req.body.termId || req.query.termId;

  req.body.studentId = studentId;
  req.body.sessionId = sessionId;
  req.body.termId = termId;

  // Delegate to bulk upsert logic
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const {
      scores = [],
      attendance = null,
      principalRemark = null,
      principal_remark: principalRemarkSnake = null,
      attendance: attendanceSnake = null
    } = req.body;

    if (!studentId || !sessionId || !termId) {
      return res.status(400).json({ message: 'Missing required studentId, sessionId or termId' });
    }
    if (![studentId, sessionId, termId].every((value) => mongoose.Types.ObjectId.isValid(value))) {
      return res.status(400).json({ message: 'Invalid studentId, sessionId or termId' });
    }

    const ops = (scores || []).map((raw) => {
      const score = {
        firstCa: raw.first_ca ?? raw.firstCa ?? raw.firstCA,
        secondCa: raw.second_ca ?? raw.secondCa ?? raw.secondCA,
        exam: raw.exam ?? raw.examination,
        subjectId: raw.subjectId ?? raw.subject_id
      };
      const calculated = normalizeScore(score);
      return {
        updateOne: {
          filter: {
            student_id: new mongoose.Types.ObjectId(studentId),
            subject_id: new mongoose.Types.ObjectId(score.subjectId),
            session_id: new mongoose.Types.ObjectId(sessionId),
            term_id: new mongoose.Types.ObjectId(termId)
          },
          update: {
            $set: {
              first_ca: String(score.firstCa ?? calculated.firstCa),
              second_ca: String(score.secondCa ?? calculated.secondCa),
              exam: String(score.exam ?? calculated.exam),
              total: calculated.total,
              grade: calculated.grade,
              remark: calculated.remark,
              attendance: (attendance ?? attendanceSnake ?? '') === '' ? null : (attendance ?? attendanceSnake),
              principal_remark: principalRemark ?? principalRemarkSnake ?? null
            }
          },
          upsert: true
        }
      };
    });

    if (ops.length) {
      await Result.bulkWrite(ops, { session });
    }

    const remarkValue = principalRemark ?? principalRemarkSnake ?? undefined;
    const attendanceValue = (attendance ?? attendanceSnake ?? '') === '' ? null : (attendance ?? attendanceSnake);

    const metaUpdateFields = {};
    if (remarkValue !== undefined) metaUpdateFields.principal_remark = remarkValue;
    if (attendance !== undefined || attendanceSnake !== undefined) {
      metaUpdateFields.attendance = attendanceValue;
    }

    if (Object.keys(metaUpdateFields).length) {
      await Result.updateMany(
        {
          student_id: new mongoose.Types.ObjectId(studentId),
          session_id: new mongoose.Types.ObjectId(sessionId),
          term_id: new mongoose.Types.ObjectId(termId)
        },
        { $set: metaUpdateFields },
        { session }
      );
    }

    await logActivity('Admin', `Updated results for student #${studentId}`);
    await session.commitTransaction();
    res.json({ message: 'Results updated successfully' });
  } catch (error) {
    await session.abortTransaction();
    next(error);
  } finally {
    session.endSession();
  }
});

// -------------------------------------------------------------
// Edit a single result by resultId (admin only)
// -------------------------------------------------------------
router.put('/:resultId', async (req, res, next) => {
  try {
    const { resultId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(resultId)) {
      return res.status(400).json({ message: 'Invalid resultId' });
    }
    const existing = await Result.findById(resultId);
    if (!existing) {
      return res.status(404).json({ message: 'Result not found' });
    }

    const {
      first_ca,
      firstCa,
      second_ca,
      secondCa,
      exam,
      attendance,
      attendance: attendanceSnake,
      principalRemark,
      principal_remark: principalRemarkSnake,
    } = req.body;

    const score = {
      firstCa: first_ca ?? firstCa ?? existing.first_ca,
      secondCa: second_ca ?? secondCa ?? existing.second_ca,
      exam: exam ?? existing.exam,
    };
    const normalized = normalizeScore(score);

    const updateFields = {
      first_ca: score.firstCa,
      second_ca: score.secondCa,
      exam: score.exam,
      attendance:
        attendance !== undefined
          ? attendance === ''
            ? null
            : attendance
          : attendanceSnake !== undefined
            ? attendanceSnake === ''
              ? null
              : attendanceSnake
            : existing.attendance,
      principal_remark:
        principalRemark ?? principalRemarkSnake ?? existing.principal_remark,
      total: normalized.total,
      grade: normalized.grade,
      remark: normalized.remark,
    };

    const result = await Result.findByIdAndUpdate(resultId, { $set: updateFields }, { new: true });
    await logActivity('Admin', `Edited result #${resultId}`);
    res.json({ message: 'Result updated successfully', result: serialize(result) });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// Get class positions
// -------------------------------------------------------------
router.get('/class/:classId/positions', async (req, res, next) => {
  try {
    const { classId } = req.params;
    const { sessionId, termId } = req.query;
    if (!mongoose.Types.ObjectId.isValid(classId) || !mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Invalid classId, sessionId or termId' });
    }
    const { positions, classSize } = await computeClassPositions(classId, sessionId, termId);
    const formatted = positions.map(p => ({
      studentId: p._id,
      firstName: p.first_name,
      lastName: p.last_name,
      total: p.total,
      position: p.position
    }));
    res.json({ classSize, positions: formatted });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// Get results for a student (admin only)
// -------------------------------------------------------------
router.get('/student/:studentId', async (req, res, next) => {
  try {
    const { studentId } = req.params;
    const { sessionId, termId } = req.query;
    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ message: 'Invalid studentId' });
    }
    if (!sessionId || !termId) {
      return res.status(400).json({ message: 'Missing sessionId or termId query parameters' });
    }
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Invalid sessionId or termId query parameters' });
    }
    const rows = await Result.find({
      student_id: studentId,
      session_id: sessionId,
      term_id: termId
    })
      .populate('subject_id')
      .populate('session_id')
      .populate('term_id')
      .lean({ virtuals: true });

    const serialized = rows.map(row => {
      const subjectDoc = row.subject_id || {};
      const sessionDoc = row.session_id || {};
      const termDoc = row.term_id || {};

      return {
        id: row._id.toString(),
        student_id: row.student_id?.toString?.() ?? row.student_id,
        subject_id: subjectDoc._id?.toString?.() ?? subjectDoc.id ?? subjectDoc,
        session_id: sessionDoc._id?.toString?.() ?? sessionDoc.id ?? sessionDoc,
        term_id: termDoc._id?.toString?.() ?? termDoc.id ?? termDoc,
        subject_name: subjectDoc.subject_name ?? null,
        session_name: sessionDoc.session_name ?? null,
        term_name: termDoc.term_name ?? null,
        first_ca: row.first_ca,
        second_ca: row.second_ca,
        exam: row.exam,
        total: row.total,
        grade: row.grade,
        remark: row.remark,
        attendance: row.attendance,
        principal_remark: row.principal_remark,
        created_at: row.created_at,
        updated_at: row.updated_at
      };
    });

    const student = await Student.findById(studentId);
    let positionInfo = null;
    if (student?.class_id) {
      const { positions, classSize } = await computeClassPositions(student.class_id.toString(), sessionId, termId);
      const thisPos = positions.find(p => p._id.toString() === studentId);
      if (thisPos) {
        positionInfo = { position: thisPos.position, classSize };
      }
    }

    const resultWithPos = serialized.map(r => ({ ...r, ...positionInfo }));
    resultWithPos.sort((a, b) => (a.subject_name || '').localeCompare(b.subject_name || ''));
    res.json(resultWithPos);
  } catch (error) {
    next(error);
  }
});

export default router;
