const reply = (status,message) => Response.json({ message }, {
  status, headers:{ 'Cache-Control':'no-store' }
});

export async function onRequestPost({ request,env }) {
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return reply(401,'Sign in before requesting a staff password reset.');
  const { SUPABASE_URL:url,SUPABASE_PUBLISHABLE_KEY:key,SUPABASE_SERVICE_ROLE_KEY:serviceKey } = env;
  if (!url || !key || !serviceKey) return reply(503,'Password recovery is not configured.');
  const data = await request.json().catch(() => null);
  if (typeof data?.target !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(data.target)) {
    return reply(400,'Choose a staff account.');
  }
  const base = url.replace(/\/$/,'');
  const authHeaders = { apikey:key,Authorization:authorization,'Content-Type':'application/json',
    'X-Client-Info':request.headers.get('X-Client-Info') || '' };
  const serviceHeaders = { apikey:serviceKey,Authorization:'Bearer ' + serviceKey,'Content-Type':'application/json' };
  try {
    const requested = await fetch(base + '/rest/v1/rpc/request_staff_password_reset',{
      method:'POST',headers:authHeaders,body:JSON.stringify({target:data.target})
    });
    if (!requested.ok) {
      const problem = await requested.json().catch(() => ({}));
      return reply(requested.status === 401 ? 401 : 403,problem.message || 'Password reset access denied.');
    }
    const { request_id:requestKey,email } = await requested.json();
    if (!requestKey || !email) return reply(502,'Could not confirm the staff reset request.');
    const generated = await fetch(base + '/auth/v1/admin/generate_link',{
      method:'POST',headers:serviceHeaders,body:JSON.stringify({type:'recovery',email})
    });
    if (!generated.ok) return reply(502,'Could not generate the reset link. Try again in one minute.');
    const link = await generated.json();
    const tokenHash = link.hashed_token || link.properties?.hashed_token;
    const userId = link.id || link.user?.id;
    if (userId !== data.target || typeof tokenHash !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(tokenHash)) {
      return reply(502,'Could not verify the reset link for this staff account.');
    }
    const queued = await fetch(base + '/rest/v1/rpc/queue_staff_password_reset_email',{
      method:'POST',headers:serviceHeaders,body:JSON.stringify({request_key:requestKey,recovery_hash:tokenHash,expected_email:email})
    });
    if (!queued.ok) return reply(502,'Could not queue the reset email. Try again in one minute.');
    return reply(200,'Password reset email queued. The staff member will choose their new password privately.');
  } catch {
    return reply(502,'Could not confirm the password reset request. Try again in one minute.');
  }
}
