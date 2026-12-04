import { Router } from 'express';
import mongoose from 'mongoose';
import {
  AccessCode,
  Payment,
  ResultAvailability,
  Session,
  Student,
  Term,
  serializeMany
} from '../config/db.js';
import {
  admissionExactRegex,
  isValidAdmissionNumber,
  normalizeAdmissionNumber
} from '../utils/admission.js';
import {
  generatePaymentReference,
  getGatewayCapabilities,
  initializeGatewayTransaction,
  isSandboxAllowed,
  resolveClientBaseUrl,
  verifyFlutterwaveWebhookHash,
  verifyGatewayTransaction,
  verifyPaystackWebhookSignature,
  verifySandboxToken
} from '../utils/paymentGateway.js';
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

function isValidEmail(email = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function formatReceipt({ payment, accessCode, student, session, term }) {
  return {
    receipt: {
      reference: payment.reference,
      gatewayTransactionId: payment.gateway_transaction_id || payment.reference,
      gatewayReference: payment.gateway_reference || payment.reference,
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
    const existingCode = await AccessCode.findOne({ payment_id: payment._id });
    if (existingCode) {
      return {
        ...formatReceipt({ payment, accessCode: existingCode, student, session, term }),
        alreadyVerified: true
      };
    }
  }

  const duplicateSuccess = await Payment.findOne({
    student_id: payment.student_id,
    session_id: payment.session_id,
    term_id: payment.term_id,
    status: 'success',
    _id: { $ne: payment._id }
  });

  if (duplicateSuccess) {
    await Payment.findByIdAndUpdate(payment._id, {
      $set: {
        status: 'failed',
        gateway_response: 'Duplicate payment prevented: another verified payment already exists for this student, session, and term.'
      }
    });
    const err = new Error('A verified payment already exists for this student, session, and term.');
    err.status = 409;
    err.code = 'DUPLICATE_PAYMENT';
    throw err;
  }

  let updatedPayment;
  try {
    updatedPayment = await Payment.findOneAndUpdate(
      { _id: payment._id, status: { $ne: 'success' } },
      {
        $set: {
          status: 'success',
          gateway_transaction_id: verification.gatewayTransactionId,
          gateway_reference: verification.gatewayReference || payment.reference,
          gateway_channel: verification.channel || payment.gateway,
          gateway_response: verification.gatewayResponse || 'Approved',
          gateway_metadata: verification.raw || null,
          paid_at: verification.paidAt || new Date(),
          verified_at: new Date(),
          verified_by: verification.verifiedBy || 'gateway_api'
        }
      },
      { new: true }
    );
  } catch (err) {
    if (err?.code === 11000) {
      const winner = await Payment.findOne({
        student_id: payment.student_id,
        session_id: payment.session_id,
        term_id: payment.term_id,
        status: 'success'
      });
      if (winner && String(winner._id) === String(payment._id)) {
        updatedPayment = winner;
      } else {
        const conflict = new Error('A verified payment already exists for this student, session, and term.');
        conflict.status = 409;
        conflict.code = 'DUPLICATE_PAYMENT';
        throw conflict;
      }
    } else {
      throw err;
    }
  }

  if (!updatedPayment) {
    updatedPayment = await Payment.findById(payment._id);
  }

  const { accessCode, created } = await issueAccessCodeForVerifiedPayment({
    payment: updatedPayment,
    source: 'payment',
    generatedBy: 'system'
  });

  let finalAccessCode = accessCode;
  if (created) {
    const delivery = await sendAccessCodeNotification({
      student,
      parent: student?.parent_id,
      accessCode,
      payment: updatedPayment,
      session,
      term
    });

    finalAccessCode = await AccessCode.findByIdAndUpdate(
      accessCode._id,
      {
        $set: {
          delivered_to_email: delivery.email,
          delivered_to_phone: delivery.phone,
          delivery_status: delivery.deliveryStatus,
          delivery_detail: delivery.detail
        }
      },
      { new: true }
    );

    await logActivity(
      'Payment System',
      `Verified ${updatedPayment.gateway} payment ${updatedPayment.reference} (${updatedPayment.currency} ${updatedPayment.amount}) for ${student?.admission_number || updatedPayment.student_id}`
    );
  }

  return {
    ...formatReceipt({ payment: updatedPayment, accessCode: finalAccessCode, student, session, term }),
    alreadyVerified: !created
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
        default_max_uses: Number(settings.default_max_uses ?? 10),
        allowed_gateways: settings.allowed_gateways || ['paystack', 'flutterwave'],
        preferred_gateway: settings.preferred_gateway || 'paystack'
      },
      gateways: getGatewayCapabilities()
    });
  } catch (error) {
    next(error);
  }
});

router.post('/lookup', async (req, res, next) => {
  try {
    const rawAdmission = req.body.admissionNumber || req.body.studentId || '';
    const { sessionId, termId } = req.body;

    const admissionNumber = normalizeAdmissionNumber(rawAdmission);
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

    if (!student) {
      return res.status(404).json({ message: 'No student record found for that Student ID.' });
    }
    if (!session || !term) {
      return res.status(404).json({ message: 'Selected academic session or term was not found.' });
    }

    const [verifiedPayment, activeCode] = await Promise.all([
      Payment.findOne({
        student_id: student._id,
        session_id: session._id,
        term_id: term._id,
        status: 'success'
      }),
      AccessCode.findOne({
        student_id: student._id,
        session_id: session._id,
        term_id: term._id,
        status: 'active'
      })
    ]);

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
      fee: {
        amount: config.feeAmount,
        currency: config.currency
      },
      paymentStatus: {
        alreadyPaid: Boolean(verifiedPayment),
        hasActiveCode: Boolean(activeCode),
        reference: verifiedPayment?.reference || null
      },
      allowedGateways: config.settings.allowed_gateways || ['paystack', 'flutterwave'],
      preferredGateway: config.settings.preferred_gateway || 'paystack',
      gateways: getGatewayCapabilities()
    });
  } catch (error) {
    next(error);
  }
});

router.post('/initialize', async (req, res, next) => {
  try {
    const rawAdmission = req.body.admissionNumber || req.body.studentId || '';
    const { sessionId, termId, gateway: requestedGateway, email: providedEmail, phone: providedPhone } = req.body;

    const admissionNumber = normalizeAdmissionNumber(rawAdmission);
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

    if (!student) {
      return res.status(404).json({ message: 'Student not found.' });
    }
    if (!session || !term) {
      return res.status(404).json({ message: 'Academic session or term not found.' });
    }
    if (!config.isAvailable) {
      return res.status(403).json({ message: config.unavailableMessage });
    }

    const existingPaid = await Payment.findOne({
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      status: 'success'
    });
    if (existingPaid) {
      return res.status(409).json({
        alreadyPaid: true,
        reference: existingPaid?.reference || null,
        message: 'Result checking fee has already been paid for this student, session, and term. Proceed to the Result Access page and enter your access code.'
      });
    }

    const allowedGateways = config.settings.allowed_gateways?.length
      ? config.settings.allowed_gateways
      : ['paystack', 'flutterwave'];
    const gateway = allowedGateways.includes(requestedGateway)
      ? requestedGateway
      : (allowedGateways.includes(config.settings.preferred_gateway)
        ? config.settings.preferred_gateway
        : allowedGateways[0]);

    const pendingPayment = await Payment.findOne({
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      status: 'pending'
    });
    if (pendingPayment) {
      if (pendingPayment.authorization_url) {
        return res.json({
          paymentId: pendingPayment.id,
          reference: pendingPayment.reference,
          gateway: pendingPayment.gateway,
          mode: pendingPayment.gateway_mode,
          amount: pendingPayment.amount,
          currency: pendingPayment.currency,
          authorizationUrl: pendingPayment.authorization_url
        });
      }
      return res.status(409).json({
        message: 'A payment is already being initialized for this student, session, and term. Please retry shortly.'
      });
    }

    const registeredEmail = String(student.parent_id?.email || '').trim();
    const payerEmail = isValidEmail(registeredEmail)
      ? registeredEmail
      : String(providedEmail || '').trim();
    const payerPhone = String(student.parent_id?.phone || providedPhone || '').trim();

    if (!isValidEmail(payerEmail)) {
      return res.status(400).json({
        message: 'A valid email address is required for payment receipt and access code delivery.'
      });
    }

    const amount = Number(config.feeAmount);
    const currency = config.currency || 'NGN';
    if (!(amount > 0)) {
      return res.status(400).json({ message: 'Result checking fee must be greater than zero.' });
    }

    const reference = generatePaymentReference();
    const clientBaseUrl = resolveClientBaseUrl(req);

    let payment;
    try {
      payment = await Payment.create({
        reference,
        student_id: student._id,
        session_id: session._id,
        term_id: term._id,
        gateway,
        amount,
        currency,
        payer_email: payerEmail,
        payer_phone: payerPhone,
        status: 'pending'
      });
    } catch (error) {
      if (error?.code === 11000) {
        const existing = await Payment.findOne({
          student_id: student._id,
          session_id: session._id,
          term_id: term._id,
          status: 'pending'
        });
        if (existing?.authorization_url) {
          return res.json({
            paymentId: existing.id,
            reference: existing.reference,
            gateway: existing.gateway,
            mode: existing.gateway_mode,
            amount: existing.amount,
            currency: existing.currency,
            authorizationUrl: existing.authorization_url
          });
        }
        return res.status(409).json({
          message: 'A payment is already being initialized for this student, session, and term. Please retry shortly.'
        });
      }
      throw error;
    }

    let gatewayInit;
    try {
      gatewayInit = await initializeGatewayTransaction({
        gateway,
        amount,
        currency,
        email: payerEmail,
        phone: payerPhone,
        reference,
        clientBaseUrl,
        metadata: {
          student_id: student.id,
          admission_number: student.admission_number,
          student_name: `${student.first_name} ${student.last_name}`.trim(),
          session_id: session.id,
          session_name: session.session_name,
          term_id: term.id,
          term_name: term.term_name
        }
      });
    } catch (error) {
      payment.status = 'failed';
      payment.gateway_response = error.message || 'Gateway initialization failed.';
      await payment.save();
      throw error;
    }

    payment.gateway_mode = gatewayInit.mode;
    payment.gateway_reference = gatewayInit.gatewayReference;
    payment.authorization_url = gatewayInit.authorizationUrl;
    payment.test_checkout_token = gatewayInit.sandboxToken || null;
    await payment.save();

    await logActivity(
      'Student',
      `Initiated ${gateway} payment ${reference} for ${student.admission_number} (${session.session_name} - ${term.term_name})`
    );

    res.status(201).json({
      paymentId: payment.id,
      reference: payment.reference,
      gateway: payment.gateway,
      mode: payment.gateway_mode,
      amount: payment.amount,
      currency: payment.currency,
      authorizationUrl: payment.authorization_url
    });
  } catch (error) {
    next(error);
  }
});

router.post('/sandbox/authorize', async (req, res, next) => {
  try {
    if (!isSandboxAllowed()) {
      return res.status(403).json({ message: 'Sandbox payment simulation is disabled.' });
    }

    const { reference, sig, outcome } = req.body;
    if (!reference || !sig) {
      return res.status(400).json({ message: 'Reference and signature are required.' });
    }

    const payment = await Payment.findOne({ reference: String(reference).trim() });
    if (!payment || payment.gateway_mode !== 'sandbox') {
      return res.status(404).json({ message: 'Sandbox payment session not found.' });
    }

    const validSig = verifySandboxToken({
      reference: payment.reference,
      amount: payment.amount,
      gateway: payment.gateway,
      sig
    });
    if (!validSig) {
      return res.status(403).json({ message: 'Invalid sandbox checkout signature.' });
    }

    if (payment.status === 'success') {
      return res.json({ status: 'success', reference: payment.reference });
    }

    if (outcome === 'failed' || outcome === 'cancelled') {
      payment.status = outcome === 'cancelled' ? 'abandoned' : 'failed';
      payment.gateway_response = outcome === 'cancelled' ? 'Cancelled in sandbox checkout' : 'Declined in sandbox checkout';
      await payment.save();
      return res.json({ status: payment.status, reference: payment.reference });
    }

    payment.test_authorized_at = new Date();
    await payment.save();

    res.json({ status: 'authorized', reference: payment.reference });
  } catch (error) {
    next(error);
  }
});

async function handleVerifyRequest(req, res, next) {
  try {
    const reference = String(req.body?.reference || req.params?.reference || req.query?.reference || req.body?.tx_ref || req.query?.tx_ref || '').trim();
    const transactionId = req.body?.transactionId || req.body?.transaction_id || req.query?.transaction_id || null;
    const admissionNumber = normalizeAdmissionNumber(
      req.body?.studentId || req.body?.admissionNumber || req.query?.studentId || req.query?.admissionNumber || ''
    );

    if (!reference) {
      return res.status(400).json({ message: 'Transaction reference is required for verification.' });
    }
    if (!isValidAdmissionNumber(admissionNumber)) {
      return res.status(400).json({ message: 'A valid Student ID is required to retrieve a payment receipt.' });
    }

    const payment = await Payment.findOne({ reference });
    if (!payment) {
      return res.status(404).json({ message: 'Payment record not found for that reference.' });
    }
    const student = await Student.findById(payment.student_id).select('admission_number');
    if (!student || student.admission_number.toUpperCase() !== admissionNumber.toUpperCase()) {
      return res.status(403).json({ message: 'Student ID does not match this payment.' });
    }

    if (payment.status === 'success') {
      const result = await finalizeVerifiedPayment({
        payment,
        verification: {
          gatewayTransactionId: payment.gateway_transaction_id,
          gatewayReference: payment.gateway_reference,
          channel: payment.gateway_channel,
          paidAt: payment.paid_at,
          gatewayResponse: payment.gateway_response,
          verifiedBy: payment.verified_by
        }
      });
      return res.json({ verified: true, ...result });
    }

    const verification = await verifyGatewayTransaction({ payment, transactionId });
    if (!verification.verified) {
      if (['failed', 'abandoned'].includes(verification.status)) {
        await Payment.findOneAndUpdate(
          { _id: payment._id, status: 'pending' },
          {
            $set: {
              status: verification.status,
              gateway_response: verification.message || 'Verification failed',
              gateway_metadata: verification.raw || null
            }
          }
        );
      }
      return res.status(402).json({
        verified: false,
        status: verification.status || payment.status,
        message: verification.message || 'Transaction could not be verified.'
      });
    }

    const result = await finalizeVerifiedPayment({ payment, verification });
    res.json({ verified: true, ...result });
  } catch (error) {
    next(error);
  }
}

router.post('/verify', handleVerifyRequest);
router.get('/verify/:reference', handleVerifyRequest);

router.post('/webhook/paystack', async (req, res, next) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    if (!verifyPaystackWebhookSignature(req.rawBody, signature)) {
      return res.status(401).json({ message: 'Invalid Paystack webhook signature' });
    }

    const event = req.body;
    if (event?.event === 'charge.success' && event?.data?.reference) {
      const payment = await Payment.findOne({ reference: event.data.reference });
      if (payment && payment.gateway === 'paystack') {
        const verification = await verifyGatewayTransaction({ payment });
        if (verification.verified) {
          verification.verifiedBy = 'paystack_webhook';
          await finalizeVerifiedPayment({ payment, verification });
        }
      }
    }

    res.json({ received: true });
  } catch (error) {
    next(error);
  }
});

router.post('/webhook/flutterwave', async (req, res, next) => {
  try {
    const verifHash = req.headers['verif-hash'];
    if (!verifyFlutterwaveWebhookHash(verifHash)) {
      return res.status(401).json({ message: 'Invalid Flutterwave webhook signature' });
    }

    const event = req.body;
    const txRef = event?.data?.tx_ref || event?.txRef;
    const txId = event?.data?.id || event?.id;
    if ((event?.event === 'charge.completed' || event?.status === 'successful') && txRef) {
      const payment = await Payment.findOne({ reference: txRef });
      if (payment && payment.gateway === 'flutterwave') {
        const verification = await verifyGatewayTransaction({ payment, transactionId: txId });
        if (verification.verified) {
          verification.verifiedBy = 'flutterwave_webhook';
          await finalizeVerifiedPayment({ payment, verification });
        }
      }
    }

    res.json({ received: true });
  } catch (error) {
    next(error);
  }
});

export default router;
