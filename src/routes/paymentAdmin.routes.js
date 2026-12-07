import { Router } from 'express';
import mongoose from 'mongoose';
import {
  AccessCode,
  AccessCodeUsage,
  Class,
  ClassAccessCode,
  Payment,
  PaymentSettings,
  ResultAccessToken,
  ResultAvailability,
  Session,
  Student,
  Term,
  serializeMany
} from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import {
  admissionExactRegex,
  isValidAdmissionNumber,
  normalizeAdmissionNumber
} from '../utils/admission.js';
import {
  generateResultAccessToken,
  getMoniepointTransferDetails,
  hashResultAccessToken
} from '../utils/moniepoint.js';
import {
  CLASS_ACCESS_CODES,
  getEffectiveSettings,
  hashClassAccessCode,
  issueAccessCodeForVerifiedPayment,
  maskAccessCode
} from '../utils/accessCode.js';
import { sendAccessCodeNotification } from '../utils/notifications.js';
import { logActivity } from '../utils/activity.js';
import { finalizeVerifiedPayment } from './payment.routes.js';

const router = Router();
router.use(authenticate, requireRole('admin'));
const CLASS_NAMES = Object.keys(CLASS_ACCESS_CODES);

router.get('/overview', async (_req, res, next) => {
  try {
    const [
      settings,
      sessions,
      terms,
      availabilities,
      revenueAgg,
      successCount,
      pendingCount,
      failedCount,
      activeCodesCount,
      revokedCodesCount,
      activeClassCodesCount,
      revokedClassCodesCount,
      usageSuccessCount,
      usageDeniedCount
    ] = await Promise.all([
      getEffectiveSettings(),
      Session.find().sort({ session_name: -1 }),
      Term.find().sort({ is_current: -1, term_name: 1 }),
      ResultAvailability.find(),
      Payment.aggregate([
        { $match: { status: 'success' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      Payment.countDocuments({ status: 'success' }),
      Payment.countDocuments({ status: 'pending' }),
      Payment.countDocuments({ status: { $in: ['failed', 'abandoned', 'reversed', 'expired'] } }),
      AccessCode.countDocuments({ status: 'active' }),
      AccessCode.countDocuments({ status: 'revoked' }),
      ClassAccessCode.countDocuments({ status: 'active' }),
      ClassAccessCode.countDocuments({ status: 'revoked' }),
      AccessCodeUsage.countDocuments({ outcome: 'success' }),
      AccessCodeUsage.countDocuments({ outcome: 'denied' })
    ]);

    res.json({
      settings: {
        default_fee: Number(settings.default_fee),
        currency: settings.currency || 'NGN',
        default_max_uses: Number(settings.default_max_uses ?? 10),
        updated_at: settings.updated_at
      },
      transfer: getMoniepointTransferDetails(),
      sessions: serializeMany(sessions),
      terms: serializeMany(terms),
      availabilities: availabilities.map((item) => ({
        id: item.id,
        session_id: item.session_id.toString(),
        term_id: item.term_id.toString(),
        is_available: item.is_available,
        fee_override: item.fee_override,
        unavailable_message: item.unavailable_message,
        updated_at: item.updated_at
      })),
      stats: {
        totalRevenue: revenueAgg[0]?.total || 0,
        successfulPayments: successCount,
        pendingPayments: pendingCount,
        failedPayments: failedCount,
        activeCodes: activeCodesCount + activeClassCodesCount,
        revokedCodes: revokedCodesCount + revokedClassCodesCount,
        successfulRedemptions: usageSuccessCount,
        deniedAttempts: usageDeniedCount
      }
    });
  } catch (error) {
    next(error);
  }
});

router.put('/settings', async (req, res, next) => {
  try {
    const defaultFee = Number(req.body.default_fee);
    const defaultMaxUses = Number(req.body.default_max_uses ?? 10);
    if (!Number.isFinite(defaultFee) || defaultFee <= 0) {
      return res.status(400).json({ message: 'Default fee must be a valid amount greater than zero.' });
    }
    if (!Number.isFinite(defaultMaxUses) || defaultMaxUses < 0) {
      return res.status(400).json({ message: 'Maximum code uses must be 0 (unlimited) or greater.' });
    }
    const updated = await PaymentSettings.findOneAndUpdate(
      { key: 'default' },
      {
        $set: {
          default_fee: defaultFee,
          currency: 'NGN',
          default_max_uses: Math.floor(defaultMaxUses),
          updated_by: req.user?.email || 'admin'
        }
      },
      { upsert: true, new: true }
    );

    await logActivity('Admin', `Updated result-checking fee settings (NGN ${defaultFee}, max uses: ${defaultMaxUses})`);
    res.json({
      message: 'Payment fee settings updated',
      settings: {
        default_fee: updated.default_fee,
        currency: updated.currency,
        default_max_uses: updated.default_max_uses
      }
    });
  } catch (error) {
    next(error);
  }
});

router.put('/availability', async (req, res, next) => {
  try {
    const { sessionId, termId, is_available, fee_override, unavailable_message } = req.body;
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Valid sessionId and termId are required.' });
    }

    const [session, term] = await Promise.all([
      Session.findById(sessionId),
      Term.findById(termId)
    ]);
    if (!session || !term) {
      return res.status(404).json({ message: 'Session or term not found.' });
    }

    let parsedOverride = null;
    if (fee_override !== null && fee_override !== undefined && fee_override !== '') {
      parsedOverride = Number(fee_override);
      if (!Number.isFinite(parsedOverride) || parsedOverride <= 0) {
        return res.status(400).json({ message: 'Fee override must be blank or greater than zero.' });
      }
    }
    if (typeof is_available !== 'boolean') {
      return res.status(400).json({ message: 'is_available must be true or false.' });
    }

    const updated = await ResultAvailability.findOneAndUpdate(
      {
        session_id: new mongoose.Types.ObjectId(sessionId),
        term_id: new mongoose.Types.ObjectId(termId)
      },
      {
        $set: {
          is_available: Boolean(is_available),
          fee_override: parsedOverride,
          unavailable_message: String(
            unavailable_message || 'Results for this academic session and term are not yet available.'
          ).trim(),
          updated_by: req.user?.email || 'admin'
        }
      },
      { upsert: true, new: true }
    );

    await logActivity(
      'Admin',
      `${updated.is_available ? 'Published' : 'Restricted'} result availability for ${session.session_name} - ${term.term_name}`
    );

    res.json({
      message: 'Result availability updated',
      availability: {
        id: updated.id,
        session_id: updated.session_id.toString(),
        term_id: updated.term_id.toString(),
        is_available: updated.is_available,
        fee_override: updated.fee_override,
        unavailable_message: updated.unavailable_message
      }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/records', async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();
    const gateway = String(req.query.gateway || '').trim();
    const sessionId = String(req.query.sessionId || '').trim();
    const termId = String(req.query.termId || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 300);

    const filter = {};
    if (status && ['pending', 'success', 'failed', 'abandoned', 'reversed', 'expired'].includes(status)) {
      filter.status = status;
    }
    if (gateway && ['moniepoint', 'paystack', 'flutterwave', 'manual'].includes(gateway)) {
      filter.gateway = gateway;
    }
    if (sessionId && mongoose.Types.ObjectId.isValid(sessionId)) {
      filter.session_id = new mongoose.Types.ObjectId(sessionId);
    }
    if (termId && mongoose.Types.ObjectId.isValid(termId)) {
      filter.term_id = new mongoose.Types.ObjectId(termId);
    }

    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [matchingStudents, matchingCodes] = await Promise.all([
        Student.find({
          $or: [
            { admission_number: regex },
            { first_name: regex },
            { last_name: regex }
          ]
        }).select('_id'),
        AccessCode.find({ code: regex }).select('payment_id')
      ]);
      const studentIds = matchingStudents.map((s) => s._id);
      const codePaymentIds = matchingCodes.map((c) => c.payment_id);

      filter.$or = [
        { reference: regex },
        { gateway_transaction_id: regex },
        { transaction_reference: regex },
        { payer_email: regex },
        { payer_phone: regex },
        ...(studentIds.length ? [{ student_id: { $in: studentIds } }] : []),
        ...(codePaymentIds.length ? [{ _id: { $in: codePaymentIds } }] : [])
      ];
    }

    const payments = await Payment.find(filter)
      .populate({ path: 'student_id', populate: { path: 'class_id' } })
      .populate('session_id')
      .populate('term_id')
      .sort({ created_at: -1 })
      .limit(limit);

    const paymentIds = payments.map((p) => p._id);
    const linkedCodes = await AccessCode.find({ payment_id: { $in: paymentIds } });
    const codeByPaymentId = new Map(linkedCodes.map((c) => [c.payment_id.toString(), c]));

    res.json(
      payments.map((payment) => {
        const codeDoc = codeByPaymentId.get(payment._id.toString());
        return {
          id: payment.id,
          reference: payment.reference,
          gateway: payment.gateway,
          gateway_mode: payment.gateway_mode,
          gateway_transaction_id: payment.gateway_transaction_id,
          transaction_reference: payment.transaction_reference,
          gateway_channel: payment.gateway_channel,
          gateway_response: payment.gateway_response,
          amount: payment.amount,
          currency: payment.currency,
          payer_email: payment.payer_email,
          payer_phone: payment.payer_phone,
          status: payment.status,
          paid_at: payment.paid_at,
          verified_at: payment.verified_at,
          verified_by: payment.verified_by,
          bank_name: payment.bank_name,
          account_name: payment.account_name,
          account_number: payment.account_number,
          created_at: payment.created_at,
          student: payment.student_id
            ? {
              id: payment.student_id.id,
              admission_number: payment.student_id.admission_number,
              full_name: `${payment.student_id.first_name} ${payment.student_id.last_name}`.trim(),
              class_name: payment.student_id.class_id?.class_name || ''
            }
            : null,
          session: payment.session_id
            ? { id: payment.session_id.id, session_name: payment.session_id.session_name }
            : null,
          term: payment.term_id
            ? { id: payment.term_id.id, term_name: payment.term_id.term_name }
            : null,
          access_code: codeDoc
            ? {
              id: codeDoc.id,
              code: codeDoc.code,
              status: codeDoc.status,
              usage_count: codeDoc.usage_count,
              max_uses: codeDoc.max_uses
            }
            : null
        };
      })
    );
  } catch (error) {
    next(error);
  }
});

router.post('/records/:id/verify', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid payment ID.' });
    }
    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      return res.status(404).json({ message: 'Payment record not found.' });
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
      return res.json({ message: 'Payment already verified', ...result });
    }
    if (payment.status === 'pending' && payment.expires_at && payment.expires_at <= new Date()) {
      payment.status = 'expired';
      await payment.save();
      return res.status(410).json({ message: 'This payment instruction has expired. Ask the student to create a new transfer reference.' });
    }
    if (payment.gateway !== 'moniepoint') {
      return res.status(409).json({
        message: 'Only direct Moniepoint transfers can be reconciled here. No third-party payment verification is enabled.'
      });
    }

    const transactionReference = String(req.body?.transactionReference || '').trim();
    const submittedAmount = Number(req.body?.amount);
    if (!transactionReference || transactionReference.length > 120) {
      return res.status(400).json({ message: 'Enter the transaction reference from the Moniepoint account statement.' });
    }
    if (req.body?.confirmedInBankStatement !== true) {
      return res.status(400).json({ message: 'Confirm that the transfer is credited in the Moniepoint account statement before reconciling.' });
    }
    if (!Number.isFinite(submittedAmount)
      || Math.round(submittedAmount * 100) !== Math.round(Number(payment.amount) * 100)) {
      return res.status(400).json({ message: 'The credited transfer amount must exactly match the payment amount.' });
    }
    const duplicateTransaction = await Payment.findOne({
      transaction_reference: transactionReference,
      _id: { $ne: payment._id }
    });
    if (duplicateTransaction) {
      return res.status(409).json({ message: 'This bank transaction reference is already linked to another payment.' });
    }

    const result = await finalizeVerifiedPayment({
      payment,
      verification: {
        gatewayTransactionId: transactionReference,
        transactionReference,
        channel: 'moniepoint_bank_transfer',
        gatewayResponse: 'Transfer manually reconciled against the Moniepoint account statement.',
        verifiedBy: req.user?.email || 'admin_reconciliation'
      }
    });
    res.json({ message: 'Transfer reconciled and result access enabled.', verified: true, ...result });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'This bank transaction reference or result entitlement has already been recorded.' });
    }
    next(error);
  }
});

router.post('/records/:id/reverse', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid payment ID.' });
    }
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ message: 'A reason is required to record a reversal.' });
    }
    if (req.body?.confirmedInBankStatement !== true) {
      return res.status(400).json({ message: 'Confirm that the reversal appears in the Moniepoint account statement.' });
    }

    const payment = await Payment.findById(req.params.id);
    if (!payment) return res.status(404).json({ message: 'Payment record not found.' });
    if (payment.gateway !== 'moniepoint' || payment.status !== 'success') {
      return res.status(409).json({ message: 'Only a verified Moniepoint transfer can be marked reversed.' });
    }

    const updated = await Payment.findOneAndUpdate(
      { _id: payment._id, status: 'success' },
      {
        $set: {
          status: 'reversed',
          reversed_at: new Date(),
          reversed_by: req.user?.email || 'admin',
          gateway_response: `Transfer reversal confirmed in bank statement: ${reason}`
        }
      },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: 'Payment status changed; refresh the record before retrying.' });

    await Promise.all([
      ResultAccessToken.updateMany(
        { payment_id: payment._id, status: 'active' },
        { $set: { status: 'revoked' } }
      ),
      AccessCode.updateMany(
        { payment_id: payment._id, status: 'active' },
        {
          $set: {
            status: 'revoked',
            revoked_at: new Date(),
            revoked_by: req.user?.email || 'admin',
            revoke_reason: `Payment reversed: ${reason}`
          }
        }
      )
    ]);

    await logActivity('Admin', `Marked Moniepoint payment ${payment.reference} reversed (${reason})`);
    res.json({ message: 'Reversal recorded and linked result access revoked.', status: updated.status });
  } catch (error) {
    next(error);
  }
});

router.post('/records/:id/fail', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid payment ID.' });
    }
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ message: 'A reason is required to mark a transfer failed.' });

    const updated = await Payment.findOneAndUpdate(
      { _id: req.params.id, gateway: 'moniepoint', status: 'pending' },
      {
        $set: {
          status: 'failed',
          gateway_response: `Marked failed by administrator: ${reason}`,
          verified_by: req.user?.email || 'admin'
        }
      },
      { new: true }
    );
    if (!updated) {
      return res.status(409).json({ message: 'Only a pending Moniepoint transfer can be marked failed.' });
    }
    await logActivity('Admin', `Marked Moniepoint payment ${updated.reference} failed (${reason})`);
    res.json({ message: 'Transfer marked failed.', status: updated.status });
  } catch (error) {
    next(error);
  }
});

router.post('/records/:id/access-token', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid payment ID.' });
    }
    const payment = await Payment.findOne({
      _id: req.params.id,
      gateway: 'moniepoint',
      status: 'success'
    });
    if (!payment) {
      return res.status(404).json({ message: 'A verified Moniepoint payment is required to issue a result token.' });
    }

    const token = generateResultAccessToken();
    const tokenData = {
      token_hash: hashResultAccessToken(token),
      student_id: payment.student_id,
      payment_id: payment._id,
      session_id: payment.session_id,
      term_id: payment.term_id,
      status: 'active',
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      used_at: null
    };
    const existing = await ResultAccessToken.findOne({ payment_id: payment._id });
    if (existing) {
      Object.assign(existing, tokenData);
      await existing.save();
    } else {
      await ResultAccessToken.create(tokenData);
    }

    await logActivity('Admin', `Reissued one-time result token for Moniepoint payment ${payment.reference}`);
    res.json({
      message: 'One-time result token reissued. Copy it now; only its hash is stored.',
      token,
      expiresAt: tokenData.expires_at
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'A result token already exists for this payment. Refresh and retry.' });
    }
    next(error);
  }
});

router.get('/class-codes', async (req, res, next) => {
  try {
    const { sessionId, termId } = req.query;
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Select a valid academic session and term.' });
    }

    const [session, term, classes, classCodes] = await Promise.all([
      Session.findById(sessionId),
      Term.findById(termId),
      Class.find({ class_name: { $in: CLASS_NAMES } }),
      ClassAccessCode.find({
        session_id: sessionId,
        term_id: termId
      }).sort({ created_at: -1 })
    ]);
    if (!session || !term) {
      return res.status(404).json({ message: 'Academic session or term was not found.' });
    }

    const classByName = new Map(classes.map((item) => [item.class_name, item]));
    const codeByClassId = new Map();
    for (const item of classCodes) {
      const classId = String(item.class_id);
      if (!codeByClassId.has(classId)) codeByClassId.set(classId, item);
    }
    res.json({
      session: { id: session.id, name: session.session_name },
      term: { id: term.id, name: term.term_name },
      classes: CLASS_NAMES.map((className) => {
        const classRecord = classByName.get(className);
        const accessCode = classRecord ? codeByClassId.get(String(classRecord._id)) : null;
        const hasCurrentCode = accessCode?.token_hash === hashClassAccessCode(
          CLASS_ACCESS_CODES[className],
          session.id,
          term.id
        );
        return {
          className,
          id: accessCode?.id || null,
          status: accessCode?.status === 'active' && !hasCurrentCode
            ? 'legacy_active'
            : accessCode?.status || 'not_generated',
          code: accessCode?.status === 'active' && hasCurrentCode
            ? CLASS_ACCESS_CODES[className]
            : null,
          usageCount: accessCode?.usage_count || 0,
          lastUsedAt: accessCode?.last_used_at || null,
          generatedAt: accessCode?.created_at || null
        };
      })
    });
  } catch (error) {
    next(error);
  }
});

router.post('/class-codes/generate', async (req, res, next) => {
  try {
    const { sessionId, termId } = req.body;
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Select a valid academic session and term.' });
    }

    const [session, term, classes] = await Promise.all([
      Session.findById(sessionId),
      Term.findById(termId),
      Class.find({ class_name: { $in: CLASS_NAMES } })
    ]);
    if (!session || !term) {
      return res.status(404).json({ message: 'Academic session or term was not found.' });
    }

    const classByName = new Map(classes.map((item) => [item.class_name, item]));
    const missingClasses = CLASS_NAMES.filter((className) => !classByName.has(className));
    if (missingClasses.length) {
      return res.status(409).json({
        message: `Create the missing classes before generating codes: ${missingClasses.join(', ')}.`
      });
    }

    const existingCodes = await ClassAccessCode.find({
      class_id: { $in: classes.map((item) => item._id) },
      session_id: session._id,
      term_id: term._id
    }).sort({ created_at: -1 });
    const existingByClassId = new Map();
    for (const item of existingCodes) {
      const classId = String(item.class_id);
      const current = existingByClassId.get(classId);
      if (!current || (item.status === 'active' && current.status !== 'active')) {
        existingByClassId.set(classId, item);
      }
    }

    const generatedCodes = [];
    for (const className of CLASS_NAMES) {
      const classRecord = classByName.get(className);
      const code = CLASS_ACCESS_CODES[className];
      const tokenHash = hashClassAccessCode(code, session.id, term.id);
      const existing = existingByClassId.get(String(classRecord._id));
      if (existing) {
        existing.token_hash = tokenHash;
        existing.status = 'active';
        existing.generated_by = req.user?.email || 'admin';
        existing.revoked_at = null;
        existing.revoked_by = null;
        existing.revoke_reason = '';
        await existing.save();
      } else {
        await ClassAccessCode.create({
          token_hash: tokenHash,
          class_id: classRecord._id,
          session_id: session._id,
          term_id: term._id,
          status: 'active',
          generated_by: req.user?.email || 'admin'
        });
      }
      generatedCodes.push({ className, code });
    }

    await logActivity(
      'Admin',
      `Activated the six fixed class access codes for ${session.session_name} - ${term.term_name}`
    );
    res.json({
      message: `Activated the six class access codes for ${session.session_name} - ${term.term_name}.`,
      codes: generatedCodes
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'A class access code changed during activation. Refresh and retry.' });
    }
    next(error);
  }
});

router.post('/class-codes/:id/revoke', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid class access code ID.' });
    }
    const accessCode = await ClassAccessCode.findById(req.params.id).populate('class_id');
    if (!accessCode) {
      return res.status(404).json({ message: 'Class access code not found.' });
    }
    if (accessCode.status !== 'active') {
      return res.status(400).json({ message: 'Only active class access codes can be revoked.' });
    }

    accessCode.status = 'revoked';
    accessCode.revoked_at = new Date();
    accessCode.revoked_by = req.user?.email || 'admin';
    accessCode.revoke_reason = String(req.body?.reason || 'Revoked by administrator').trim();
    await accessCode.save();
    await logActivity(
      'Admin',
      `Revoked class access code for ${accessCode.class_id?.class_name || 'class'} (${accessCode._id})`
    );
    res.json({ message: 'Class access code revoked successfully.' });
  } catch (error) {
    next(error);
  }
});

router.get('/codes', async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();
    const sessionId = String(req.query.sessionId || '').trim();
    const termId = String(req.query.termId || '').trim();

    const filter = {};
    if (status && ['active', 'revoked', 'expired'].includes(status)) {
      filter.status = status;
    }
    if (sessionId && mongoose.Types.ObjectId.isValid(sessionId)) {
      filter.session_id = new mongoose.Types.ObjectId(sessionId);
    }
    if (termId && mongoose.Types.ObjectId.isValid(termId)) {
      filter.term_id = new mongoose.Types.ObjectId(termId);
    }

    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [matchingStudents, matchingPayments] = await Promise.all([
        Student.find({
          $or: [
            { admission_number: regex },
            { first_name: regex },
            { last_name: regex }
          ]
        }).select('_id'),
        Payment.find({ reference: regex }).select('_id')
      ]);
      filter.$or = [
        { code: regex },
        { delivered_to_email: regex },
        { delivered_to_phone: regex },
        ...(matchingStudents.length ? [{ student_id: { $in: matchingStudents.map((s) => s._id) } }] : []),
        ...(matchingPayments.length ? [{ payment_id: { $in: matchingPayments.map((p) => p._id) } }] : [])
      ];
    }

    const codes = await AccessCode.find(filter)
      .populate({ path: 'student_id', populate: [{ path: 'class_id' }, { path: 'parent_id' }] })
      .populate('payment_id')
      .populate('session_id')
      .populate('term_id')
      .sort({ created_at: -1 })
      .limit(250);

    res.json(
      codes.map((item) => ({
        id: item.id,
        code: item.code,
        source: item.source,
        status: item.status,
        max_uses: item.max_uses,
        usage_count: item.usage_count,
        last_used_at: item.last_used_at,
        delivered_to_email: item.delivered_to_email || item.student_id?.parent_id?.email || '',
        delivered_to_phone: item.delivered_to_phone || item.student_id?.parent_id?.phone || '',
        delivery_status: item.delivery_status,
        delivery_detail: item.delivery_detail,
        generated_by: item.generated_by,
        revoked_at: item.revoked_at,
        revoked_by: item.revoked_by,
        revoke_reason: item.revoke_reason,
        created_at: item.created_at,
        student: item.student_id
          ? {
            id: item.student_id.id,
            admission_number: item.student_id.admission_number,
            full_name: `${item.student_id.first_name} ${item.student_id.last_name}`.trim(),
            class_name: item.student_id.class_id?.class_name || '',
            parent_email: item.student_id.parent_id?.email || '',
            parent_phone: item.student_id.parent_id?.phone || ''
          }
          : null,
        payment: item.payment_id
          ? {
            id: item.payment_id.id,
            reference: item.payment_id.reference,
            gateway: item.payment_id.gateway,
            amount: item.payment_id.amount,
            currency: item.payment_id.currency,
            status: item.payment_id.status
          }
          : null,
        session: item.session_id
          ? { id: item.session_id.id, session_name: item.session_id.session_name }
          : null,
        term: item.term_id
          ? { id: item.term_id.id, term_name: item.term_id.term_name }
          : null
      }))
    );
  } catch (error) {
    next(error);
  }
});

router.post('/codes/generate', async (req, res, next) => {
  try {
    const rawAdmission = req.body.admissionNumber || req.body.studentId || '';
    const { sessionId, termId, replaceExisting = false, sendNotification = true } = req.body;

    const admissionNumber = normalizeAdmissionNumber(rawAdmission);
    if (!isValidAdmissionNumber(admissionNumber)) {
      return res.status(400).json({ message: 'Enter a valid Student ID (e.g., ANA/JSS1/001).' });
    }
    if (!mongoose.Types.ObjectId.isValid(sessionId) || !mongoose.Types.ObjectId.isValid(termId)) {
      return res.status(400).json({ message: 'Valid sessionId and termId are required.' });
    }

    const [student, session, term] = await Promise.all([
      Student.findOne({ admission_number: admissionExactRegex(admissionNumber) })
        .populate('class_id')
        .populate('parent_id'),
      Session.findById(sessionId),
      Term.findById(termId)
    ]);

    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (!session || !term) return res.status(404).json({ message: 'Session or term not found.' });

    const existingActiveCode = await AccessCode.findOne({
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      status: 'active'
    });

    if (existingActiveCode && !replaceExisting) {
      return res.status(409).json({
        message: `An active access code (${existingActiveCode.code}) already exists for ${student.admission_number}. Enable "Replace existing active code" to revoke it and issue a new one.`
      });
    }

    if (existingActiveCode && replaceExisting) {
      existingActiveCode.status = 'revoked';
      existingActiveCode.revoked_at = new Date();
      existingActiveCode.revoked_by = req.user?.email || 'admin';
      existingActiveCode.revoke_reason = 'Superseded by newly generated code';
      await existingActiveCode.save();
    }

    let payment = await Payment.findOne({
      student_id: student._id,
      session_id: session._id,
      term_id: term._id,
      status: 'success'
    });
    if (!payment) {
      return res.status(409).json({
        message: 'An access code can only be issued after a verified payment exists for this student, session, and term.'
      });
    }
    if (payment.gateway === 'moniepoint') {
      return res.status(409).json({
        message: 'Moniepoint payments use one-time hashed result tokens. Request the token from the student payment status page instead.'
      });
    }

    // If payment already had a revoked AccessCode and we're replacing it, create/replace cleanly:
    const oldCodeOnPayment = await AccessCode.findOne({ payment_id: payment._id });
    let accessCode;
    if (oldCodeOnPayment && !replaceExisting) {
      return res.status(409).json({
        message: 'An access code already exists for this verified payment. Enable "Replace existing active code" to rotate it.'
      });
    }
    if (oldCodeOnPayment && replaceExisting) {
      const { generateUniqueAccessCodeString } = await import('../utils/accessCode.js');
      const freshCode = await generateUniqueAccessCodeString();
      oldCodeOnPayment.code = freshCode;
      oldCodeOnPayment.status = 'active';
      oldCodeOnPayment.usage_count = 0;
      oldCodeOnPayment.revoked_at = null;
      oldCodeOnPayment.revoked_by = null;
      oldCodeOnPayment.revoke_reason = '';
      oldCodeOnPayment.source = 'admin_manual';
      oldCodeOnPayment.generated_by = req.user?.email || 'admin';
      oldCodeOnPayment.delivery_status = 'pending';
      oldCodeOnPayment.delivery_detail = '';
      accessCode = await oldCodeOnPayment.save();
    } else {
      const issued = await issueAccessCodeForVerifiedPayment({
        payment,
        source: 'admin_manual',
        generatedBy: req.user?.email || 'admin'
      });
      accessCode = issued.accessCode;
    }

    if (sendNotification) {
      const delivery = await sendAccessCodeNotification({
        student,
        parent: student.parent_id,
        accessCode,
        payment,
        session,
        term
      });
      accessCode.delivered_to_email = delivery.email;
      accessCode.delivered_to_phone = delivery.phone;
      accessCode.delivery_status = delivery.deliveryStatus;
      accessCode.delivery_detail = delivery.detail;
      await accessCode.save();
    }

    await logActivity(
      'Admin',
      `Generated access code ${maskAccessCode(accessCode.code)} for ${student.admission_number} (${session.session_name} - ${term.term_name})`
    );

    res.status(201).json({
      message: 'Access code generated successfully',
      code: accessCode.code,
      paymentReference: payment.reference,
      deliveryStatus: accessCode.delivery_status,
      deliveryDetail: accessCode.delivery_detail
    });
  } catch (error) {
    next(error);
  }
});

router.post('/codes/:id/resend', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid access code ID.' });
    }

    const accessCode = await AccessCode.findById(req.params.id);
    if (!accessCode) {
      return res.status(404).json({ message: 'Access code not found.' });
    }
    if (accessCode.status !== 'active') {
      return res.status(400).json({ message: 'Only active access codes can be resent.' });
    }

    const [student, payment, session, term] = await Promise.all([
      Student.findById(accessCode.student_id).populate('parent_id'),
      Payment.findById(accessCode.payment_id),
      Session.findById(accessCode.session_id),
      Term.findById(accessCode.term_id)
    ]);

    const overrideEmail = String(req.body?.email || '').trim();
    const overridePhone = String(req.body?.phone || '').trim();

    const delivery = await sendAccessCodeNotification({
      student,
      parent: student?.parent_id,
      accessCode,
      payment,
      session,
      term,
      overrideEmail,
      overridePhone
    });

    accessCode.delivered_to_email = delivery.email;
    accessCode.delivered_to_phone = delivery.phone;
    accessCode.delivery_status = delivery.deliveryStatus;
    accessCode.delivery_detail = delivery.detail;
    await accessCode.save();

    await logActivity(
      'Admin',
      `Resent access code ${maskAccessCode(accessCode.code)} for ${student?.admission_number || accessCode.student_id} (${delivery.deliveryStatus})`
    );

    res.json({
      message: delivery.deliveryStatus === 'sent'
        ? 'Access code resent successfully.'
        : `Resend attempted (${delivery.deliveryStatus}): ${delivery.detail}`,
      deliveryStatus: delivery.deliveryStatus,
      deliveryDetail: delivery.detail
    });
  } catch (error) {
    next(error);
  }
});

router.post('/codes/:id/revoke', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid access code ID.' });
    }

    const accessCode = await AccessCode.findById(req.params.id).populate('student_id');
    if (!accessCode) {
      return res.status(404).json({ message: 'Access code not found.' });
    }
    if (accessCode.status === 'revoked') {
      return res.json({ message: 'Access code is already revoked.' });
    }

    accessCode.status = 'revoked';
    accessCode.revoked_at = new Date();
    accessCode.revoked_by = req.user?.email || 'admin';
    accessCode.revoke_reason = String(req.body?.reason || 'Revoked by administrator').trim();
    await accessCode.save();

    await logActivity(
      'Admin',
      `Revoked access code ${maskAccessCode(accessCode.code)} for ${accessCode.student_id?.admission_number || accessCode.student_id}`
    );

    res.json({ message: 'Access code revoked successfully' });
  } catch (error) {
    next(error);
  }
});

router.get('/usage-history', async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim();
    const outcome = String(req.query.outcome || '').trim();
    const sessionId = String(req.query.sessionId || '').trim();
    const termId = String(req.query.termId || '').trim();
    const codeId = String(req.query.codeId || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit || 200), 1), 500);

    const filter = {};
    if (outcome && ['success', 'denied'].includes(outcome)) {
      filter.outcome = outcome;
    }
    if (sessionId && mongoose.Types.ObjectId.isValid(sessionId)) {
      filter.session_id = new mongoose.Types.ObjectId(sessionId);
    }
    if (termId && mongoose.Types.ObjectId.isValid(termId)) {
      filter.term_id = new mongoose.Types.ObjectId(termId);
    }
    if (codeId && mongoose.Types.ObjectId.isValid(codeId)) {
      filter.$or = [
        { access_code_id: new mongoose.Types.ObjectId(codeId) },
        { class_access_code_id: new mongoose.Types.ObjectId(codeId) }
      ];
    }
    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and = [{ $or: [
        { admission_number: regex },
        { code_entered: regex },
        { reason: regex },
        { ip_address: regex }
      ] }];
    }

    const usages = await AccessCodeUsage.find(filter)
      .populate('student_id')
      .populate('session_id')
      .populate('term_id')
      .populate('access_code_id')
      .populate({ path: 'class_access_code_id', populate: { path: 'class_id' } })
      .sort({ created_at: -1 })
      .limit(limit);

    res.json(
      usages.map((item) => ({
        id: item.id,
        code_entered: item.code_entered,
        code_full: item.access_code_id?.code || null,
        class_name: item.class_access_code_id?.class_id?.class_name || '',
        admission_number: item.admission_number || item.student_id?.admission_number || '',
        student_name: item.student_id
          ? `${item.student_id.first_name} ${item.student_id.last_name}`.trim()
          : '',
        session_name: item.session_id?.session_name || '',
        term_name: item.term_id?.term_name || '',
        outcome: item.outcome,
        reason: item.reason,
        channel: item.channel,
        ip_address: item.ip_address,
        user_agent: item.user_agent,
        created_at: item.created_at
      }))
    );
  } catch (error) {
    next(error);
  }
});

export default router;
