import crypto from 'node:crypto';

export function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || '').trim();
  if (secret.length < 32 || /^replace[-_ ]with/i.test(secret)) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}

export function isAdminResultAccessCodeConfigured() {
  return Boolean(String(process.env.ADMIN_RESULT_ACCESS_CODE || '').trim());
}

export function matchesAdminResultAccessCode(candidate = '') {
  const configuredCode = String(process.env.ADMIN_RESULT_ACCESS_CODE || '').trim().toUpperCase();
  const suppliedCode = String(candidate || '').trim().toUpperCase();
  if (!configuredCode) return false;

  const configuredHash = crypto.createHash('sha256').update(configuredCode).digest();
  const suppliedHash = crypto.createHash('sha256').update(suppliedCode).digest();
  return crypto.timingSafeEqual(configuredHash, suppliedHash);
}
