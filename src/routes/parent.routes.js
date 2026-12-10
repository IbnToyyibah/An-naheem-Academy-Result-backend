import { Router } from 'express';
import mongoose from 'mongoose';
import {
  AccessCode,
  ClassAccessCode,
  NextTermSetting,
  Payment,
  Result,
  ResultAvailability,
  Session,
  Student,
  Subject,
  Term,
  serialize,
  serializeMany
} from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { subjectSupportsClass } from '../utils/subject-level.js';
import {
  getEffectiveSettings,
  getSessionTermConfig,
  maskAccessCode,
  signResultAccessToken,
  validateAndConsumeAccessCode,
  verifyResultAccessToken
} from '../utils/accessCode.js';
import { getMoniepointTransferDetails } from '../utils/moniepoint.js';
import { maskEmail, maskPhone, sendAccessCodeNotification } from '../utils/notifications.js';
import { buildStudentResultSheet } from '../utils/resultSheet.js';

const router = Router();
router.use(authenticate);
router.use(requireRole('parent'));

router.get('/lookups', async (req, res, next) => {
  try {
    const latestResult = await Result.findOne({ student_id: req.user.studentId })
      .sort({ updated_at: -1, created_at: -1 })
      .populate('session_id')
      .populate('term_id');
    const [sessions, terms, subjects, student, availabilities, settings, nextTermSetting] = await Promise.all([
      Session.find().sort({ session_name: -1 }),
      Term.find().sort({ is_current: -1, term_name: 1 }),
      Subject.find(),
      Student.findById(req.user.studentId).populate('class_id'),
      ResultAvailability.find(),
      getEffectiveSettings(),
      NextTermSetting.findOne({ key: 'next_term_start' })
    ]);

    const subjectOrder = [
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
    const orderedSubjects = subjectOrder
      .map((name) => subjects.find((item) => item.subject_name === name))
      .filter(Boolean);
    const remainingSubjects = subjects.filter((item) => !subjectOrder.includes(item.subject_name));

    res.json({
      sessions: serializeMany(sessions),
      terms: serializeMany(terms),
      subjects: serializeMany(
        [...orderedSubjects, ...remainingSubjects]
          .filter((subject) => subjectSupportsClass(subject, student?.class_id?.class_name))
      ),
      latestResult: latestResult
        ? {
          sessionId: latestResult.session_id?.id || latestResult.session_id?.toString?.(),
          termId: latestResult.term_id?.id || latestResult.term_id?.toString?.()
        }
        : null,
      availabilities: availabilities.map((item) => ({
        sessionId: item.session_id.toString(),
        termId: item.term_id.toString(),
        is_available: item.is_available,
        effective_fee: item.fee_override !== null && item.fee_override !== undefined
          ? Number(item.fee_override)
          : Number(settings.default_fee),
        unavailable_message: item.unavailable_message
      })),
      paymentSettings: {
        default_fee: Number(settings.default_fee),
        currency: settings.currency || 'NGN',
        transfer: getMoniepointTransferDetails()
      },
      nextTermStart: nextTermSetting?.value || ''
    });
  } catch (error) {
    next(error);
  }
});

router.get('/profile', async (req, res, next) => {
  try {
    const [profile, nextTermSetting] = await Promise.all([
      Student.findById(req.user.studentId).populate('class_id').populate('parent_id'),
      NextTermSetting.findOne({ key: 'next_term_start' })
    ]);
    if (!profile) {
      return res.status(404).json({ message: 'Student profile not found for this parent account' });
    }

    const row = serialize(profile);
    res.json({
      ...row,
      class_name: profile?.class_id?.class_name,
      parent_name: profile?.parent_id?.name,
      parent_phone: profile?.parent_id?.phone,
      parent_email: profile?.parent_id?.email,
      date_of_birth: row.date_of_birth ? new Date(row.date_of_birth).toISOString().slice(0, 10) : row.date_of_birth,
      nextTermStart: nextTermSetting?.value || ''
    });
  } catch (error) {
    next(error);
  }
});

router.get('/payment-status', async (req, res, next) => {
  try {
    const { sessionId, termId } = req.query;
    if (!sessionId || !termId || !mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Valid sessionId and termId query parameters are required.' });
    }

    const [student, config, payment, activeCode] = await Promise.all([
      Student.findById(req.user.studentId).populate('parent_id'),
      getSessionTermConfig(sessionId, termId),
      Payment.findOne({
        student_id: req.user.studentId,
        session_id: sessionId,
        term_id: termId,
        status: 'success'
      }),
      AccessCode.findOne({
        student_id: req.user.studentId,
        session_id: sessionId,
        term_id: termId,
        status: 'active'
      })
    ]);

    if (!student) {
      return res.status(404).json({ message: 'Student not found.' });
    }

    res.json({
      isAvailable: config.isAvailable,
      unavailableMessage: config.unavailableMessage,
      fee: {
        amount: config.feeAmount,
        currency: config.currency
      },
      alreadyPaid: Boolean(payment),
      paymentReference: payment?.reference || null,
      hasActiveCode: Boolean(activeCode),
      maskedCode: activeCode ? maskAccessCode(activeCode.code) : null,
      usageCount: activeCode?.usage_count ?? 0,
      maxUses: activeCode?.max_uses ?? config.settings.default_max_uses,
      registeredEmail: maskEmail(student.parent_id?.email || ''),
      registeredPhone: maskPhone(student.parent_id?.phone || ''),
      hasRegisteredContact: Boolean(student.parent_id?.email || student.parent_id?.phone),
      transfer: getMoniepointTransferDetails()
    });
  } catch (error) {
    next(error);
  }
});

router.post('/resend-code', async (req, res, next) => {
  try {
    const { sessionId, termId, email, phone } = req.body;
    if (!sessionId || !termId || !mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Valid sessionId and termId are required.' });
    }

    const [student, session, term, activeCode] = await Promise.all([
      Student.findById(req.user.studentId).populate('parent_id'),
      Session.findById(sessionId),
      Term.findById(termId),
      AccessCode.findOne({
        student_id: req.user.studentId,
        session_id: sessionId,
        term_id: termId,
        status: 'active'
      })
    ]);

    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (!activeCode) {
      return res.status(404).json({ message: 'No active access code found for this session and term.' });
    }

    const payment = await Payment.findById(activeCode.payment_id);
    const delivery = await sendAccessCodeNotification({
      student,
      parent: student.parent_id,
      accessCode: activeCode,
      payment,
      session,
      term,
      overrideEmail: student.parent_id?.email ? '' : String(email || '').trim(),
      overridePhone: student.parent_id?.phone ? '' : String(phone || '').trim()
    });

    activeCode.delivered_to_email = delivery.email;
    activeCode.delivered_to_phone = delivery.phone;
    activeCode.delivery_status = delivery.deliveryStatus;
    activeCode.delivery_detail = delivery.detail;
    await activeCode.save();

    res.json({
      deliveryStatus: delivery.deliveryStatus,
      deliveryDetail: delivery.detail,
      message: delivery.deliveryStatus === 'sent'
        ? 'Access code resent to registered contact.'
        : delivery.detail
    });
  } catch (error) {
    next(error);
  }
});

router.get('/results', async (req, res, next) => {
  try {
    const { sessionId, termId } = req.query;
    if (!sessionId || !termId) {
      return res.status(400).json({ message: 'Missing sessionId or termId query parameters' });
    }
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Invalid sessionId or termId query parameters' });
    }

    const student = await Student.findById(req.user.studentId).populate('class_id');
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    const resultToken = req.headers['x-result-token'];
    const rawCode = req.headers['x-access-code'] || req.query.accessCode;

    let issuedToken = null;
    let accessCodeInfo = null;

    if (resultToken) {
      let decoded;
      try {
        decoded = verifyResultAccessToken(String(resultToken));
      } catch {
        return res.status(401).json({
          code: 'ACCESS_CODE_REQUIRED',
          message: 'Result access session expired. Please enter your access code.'
        });
      }

      if (
        String(decoded.studentId) !== String(student.id) ||
        String(decoded.sessionId) !== String(sessionId) ||
        String(decoded.termId) !== String(termId)
      ) {
        return res.status(403).json({
          code: 'ACCESS_CODE_MISMATCH',
          message: 'Access token does not match this student, session, and term.'
        });
      }

      if (decoded.isAdminMasterCode) {
        accessCodeInfo = {
          id: 'admin-master',
          scope: 'admin',
          usageCount: 0,
          maxUses: 0,
          paymentReference: null
        };
      } else {
        const { isAvailable, unavailableMessage } = await getSessionTermConfig(sessionId, termId);
        if (!isAvailable) {
          return res.status(403).json({
            code: 'RESULT_UNAVAILABLE',
            message: unavailableMessage
          });
        }

        const activeCode = decoded.classAccessCodeId
          ? await ClassAccessCode.findById(decoded.classAccessCodeId)
          : await AccessCode.findById(decoded.accessCodeId);
        if (!activeCode || activeCode.status !== 'active') {
          return res.status(403).json({
            code: 'ACCESS_CODE_REVOKED',
            message: 'This access code is no longer active.'
          });
        }

        if (decoded.classAccessCodeId) {
          if (
            String(activeCode.class_id) !== String(student.class_id?._id || student.class_id) ||
            String(activeCode.session_id) !== String(sessionId) ||
            String(activeCode.term_id) !== String(termId)
          ) {
            return res.status(403).json({
              code: 'ACCESS_CODE_MISMATCH',
              message: 'This class access code does not match the selected class, session, and term.'
            });
          }
        }

        accessCodeInfo = {
          id: activeCode.id,
          scope: decoded.classAccessCodeId ? 'class' : 'student',
          usageCount: activeCode.usage_count,
          maxUses: decoded.classAccessCodeId ? 0 : activeCode.max_uses,
          paymentReference: null
        };
      }
    } else if (rawCode) {
      const { accessCodeDoc, classAccessCodeDoc, isAdminMasterCode, payment } = await validateAndConsumeAccessCode({
        student,
        sessionId,
        termId,
        rawCode,
        channel: 'parent_portal',
        req
      });
      issuedToken = signResultAccessToken({
        studentId: student.id,
        sessionId,
        termId,
        accessCodeId: accessCodeDoc?.id,
        classAccessCodeId: classAccessCodeDoc?.id,
        isAdminMasterCode
      });
      accessCodeInfo = {
        id: classAccessCodeDoc?.id || accessCodeDoc?.id || 'admin-master',
        scope: isAdminMasterCode ? 'admin' : (classAccessCodeDoc ? 'class' : 'student'),
        usageCount: classAccessCodeDoc?.usage_count ?? accessCodeDoc?.usage_count ?? 0,
        maxUses: (isAdminMasterCode || classAccessCodeDoc) ? 0 : accessCodeDoc.max_uses,
        paymentReference: payment?.reference || null
      };
    } else {
      const { isAvailable, unavailableMessage } = await getSessionTermConfig(sessionId, termId);
      if (!isAvailable) {
        return res.status(403).json({
          code: 'RESULT_UNAVAILABLE',
          message: unavailableMessage
        });
      }
      return res.status(402).json({
        code: 'ACCESS_CODE_REQUIRED',
        message: 'A valid result access code is required before viewing academic results.'
      });
    }

    const sheet = await buildStudentResultSheet({ student, sessionId, termId });
    res.json({
      ...sheet,
      resultToken: issuedToken || String(resultToken),
      accessCodeInfo
    });
  } catch (error) {
    next(error);
  }
});

export default router;
