export function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || '').trim();
  if (secret.length < 32 || /^replace[-_ ]with/i.test(secret)) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}
