import mongoose from 'mongoose';
import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.js';
import { ActivityLog, Class, NextTermSetting, Parent, Result, serializeMany, Session, Student, Subject, Term } from '../config/db.js';
import { buildStudentResultSheet } from '../utils/resultSheet.js';
import { isAdminResultAccessCodeConfigured, matchesAdminResultAccessCode } from '../utils/secrets.js';

const router = Router();
router.use(authenticate, requireRole('admin'));

router.get('/next-term-start', async (_req, res, next) => {
  try {
    const setting = await NextTermSetting.findOne({ key: 'next_term_start' });
    res.json({ nextTermStart: setting?.value || '' });
  } catch (error) { next(error); }
});

router.put('/next-term-start', async (req, res, next) => {
  try {
    const value = String(req.body?.nextTermStart || '').trim();
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return res.status(400).json({ message: 'Enter a valid date.' });
    }
    const setting = await NextTermSetting.findOneAndUpdate(
      { key: 'next_term_start' }, { $set: { value } }, { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ nextTermStart: setting.value });
  } catch (error) { next(error); }
});

router.get('/dashboard', async (_req, res, next) => {
  try {
    const [students, parents, subjects, classes, results, session, activities] = await Promise.all([
      Student.countDocuments(),
      Parent.countDocuments(),
      Subject.countDocuments(),
      Class.countDocuments(),
      Result.countDocuments(),
      Session.findOne({ is_current: true }),
      ActivityLog.find().sort({ created_at: -1 }).limit(8)
    ]);

    res.json({
      totals: {
        students,
        parents,
        subjects,
        classes,
        uploadedResults: results
      },
      currentSession: session?.session_name || null,
      recentActivities: serializeMany(activities)
    });
  } catch (error) {
    next(error);
  }
});

router.post('/results/check', async (req, res, next) => {
  try {
    if (!isAdminResultAccessCodeConfigured()) {
      return res.status(503).json({ message: 'Admin result access code is not configured on the backend.' });
    }
    if (!matchesAdminResultAccessCode(req.body?.accessCode)) {
      return res.status(400).json({ message: 'Invalid admin result access code.' });
    }

    const { studentId, sessionId, termId } = req.body || {};
    if (![studentId, sessionId, termId].every((value) => mongoose.Types.ObjectId.isValid(value))) {
      return res.status(400).json({ message: 'Select a valid student, academic session, and term.' });
    }

    const [student, session, term] = await Promise.all([
      Student.findById(studentId).populate('class_id'),
      Session.findById(sessionId),
      Term.findById(termId)
    ]);
    if (!student || !session || !term) {
      return res.status(404).json({ message: 'Student, session, or term was not found.' });
    }

    const sheet = await buildStudentResultSheet({ student, sessionId, termId });
    res.json({
      student: {
        id: student.id,
        first_name: student.first_name,
        last_name: student.last_name,
        admission_number: student.admission_number,
        admissionNumber: student.admission_number,
        gender: student.gender,
        passport_path: student.passport_path,
        class_name: student.class_id?.class_name || '',
        date_of_birth: student.date_of_birth
          ? new Date(student.date_of_birth).toISOString().slice(0, 10)
          : null
      },
      session: { id: session.id, session_name: session.session_name },
      term: { id: term.id, term_name: term.term_name },
      ...sheet
    });
  } catch (error) {
    next(error);
  }
});

export default router;
