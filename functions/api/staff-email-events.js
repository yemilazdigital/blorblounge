const eventTypes = new Set(['email.delivered','email.delivery_delayed','email.bounced',
  'email.failed','email.complained','email.suppressed']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const decodeBase64 = value => Uint8Array.from(atob(value), character => character.charCodeAt(0));
const reply = status => new Response(null,{ status,headers:{ 'Cache-Control':'no-store' } });

async function verified(headers, body, secret) {
  const id = headers.get('svix-id');
  const timestamp = headers.get('svix-timestamp');
  const signatures = headers.get('svix-signature');
  if (!id || !signatures || !/^\d{1,12}$/.test(timestamp ?? '') ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  const key = await crypto.subtle.importKey('raw',decodeBase64(secret.slice(6)),
    { name:'HMAC',hash:'SHA-256' },false,['verify']);
  const prefix = new TextEncoder().encode(id + '.' + timestamp + '.');
  const signed = new Uint8Array(prefix.length + body.byteLength);
  signed.set(prefix);
  signed.set(new Uint8Array(body),prefix.length);
  for (const signature of signatures.split(/\s+/)) {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(signature)) continue;
    if (await crypto.subtle.verify('HMAC',key,decodeBase64(signature.slice(3)),signed)) return true;
  }
  return false;
}

export async function onRequestPost({ request,env }) {
  const { RESEND_WEBHOOK_SECRET:secret,SUPABASE_URL:url,SUPABASE_SERVICE_ROLE_KEY:key } = env;
  if (!secret?.startsWith('whsec_') || !url || !key) return reply(503);
  if (Number(request.headers.get('Content-Length')) > 65536) return reply(413);
  const body = await request.arrayBuffer();
  if (body.byteLength > 65536) return reply(413);
  let event;
  try {
    if (!await verified(request.headers,body,secret)) return reply(401);
    event = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return reply(400);
  }
  if (!eventTypes.has(event?.type)) return reply(204);
  if (!uuid.test(event.data?.email_id ?? '') || !Number.isFinite(Date.parse(event.created_at))) return reply(400);
  try {
    const result = await fetch(url.replace(/\/$/,'') + '/rest/v1/rpc/record_staff_email_delivery',{
      method:'POST',
      headers:{ apikey:key,Authorization:'Bearer ' + key,'Content-Type':'application/json' },
      body:JSON.stringify({ provider_message:event.data.email_id,delivery_state:event.type.slice(6),
        event_at:event.created_at }),
      signal:AbortSignal.timeout(4000)
    });
    return reply(result.ok ? 204 : 502);
  } catch {
    return reply(502);
  }
}
