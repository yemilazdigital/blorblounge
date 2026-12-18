// A4 drinks menu pages, shared by the preview, PDF download and print output.
const WIDTH = 1240;
const HEIGHT = 1754;
const MARGIN = 64;
const GUTTER = 42;
const COLUMN = (WIDTH - 2 * MARGIN - GUTTER) / 2;
const CONTENT_TOP = 290;
const CONTENT_END = 1620;
const INK = '#16353b';
const TEAL = '#075562';
const GOLD = '#b18a42';
const PAPER = '#fffdf7';
const priceFormat = new Intl.NumberFormat('en-NG',{style:'currency',currency:'NGN',minimumFractionDigits:0,maximumFractionDigits:2});

function loadLogo() {
  return new Promise(resolve => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = '/bilorb-wordmark.svg';
  });
}

function wrapName(ctx,name,width) {
  const lines = [];
  let line = '';
  for (const word of name.trim().split(/\s+/)) {
    const candidate = line ? line + ' ' + word : word;
    if (line && ctx.measureText(candidate).width > width) {
      lines.push(line);
      line = '';
    }
    if (ctx.measureText(word).width > width) {
      for (const character of word) {
        if (line && ctx.measureText(line + character).width > width) {
          lines.push(line);
          line = '';
        }
        line += character;
      }
    } else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

export async function renderDrinksMenu(groups,generatedAt = new Date()) {
  const logo = await loadLogo();
  const pages = [];
  let canvas,ctx,column,y;
  const x = () => MARGIN + column * (COLUMN + GUTTER);
  const date = new Intl.DateTimeFormat('en-NG',{dateStyle:'medium',timeZone:'Africa/Lagos'}).format(generatedAt);
  function newPage() {
    canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    ctx = canvas.getContext('2d');
    pages.push(canvas);
    ctx.fillStyle = PAPER;
    ctx.fillRect(0,0,WIDTH,HEIGHT);
    ctx.fillStyle = TEAL;
    ctx.fillRect(0,0,WIDTH,18);
    ctx.fillStyle = GOLD;
    ctx.fillRect(0,18,WIDTH,5);
    if (logo) ctx.drawImage(logo, MARGIN,53,245,98);
    else {
      ctx.fillStyle = TEAL;
      ctx.font = 'bold 50px Georgia, serif';
      ctx.fillText('BiLORB',MARGIN,115);
    }
    ctx.fillStyle = INK;
    ctx.font = '600 20px Arial, sans-serif';
    ctx.fillText('LOUNGE & RESTAURANT',MARGIN,173);
    ctx.font = 'bold 74px Georgia, serif';
    ctx.fillText('Drinks menu',MARGIN,248);
    ctx.textAlign = 'right';
    ctx.font = '600 24px Arial, sans-serif';
    ctx.fillStyle = TEAL;
    ctx.fillText('OLODO · IBADAN',WIDTH-MARGIN,104);
    ctx.font = '22px Arial, sans-serif';
    ctx.fillText('Prices in Nigerian naira',WIDTH-MARGIN,141);
    ctx.textAlign = 'left';
    ctx.strokeStyle = '#d9c6a4';
    ctx.lineWidth = 2;
    ctx.beginPath();ctx.moveTo(MARGIN,266);ctx.lineTo(WIDTH-MARGIN,266);ctx.stroke();
    ctx.strokeStyle = '#dedbd0';
    ctx.beginPath();ctx.moveTo(WIDTH/2,CONTENT_TOP);ctx.lineTo(WIDTH/2,CONTENT_END);ctx.stroke();
    column = 0;
    y = CONTENT_TOP;
  }
  function nextColumn() {
    if (column === 0) { column = 1; y = CONTENT_TOP; }
    else newPage();
  }
  function categoryHeader(name,continued) {
    const title = name + (continued ? ' (continued)' : '');
    ctx.font = 'bold 26px Arial, sans-serif';
    const lines = wrapName(ctx,title,COLUMN-34);
    const height = lines.length * 30 + 20;
    ctx.fillStyle = TEAL;
    ctx.fillRect(x(),y,COLUMN,height);
    ctx.fillStyle = GOLD;
    ctx.fillRect(x(),y,5,height);
    ctx.fillStyle = '#fff';
    lines.forEach((line,index) => ctx.fillText(line,x()+17,y+30+index*30));
    y += height + 10;
  }
  function rowLayout(item) {
    const price = priceFormat.format(Number(item.price));
    ctx.font = 'bold 25px Arial, sans-serif';
    const priceWidth = ctx.measureText(price).width;
    ctx.font = '25px Arial, sans-serif';
    const lines = wrapName(ctx,item.name,COLUMN-priceWidth-28);
    return {price,lines,height:Math.max(42,lines.length*30+12)};
  }
  function row(item) {
    const {price,lines,height} = rowLayout(item);
    ctx.font = '25px Arial, sans-serif';
    ctx.fillStyle = INK;
    lines.forEach((line,index) => ctx.fillText(line,x()+5,y+28+index*30));
    ctx.font = 'bold 25px Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillStyle = TEAL;
    ctx.fillText(price,x()+COLUMN-5,y+28);
    ctx.textAlign = 'left';
    ctx.strokeStyle = '#e0ddd4';
    ctx.lineWidth = 1;
    ctx.beginPath();ctx.moveTo(x()+5,y+height);ctx.lineTo(x()+COLUMN-5,y+height);ctx.stroke();
    y += height;
  }
  newPage();
  for (const group of groups) {
    if (!group.items.length) continue;
    ctx.font = 'bold 26px Arial, sans-serif';
    const headerHeight = wrapName(ctx,group.name,COLUMN-34).length*30+30;
    if (y + headerHeight + rowLayout(group.items[0]).height > CONTENT_END) nextColumn();
    categoryHeader(group.name,false);
    for (const item of group.items) {
      if (y + rowLayout(item).height > CONTENT_END) {
        nextColumn();
        categoryHeader(group.name,true);
      }
      row(item);
    }
    y += 18;
  }
  pages.forEach((page,index) => {
    const context = page.getContext('2d');
    context.strokeStyle = GOLD;
    context.lineWidth = 2;
    context.beginPath();context.moveTo(MARGIN,1657);context.lineTo(WIDTH-MARGIN,1657);context.stroke();
    context.fillStyle = INK;
    context.font = '22px Arial, sans-serif';
    context.fillText('bilorblounge.com  ·  Updated ' + date,MARGIN,1702);
    context.textAlign = 'right';
    context.fillText(`${index+1} / ${pages.length}`,WIDTH-MARGIN,1702);
    context.textAlign = 'left';
  });
  return pages;
}

// PDF with an A4 page for each high-resolution menu canvas.
export function drinksMenuPdf(pages) {
  const encoder = new TextEncoder();
  const parts = [];
  const offsets = [0];
  let length = 0;
  function write(value) {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    parts.push(bytes);length += bytes.length;
  }
  function object(id,body) {
    offsets[id] = length;
    write(`${id} 0 obj\n${body}\nendobj\n`);
  }
  write('%PDF-1.4\n');
  object(1,'<< /Type /Catalog /Pages 2 0 R >>');
  object(2,`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_,index) => `${3+index*3} 0 R`).join(' ')}] >>`);
  pages.forEach((page,index) => {
    const pageId = 3+index*3;
    const imageId = pageId+1;
    const contentId = pageId+2;
    const jpeg = Uint8Array.from(atob(page.toDataURL('image/jpeg',.96).split(',')[1]),character => character.charCodeAt(0));
    object(pageId,`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Menu ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    offsets[imageId] = length;
    write(`${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
    write(jpeg);
    write('\nendstream\nendobj\n');
    const content = 'q\n595.28 0 0 841.89 0 0 cm\n/Menu Do\nQ\n';
    object(contentId,`<< /Length ${encoder.encode(content).length} >>\nstream\n${content}endstream`);
  });
  const xref = length;
  write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let index=1;index<offsets.length;index++) write(`${String(offsets[index]).padStart(10,'0')} 00000 n \n`);
  write(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts,{type:'application/pdf'});
}
