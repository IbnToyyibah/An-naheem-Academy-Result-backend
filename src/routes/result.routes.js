import { Router } from 'express';
import { Result, serialize, Student, Subject, Session, Term, Class } from '../config/db.js';
import { computeClassPositions } from '../utils/ranking.js';
import mongoose from 'mongoose';
import { authenticate, requireRole } from '../middleware/auth.js';
import { normalizeScore } from '../utils/grading.js';
import { logActivity } from '../utils/activity.js';
import { subjectSupportsClass } from '../utils/subject-level.js';
import { generateCsvTemplate } from '../utils/csv.js';

const router = Router();
router.use(authenticate, requireRole('admin'));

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
