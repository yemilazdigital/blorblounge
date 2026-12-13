const response = (status, body) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' }
});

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
    const emails = await (await rpc('claim_staff_emails', {})).json();
    for (const email of emails) {
      let outcome = 'retry';
      let error = 'Resend request did not complete.';
      try {
        const sent = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
            'Idempotency-Key': `staff-email/${email.id}` },
          body: JSON.stringify({ from: 'BiLORB Team Portal <notifications@notify.bilorblounge.com>',
            to: email.recipient, subject: email.subject, text: email.message }),
          signal: AbortSignal.timeout(3000)
        });
        if (sent.ok) {
          outcome = 'sent';
          error = null;
        } else {
          error = `Resend HTTP ${sent.status}`;
          if ([400, 404, 422].includes(sent.status)) outcome = 'failed';
        }
      } catch {
        // A timeout may occur after acceptance. The next attempt reuses the same key.
      }
      await rpc('finish_staff_email', { email_id: email.id, claim: email.lease, outcome, error_detail: error });
      await new Promise(resolve => setTimeout(resolve, 550));
    }
    return response(200, { processed: emails.length });
  } catch {
    return response(502, { message: 'Email dispatch could not complete. Unfinished messages will be retried.' });
  }
}
