import createQr from './receipt-qr.js';

async function readLogo(file, originalColour, placement) {
  const response = await fetch(file);
  if (!response.ok) throw new Error('The BiLORB logo could not load. Try again.');
  const svg = await response.text();
  return svg.replace('<svg ', '<svg ' + placement + ' ').replaceAll(originalColour,'#f5f1e5');
}

export async function createTableQrCard(label, destination) {
  const [mark,wordmark] = await Promise.all([
    readLogo('/bilorb-mark.svg','#11969a','x="170" y="64" width="60" height="60"'),
    readLogo('/bilorb-wordmark.svg','#087f8b','x="246" y="60" width="176" height="70"')
  ]);
  const qr = createQr(0,'H');
  qr.addData(destination);
  qr.make();
  const code = qr.createSvgTag({ cellSize:6,margin:24,scalable:true })
    .replace('<svg ', '<svg x="130" y="373" width="332" height="332" ');
  const canvas = document.createElement('canvas').getContext('2d');
  const fontSize = 43;
  canvas.font = 'bold ' + fontSize + 'px Georgia';
  const fitted = Math.min(fontSize,Math.floor(fontSize * 475 / Math.max(1,canvas.measureText(label).width)));
  const safeName = label.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="148mm" height="210mm" viewBox="0 0 592 840" role="img" aria-labelledby="card-title">
  <title id="card-title">BiLORB table menu QR for ${safeName}</title>
  <defs><clipPath id="table-card-edge"><rect x="36" y="36" width="520" height="768" rx="20"/></clipPath></defs>
  <rect width="592" height="840" fill="#fff"/>
  <rect x="36" y="36" width="520" height="768" rx="20" fill="#f5f1e5" stroke="#08687a" stroke-width="1.6"/>
  <g clip-path="url(#table-card-edge)">
    <rect x="36" y="36" width="520" height="164" fill="#075868"/>
    <rect x="36" y="200" width="520" height="4" fill="#0e93a3"/>
  </g>
  ${mark}${wordmark}
  <g text-anchor="middle" font-family="Segoe UI, Arial, sans-serif">
    <text x="296" y="164" fill="#f5f1e5" font-size="12" font-weight="700" letter-spacing="2.5">LOUNGE &amp; RESTAURANT</text>
    <text x="296" y="242" fill="#075868" font-size="12" font-weight="700" letter-spacing="3">FOOD &amp; DRINKS</text>
    <text x="296" y="298" fill="#10191d" font-size="${fitted}" font-family="Georgia, serif" font-weight="700">${safeName}</text>
    <text x="296" y="339" fill="#355059" font-size="18">Scan to view the menu and order from this table.</text>
    <rect x="129" y="372" width="334" height="334" rx="8" fill="#fff" stroke="#b9d1d3"/>
    ${code}
    <path d="M85 739H507" stroke="#b9d1d3"/>
    <text x="296" y="766" fill="#36545c" font-size="12" font-weight="700" letter-spacing="2.5">OLODO, IBADAN</text>
  </g>
</svg>`;
}
