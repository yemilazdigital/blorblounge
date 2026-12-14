const staffRoles = new Set([
  'admin','manager','staff','snooker_attendant','cashier','server','cook',
  'driver','security','bartender','chef'
]);

const reply = (status, message) => Response.json({ message }, {
  status, headers:{ 'Cache-Control':'no-store' }
});

export async function onRequestPost({ request, env }) {
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return reply(401,'Sign in as an admin to create staff accounts.');
  const { SUPABASE_URL:url, SUPABASE_PUBLISHABLE_KEY:key, SUPABASE_SERVICE_ROLE_KEY:serviceKey } = env;
  if (!url || !key || !serviceKey) return reply(503,'Staff account creation still needs server configuration.');
  const base = url.replace(/\/$/,'');
  const workspaceHeader = request.headers.get('X-Client-Info') || '';
  const workspaceRole = /^bilorb-role:([a-z_]+)$/.exec(workspaceHeader)?.[1];
  const authHeaders = { apikey:key, Authorization:authorization };
  if (workspaceRole) authHeaders['X-Client-Info'] = workspaceHeader;

  try {
    const userResponse = await fetch(base + '/auth/v1/user', { headers:authHeaders });
    if (!userResponse.ok) return reply(401,'Sign in again to create staff accounts.');
    const user = await userResponse.json();
    const permission = await fetch(base + '/rest/v1/rpc/can_provision_staff', {
      method:'POST', headers:{ ...authHeaders, 'Content-Type':'application/json' }, body:'{}'
    });
    if (!permission.ok) return reply(503,'Staff account creation is unavailable. Check the Supabase migration.');
    if (await permission.json() !== true) return reply(403,'Only an admin can create staff accounts.');

    const data = await request.json().catch(() => null);
    const email = typeof data?.work_email === 'string' ? data.work_email.trim().toLowerCase() : '';
    const name = typeof data?.display_name === 'string' ? data.display_name.trim() : '';
    const role = data?.access_role;
    const password = data?.password;
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !name || name.length > 100 || !staffRoles.has(role)) {
      return reply(400,'Enter a valid email, staff name and job role.');
    }
    if (typeof password !== 'string' || password.length < 6 || new TextEncoder().encode(password).length > 72) {
      return reply(400,'Use a password with at least 6 characters and at most 72 bytes.');
    }
    if (role === 'admin') {
      const administrator = await fetch(base + '/rest/v1/staff_profiles?select=id&id=eq.' +
        encodeURIComponent(user.id) + '&role=eq.admin&status=eq.active', { headers:authHeaders });
      if (!administrator.ok) return reply(503,'Could not verify Administrator access.');
      if (!(await administrator.json()).length) return reply(403,'Only an Administrator can create an Administrator account.');
    }

    const created = await fetch(base + '/auth/v1/admin/users', {
      method:'POST',
      headers:{ apikey:serviceKey, Authorization:'Bearer ' + serviceKey, 'Content-Type':'application/json' },
      body:JSON.stringify({
        email, password, email_confirm:true,
        app_metadata:{ bilorb_staff_setup:{ name, role, created_by:user.id, workspace_role:workspaceRole } }
      })
    });
    if (created.ok) return reply(201,'Staff account created. They can sign in with their work email and initial password.');
    const problem = await created.json().catch(() => ({}));
    const code = problem.error_code || problem.code;
    if (code === 'email_exists' || code === 'user_already_exists') {
      return reply(409,'This email already has a sign-in account. Use Link existing account if it needs a staff role.');
    }
    if (code === 'weak_password') return reply(400,'Choose a stronger initial password that meets the Supabase password policy.');
    return reply(502,'Supabase could not create the staff account.');
  } catch {
    return reply(502,'Could not confirm account creation. Refresh the roster before retrying.');
  }
}
