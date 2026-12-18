const json = (status, body) => Response.json(body, { status, headers: { 'Cache-Control':'no-store' } });
const encoder = new TextEncoder();
const encode = value => btoa(String.fromCharCode(...new Uint8Array(value)))
  .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const decode = value => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), char => char.charCodeAt(0));

function publicKey(key) {
  const bytes = new Uint8Array(65);
  bytes[0] = 4;
  bytes.set(decode(key.x),1);
  bytes.set(decode(key.y),33);
  return encode(bytes);
}

export function onRequestGet({ env }) {
  try {
    return json(200,{ publicKey:publicKey(JSON.parse(env.STAFF_PUSH_VAPID_JWK)) });
  } catch {
    return json(503,{ message:'Device notifications are not configured.' });
  }
}

export async function onRequestPost({ request, env }) {
  const token = env.STAFF_EMAIL_DISPATCH_TOKEN;
  const expected = await crypto.subtle.digest('SHA-256',encoder.encode('Bearer ' + (token || '')));
  const received = await crypto.subtle.digest('SHA-256',encoder.encode(request.headers.get('Authorization') || ''));
  if (!token || !crypto.subtle.timingSafeEqual(expected,received)) return json(401,{ message:'Unauthorized.' });
  try {
    const jwk = JSON.parse(env.STAFF_PUSH_VAPID_JWK);
    const key = await crypto.subtle.importKey('jwk',jwk,{ name:'ECDSA',namedCurve:'P-256' },false,['sign']);
    const publicValue = publicKey(jwk);
    const base = env.SUPABASE_URL.replace(/\/$/,'');
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
    async function rpc(name,args) {
      const response = await fetch(base + '/rest/v1/rpc/' + name,{
        method:'POST',headers:{ apikey:serviceKey,Authorization:'Bearer ' + serviceKey,'Content-Type':'application/json' },
        body:JSON.stringify(args),signal:AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new Error('Push queue operation failed.');
      return response.json().catch(() => null);
    }
    const jobs = await rpc('claim_staff_order_push',{});
    await Promise.all(jobs.map(async job => {
      let outcome = 'retry';
      try {
        const endpoint = new URL(job.endpoint);
        if (endpoint.protocol !== 'https:' || !/^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/.test(endpoint.hostname) || endpoint.port || endpoint.username || endpoint.password) {
          outcome = 'expired';
        } else {
          const header = encode(encoder.encode(JSON.stringify({ typ:'JWT',alg:'ES256' })));
          const claims = encode(encoder.encode(JSON.stringify({ aud:endpoint.origin,exp:Math.floor(Date.now()/1000)+3600,sub:'mailto:bilorblounge@gmail.com' })));
          const input = header + '.' + claims;
          const signature = await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,encoder.encode(input));
          const jwt = input + '.' + encode(signature);
          const response = await fetch(endpoint,{
            method:'POST',headers:{ Authorization:'vapid t=' + jwt + ',k=' + publicValue,TTL:'120',Urgency:'high' },
            redirect:'error',signal:AbortSignal.timeout(9000)
          });
          if (response.ok) outcome='sent';
          else if ([404,410].includes(response.status)) outcome='expired';
        }
      } catch { /* The leased job is retried by the next dispatch. */ }
      await rpc('finish_staff_order_push',{ job_id:job.id,claim:job.lease,outcome });
    }));
    return json(200,{ processed:jobs.length });
  } catch {
    return json(503,{ message:'Device notification dispatch is unavailable.' });
  }
}
