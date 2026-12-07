import { Router } from 'express';
import mongoose from 'mongoose';
import {
  Payment,
  ResultAccessToken,
  Session,
  Student,
  Term,
  serialize
} from '../config/db.js';
import {
  generateResultAccessToken,
  hashResultAccessToken
} from '../utils/moniepoint.js';
import {
  getSessionTermConfig,
  signResultAccessToken,
  verifyResultAccessToken
} from '../utils/accessCode.js';
import { buildStudentResultSheet } from '../utils/resultSheet.js';

const router = Router();
const RESULT_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

function isExpired(token) {
  return token.expires_at <= new Date();
}

export async function issueResultTokenForPayment(payment) {
  let existing = await ResultAccessToken.findOne({ payment_id: payment._id });
  if (existing?.status === 'used' || existing?.status === 'revoked') {
    return { token: null, document: existing };
  }

  const rawToken = generateResultAccessToken();
  const tokenHash = hashResultAccessToken(rawToken);
  const expiresAt = new Date(Date.now() + RESULT_TOKEN_LIFETIME_MS);

  if (existing) {
    existing.token_hash = tokenHash;
    existing.status = 'active';
    existing.expires_at = expiresAt;
    existing.used_at = null;
    await existing.save();
    return { token: rawToken, document: existing };
  }

  try {
    const document = await ResultAccessToken.create({
      token_hash: tokenHash,
      student_id: payment.student_id,
      payment_id: payment._id,
      session_id: payment.session_id,
      term_id: payment.term_id,
      status: 'active',
      expires_at: expiresAt
    });
    return { token: rawToken, document };
  } catch (error) {
    if (error?.code === 11000) {
      const raced = await ResultAccessToken.findOne({ payment_id: payment._id });
      return { token: null, document: raced };
    }
    throw error;
  }
}

async function buildAuthorizedResult({ studentId, sessionId, termId, tokenId }) {
  const [student, session, term, token] = await Promise.all([
    Student.findById(studentId).populate('class_id'),
    Session.findById(sessionId),
    Term.findById(termId),
    ResultAccessToken.findById(tokenId)
  ]);
  if (!student || !session || !term || !token || String(token.student_id) !== String(studentId)
    || String(token.session_id) !== String(sessionId) || String(token.term_id) !== String(termId)
    || token.status !== 'used' || isExpired(token)) {
    const error = new Error('Result access authorization is no longer valid.');
    error.status = 401;
    throw error;
  }

  const payment = await Payment.findById(token.payment_id);
  if (!payment || payment.status !== 'success') {
    const error = new Error('The payment linked to this result token is no longer valid.');
    error.status = 403;
    throw error;
  }

  const sheet = await buildStudentResultSheet({ student, sessionId, termId });
  const serializedStudent = serialize(student);
  return {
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
  };
}

router.post('/verify-token', async (req, res, next) => {
  try {
    const rawToken = String(req.body?.accessToken || '').trim().toUpperCase();
    if (!rawToken) {
      return res.status(400).json({ message: 'A result access token is required.' });
    }

    const tokenHash = hashResultAccessToken(rawToken);
    const token = await ResultAccessToken.findOne({
      token_hash: tokenHash,
      status: 'active',
      expires_at: { $gt: new Date() }
    });
    if (!token) {
      return res.status(401).json({ message: 'This result access token is invalid, expired, or has already been used.' });
    }

    const payment = await Payment.findById(token.payment_id);
    if (!payment || payment.status !== 'success'
      || String(payment.student_id) !== String(token.student_id)
      || String(payment.session_id) !== String(token.session_id)
      || String(payment.term_id) !== String(token.term_id)) {
      return res.status(403).json({ message: 'A verified payment is required for this result access token.' });
    }
    const resultAvailability = await getSessionTermConfig(token.session_id, token.term_id);
    if (!resultAvailability.isAvailable) {
      return res.status(403).json({ message: resultAvailability.unavailableMessage });
    }

    const consumed = await ResultAccessToken.findOneAndUpdate(
      { _id: token._id, status: 'active', expires_at: { $gt: new Date() } },
      { $set: { status: 'used', used_at: new Date() } },
      { new: true }
    );
    if (!consumed) {
      return res.status(401).json({ message: 'This result access token has already been used.' });
    }

    const resultToken = signResultAccessToken({
      studentId: consumed.student_id,
      sessionId: consumed.session_id,
      termId: consumed.term_id,
      accessCodeId: consumed._id
    });
    const result = await buildAuthorizedResult({
      studentId: consumed.student_id,
      sessionId: consumed.session_id,
      termId: consumed.term_id,
      tokenId: consumed._id
    });
    res.json({ verified: true, resultToken, ...result });
  } catch (error) {
    next(error);
  }
});

router.get('/:studentId', async (req, res, next) => {
  try {
    const resultToken = String(req.headers['x-result-token'] || '');
    if (!mongoose.Types.ObjectId.isValid(req.params.studentId)) {
      return next();
    }
    if (!resultToken) {
      return res.status(400).json({ message: 'A valid student ID and result token are required.' });
    }

    let claims;
    try {
      claims = verifyResultAccessToken(resultToken);
    } catch {
      return res.status(401).json({ message: 'Result access token is invalid or expired.' });
    }
    if (String(claims.studentId) !== String(req.params.studentId)) {
      return res.status(403).json({ message: 'This result token does not belong to the requested student.' });
    }

    const result = await buildAuthorizedResult({
      studentId: claims.studentId,
      sessionId: claims.sessionId,
      termId: claims.termId,
      tokenId: claims.accessCodeId
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
