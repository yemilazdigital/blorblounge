// A4 drinks menu pages, shared by the preview, PDF download and print output.
const WIDTH = 1240;
const HEIGHT = 1754;
const MARGIN = 82;
const GUTTER = 54;
const COLUMN = (WIDTH - 2 * MARGIN - GUTTER) / 2;
const CONTENT_TOP = 408;
const CONTENT_END = 1584;
const INK = '#FFFAEC';
const TEAL = '#084B5B';
const GOLD = '#F3D18A';
const SOFT = '#D4F2F4';
const priceFormat = new Intl.NumberFormat('en-NG',{style:'currency',currency:'NGN',minimumFractionDigits:0,maximumFractionDigits:2});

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
    const gradient = ctx.createLinearGradient(0,0,0,HEIGHT);
    gradient.addColorStop(0,'#087D91');
    gradient.addColorStop(1,'#075467');
    ctx.fillStyle = gradient;
    ctx.fillRect(0,0,WIDTH,HEIGHT);
    ctx.save();
    ctx.translate(WIDTH/2,HEIGHT/2);
    ctx.rotate(-28 * Math.PI/180);
    ctx.fillStyle = 'rgba(235,255,255,0.08)';
    ctx.font = 'bold 76px Georgia, serif';
    for (let watermarkY=-1500;watermarkY<1500;watermarkY+=200) {
      for (let watermarkX=-1500;watermarkX<1500;watermarkX+=560) {
        ctx.fillText('BiLORB Lounge',watermarkX,watermarkY);
      }
    }
    ctx.restore();
    ctx.strokeStyle = GOLD;
    ctx.lineWidth = 2;
    ctx.strokeRect(36,36,WIDTH-72,HEIGHT-72);
    ctx.fillStyle = INK;
    ctx.font = 'bold 54px Georgia, serif';
    ctx.fillText('BiLORB Lounge',MARGIN,117);
    ctx.fillStyle = GOLD;
    ctx.font = 'bold 23px Arial, sans-serif';
    ctx.fillText('LOUNGE & RESTAURANT',MARGIN,158);
    ctx.fillStyle = INK;
    ctx.font = 'bold 82px Georgia, serif';
    ctx.fillText('DRINKS MENU',MARGIN,280);
    ctx.fillStyle = SOFT;
    ctx.font = '26px Arial, sans-serif';
    ctx.fillText('OLODO, IBADAN  ·  PRICES IN NAIRA',MARGIN,344);
    ctx.strokeStyle = GOLD;
    ctx.lineWidth = 2;
    ctx.beginPath();ctx.moveTo(MARGIN,368);ctx.lineTo(WIDTH-MARGIN,368);ctx.stroke();
    column = 0;
    y = CONTENT_TOP;
  }
  function nextColumn() {
    if (column === 0) { column = 1; y = CONTENT_TOP; }
    else newPage();
  }
  function categoryHeader(name,continued) {
    const title = name.toUpperCase() + (continued ? ' (CONTINUED)' : '');
    ctx.font = 'bold 26px Arial, sans-serif';
    const lines = wrapName(ctx,title,COLUMN-34);
    const height = lines.length * 30 + 20;
    ctx.fillStyle = TEAL;
    ctx.fillRect(x(),y,COLUMN,height);
    ctx.fillStyle = GOLD;
    ctx.fillRect(x(),y,5,height);
    ctx.fillStyle = GOLD;
    lines.forEach((line,index) => ctx.fillText(line,x()+17,y+30+index*30));
    y += height + 10;
  }
  function rowLayout(item) {
    const price = priceFormat.format(Number(item.price));
    ctx.font = 'bold 27px Arial, sans-serif';
    const priceWidth = ctx.measureText(price).width;
    ctx.font = '26px Arial, sans-serif';
    const lines = wrapName(ctx,item.name,COLUMN-priceWidth-28);
    return {price,lines,height:Math.max(50,lines.length*31+19)};
  }
  function row(item) {
    const {price,lines,height} = rowLayout(item);
    ctx.font = '26px Arial, sans-serif';
    ctx.fillStyle = INK;
    lines.forEach((line,index) => ctx.fillText(line,x()+5,y+28+index*30));
    ctx.font = 'bold 27px Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillStyle = INK;
    ctx.fillText(price,x()+COLUMN-5,y+28);
    ctx.textAlign = 'left';
    ctx.strokeStyle = 'rgba(212,242,244,0.48)';
    ctx.lineWidth = 1;
    ctx.beginPath();ctx.moveTo(x()+5,y+height);ctx.lineTo(x()+COLUMN-5,y+height);ctx.stroke();
    y += height;
  }
  newPage();
  for (const group of groups) {
    if (!group.items.length) continue;
    ctx.font = 'bold 26px Arial, sans-serif';
    const headerHeight = wrapName(ctx,group.name.toUpperCase(),COLUMN-34).length*30+30;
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
    context.beginPath();context.moveTo(MARGIN,1627);context.lineTo(WIDTH-MARGIN,1627);context.stroke();
    context.fillStyle = INK;
    context.font = 'bold 28px Georgia, serif';
    context.fillText('bilorblounge.com',MARGIN,1673);
    context.fillStyle = SOFT;
    context.font = '22px Arial, sans-serif';
    context.fillText('Updated ' + date,MARGIN,1705);
    context.textAlign = 'right';
    context.fillText(`${index+1} / ${pages.length}`,WIDTH-MARGIN,1705);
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
