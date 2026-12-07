import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import {
  AccessCode,
  AccessCodeUsage,
  ClassAccessCode,
  PaymentSettings,
  ResultAvailability
} from '../config/db.js';
import { logActivity } from './activity.js';
import { getJwtSecret, matchesAdminResultAccessCode } from './secrets.js';
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const CLASS_ACCESS_CODES = Object.freeze({
  'JSS 1': 'ANA-2017-JSS1',
  'JSS 2': 'ANA-2020-JSS2',
  'JSS 3': 'ANA-BECE-JSS3',
  'SS 1': 'ANA-2SSS-SS1',
  'SS 2': 'ANA-MOCK-SS2',
  'SS 3': 'ANA-WAEC-2027'
});

export function normalizeAccessCode(raw = '') {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

export function maskAccessCode(code = '') {
  const clean = normalizeAccessCode(code);
  if (clean.length <= 4) return '****';
  return `${clean.slice(0, 4)}-****-${clean.slice(-4)}`;
}

export function generateRandomCodeString() {
  let chars = '';
  for (let i = 0; i < 12; i += 1) {
    chars += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return `ANA-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function hashClassAccessCode(code = '', sessionId = '', termId = '') {
  const scope = sessionId && termId ? `${String(sessionId)}:${String(termId)}:` : '';
  return crypto.createHash('sha256').update(`${scope}${normalizeAccessCode(code)}`).digest('hex');
}

export async function generateUniqueAccessCodeString() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = generateRandomCodeString();
    const exists = await AccessCode.exists({ code: candidate });
    if (!exists) return candidate;
  }
  throw new Error('Could not generate a unique access code');
}

export async function getEffectiveSettings() {
  let settings = await PaymentSettings.findOne({ key: 'default' });
  if (!settings) {
    settings = await PaymentSettings.create({
      key: 'default',
      default_fee: 1000,
      currency: 'NGN',
      default_max_uses: 10
    });
  }
  return settings;
}

export async function getSessionTermConfig(sessionId, termId) {
  const [settings, availability] = await Promise.all([
    getEffectiveSettings(),
    ResultAvailability.findOne({
      session_id: new mongoose.Types.ObjectId(sessionId),
      term_id: new mongoose.Types.ObjectId(termId)
    })
  ]);

  const isAvailable = Boolean(availability?.is_available);
  const feeAmount = availability?.fee_override !== null && availability?.fee_override !== undefined
    ? Number(availability.fee_override)
    : Number(settings.default_fee);

  return {
    settings,
    availability,
    isAvailable,
    unavailableMessage: availability?.unavailable_message || 'Results for this academic session and term are not yet available.',
    feeAmount,
    currency: settings.currency || 'NGN'
  };
}

export async function issueAccessCodeForVerifiedPayment({
  payment,
  source = 'payment',
  generatedBy = 'system'
}) {
  if (!payment || payment.status !== 'success') {
    throw new Error('Cannot generate access code for an unverified payment');
  }

  const existing = await AccessCode.findOne({ payment_id: payment._id });
  if (existing) {
    return { accessCode: existing, created: false };
  }

  const settings = await getEffectiveSettings();
  const code = await generateUniqueAccessCodeString();

  try {
    const accessCode = await AccessCode.create({
      code,
      student_id: payment.student_id,
      payment_id: payment._id,
      session_id: payment.session_id,
      term_id: payment.term_id,
      source,
      status: 'active',
      max_uses: Number(settings.default_max_uses ?? 10),
      usage_count: 0,
      generated_by: generatedBy
    });

    await logActivity(
      generatedBy === 'system' ? 'Payment System' : 'Admin',
      `Generated result access code ${maskAccessCode(code)} for payment ${payment.reference}`
    );

    return { accessCode, created: true };
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await AccessCode.findOne({ payment_id: payment._id });
      if (raced) return { accessCode: raced, created: false };
    }
    throw err;
  }
}

export function signResultAccessToken({
  studentId,
  sessionId,
  termId,
  accessCodeId,
  classAccessCodeId,
  isAdminMasterCode = false
}) {
  const claims = {
    purpose: 'result_access',
    studentId: String(studentId),
    sessionId: String(sessionId),
    termId: String(termId)
  };
  if (accessCodeId) claims.accessCodeId = String(accessCodeId);
  if (classAccessCodeId) claims.classAccessCodeId = String(classAccessCodeId);
  if (isAdminMasterCode) claims.isAdminMasterCode = true;
  return jwt.sign(claims, getJwtSecret(), { expiresIn: '30m' });
}

export function verifyResultAccessToken(token) {
  const decoded = jwt.verify(token, getJwtSecret());
  if (decoded?.purpose !== 'result_access') {
    throw new Error('Invalid result access token purpose');
  }
  return decoded;
}

export async function recordAccessUsage({
  accessCodeDoc = null,
  classAccessCodeDoc = null,
  codeEntered,
  studentId = null,
  admissionNumber = '',
  sessionId = null,
  termId = null,
  outcome,
  reason = '',
  channel = 'public_portal',
  req = null
}) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  const ip = typeof forwarded === 'string'
    ? forwarded.split(',')[0].trim()
    : (req?.ip || req?.socket?.remoteAddress || '');
  const userAgent = String(req?.headers?.['user-agent'] || '').slice(0, 300);

  await AccessCodeUsage.create({
    access_code_id: accessCodeDoc?._id || null,
    class_access_code_id: classAccessCodeDoc?._id || null,
    code_entered: maskAccessCode(codeEntered || 'EMPTY'),
    student_id: studentId || null,
    admission_number: admissionNumber || '',
    session_id: sessionId || null,
    term_id: termId || null,
    outcome,
    reason,
    channel,
    ip_address: ip,
    user_agent: userAgent
  });
}

async function validateClassAccessCode({
  student,
  sessionId,
  termId,
  normalizedCode,
  channel,
  req
}) {
  const scopedTokenHash = hashClassAccessCode(normalizedCode, sessionId, termId);
  const classAccessCodeDoc = await ClassAccessCode.findOne({ token_hash: scopedTokenHash })
    || await ClassAccessCode.findOne({ token_hash: hashClassAccessCode(normalizedCode) });
  if (!classAccessCodeDoc) return null;

  const studentClassId = student?.class_id?._id || student?.class_id;
  const matchesClass = String(classAccessCodeDoc.class_id) === String(studentClassId);
  const matchesSession = String(classAccessCodeDoc.session_id) === String(sessionId);
  const matchesTerm = String(classAccessCodeDoc.term_id) === String(termId);

  if (!matchesClass || !matchesSession || !matchesTerm) {
    await recordAccessUsage({
      classAccessCodeDoc,
      codeEntered: normalizedCode,
      studentId: student?._id || student?.id,
      admissionNumber: student?.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: !matchesClass ? 'wrong_class' : 'wrong_session_or_term',
      channel,
      req
    });
    const error = new Error("This class access code does not match the student's class, session, and term.");
    error.status = 403;
    error.code = 'ACCESS_CODE_MISMATCH';
    throw error;
  }

  if (classAccessCodeDoc.status !== 'active') {
    await recordAccessUsage({
      classAccessCodeDoc,
      codeEntered: normalizedCode,
      studentId: student?._id || student?.id,
      admissionNumber: student?.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: `class_code_${classAccessCodeDoc.status}`,
      channel,
      req
    });
    const error = new Error('This class access code is no longer active.');
    error.status = 403;
    error.code = 'ACCESS_CODE_INACTIVE';
    throw error;
  }

  const updated = await ClassAccessCode.findOneAndUpdate(
    { _id: classAccessCodeDoc._id, status: 'active' },
    { $inc: { usage_count: 1 }, $set: { last_used_at: new Date() } },
    { new: true }
  );
  if (!updated) {
    await recordAccessUsage({
      classAccessCodeDoc,
      codeEntered: normalizedCode,
      studentId: student?._id || student?.id,
      admissionNumber: student?.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: 'class_code_unavailable',
      channel,
      req
    });
    const error = new Error('This class access code can no longer be used.');
    error.status = 403;
    error.code = 'ACCESS_CODE_UNAVAILABLE';
    throw error;
  }

  await recordAccessUsage({
    classAccessCodeDoc: updated,
    codeEntered: normalizedCode,
    studentId: student?._id || student?.id,
    admissionNumber: student?.admission_number,
    sessionId,
    termId,
    outcome: 'success',
    reason: 'validated_class_code',
    channel,
    req
  });

  return { accessCodeDoc: null, classAccessCodeDoc: updated, payment: null };
}

export async function validateAndConsumeAccessCode({
  student,
  sessionId,
  termId,
  rawCode,
  channel = 'public_portal',
  req = null
}) {
  const normalizedCode = normalizeAccessCode(rawCode);
  const studentId = student?._id || student?.id;

  if (normalizedCode && matchesAdminResultAccessCode(normalizedCode)) {
    await recordAccessUsage({
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'success',
      reason: 'admin_master_code',
      channel,
      req
    });
    return {
      accessCodeDoc: null,
      classAccessCodeDoc: null,
      isAdminMasterCode: true,
      payment: null
    };
  }

  const { isAvailable, unavailableMessage } = await getSessionTermConfig(sessionId, termId);
  if (!isAvailable) {
    await recordAccessUsage({
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: 'result_unavailable',
      channel,
      req
    });
    const err = new Error(unavailableMessage);
    err.status = 403;
    err.code = 'RESULT_UNAVAILABLE';
    throw err;
  }

  if (!normalizedCode) {
    await recordAccessUsage({
      codeEntered: 'EMPTY',
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: 'missing_code',
      channel,
      req
    });
    const err = new Error('Please enter your result access code.');
    err.status = 400;
    err.code = 'MISSING_ACCESS_CODE';
    throw err;
  }

  const accessCodeDoc = await AccessCode.findOne({ code: normalizedCode });
  if (!accessCodeDoc) {
    const classCodeResult = await validateClassAccessCode({
      student,
      sessionId,
      termId,
      normalizedCode,
      channel,
      req
    });
    if (classCodeResult) return classCodeResult;

    await recordAccessUsage({
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: 'invalid_code',
      channel,
      req
    });
    const err = new Error('Invalid result access code. Please check the code and try again.');
    err.status = 401;
    err.code = 'INVALID_ACCESS_CODE';
    throw err;
  }

  const matchesStudent = String(accessCodeDoc.student_id) === String(studentId);
  const matchesSession = String(accessCodeDoc.session_id) === String(sessionId);
  const matchesTerm = String(accessCodeDoc.term_id) === String(termId);

  if (!matchesStudent || !matchesSession || !matchesTerm) {
    await recordAccessUsage({
      accessCodeDoc,
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: !matchesStudent ? 'wrong_student' : 'wrong_session_or_term',
      channel,
      req
    });
    const err = new Error('This access code does not match the selected student, session, and term.');
    err.status = 403;
    err.code = 'ACCESS_CODE_MISMATCH';
    throw err;
  }

  if (accessCodeDoc.status === 'revoked') {
    await recordAccessUsage({
      accessCodeDoc,
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: 'code_revoked',
      channel,
      req
    });
    const err = new Error('This access code has been revoked by the school administrator.');
    err.status = 403;
    err.code = 'ACCESS_CODE_REVOKED';
    throw err;
  }

  if (accessCodeDoc.status !== 'active') {
    await recordAccessUsage({
      accessCodeDoc,
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: `status_${accessCodeDoc.status}`,
      channel,
      req
    });
    const err = new Error('This access code is no longer active.');
    err.status = 403;
    err.code = 'ACCESS_CODE_INACTIVE';
    throw err;
  }

  if (accessCodeDoc.max_uses > 0 && accessCodeDoc.usage_count >= accessCodeDoc.max_uses) {
    await recordAccessUsage({
      accessCodeDoc,
      codeEntered: normalizedCode,
      studentId,
      admissionNumber: student.admission_number,
      sessionId,
      termId,
      outcome: 'denied',
      reason: 'max_uses_exceeded',
      channel,
      req
    });
    const err = new Error(`This access code has reached its maximum usage limit (${accessCodeDoc.max_uses}).`);
    err.status = 403;
    err.code = 'MAX_USES_EXCEEDED';
    throw err;
  }

  const updated = await AccessCode.findOneAndUpdate(
    {
      _id: accessCodeDoc._id,
      status: 'active',
      ...(accessCodeDoc.max_uses > 0 ? { usage_count: { $lt: accessCodeDoc.max_uses } } : {})
    },
    {
      $inc: { usage_count: 1 },
      $set: { last_used_at: new Date() }
    },
    { new: true }
  );

  if (!updated) {
    const err = new Error('This access code can no longer be used.');
    err.status = 403;
    err.code = 'ACCESS_CODE_UNAVAILABLE';
    throw err;
  }

  await recordAccessUsage({
    accessCodeDoc: updated,
    codeEntered: normalizedCode,
    studentId,
    admissionNumber: student.admission_number,
    sessionId,
    termId,
    outcome: 'success',
    reason: 'validated',
    channel,
    req
  });

  return { accessCodeDoc: updated, payment: null };
}
