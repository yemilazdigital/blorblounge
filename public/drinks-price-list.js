// A4 price lists, shared by the preview, PDF download and print output.
import createQr from './receipt-qr.js';

const WIDTH = 1240;
const HEIGHT = 1754;
const MARGIN = 76;
const GUTTER = 56;
const COLUMN = (WIDTH - 2 * MARGIN - GUTTER) / 2;
const CONTENT_TOP = 314;
const CONTENT_END = 1550;
const INK = '#FFF8EC';
const GOLD = '#E9CC96';
const SOFT = '#C5DDE0';
const SERIF = '"BiLORB Menu Serif", Georgia, serif';
const SANS = '"BiLORB Menu Sans", Arial, sans-serif';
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

async function loadFont(family,path,weight) {
  try {
    const font = new FontFace(family,'url(' + path + ')',{weight});
    await font.load();
    document.fonts.add(font);
  } catch {
    // System fonts keep the menu printable if a font request fails.
  }
}

async function loadBrandImage(path) {
  const image = new Image();
  image.src = path;
  await image.decode();
  return image;
}

function creamLogo(image) {
  const logo = document.createElement('canvas');
  logo.width = 480;
  logo.height = Math.round(480 * image.naturalHeight / image.naturalWidth);
  const ctx = logo.getContext('2d');
  ctx.drawImage(image,0,0,logo.width,logo.height);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = INK;
  ctx.fillRect(0,0,logo.width,logo.height);
  return logo;
}

function menuQr(context,right,y,destination) {
  const qr = createQr(0,'M');
  qr.addData(destination);
  qr.make();
  const count = qr.getModuleCount();
  const moduleSize = 3;
  const quiet = 4;
  const size = (count + quiet * 2) * moduleSize;
  const x = right - size;
  context.fillStyle = '#FFFFFF';
  context.fillRect(x,y,size,size);
  context.fillStyle = '#10282D';
  for (let row=0;row<count;row++) {
    for (let col=0;col<count;col++) {
      if (qr.isDark(row,col)) context.fillRect(x+(col+quiet)*moduleSize,y+(row+quiet)*moduleSize,moduleSize,moduleSize);
    }
  }
  return size;
}

export async function renderPriceList(groups,{ title,group,generatedAt = new Date() }) {
  const [mark,wordmark] = await Promise.all([
    loadBrandImage('/bilorb-mark.svg'),
    loadBrandImage('/bilorb-wordmark.svg'),
    loadFont('BiLORB Menu Serif','/fonts/playfair-display-600-normal.woff2','600'),
    loadFont('BiLORB Menu Sans','/fonts/instrument-sans-latin.woff2','400 700')
  ]);
  const logo = creamLogo(wordmark);
  const pages = [];
  const activeGroups = groups.filter(group => group.items.length);
  const singleColumn = activeGroups.reduce((count,group) => count + group.items.length,0) <= 10;
  const columnWidth = singleColumn ? WIDTH - 2 * MARGIN : COLUMN;
  const itemFontSize = singleColumn ? 34 : 27;
  let canvas,ctx,column,y;
  const x = () => MARGIN + column * (columnWidth + GUTTER);
  const date = new Intl.DateTimeFormat('en-NG',{dateStyle:'medium',timeZone:'Africa/Lagos'}).format(generatedAt);
  function rule(x1,y1,x2,y2,color=GOLD,width=1) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x1,y1);
    ctx.lineTo(x2,y2);
    ctx.stroke();
  }
  function newPage() {
    canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    ctx = canvas.getContext('2d');
    pages.push(canvas);
    const gradient = ctx.createLinearGradient(0,0,WIDTH,HEIGHT);
    gradient.addColorStop(0,'#075E70');
    gradient.addColorStop(.48,'#083E4B');
    gradient.addColorStop(1,'#102B35');
    ctx.fillStyle = gradient;
    ctx.fillRect(0,0,WIDTH,HEIGHT);
    // A single restrained brand watermark keeps names and prices easy to read.
    ctx.save();
    ctx.globalAlpha = .032;
    ctx.translate(WIDTH/2,HEIGHT*.54);
    ctx.rotate(-28*Math.PI/180);
    ctx.fillStyle = INK;
    ctx.textAlign = 'center';
    ctx.font = '600 98px ' + SERIF;
    ctx.fillText('BiLORB Lounge',0,0);
    ctx.restore();
    ctx.strokeStyle = '#D8B77B';
    ctx.lineWidth = 2;
    ctx.strokeRect(32,32,WIDTH-64,HEIGHT-64);
    ctx.strokeStyle = '#D8B77B55';
    ctx.lineWidth = 1;
    ctx.strokeRect(42,42,WIDTH-84,HEIGHT-84);
    ctx.fillStyle = INK;
    ctx.beginPath();ctx.roundRect(MARGIN,67,92,92,19);ctx.fill();
    ctx.drawImage(mark,MARGIN+13,80,66,66);
    ctx.drawImage(logo,MARGIN+112,66,227,91);
    ctx.fillStyle = GOLD;
    ctx.font = '600 20px ' + SANS;
    ctx.fillText('LOUNGE & RESTAURANT',MARGIN+112,173);
    ctx.textAlign = 'right';
    ctx.font = '500 21px ' + SANS;
    ctx.fillText('OLODO, IBADAN',WIDTH-MARGIN,106);
    ctx.fillStyle = SOFT;
    ctx.font = '400 20px ' + SANS;
    ctx.fillText('PRICES IN NAIRA',WIDTH-MARGIN,137);
    ctx.textAlign = 'left';
    ctx.fillStyle = INK;
    ctx.font = '600 74px ' + SERIF;
    ctx.fillText(title,MARGIN,261);
    rule(MARGIN,282,WIDTH-MARGIN,282,GOLD,2);
    if (!singleColumn) rule(WIDTH/2,CONTENT_TOP,WIDTH/2,CONTENT_END,'#D8B77B42');
    column = 0;
    y = CONTENT_TOP;
  }
  function nextColumn() {
    if (!singleColumn && column === 0) { column = 1; y = CONTENT_TOP; }
    else newPage();
  }
  function headerLayout(name,continued) {
    ctx.font = '600 ' + itemFontSize + 'px ' + SANS;
    const title = continued ? name + ' · continued' : name;
    const lines = wrapName(ctx,title,columnWidth-28);
    return {lines,height:lines.length*(itemFontSize+5)+26};
  }
  function categoryHeader(name,continued) {
    const {lines,height} = headerLayout(name,continued);
    ctx.fillStyle = '#0B303A';
    ctx.beginPath();ctx.roundRect(x(),y,columnWidth,height,7);ctx.fill();
    ctx.fillStyle = GOLD;
    ctx.fillRect(x(),y+8,3,height-16);
    lines.forEach((line,index) => ctx.fillText(line,x()+14,y+itemFontSize+6+index*(itemFontSize+5)));
    y += height + 7;
  }
  function rowLayout(item) {
    const price = priceFormat.format(Number(item.price));
    ctx.font = '600 ' + itemFontSize + 'px ' + SANS;
    const priceWidth = ctx.measureText(price).width;
    ctx.font = '400 ' + itemFontSize + 'px ' + SANS;
    const lines = wrapName(ctx,item.name,columnWidth-priceWidth-30);
    return {price,lines,height:Math.max(singleColumn ? 76 : 56,lines.length*(itemFontSize+5)+18)};
  }
  function row(item) {
    const {price,lines,height} = rowLayout(item);
    ctx.font = '400 ' + itemFontSize + 'px ' + SANS;
    ctx.fillStyle = INK;
    lines.forEach((line,index) => ctx.fillText(line,x()+6,y+itemFontSize+7+index*(itemFontSize+5)));
    ctx.font = '600 ' + itemFontSize + 'px ' + SANS;
    ctx.textAlign = 'right';
    ctx.fillStyle = GOLD;
    ctx.fillText(price,x()+columnWidth-6,y+itemFontSize+7);
    ctx.textAlign = 'left';
    rule(x()+6,y+height,x()+columnWidth-6,y+height,'#CFDFDC35');
    y += height;
  }
  newPage();
  const estimatedHeight = activeGroups.reduce((total,group) =>
    total + headerLayout(group.name,false).height + 21 + group.items.reduce((sum,item) => sum+rowLayout(item).height,0),0);
  // Aim for similarly filled columns on each A4 sheet, with room for repeated headings.
  const naturalPages = Math.max(1,Math.ceil(estimatedHeight / ((CONTENT_END-CONTENT_TOP-100)*2)));
  const columnEnd = singleColumn ? CONTENT_END : Math.min(CONTENT_END,CONTENT_TOP+Math.ceil(estimatedHeight/(naturalPages*2))+110);
  for (const group of activeGroups) {
    const needed = headerLayout(group.name,false).height + 7 + rowLayout(group.items[0]).height;
    if (y > CONTENT_TOP && y + needed > columnEnd) nextColumn();
    categoryHeader(group.name,false);
    for (const item of group.items) {
      if (y + rowLayout(item).height > columnEnd) {
        nextColumn();
        categoryHeader(group.name,true);
      }
      row(item);
    }
    y += 14;
  }
  pages.forEach((page,index) => {
    ctx = page.getContext('2d');
    rule(MARGIN,1572,WIDTH-MARGIN,1572,GOLD,2);
    ctx.fillStyle = INK;
    ctx.font = '600 27px ' + SANS;
    ctx.fillText('bilorblounge.com',MARGIN,1620);
    ctx.fillStyle = SOFT;
    ctx.font = '400 21px ' + SANS;
    ctx.fillText('0702 547 9682  ·  Okeomi Junction, Olodo',MARGIN,1651);
    ctx.fillText('Updated ' + date,MARGIN,1682);
    const codeSize = menuQr(ctx,WIDTH-MARGIN,1584,'https://bilorblounge.com/menu/' + (group ? '?group=' + encodeURIComponent(group) : ''));
    ctx.textAlign = 'right';
    ctx.fillStyle = GOLD;
    ctx.font = '600 20px ' + SANS;
    ctx.fillText('Scan for the live menu',WIDTH-MARGIN-codeSize-20,1620);
    ctx.fillStyle = SOFT;
    ctx.font = '400 20px ' + SANS;
    ctx.fillText('Page ' + (index+1) + ' of ' + pages.length,WIDTH-MARGIN-codeSize-20,1651);
    ctx.textAlign = 'left';
  });
  return pages;
}
// PDF with an A4 page for each high-resolution menu canvas.
export function priceListPdf(pages) {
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
