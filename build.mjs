import { cp, writeFile } from 'node:fs/promises';

const url = process.env.SUPABASE_URL?.trim() || '';
const key = process.env.SUPABASE_PUBLISHABLE_KEY?.trim() || '';
if (Boolean(url) !== Boolean(key)) throw new Error('Set both Supabase environment variables.');
if (url && !/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url)) {
  throw new Error('Use the HTTPS Supabase project URL.');
}
if (key && !key.startsWith('sb_publishable_')) {
  throw new Error('Use a Supabase publishable key.');
}
await cp('public', 'dist', { recursive: true });
await cp('node_modules/qrcode-generator/dist/qrcode.mjs', 'dist/receipt-qr.js');
await writeFile('dist/config.js', `export default ${JSON.stringify({ url: url.replace(/\/$/, ''), key })};\n`);
