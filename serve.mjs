import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const pages = new Map([['/', 'index.html'], ['/menu', 'menu/index.html'], ['/staff', 'staff/index.html'], ['/games', 'games/index.html'], ['/visit', 'visit/index.html'], ['/receipt', 'receipt/index.html']]);
const assets = new Set(['/app.js', '/style.css', '/config.js', '/receipt-qr.js', '/bilorb-mark.svg', '/menu-qr.svg', '/guest.css', '/cocktail.webp', '/table-spread.webp', '/lounge-evening.webp', '/staff.css', '/bilorb-wordmark.svg', '/snooker-room.webp']);
createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '') || '/';
  const file = pages.get(path) || (assets.has(path) ? path.slice(1) : null);
  if (!file) { res.writeHead(404).end('Page not found'); return; }
  try {
    const body = await readFile(new URL(`./dist/${file}`, import.meta.url));
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.webp') ? 'image/webp' : 'text/html';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(body);
  } catch {
    res.writeHead(503).end('Run npm run build first.');
  }
}).listen(Number(process.env.PORT) || 4173, '127.0.0.1');
