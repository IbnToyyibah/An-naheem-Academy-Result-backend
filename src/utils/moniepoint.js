import crypto from 'node:crypto';

export function getMoniepointTransferDetails() {
  const accountName = String(process.env.MONIEPOINT_ACCOUNT_NAME || 'AN-NAHEEM ACADEMY ADEWOLE ILORIN').trim();
  const accountNumber = String(process.env.MONIEPOINT_ACCOUNT_NUMBER || '8060171809').trim();
  const bankName = String(process.env.MONIEPOINT_BANK_NAME || 'Moniepoint').trim();

  return {
    bankName,
    accountName,
    accountNumber,
    configured: Boolean(accountName && /^\d{10}$/.test(accountNumber)),
    automaticVerificationAvailable: false,
    instructions: [
      'Transfer the exact amount to the account shown.',
      'Use the unique payment reference as the transfer narration.',
      'After sending, use the WhatsApp button to notify the school and request transfer reconciliation.',
      'Result access is enabled only after the school verifies the credited transfer.'
    ]
  };
}

export function generatePaymentReference() {
  return `ANA-PAY-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
}

export function generatePaymentStatusToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashPaymentStatusToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function generateResultAccessToken() {
  return `ANA-${crypto.randomBytes(24).toString('hex').toUpperCase()}`;
}

export function hashResultAccessToken(token) {
  return crypto.createHash('sha256').update(String(token).trim().toUpperCase()).digest('hex');
}
