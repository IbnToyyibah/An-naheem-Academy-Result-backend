const DELIVERY_TIMEOUT_MS = 10000;

export function maskEmail(email = '') {
  const clean = String(email || '').trim();
  const at = clean.indexOf('@');
  if (at <= 1) return clean ? '***' : '';
  const local = clean.slice(0, at);
  const domain = clean.slice(at);
  return `${local[0]}${'*'.repeat(Math.min(local.length - 1, 5))}${domain}`;
}
export function maskPhone(phone = '') {
  const clean = String(phone || '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '****';
  return `${'*'.repeat(Math.max(clean.length - 4, 3))}${clean.slice(-4)}`;
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function isValidEmail(email = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

async function sendEmailViaProvider({ to, subject, text, html }) {
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = (process.env.EMAIL_FROM || 'An-Naheem Academy <noreply@annaheemacademy.edu.ng>').trim();

  if (resendKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      body: JSON.stringify({
        from: fromEmail,
        to: [to],
        subject,
        text,
        html
      })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body?.message || 'Resend email delivery failed');
    }
    return { sent: true, channel: 'resend', id: body?.id || null };
  }

  const webhookUrl = (process.env.EMAIL_WEBHOOK_URL || '').trim();
  if (webhookUrl) {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      body: JSON.stringify({ to, from: fromEmail, subject, text, html })
    });
    if (!res.ok) {
      throw new Error(`Email webhook returned ${res.status}`);
    }
    return { sent: true, channel: 'email_webhook', id: null };
  }

  return { sent: false, reason: 'not_configured' };
}

async function sendSmsViaProvider({ to, message }) {
  const termiiKey = (process.env.TERMII_API_KEY || '').trim();
  const senderId = (process.env.TERMII_SENDER_ID || 'AnNaheem').trim();

  if (termiiKey) {
    const normalizedPhone = String(to).trim().replace(/^0/, '234').replace(/^\+/, '');
    const res = await fetch('https://api.ng.termii.com/api/sms/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      body: JSON.stringify({
        to: normalizedPhone,
        from: senderId,
        sms: message,
        type: 'plain',
        channel: 'generic',
        api_key: termiiKey
      })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body?.message || 'Termii SMS delivery failed');
    }
    return { sent: true, channel: 'termii', id: body?.message_id || null };
  }

  const smsWebhook = (process.env.SMS_WEBHOOK_URL || '').trim();
  if (smsWebhook) {
    const res = await fetch(smsWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      body: JSON.stringify({ to, message })
    });
    if (!res.ok) {
      throw new Error(`SMS webhook returned ${res.status}`);
    }
    return { sent: true, channel: 'sms_webhook', id: null };
  }

  return { sent: false, reason: 'not_configured' };
}

export async function sendAccessCodeNotification({
  student,
  parent,
  accessCode,
  payment,
  session,
  term,
  overrideEmail = '',
  overridePhone = ''
}) {
  const registeredEmail = String(parent?.email || '').trim();
  const targetEmail = String(
    overrideEmail || (isValidEmail(registeredEmail) ? registeredEmail : payment?.payer_email) || ''
  ).trim();
  const targetPhone = String(overridePhone || parent?.phone || payment?.payer_phone || '').trim();

  if (!targetEmail && !targetPhone) {
    return {
      deliveryStatus: 'no_contact',
      email: '',
      phone: '',
      detail: 'No registered email or phone number was available for delivery; code displayed on confirmation page.'
    };
  }

  const studentName = `${student?.first_name || ''} ${student?.last_name || ''}`.trim() || student?.admission_number || 'Student';
  const sessionName = session?.session_name || '';
  const termName = term?.term_name || '';
  const htmlStudentName = escapeHtml(studentName);
  const htmlAdmissionNumber = escapeHtml(student?.admission_number || '');
  const htmlSessionName = escapeHtml(sessionName);
  const htmlTermName = escapeHtml(termName);
  const htmlReference = escapeHtml(payment?.reference || 'N/A');
  const htmlAccessCode = escapeHtml(accessCode.code);
  const subject = `An-Naheem Academy Result Access Code (${sessionName} - ${termName})`;
  const text = [
    `Assalamu Alaikum,`,
    ``,
    `Your result-checking payment has been verified for ${studentName} (${student?.admission_number || ''}).`,
    `Session / Term: ${sessionName} - ${termName}`,
    `Transaction Reference: ${payment?.reference || 'N/A'}`,
    `Result Access Code: ${accessCode.code}`,
    ``,
    `Enter this code on the Result Access page to view your academic result.`
  ].join('\n');

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:12px;">
      <h2 style="color:#1e3a8a;margin:0 0 8px;">An-Naheem Academy Result Access</h2>
      <p style="color:#334155;font-size:14px;">Your result-checking payment has been verified.</p>
      <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:14px;margin:16px 0;">
        <p style="margin:4px 0;font-size:13px;"><strong>Student:</strong> ${htmlStudentName} (${htmlAdmissionNumber})</p>
        <p style="margin:4px 0;font-size:13px;"><strong>Session / Term:</strong> ${htmlSessionName} — ${htmlTermName}</p>
        <p style="margin:4px 0;font-size:13px;"><strong>Reference:</strong> ${htmlReference}</p>
        <p style="margin:12px 0 4px;font-size:12px;color:#64748b;text-transform:uppercase;">Result Access Code</p>
        <p style="margin:0;font-size:22px;font-weight:bold;letter-spacing:2px;color:#1e3a8a;">${htmlAccessCode}</p>
      </div>
      <p style="color:#475569;font-size:13px;">Enter this code on the Result Access page to view and print your result sheet.</p>
    </div>
  `;

  const smsMessage = `An-Naheem Academy: Payment verified for ${student?.admission_number || studentName} (${sessionName} ${termName}). Result Access Code: ${accessCode.code}. Ref: ${payment?.reference || ''}`;

  const details = [];
  let anySent = false;
  let anyFailed = false;
  let anyConfigured = false;

  if (targetEmail) {
    try {
      const emailRes = await sendEmailViaProvider({ to: targetEmail, subject, text, html });
      if (emailRes.sent) {
        anySent = true;
        anyConfigured = true;
        details.push(`Email sent to ${maskEmail(targetEmail)} via ${emailRes.channel}`);
      } else {
        details.push(`Email provider not configured for ${maskEmail(targetEmail)}`);
      }
    } catch (err) {
      anyFailed = true;
      anyConfigured = true;
      details.push(`Email delivery error: ${err.message}`);
    }
  }

  if (targetPhone) {
    try {
      const smsRes = await sendSmsViaProvider({ to: targetPhone, message: smsMessage });
      if (smsRes.sent) {
        anySent = true;
        anyConfigured = true;
        details.push(`SMS sent to ${maskPhone(targetPhone)} via ${smsRes.channel}`);
      } else {
        details.push(`SMS provider not configured for ${maskPhone(targetPhone)}`);
      }
    } catch (err) {
      anyFailed = true;
      anyConfigured = true;
      details.push(`SMS delivery error: ${err.message}`);
    }
  }

  const deliveryStatus = anySent
    ? (anyFailed ? 'partial' : 'sent')
    : (anyFailed ? 'failed' : (anyConfigured ? 'failed' : 'not_configured'));

  return {
    deliveryStatus,
    email: targetEmail,
    phone: targetPhone,
    detail: details.join('; ')
  };
}
