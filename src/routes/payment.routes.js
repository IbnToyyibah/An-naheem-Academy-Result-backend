import { Router } from 'express';
import mongoose from 'mongoose';
import { AccessCode, Payment, ResultAvailability, Session, Student, Term, serializeMany } from '../config/db.js';
import { admissionExactRegex, isValidAdmissionNumber, normalizeAdmissionNumber } from '../utils/admission.js';
import {
  generatePaymentReference, generatePaymentStatusToken, getMoniepointTransferDetails, hashPaymentStatusToken
} from '../utils/moniepoint.js';
import { issueResultTokenForPayment } from './resultToken.routes.js';
import {
  getEffectiveSettings,
  getSessionTermConfig,
  issueAccessCodeForVerifiedPayment
} from '../utils/accessCode.js';
import {
  maskEmail,
  maskPhone,
  sendAccessCodeNotification
} from '../utils/notifications.js';
import { logActivity } from '../utils/activity.js';

const router = Router();
const PAYMENT_LIFETIME_MS = 24 * 60 * 60 * 1000;

function isValidEmail(email = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function formatReceipt({ payment, accessCode, student, session, term }) {
  return {
    receipt: {
      reference: payment.reference,
      gatewayTransactionId: payment.gateway_transaction_id || payment.reference,
      gatewayReference: payment.transaction_reference || payment.gateway_reference || payment.reference,
      gateway: payment.gateway,
      gatewayMode: payment.gateway_mode,
      channel: payment.gateway_channel || payment.gateway,
      amount: payment.amount,
      currency: payment.currency || 'NGN',
      status: payment.status,
      paidAt: payment.paid_at || payment.verified_at || payment.created_at,
      verifiedAt: payment.verified_at,
      payerEmail: maskEmail(payment.payer_email || student?.parent_id?.email || ''),
      payerPhone: maskPhone(payment.payer_phone || student?.parent_id?.phone || ''),
      transactionReference: payment.transaction_reference || null,
      student: {
        id: student?.id || student?._id?.toString(),
        admissionNumber: student?.admission_number,
        fullName: `${student?.first_name || ''} ${student?.last_name || ''}`.trim(),
        className: student?.class_id?.class_name || ''
      },
      session: {
        id: session?.id || session?._id?.toString(),
        name: session?.session_name || ''
      },
      term: {
        id: term?.id || term?._id?.toString(),
        name: term?.term_name || ''
      }
    },
    accessCode: accessCode
      ? {
        id: accessCode.id || accessCode._id?.toString(),
        code: accessCode.code,
        status: accessCode.status,
        maxUses: accessCode.max_uses,
        usageCount: accessCode.usage_count,
        deliveryStatus: accessCode.delivery_status,
        deliveryDetail: accessCode.delivery_detail,
        deliveredToEmail: maskEmail(accessCode.delivered_to_email),
        deliveredToPhone: maskPhone(accessCode.delivered_to_phone)
      }
      : null
  };
}

export async function finalizeVerifiedPayment({ payment, verification }) {
  const [student, session, term] = await Promise.all([
    Student.findById(payment.student_id).populate('class_id').populate('parent_id'),
    Session.findById(payment.session_id),
    Term.findById(payment.term_id)
  ]);

  if (payment.status === 'success') {
    const existingCode = payment.gateway === 'moniepoint'
      ? null
      : await AccessCode.findOne({ payment_id: payment._id });
    return {
      ...formatReceipt({ payment, accessCode: existingCode, student, session, term }),
      alreadyVerified: true
    };
  }

  const duplicateSuccess = await Payment.findOne({
    student_id: payment.student_id,
    session_id: payment.session_id,
    term_id: payment.term_id,
    status: 'success',
    _id: { $ne: payment._id }
  });
  if (duplicateSuccess) {
    const error = new Error('A verified payment already exists for this student, session, and term.');
    error.status = 409;
    error.code = 'DUPLICATE_PAYMENT';
    throw error;
  }

  const updatedPayment = await Payment.findOneAndUpdate(
    { _id: payment._id, status: 'pending' },
    {
      $set: {
        status: 'success',
        gateway_transaction_id: verification.gatewayTransactionId,
        transaction_reference: verification.transactionReference,
        gateway_reference: verification.transactionReference || payment.reference,
        gateway_channel: verification.channel || 'bank_transfer',
        gateway_response: verification.gatewayResponse || 'Transfer reconciled against the Moniepoint account.',
        paid_at: verification.paidAt || new Date(),
        verified_at: new Date(),
        verified_by: verification.verifiedBy || 'admin_reconciliation'
      }
    },
    { new: true }
  );
  if (!updatedPayment) {
    const currentPayment = await Payment.findById(payment._id);
    if (currentPayment?.status === 'success') {
      return finalizeVerifiedPayment({ payment: currentPayment, verification });
    }
    const error = new Error('Payment could not be marked as verified. Refresh the record and try again.');
    error.status = 409;
    throw error;
  }

  if (updatedPayment.gateway !== 'moniepoint') {
    const { accessCode, created } = await issueAccessCodeForVerifiedPayment({
      payment: updatedPayment,
      source: 'payment',
      generatedBy: 'system'
    });

    if (created) {
      const delivery = await sendAccessCodeNotification({
        student,
        parent: student?.parent_id,
        accessCode,
        payment: updatedPayment,
        session,
        term
      });
      await AccessCode.findByIdAndUpdate(accessCode._id, {
        $set: {
          delivered_to_email: delivery.email,
          delivered_to_phone: delivery.phone,
          delivery_status: delivery.deliveryStatus,
          delivery_detail: delivery.detail
        }
      });
    }
  }

  await logActivity(
    'Payment System',
    `Verified ${updatedPayment.gateway} payment ${updatedPayment.reference} (${updatedPayment.currency} ${updatedPayment.amount}) for ${student?.admission_number || updatedPayment.student_id}`
  );

  return {
    ...formatReceipt({ payment: updatedPayment, accessCode: null, student, session, term }),
    alreadyVerified: false
  };
}

router.get('/options', async (_req, res, next) => {
  try {
    const [sessions, terms, availabilities, settings] = await Promise.all([
      Session.find().sort({ session_name: -1 }),
      Term.find().sort({ is_current: -1, term_name: 1 }),
      ResultAvailability.find(),
      getEffectiveSettings()
    ]);

    res.json({
      sessions: serializeMany(sessions),
      terms: serializeMany(terms),
      availabilities: availabilities.map((item) => ({
        id: item.id,
        sessionId: item.session_id.toString(),
        termId: item.term_id.toString(),
        is_available: item.is_available,
        fee_override: item.fee_override,
        effective_fee: item.fee_override !== null && item.fee_override !== undefined
          ? Number(item.fee_override)
          : Number(settings.default_fee),
        unavailable_message: item.unavailable_message
      })),
      settings: {
        default_fee: Number(settings.default_fee),
        currency: settings.currency || 'NGN',
        default_max_uses: Number(settings.default_max_uses ?? 10)
      },
      transfer: getMoniepointTransferDetails()
    });
  } catch (error) {
    next(error);
  }
});

router.post('/lookup', async (req, res, next) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body.admissionNumber || req.body.studentId || '');
    const { sessionId, termId } = req.body;
    if (!isValidAdmissionNumber(admissionNumber)) {
      return res.status(400).json({ message: 'Enter a valid Student ID (e.g., ANA/JSS1/001).' });
    }
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Select a valid academic session and term.' });
    }

    const [student, session, term, config] = await Promise.all([
      Student.findOne({ admission_number: admissionExactRegex(admissionNumber) })
        .populate('class_id')
        .populate('parent_id'),
      Session.findById(sessionId),
      Term.findById(termId),
      getSessionTermConfig(sessionId, termId)
    ]);
    if (!student) return res.status(404).json({ message: 'No student record found for that Student ID.' });
    if (!session || !term) return res.status(404).json({ message: 'Selected academic session or term was not found.' });

    const [verifiedPayment, pendingPayment, activeCode] = await Promise.all([
      Payment.findOne({ student_id: student._id, session_id: session._id, term_id: term._id, status: 'success' }),
      Payment.findOne({ student_id: student._id, session_id: session._id, term_id: term._id, status: 'pending' }),
      AccessCode.findOne({ student_id: student._id, session_id: session._id, term_id: term._id, status: 'active' })
    ]);
    const transfer = getMoniepointTransferDetails();

    res.json({
      student: {
        id: student.id,
        admissionNumber: student.admission_number,
        firstName: student.first_name,
        lastName: student.last_name,
        fullName: `${student.first_name} ${student.last_name}`.trim(),
        className: student.class_id?.class_name || '',
        passportPath: student.passport_path || null,
        hasRegisteredEmail: isValidEmail(student.parent_id?.email),
        maskedEmail: isValidEmail(student.parent_id?.email) ? maskEmail(student.parent_id.email) : '',
        hasRegisteredPhone: Boolean(student.parent_id?.phone),
        maskedPhone: maskPhone(student.parent_id?.phone || '')
      },
      session: { id: session.id, name: session.session_name },
      term: { id: term.id, name: term.term_name },
      availability: {
        isAvailable: config.isAvailable,
        message: config.isAvailable
          ? 'Results are available for checking.'
          : config.unavailableMessage
      },
      fee: { amount: config.feeAmount, currency: config.currency },
      paymentStatus: {
        alreadyPaid: Boolean(verifiedPayment),
        pending: Boolean(pendingPayment),
        status: verifiedPayment?.status || pendingPayment?.status || null,
        reference: verifiedPayment?.reference || pendingPayment?.reference || null,
        paymentId: pendingPayment?.id || null,
        hasActiveCode: Boolean(activeCode)
      },
      transfer
    });
  } catch (error) {
    next(error);
  }
});

function paymentInstructions(payment, transfer) {
  return {
    bankName: payment.bank_name || transfer.bankName,
    accountName: payment.account_name || transfer.accountName,
    accountNumber: payment.account_number || transfer.accountNumber,
    amount: payment.amount,
    currency: payment.currency,
    reference: payment.reference,
    instructions: transfer.instructions
  };
}

function initializeResponse(payment, statusToken, transfer, status = 200) {
  return {
    status,
    paymentId: payment.id,
    reference: payment.reference,
    amount: payment.amount,
    currency: payment.currency,
    paymentStatus: payment.status,
    statusToken,
    expiresAt: payment.expires_at,
    transfer: paymentInstructions(payment, transfer)
  };
}

router.post('/initialize', async (req, res, next) => {
  try {
    const admissionNumber = normalizeAdmissionNumber(req.body.admissionNumber || req.body.studentId || '');
    const { sessionId, termId } = req.body;
    if (!isValidAdmissionNumber(admissionNumber)) {
      return res.status(400).json({ message: 'Enter a valid Student ID (e.g., ANA/JSS1/001).' });
    }
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Select a valid academic session and term.' });
    }

    const transfer = getMoniepointTransferDetails();
    if (!transfer.configured) {
      return res.status(503).json({
        message: 'Direct bank transfer is not available until MONIEPOINT_ACCOUNT_NAME and a valid 10-digit MONIEPOINT_ACCOUNT_NUMBER are configured.'
      });
    }

    const [student, session, term, config] = await Promise.all([
      Student.findOne({ admission_number: admissionExactRegex(admissionNumber) })
        .populate('class_id')
        .populate('parent_id'),
      Session.findById(sessionId),
      Term.findById(termId),
      getSessionTermConfig(sessionId, termId)
    ]);
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (!session || !term) return res.status(404).json({ message: 'Academic session or term not found.' });
    if (!config.isAvailable) return res.status(403).json({ message: config.unavailableMessage });

    const existingPaid = await Payment.findOne({
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      status: 'success'
    });
    if (existingPaid) {
      return res.status(409).json({
        alreadyPaid: true,
        reference: existingPaid.reference,
        message: 'This result entitlement has already been paid for.'
      });
    }

    let pendingPayment = await Payment.findOne({
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      status: 'pending'
    }).select('+status_token_hash');
    if (pendingPayment?.expires_at && pendingPayment.expires_at <= new Date()) {
      pendingPayment.status = 'expired';
      await pendingPayment.save();
      pendingPayment = null;
    }

    const statusToken = generatePaymentStatusToken();
    if (pendingPayment) {
      pendingPayment.status_token_hash = hashPaymentStatusToken(statusToken);
      await pendingPayment.save();
      return res.json(initializeResponse(pendingPayment, statusToken, transfer));
    }

    const payment = await Payment.create({
      reference: generatePaymentReference(),
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      gateway: 'moniepoint',
      gateway_mode: 'manual',
      student_name: `${student.first_name} ${student.last_name}`.trim(),
      admission_number: student.admission_number,
      bank_name: transfer.bankName,
      account_name: transfer.accountName,
      account_number: transfer.accountNumber,
      amount: Number(config.feeAmount),
      currency: config.currency || 'NGN',
      payer_phone: String(student.parent_id?.phone || '').trim(),
      status: 'pending',
      status_token_hash: hashPaymentStatusToken(statusToken),
      expires_at: new Date(Date.now() + PAYMENT_LIFETIME_MS)
    });

    await logActivity(
      'Student',
      `Created Moniepoint transfer instruction ${payment.reference} for ${student.admission_number} (${session.session_name} - ${term.term_name})`
    );
    res.status(201).json(initializeResponse(payment, statusToken, transfer));
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'A payment is already pending for this student and term. Please try again.' });
    }
    next(error);
  }
});

router.get('/:id/status', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid payment ID.' });
    }
    const suppliedToken = String(req.headers['x-payment-token'] || '');
    if (!suppliedToken) return res.status(401).json({ message: 'Payment status token is required.' });

    const payment = await Payment.findById(req.params.id).select('+status_token_hash');
    if (!payment || !payment.status_token_hash
      || hashPaymentStatusToken(suppliedToken) !== payment.status_token_hash) {
      return res.status(404).json({ message: 'Payment status session not found.' });
    }

    if (payment.status === 'pending' && payment.expires_at && payment.expires_at <= new Date()) {
      payment.status = 'expired';
      await payment.save();
    }

    let resultAccessToken = null;
    if (payment.status === 'success' && payment.gateway === 'moniepoint') {
      const issued = await issueResultTokenForPayment(payment);
      resultAccessToken = issued.token;
    }

    res.json({
      paymentId: payment.id,
      reference: payment.reference,
      status: payment.status,
      amount: payment.amount,
      currency: payment.currency,
      transactionReference: payment.transaction_reference,
      verifiedAt: payment.verified_at,
      resultAccessToken,
      bankName: payment.bank_name,
      accountName: payment.account_name,
      accountNumber: payment.account_number
    });
  } catch (error) {
    next(error);
  }
});

function moniepointWebhookUnavailable(_req, res) {
  res.status(503).json({
    code: 'MONIEPOINT_WEBHOOK_NOT_CONFIGURED',
    message: 'Automatic verification is disabled. No official Moniepoint webhook contract or signing method has been configured; reconcile transfers in the admin portal.'
  });
}

router.post('/webhook', moniepointWebhookUnavailable);
router.post('/webhook/moniepoint', moniepointWebhookUnavailable);

router.get('/receipt/:reference', async (req, res, next) => {
  try {
    const reference = String(req.params.reference || '').trim();
    const admissionNumber = normalizeAdmissionNumber(req.query.admissionNumber || '');
    if (!isValidAdmissionNumber(admissionNumber)) {
      return res.status(400).json({ message: 'A valid Student ID is required to retrieve a payment receipt.' });
    }
    const payment = await Payment.findOne({ reference, status: 'success' });
    if (!payment) return res.status(404).json({ message: 'Verified payment receipt not found.' });

    const [student, session, term, accessCode] = await Promise.all([
      Student.findById(payment.student_id).populate('class_id').populate('parent_id'),
      Session.findById(payment.session_id),
      Term.findById(payment.term_id),
      AccessCode.findOne({ payment_id: payment._id })
    ]);
    if (!student || student.admission_number.toUpperCase() !== admissionNumber.toUpperCase()) {
      return res.status(403).json({ message: 'Student ID does not match this payment receipt.' });
    }

    res.json(formatReceipt({ payment, accessCode, student, session, term }));
  } catch (error) {
    next(error);
  }
});

router.post('/verify', (_req, res) => {
  res.status(409).json({
    message: 'Student-submitted payment claims cannot verify transfers. Payment status is updated only by verified Moniepoint notifications or administrator reconciliation.'
  });
});

export default router;
