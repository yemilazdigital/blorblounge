const response = (status, body) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' }
});

const portalUrl = 'https://bilorblounge.com/staff/';
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, character => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
}[character]));

function brandedEmail(email) {
  const date = new Intl.DateTimeFormat('en-NG', {
    timeZone:'Africa/Lagos', dateStyle:'long', timeStyle:'short'
  }).format(new Date(email.created_at));
  const resetUrl = email.subject === 'BiLORB Team Portal password reset'
    ? email.message.match(/https:\/\/bilorblounge\.com\/staff\/#password-reset=[A-Za-z0-9_-]{16,256}(?=\s|$)/)?.[0] : null;
  const paragraphs = email.message.trim().replace(/\n\nBiLORB Lounge & Restaurant$/,'').split(/\r?\n\r?\n/)
    .map(paragraph => '<p style="margin:0 0 16px">' + escapeHtml(paragraph).replace(/\r?\n/g,'<br>') + '</p>').join('');
  const html = '<!doctype html><html lang="en"><body style="margin:0;background:#edf4f3;color:#17363a;font-family:Arial,sans-serif">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border:1px solid #d6e3e1;border-radius:16px">' +
    '<tr><td style="padding:24px;background:#084752;color:#fff;border-radius:15px 15px 0 0">' +
    '<img src="https://bilorblounge.com/bilorb-email-mark.png" alt="" width="46" height="46" style="vertical-align:middle;margin-right:12px;background:#f8f5e9;border-radius:8px">' +
    '<strong style="font-size:18px">BiLORB Lounge &amp; Restaurant</strong></td></tr>' +
    '<tr><td style="padding:24px"><h1 style="margin:0 0 8px;color:#084752;font: bold 26px Georgia,serif">' + escapeHtml(email.subject) + '</h1>' +
    '<p style="margin:0 0 22px;color:#486166;font-size:14px">' + escapeHtml(date) + ' · West Africa Time</p>' +
    '<div style="font-size:16px;line-height:1.6;overflow-wrap:anywhere">' + paragraphs + '</div>' +
    '<a href="' + escapeHtml(resetUrl || portalUrl) + '" style="display:inline-block;padding:12px 18px;background:#086273;color:#fff;text-decoration:none;border-radius:6px;font-weight:bold">' +
    (resetUrl ? 'Choose a new password' : 'Open Team Portal') + '</a>' +
    '</td></tr><tr><td style="padding:16px 24px;border-top:1px solid #d6e3e1;color:#486166;font-size:13px">BiLORB Team Portal · Olodo, Ibadan</td></tr>' +
    '</table></td></tr></table></body></html>';
  return { html,text:email.message + '\n\n' + date + ' (West Africa Time)\nTeam Portal: ' + portalUrl };
}

async function matchesToken(received, expected) {
  const encoder = new TextEncoder();
  const digests = await Promise.all([received, expected].map(value =>
    crypto.subtle.digest('SHA-256', encoder.encode(value))));
  return crypto.subtle.timingSafeEqual(...digests);
}

export async function onRequestPost({ request, env }) {
  const { STAFF_EMAIL_DISPATCH_TOKEN: token, RESEND_API_KEY: apiKey,
    SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: serviceKey } = env;
  if (!token || !await matchesToken(request.headers.get('Authorization') || '', 'Bearer ' + token)) {
    return response(401, { message: 'Unauthorized.' });
  }
  if (!url || !serviceKey || !apiKey) return response(503, { message: 'Email dispatch is not configured.' });

  async function rpc(name, args) {
    const result = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(4000)
    });
    if (!result.ok) throw new Error(`Email outbox operation failed (${result.status}).`);
    return result;
  }

  try {
    const emails = await (await rpc('claim_staff_email_delivery', {})).json();
    for (const email of emails) {
      let outcome = 'retry';
      let error = 'Resend request did not complete.';
      let providerId = null;
      try {
        const sent = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
            'Idempotency-Key': `staff-email/${email.id}` },
          body: JSON.stringify({ from: 'BiLORB Team Portal <notifications@notify.bilorblounge.com>',
            to: email.recipient, subject: email.subject,
            ...(email.is_branded ? brandedEmail(email) : { text:email.message }) }),
          signal: AbortSignal.timeout(3000)
        });
        if (sent.ok) {
          const { id } = await sent.json();
          if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) {
            providerId = id;
            outcome = 'sent';
            error = null;
          } else error = 'Resend did not return a valid email reference.';
        } else {
          error = `Resend HTTP ${sent.status}`;
          if ([400, 404, 422].includes(sent.status)) outcome = 'failed';
        }
      } catch {
        // A timeout may occur after acceptance. The next attempt reuses the same key.
      }
      await rpc('finish_staff_email_delivery', {
        email_id:email.id, claim:email.lease, outcome, error_detail:error, provider_message:providerId
      });
      await new Promise(resolve => setTimeout(resolve, 550));
    }
    return response(200, { processed: emails.length });
  } catch {
    return response(502, { message: 'Email dispatch could not complete. Unfinished messages will be retried.' });
  }
}
