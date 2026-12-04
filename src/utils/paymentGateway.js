import crypto from 'node:crypto';
import { getJwtSecret } from './secrets.js';

const PROVIDER_TIMEOUT_MS = 20000;

function getPaystackKey() {
  return (process.env.PAYSTACK_SECRET_KEY || '').trim();
}

function getFlutterwaveKey() {
  return (process.env.FLUTTERWAVE_SECRET_KEY || '').trim();
}

export function isSandboxAllowed() {
  if (process.env.NODE_ENV === 'production') return false;
  if (process.env.ALLOW_TEST_PAYMENT_GATEWAY === 'true') return true;
  if (process.env.ALLOW_TEST_PAYMENT_GATEWAY === 'false') return false;
  return true;
}

export function getGatewayCapabilities() {
  const paystackKey = getPaystackKey();
  const flutterwaveKey = getFlutterwaveKey();
  const sandboxAllowed = isSandboxAllowed();

  return {
    paystack: {
      configured: Boolean(paystackKey),
      mode: paystackKey ? (paystackKey.startsWith('sk_live_') ? 'live' : 'test') : (sandboxAllowed ? 'sandbox' : 'unconfigured')
    },
    flutterwave: {
      configured: Boolean(flutterwaveKey),
      mode: flutterwaveKey ? (flutterwaveKey.startsWith('FLWSECK_TEST') ? 'test' : 'live') : (sandboxAllowed ? 'sandbox' : 'unconfigured')
    },
    testSandboxEnabled: sandboxAllowed
  };
}

export function generatePaymentReference() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(16).toString('hex').toUpperCase();
  return `ANA-PAY-${stamp}-${rand}`;
}

export function signSandboxToken({ reference, amount, gateway }) {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`${reference}:${Number(amount)}:${gateway}`)
    .digest('hex');
}

export function verifySandboxToken({ reference, amount, gateway, sig }) {
  if (!sig || typeof sig !== 'string') return false;
  const expected = signSandboxToken({ reference, amount, gateway });
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function resolveClientBaseUrl(req) {
  const configured = String(process.env.CLIENT_URL || '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean)
    .map((url) => new URL(url).origin);
  const origin = String(req?.headers?.origin || '').trim();
  if (origin && configured.includes(origin)) {
    return origin;
  }
  if (configured.length) {
    return configured[0];
  }
  if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return origin;
  }
  throw new Error('CLIENT_URL must contain an allowed frontend origin.');
}

export async function initializeGatewayTransaction({
  gateway,
  amount,
  currency = 'NGN',
  email,
  phone,
  reference,
  clientBaseUrl,
  metadata = {}
}) {
  const callbackUrl = `${clientBaseUrl}/#/payment/callback?gateway=${encodeURIComponent(gateway)}&reference=${encodeURIComponent(reference)}&studentId=${encodeURIComponent(metadata.admission_number || '')}`;

  if (gateway === 'paystack') {
    const secretKey = getPaystackKey();
    if (secretKey) {
      const response = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        body: JSON.stringify({
          email,
          amount: Math.round(Number(amount) * 100),
          currency,
          reference,
          callback_url: callbackUrl,
          metadata
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data?.status || !data?.data?.authorization_url) {
        throw new Error(data?.message || 'Failed to initialize Paystack transaction');
      }
      return {
        mode: secretKey.startsWith('sk_live_') ? 'live' : 'test',
        authorizationUrl: data.data.authorization_url,
        gatewayReference: data.data.reference || reference,
        accessCode: data.data.access_code || null,
        sandboxToken: null
      };
    }
  }

  if (gateway === 'flutterwave') {
    const secretKey = getFlutterwaveKey();
    if (secretKey) {
      const response = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        body: JSON.stringify({
          tx_ref: reference,
          amount: Number(amount),
          currency,
          redirect_url: callbackUrl,
          customer: {
            email,
            phonenumber: phone || undefined,
            name: metadata.student_name || metadata.admission_number || 'Student'
          },
          meta: metadata,
          customizations: {
            title: 'An-Naheem Academy',
            description: `Result Checking Fee (${metadata.session_name || ''} ${metadata.term_name || ''})`.trim()
          }
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.status !== 'success' || !data?.data?.link) {
        throw new Error(data?.message || 'Failed to initialize Flutterwave transaction');
      }
      return {
        mode: secretKey.startsWith('FLWSECK_TEST') ? 'test' : 'live',
        authorizationUrl: data.data.link,
        gatewayReference: reference,
        accessCode: null,
        sandboxToken: null
      };
    }
  }

  if (!isSandboxAllowed()) {
    throw new Error(`${gateway} secret key is not configured on the server.`);
  }

  const sandboxToken = signSandboxToken({ reference, amount, gateway });
  const authorizationUrl = `${clientBaseUrl}/#/payment-gateway-sim?gateway=${encodeURIComponent(gateway)}&reference=${encodeURIComponent(reference)}&studentId=${encodeURIComponent(metadata.admission_number || '')}&sig=${encodeURIComponent(sandboxToken)}`;
  return {
    mode: 'sandbox',
    authorizationUrl,
    gatewayReference: reference,
    accessCode: null,
    sandboxToken
  };
}

export async function verifyGatewayTransaction({
  payment,
  transactionId = null
}) {
  const { gateway, gateway_mode: gatewayMode, reference, amount, currency } = payment;

  if (gatewayMode === 'sandbox') {
    if (!isSandboxAllowed()) {
      return { verified: false, status: 'failed', message: 'Sandbox gateway is disabled in this environment.' };
    }
    if (!payment.test_authorized_at) {
      return {
        verified: false,
        status: payment.status === 'failed' ? 'failed' : 'pending',
        message: 'Sandbox payment has not been authorized yet.'
      };
    }
    return {
      verified: true,
      gatewayTransactionId: `SIM-${reference}`,
      gatewayReference: reference,
      channel: `sandbox_${gateway}`,
      paidAt: payment.test_authorized_at,
      gatewayResponse: 'Approved via sandbox checkout',
      verifiedBy: 'test_gateway',
      raw: { mode: 'sandbox', gateway, reference }
    };
  }

  if (gateway === 'paystack') {
    const secretKey = getPaystackKey();
    if (!secretKey) {
      throw new Error('PAYSTACK_SECRET_KEY is not configured on the server.');
    }
    const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body?.status || !body?.data) {
      return {
        verified: false,
        status: 'failed',
        message: body?.message || 'Could not verify transaction with Paystack.'
      };
    }

    const tx = body.data;
    if (tx.status !== 'success') {
      return {
        verified: false,
        status: tx.status === 'abandoned' ? 'abandoned' : tx.status === 'failed' ? 'failed' : 'pending',
        message: tx.gateway_response || `Transaction status is "${tx.status}".`,
        raw: tx
      };
    }

    const expectedKobo = Math.round(Number(amount) * 100);
    if (tx.reference !== reference || String(tx.currency).toUpperCase() !== String(currency).toUpperCase() || Number(tx.amount) < expectedKobo) {
      return {
        verified: false,
        status: 'failed',
        message: 'Transaction amount, currency, or reference mismatch detected during server verification.',
        raw: tx
      };
    }

    return {
      verified: true,
      gatewayTransactionId: String(tx.id),
      gatewayReference: tx.reference,
      channel: tx.channel || 'paystack',
      paidAt: tx.paid_at ? new Date(tx.paid_at) : new Date(),
      gatewayResponse: tx.gateway_response || 'Successful',
      verifiedBy: 'paystack_api',
      raw: tx
    };
  }

  if (gateway === 'flutterwave') {
    const secretKey = getFlutterwaveKey();
    if (!secretKey) {
      throw new Error('FLUTTERWAVE_SECRET_KEY is not configured on the server.');
    }

    const endpoint = transactionId
      ? `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`
      : `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`;

    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body?.status !== 'success' || !body?.data) {
      return {
        verified: false,
        status: 'failed',
        message: body?.message || 'Could not verify transaction with Flutterwave.'
      };
    }

    const tx = body.data;
    if (tx.status !== 'successful') {
      return {
        verified: false,
        status: tx.status === 'cancelled' ? 'abandoned' : tx.status === 'failed' ? 'failed' : 'pending',
        message: tx.processor_response || `Transaction status is "${tx.status}".`,
        raw: tx
      };
    }

    if (tx.tx_ref !== reference || String(tx.currency).toUpperCase() !== String(currency).toUpperCase() || Number(tx.amount) < Number(amount)) {
      return {
        verified: false,
        status: 'failed',
        message: 'Transaction amount, currency, or reference mismatch detected during server verification.',
        raw: tx
      };
    }

    return {
      verified: true,
      gatewayTransactionId: String(tx.id),
      gatewayReference: tx.flw_ref || tx.tx_ref,
      channel: tx.payment_type || 'flutterwave',
      paidAt: tx.created_at ? new Date(tx.created_at) : new Date(),
      gatewayResponse: tx.processor_response || 'Successful',
      verifiedBy: 'flutterwave_api',
      raw: tx
    };
  }

  return { verified: false, status: 'failed', message: `Unsupported payment gateway: ${gateway}` };
}

export function verifyPaystackWebhookSignature(rawBody, signatureHeader) {
  const secretKey = getPaystackKey();
  if (!secretKey || !signatureHeader || !rawBody) return false;
  const hash = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');
  const a = Buffer.from(hash, 'utf8');
  const b = Buffer.from(String(signatureHeader), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyFlutterwaveWebhookHash(verifHashHeader) {
  const expected = (process.env.FLUTTERWAVE_WEBHOOK_HASH || '').trim();
  if (!expected || !verifHashHeader) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(verifHashHeader), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
