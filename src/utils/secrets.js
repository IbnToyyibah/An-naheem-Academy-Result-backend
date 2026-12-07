import crypto from 'node:crypto';

const DEFAULT_ADMIN_RESULT_ACCESS_CODE = 'ANA-ACA-2026';

function normalizeAccessSecret(value = '') {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, '');
}

function getConfiguredAdminResultCodes() {
  const envCode = normalizeAccessSecret(process.env.ADMIN_RESULT_ACCESS_CODE || '');
  return [...new Set([envCode, DEFAULT_ADMIN_RESULT_ACCESS_CODE].filter(Boolean))];
}

export function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || '').trim();
  if (secret.length < 32 || /^replace[-_ ]with/i.test(secret)) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}

export function isAdminResultAccessCodeConfigured() {
  return getConfiguredAdminResultCodes().length > 0;
}

export function matchesAdminResultAccessCode(candidate = '') {
  const suppliedCode = normalizeAccessSecret(candidate);
  if (!suppliedCode) return false;

  const suppliedHash = crypto.createHash('sha256').update(suppliedCode).digest();
  return getConfiguredAdminResultCodes().some((configuredCode) => {
    const configuredHash = crypto.createHash('sha256').update(configuredCode).digest();
    return crypto.timingSafeEqual(configuredHash, suppliedHash);
  });
}
