const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const photoName = /^[0-9a-f-]{36}\.webp$/;

export async function onRequestGet({ request, env }) {
  const params = new URL(request.url).searchParams;
  const menuId = params.get('item');
  const version = params.get('photo');
  if (!/^\d{1,18}$/.test(menuId ?? '') || !photoName.test(version ?? '')) {
    return new Response(null,{ status:404,headers });
  }
  const { SUPABASE_URL:url, SUPABASE_PUBLISHABLE_KEY:key, SUPABASE_SERVICE_ROLE_KEY:serviceKey } = env;
  if (!url || !key || !serviceKey) return new Response(null,{ status:503,headers });
  const base = url.replace(/\/$/,'');
  try {
    const lookup = await fetch(base + '/rest/v1/rpc/public_menu_stock_photos',{
      method:'POST',
      headers:{ apikey:key,'Content-Type':'application/json' },
      body:JSON.stringify({ menu_id:menuId }),
      signal:AbortSignal.timeout(4000)
    });
    if (!lookup.ok) return new Response(null,{ status:502,headers });
    const [photo] = await lookup.json();
    if (photo?.photo_path !== version) return new Response(null,{ status:404,headers });
    const result = await fetch(base + '/storage/v1/object/authenticated/inventory-media/' + version,{
      headers:{ apikey:serviceKey, Authorization:'Bearer ' + serviceKey, 'Cache-Control':'no-cache' },
      redirect:'error',
      signal:AbortSignal.timeout(4000)
    });
    if (!result.ok) {
      console.warn('Menu stock photo storage returned HTTP ' + result.status);
      return new Response(null,{ status:result.status === 404 ? 404 : 502,headers });
    }
    const bytes = await result.arrayBuffer();
    const signature = new DataView(bytes);
    if (bytes.byteLength < 12 || bytes.byteLength > 400000 ||
        signature.getUint32(0) !== 0x52494646 || signature.getUint32(8) !== 0x57454250) {
      console.warn('Menu stock photo storage did not return a valid WebP header.');
      return new Response(null,{ status:502,headers });
    }
    return new Response(bytes,{ headers:{ ...headers,'Content-Type':'image/webp' } });
  } catch {
    console.warn('Menu stock photo request did not complete.');
    return new Response(null,{ status:502,headers });
  }
}
