const reply = (status, message) => Response.json({ message }, {
  status, headers: { 'Cache-Control':'no-store' }
});

export async function onRequestPost({ request, env }) {
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return reply(401,'Sign in as Administrator.');
  const { SUPABASE_URL:url, SUPABASE_PUBLISHABLE_KEY:key, SUPABASE_SERVICE_ROLE_KEY:serviceKey } = env;
  if (!url || !key || !serviceKey) return reply(503,'Staff removal is not configured.');
  const data = await request.json().catch(() => null);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!data || !uuid.test(data.target) || !['keep','transfer','clear'].includes(data.handling) ||
      (data.handling === 'transfer' && !uuid.test(data.recipient)) ||
      typeof data.confirmed_name !== 'string' || !data.reviewed || typeof data.reviewed !== 'object') {
    return reply(400,'Review the account and enter its name to confirm.');
  }
  const base = url.replace(/\/$/, '');
  const headers = { apikey:key, Authorization:authorization, 'Content-Type':'application/json',
    'X-Client-Info':request.headers.get('X-Client-Info') || '' };
  const privileged = { apikey:serviceKey, Authorization:'Bearer ' + serviceKey, 'Content-Type':'application/json' };
  try {
    // The database checks the caller's real Administrator role and archived
    // target, locks the account, and applies exactly one transaction decision.
    const prepared = await fetch(base + '/rest/v1/rpc/prepare_permanent_staff_removal', {
      method:'POST', headers, body:JSON.stringify({
        target:data.target, handling:data.handling, recipient:data.recipient || null,
        confirmed_name:data.confirmed_name, reviewed:data.reviewed
      })
    });
    if (!prepared.ok) {
      const problem = await prepared.json().catch(() => ({}));
      return reply(prepared.status === 401 ? 401 : 409, problem.message || 'Permanent removal could not be prepared.');
    }
    const ready = await prepared.json();
    if (ready === false) return reply(200,'Staff account is already permanently deleted.');
    if (ready !== true) return reply(502,'The permanent deletion could not be confirmed. Refresh the archive.');
    // Supabase's irreversible Auth soft deletion preserves the ID referenced
    // by the business and audit history while invalidating the sign-in.
    const authUrl = base + '/auth/v1/admin/users/' + encodeURIComponent(data.target);
    const removed = await fetch(authUrl, {
      method:'DELETE', headers:privileged, body:JSON.stringify({ should_soft_delete:true })
    });
    if (!removed.ok && removed.status !== 404) {
      const check = await fetch(authUrl,{ headers:privileged });
      const user = check.ok ? await check.json().catch(() => null) : null;
      if (check.status !== 404 && !user?.deleted_at && !user?.user?.deleted_at) {
        return reply(502,'Transactions were processed and access is locked. Retry permanent deletion to finish removing the sign-in.');
      }
    }
    const finished = await fetch(base + '/rest/v1/rpc/finish_permanent_staff_removal', {
      method:'POST', headers:privileged, body:JSON.stringify({ target:data.target })
    });
    if (!finished.ok) return reply(502,'Sign-in was deleted. Retry permanent deletion to finish updating the archive.');
    return reply(200,'Staff account permanently deleted.');
  } catch {
    return reply(502,'Permanent deletion could not be confirmed. Refresh Archived Staff and retry if needed.');
  }
}
