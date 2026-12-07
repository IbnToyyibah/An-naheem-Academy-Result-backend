import { Router } from 'express';
import mongoose from 'mongoose';
import {
  AccessCode,
  Payment,
  Session,
  Student,
  Term,
  serialize
} from '../config/db.js';
import {
  admissionExactRegex,
  isValidAdmissionNumber,
  normalizeAdmissionNumber
} from '../utils/admission.js';
import {
  recordAccessUsage,
  signResultAccessToken,
  validateAndConsumeAccessCode
} from '../utils/accessCode.js';
import { buildStudentResultSheet } from '../utils/resultSheet.js';
import { maskEmail, maskPhone } from '../utils/notifications.js';

const router = Router();

router.post('/verify', async (req, res, next) => {
  try {
    const rawAdmission = req.body.admissionNumber || req.body.studentId || '';
    const { sessionId, termId, accessCode, channel = 'public_portal' } = req.body;

    const admissionNumber = normalizeAdmissionNumber(rawAdmission);
    if (!isValidAdmissionNumber(admissionNumber)) {
      return res.status(400).json({ message: 'Enter a valid Student ID (e.g., ANA/JSS1/001).' });
    }
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Select a valid academic session and term.' });
    }

    const [student, session, term] = await Promise.all([
      Student.findOne({ admission_number: admissionExactRegex(admissionNumber) })
        .populate('class_id')
        .populate('parent_id'),
      Session.findById(sessionId),
      Term.findById(termId)
    ]);

    if (!student) {
      await recordAccessUsage({
        codeEntered: accessCode || 'EMPTY',
        admissionNumber,
        sessionId,
        termId,
        outcome: 'denied',
        reason: 'student_not_found',
        channel: channel === 'parent_portal' ? 'parent_portal' : 'public_portal',
        req
      });
      return res.status(404).json({ message: 'Student not found for that Student ID.' });
    }

    if (!session || !term) {
      return res.status(404).json({ message: 'Academic session or term was not found.' });
    }

    const { accessCodeDoc, classAccessCodeDoc, isAdminMasterCode, payment } = await validateAndConsumeAccessCode({
      student,
      sessionId,
      termId,
      rawCode: accessCode,
      channel: channel === 'parent_portal' ? 'parent_portal' : 'public_portal',
      req
    });

    const sheet = await buildStudentResultSheet({ student, sessionId, termId });
    const resultToken = signResultAccessToken({
      studentId: student.id,
      sessionId: session.id,
      termId: term.id,
      accessCodeId: accessCodeDoc?.id,
      classAccessCodeId: classAccessCodeDoc?.id,
      isAdminMasterCode
    });

    const serializedStudent = serialize(student);

    res.json({
      verified: true,
      resultToken,
      accessCodeInfo: {
        id: classAccessCodeDoc?.id || accessCodeDoc?.id || 'admin-master',
        scope: isAdminMasterCode ? 'admin' : (classAccessCodeDoc ? 'class' : 'student'),
        status: classAccessCodeDoc?.status || accessCodeDoc?.status || 'active',
        usageCount: classAccessCodeDoc?.usage_count ?? accessCodeDoc?.usage_count ?? 0,
        maxUses: (isAdminMasterCode || classAccessCodeDoc) ? 0 : accessCodeDoc.max_uses,
        paymentReference: payment?.reference || null
      },
      student: {
        ...serializedStudent,
        admissionNumber: student.admission_number,
        class_name: student.class_id?.class_name || '',
        date_of_birth: serializedStudent.date_of_birth
          ? new Date(serializedStudent.date_of_birth).toISOString().slice(0, 10)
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

router.get('/receipt/:reference', async (req, res, next) => {
  try {
    const reference = String(req.params.reference || '').trim();
    const rawAdmission = String(req.query.admissionNumber || '').trim();
    if (!reference) {
      return res.status(400).json({ message: 'Payment reference is required.' });
    }

    const payment = await Payment.findOne({ reference, status: 'success' });
    if (!payment) {
      return res.status(404).json({ message: 'Verified payment receipt not found.' });
    }

    const [student, session, term, accessCode] = await Promise.all([
      Student.findById(payment.student_id).populate('class_id').populate('parent_id'),
      Session.findById(payment.session_id),
      Term.findById(payment.term_id),
      AccessCode.findOne({ payment_id: payment._id })
    ]);

    if (!student) {
      return res.status(404).json({ message: 'Student not found for this receipt.' });
    }

    if (rawAdmission) {
      const normalized = normalizeAdmissionNumber(rawAdmission);
      if (student.admission_number.toUpperCase() !== normalized.toUpperCase()) {
        return res.status(403).json({ message: 'Student ID does not match this payment receipt.' });
      }
    } else {
      return res.status(400).json({ message: 'Student ID is required to retrieve a payment receipt.' });
    }

    res.json({
      receipt: {
        reference: payment.reference,
        gatewayTransactionId: payment.gateway_transaction_id || payment.reference,
        gateway: payment.gateway,
        gatewayMode: payment.gateway_mode,
        channel: payment.gateway_channel || payment.gateway,
        amount: payment.amount,
        currency: payment.currency,
        status: payment.status,
        paidAt: payment.paid_at || payment.verified_at || payment.created_at,
        payerEmail: maskEmail(payment.payer_email || student.parent_id?.email || ''),
        payerPhone: maskPhone(payment.payer_phone || student.parent_id?.phone || ''),
        student: {
          id: student.id,
          admissionNumber: student.admission_number,
          fullName: `${student.first_name} ${student.last_name}`.trim(),
          className: student.class_id?.class_name || ''
        },
        session: { id: session?.id, name: session?.session_name || '' },
        term: { id: term?.id, name: term?.term_name || '' }
      },
      accessCode: accessCode
        ? {
          code: accessCode.code,
          status: accessCode.status,
          usageCount: accessCode.usage_count,
          maxUses: accessCode.max_uses
        }
        : null
    });
  } catch (error) {
    next(error);
  }
});

export default router;
