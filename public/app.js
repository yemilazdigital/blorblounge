import config from './config.js';
import { createOfflineSalesStore, lastOfflineWorkspace, usableOfflineSnapshot, isConnectionError } from './staff/offline-sales.js';

const page = document.body.dataset.page;
const select = (selector) => document.querySelector(selector);
const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' });
const paymentLabels = { Cash:'Cash',Card:'Card','POS Transfer':'Transfer to POS',Transfer:'Direct bank transfer',
  Other:'Other',POS:'POS (legacy)',Split:'Split payment' };
const checkoutMethods = ['Cash','Card','POS Transfer','Transfer','Other'];

function checkoutTotals(settings,items,discountPercent = 0) {
  const exempt = new Set(settings.exempt_items.map(String));
  let listed = 0n;
  let taxable = 0n;
  for (const item of items) {
    const amount = BigInt(Math.round(Number(item.unit_price ?? item.price) * 100)) * BigInt(item.quantity);
    listed += amount;
    if (!exempt.has(String(item.id))) taxable += amount;
  }
  const discountRate = BigInt(Math.round(Number(discountPercent) * 100));
  const discount = (listed*discountRate+5000n)/10000n;
  listed -= discount;
  taxable -= (taxable*discountRate+5000n)/10000n;
  const rate = BigInt(Math.round(Number(settings.rate) * 100));
  const divisor = settings.mode === 'inclusive' ? 10000n + rate : 10000n;
  const tax = settings.mode === 'off' ? 0n : (taxable * rate + divisor / 2n) / divisor;
  const subtotal = settings.mode === 'inclusive' ? listed - tax : listed;
  return { subtotal:Number(subtotal) / 100,tax:Number(tax) / 100,total:Number(subtotal + tax) / 100,discount:Number(discount)/100 };
}

function paymentBreakdown(payments = [], discount = 0) {
  return (Number(discount)>0 ? '<p>Approved discount <strong>' + text(money.format(discount)) + '</strong></p>' : '') +
    (payments?.length ? '<div><strong>Payment breakdown</strong><ul>' + payments.map(p => '<li>' +
      text([p.guest,paymentLabels[p.method],p.terminal_name,p.reference_tail ? 'Ref ending ' + p.reference_tail : p.reference ? 'Ref ending ' + p.reference.slice(-4) : ''].filter(Boolean).join(' · ')) + ' <strong>' +
      text(money.format(p.amount)) + '</strong></li>').join('') + '</ul></div>' : '');
}
function receiptVatRows(subtotal,vat,rate,mode) {
  const label = vat == null ? 'VAT (not recorded)' :
    mode === 'off' ? 'VAT (not applied)' : 'VAT (' + Number(rate) + '%)';
  return '<p><span>Subtotal before VAT</span> <strong>' + text(money.format(subtotal)) + '</strong></p>' +
    '<p><span>' + text(label) + '</span> <strong>' + (vat == null ? '—' : text(money.format(vat))) + '</strong></p>';
}

function saleItemSummary(items, heading, { vatMode, vatAmount, photoFor } = {}) {
  return '<div class="sale-item-summary"><h4>' + text(heading) + '</h4>' +
    (items.length ? '<ul>' + items.map(line => {
      const price = Number(line.unit_price ?? line.price);
      const photo = photoFor?.(line);
      return '<li><div class="sale-item-summary-product">' +
        (photo ? '<img class="sale-item-photo" src="' + text(photo) + '" width="40" height="40" alt="" loading="lazy" decoding="async">' : '') +
        '<div class="sale-item-summary-name"><strong>' + text(line.name || line.item_name) + '</strong>' +
        (line.category ? '<small>' + text(line.category) + '</small>' : '') +
        '<small>' + text(line.quantity) + ' × ' + text(money.format(price)) + ' each</small></div></div>' +
        '<strong class="sale-item-summary-price">' + text(money.format(price * Number(line.quantity))) + '</strong></li>';
    }).join('') + '</ul>' : '<p class="sale-item-summary-empty">Item details are unavailable for this transaction.</p>') +
    (vatAmount != null && ['inclusive','exclusive'].includes(vatMode) ?
      '<p class="sale-item-summary-tax"><span>' + (vatMode === 'inclusive' ? 'VAT included' : 'VAT added') +
      '</span><strong>' + text(money.format(vatAmount)) + '</strong></p>' : '') + '</div>';
}

function closingPosTable(summary) {
  if (!summary.pos) return '';
  return '<h4>Totals by POS machine</h4>' +
    table(['Terminal','Card','Transfer to POS','Transactions','Total collected'],summary.pos.terminals.map(terminal =>
      [terminal.name,money.format(terminal.card),money.format(terminal.transfer),terminal.transactions,money.format(terminal.total)].map(text))) +
    (Number(summary.pos.unassigned) ? '<p>Earlier POS sales without a terminal: ' +
      text(money.format(summary.pos.unassigned)) + '</p>' : '') +
    '<p><strong>VAT collected</strong> ' + text(money.format(summary.pos.vat)) + '</p>';
}

const moment = new Intl.DateTimeFormat('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' });
const localDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const text = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const notConfigured = 'Online services are being set up.';
let session = null;
let getStaffSession = async () => session;
let staffWorkspace = null;
const workspaceHeader = () => staffWorkspace ? { 'X-Client-Info':'bilorb-role:' + staffWorkspace } : {};

function paginate(container, label, renderPage, recordsPerPage = 5) {
  let pageNumber = 1;
  let records = [];
  const nav = document.createElement('nav');
  nav.className = 'record-pagination';
  nav.setAttribute('aria-label',label + ' pagination');
  nav.innerHTML = '<p role="status"></p><div class="record-pagination-buttons">' +
    '<button type="button" data-page-step="-1">Previous</button><span class="record-page-numbers"></span>' +
    '<button type="button" data-page-step="1">Next</button></div>' +
    '<form><label>Jump to page <input type="number" inputmode="numeric" min="1" step="1" required></label>' +
    '<button type="submit">Go</button></form>';
  container.after(nav);
  const numbers = nav.querySelector('.record-page-numbers');
  const previous = nav.querySelector('[data-page-step="-1"]');
  const next = nav.querySelector('[data-page-step="1"]');
  const jump = nav.querySelector('input');
  const pageCount = () => Math.max(1,Math.ceil(records.length / recordsPerPage));
  function render() {
    const lastPage = pageCount();
    pageNumber = Math.min(pageNumber,lastPage);
    const start = (pageNumber - 1) * recordsPerPage;
    renderPage(records.slice(start,start + recordsPerPage));
    nav.hidden = lastPage < 2;
    nav.querySelector('[role="status"]').textContent = records.length ?
      'Showing ' + (start + 1) + '–' + Math.min(start + recordsPerPage,records.length) + ' of ' + records.length +
      ' · Page ' + pageNumber + ' of ' + lastPage : '';
    previous.disabled = pageNumber === 1;
    next.disabled = pageNumber === lastPage;
    jump.max = lastPage;
    jump.value = '';
    const first = Math.max(1,Math.min(pageNumber - 2,lastPage - 4));
    numbers.innerHTML = Array.from({ length:Math.min(5,lastPage) },(_,index) => {
      const number = first + index;
      return '<button type="button" data-page-number="' + number + '" aria-label="Page ' + number + '"' +
        (number === pageNumber ? ' aria-current="page"' : '') + '>' + number + '</button>';
    }).join('');
  }
  function go(number, moveFocus) {
    if (!Number.isInteger(number) || number < 1 || number > pageCount()) return;
    pageNumber = number;
    render();
    if (moveFocus) numbers.querySelector('[aria-current="page"]').focus({ preventScroll:true });
    if (container.getBoundingClientRect().top < 0) container.scrollIntoView({ block:'start' });
  }
  nav.addEventListener('click',(event) => {
    const control = event.target.closest('button');
    if (control?.dataset.pageNumber) go(Number(control.dataset.pageNumber),true);
    if (control?.dataset.pageStep) {
      const number = pageNumber + Number(control.dataset.pageStep);
      go(number,number === 1 || number === pageCount());
    }
  });
  nav.querySelector('form').addEventListener('submit',(event) => {
    event.preventDefault();
    go(jump.valueAsNumber,true);
  });
  return (list,{ reset = true } = {}) => {
    records = list;
    if (reset) pageNumber = 1;
    render();
  };
}

function paginateElements(container, items, label) {
  const elements = Array.from(items);
  const update = paginate(container,label,(visible) => {
    const shown = new Set(visible);
    for (const item of elements) item.hidden = !shown.has(item);
  });
  update(elements);
  return update;
}

// Keep the current page when a live queue is refreshed. Cards remain in the DOM
// so payment inputs and other per-record controls retain their values.
function paginateRenderedRecords(container,label,selector) {
  if (!container) return () => {};
  const records = () => Array.from(container.querySelectorAll(selector));
  const update = paginate(container,label,visible => {
    const shown = new Set(visible);
    records().forEach(item => { item.hidden = !shown.has(item); });
  });
  return (reset = false, matches = () => true) => update(records().filter(matches),{ reset });
}

async function api(path, { method = 'GET', body, token, signal, prefer, cache } = {}) {
  if (!config.url || !config.key) throw new Error(notConfigured);
  const roleHeaders = workspaceHeader();
  if (token === undefined) token = (await getStaffSession())?.access_token;
  const headers = { apikey: config.key };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (token && (path.startsWith('/rest/v1/') || path.startsWith('/storage/v1/'))) Object.assign(headers,roleHeaders);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(config.url + path, { method, headers, body: JSON.stringify(body), signal, cache });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    const error = new Error(problem.msg || problem.message || problem.error_description || 'The request could not be completed.');
    error.status = response.status;
    throw error;
  }
  const payload = await response.text();
  if (!payload.trim()) return;
  try { return JSON.parse(payload); }
  catch { throw new Error('The server returned an unexpected response. Refresh and try again.'); }
}

const rows = (table, query = '', options) => api('/rest/v1/' + table + '?' + query, options);
const insert = (table, body) => api('/rest/v1/' + table, { method: 'POST', body });
const update = (table, id, body) => api('/rest/v1/' + table + '?id=eq.' + encodeURIComponent(id), { method: 'PATCH', body });
const rpc = (name, body, options) => api('/rest/v1/rpc/' + name, { ...options, method: 'POST', body });

function submit(form, status, action) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]') || form.querySelector('button');
    if (button.disabled) return;
    button.disabled = true;
    delete status.dataset.tone;
    status.textContent = '';
    try {
      await action(Object.fromEntries(new FormData(form)));
    } catch (error) {
      console.error(error);
      status.dataset.tone = 'error';
      status.textContent = error instanceof TypeError ? 'Connection interrupted. Please try again.' : error.message;
    } finally {
      button.disabled = false;
    }
  });
}

const featureThemes = { teal:'Deep cyan', cream:'Off-white', gold:'Cream', sage:'Pale cyan' };
const featureLayouts = { 'image-left':'Picture on the left', 'image-right':'Picture on the right' };
const featureLinks = { '':'No button', '/#book':'Book a table', '/menu':'View menu', '/games':'Explore games', '/visit':'Find us' };
const featureMedia = '/storage/v1/object';
const imageTypes = { 'image/jpeg':'jpg', 'image/png':'png', 'image/webp':'webp' };
const validImageName = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;
const receiptTokenPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const saleReference = (number) => number == null ? '' : 'BL-S-' + String(number).padStart(6,'0');
function pendingSaleBlock(cashiers, accountId, creating) {
  const cashier = cashiers.find(entry => entry.cashier_id === accountId);
  if (!cashier) return 'shift';
  return creating && Number(cashier.pending_count) >= 50 ? 'capacity' : null;
}
const pendingSaleMessages = {
  shift:'You’re signed in as Cashier. Check in for your shift to save or finalize a pending sale.',
  capacity:'Your queue has 50 pending sales. Finalize or cancel one before saving another.'
};
function movementSale(reason) {
  const match = /^(Sale|Voided sale) (\S+)$/i.exec(reason?.trim() || '');
  if (!match || !receiptTokenPattern.test(match[2])) return null;
  return { id:match[2].toLowerCase(), label:match[1].toLowerCase() === 'sale' ? 'Sale' : 'Voided sale' };
}
const publishedImage = (bucket,name) => validImageName.test(name ?? '') ?
  config.url + featureMedia + '/public/' + bucket + '/' + name : '';
const publicMenuRows = (query) => rows('menu_items',query,{ token:null, cache:'no-store' });
let signedMenuStockPhotos = new Map();
async function publicStockPhotos() {
  const signal = AbortSignal.timeout(8000);
  const photos = await rpc('public_menu_stock_photos',{}, { token:null, cache:'no-store',signal });
  const now = Date.now();
  const paths = [...new Set(photos.map(({ photo_path }) => photo_path).filter(path => validImageName.test(path)))];
  const fresh = new Map(paths.flatMap(path => {
    const signed = signedMenuStockPhotos.get(path);
    return signed?.refreshAt > now ? [[path,signed]] : [];
  }));
  const unsigned = paths.filter(path => !fresh.has(path));
  if (unsigned.length) {
    const signed = await api(featureMedia + '/sign/inventory-media',{
      method:'POST', token:null, body:{ paths:unsigned, expiresIn:900 },signal
    });
    for (const { path,signedURL } of signed) {
      if (unsigned.includes(path) && signedURL?.startsWith('/object/sign/inventory-media/' + path + '?token=')) {
        fresh.set(path,{ url:config.url + '/storage/v1' + signedURL, refreshAt:now + 840000 });
      }
    }
  }
  signedMenuStockPhotos = fresh;
  return new Map(photos.flatMap(({ id,photo_path }) =>
    fresh.has(photo_path) ? [[String(id),fresh.get(photo_path).url]] : []));
}
function useMenuPhotoFallbacks(container) {
  container.addEventListener('error',(event) => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement)) return;
    const source = image.getAttribute('src');
    if (image.dataset.menuPhotoFallback && source?.startsWith(config.url + featureMedia + '/sign/inventory-media/')) {
      image.src = image.dataset.menuPhotoFallback;
    } else if (image.dataset.menuPhotoArtwork && source !== image.dataset.menuPhotoArtwork) {
      image.src = image.dataset.menuPhotoArtwork;
    }
  },true);
}
const builtInHeroPhotos = [
  'bilorb-outdoor-stage.jpg','bilorb-mural.jpg','bilorb-indoor-bar.jpg','bilorb-pool-table.jpg','story-bilorb-exterior.jpg','cocktail.webp','table-spread.webp','lounge-evening.webp','snooker-room.webp',
  'hero-suya.jpg','hero-mocktail.jpg'
];
const heroPhotoUrl = (name) => builtInHeroPhotos.includes(name) ? '/' + name : publishedImage('homepage-media',name);

async function setupHeroSlideshow() {
  const visual = select('.hero-visual');
  if (!visual) return;

  const bookingPhoto = select('.booking-photo')?.getAttribute('src');
  let photos = ['bilorb-outdoor-stage.jpg','bilorb-mural.jpg','bilorb-indoor-bar.jpg','bilorb-pool-table.jpg'].map(heroPhotoUrl).filter(url => url !== bookingPhoto);
  try {
    const slides = await rows('homepage_hero_slides','published=eq.true&order=sort_order,id',{ token:null });
    const published = slides.map(({ image_path }) => heroPhotoUrl(image_path))
      .filter((url) => url && url !== bookingPhoto);
    photos = Array.from(new Set([photos[0],...published]));
  } catch (error) {
    console.warn('Using built-in homepage photos.', error.message);
  }
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let index = 0;
  let version = 0;
  let timer;
  let paused = false;
  const controls = select('.hero-slider-controls');
  const slideCounter = controls?.querySelector('[data-hero-slide]');
  const pauseButton = controls?.querySelector('[data-hero-pause]');
  const stop = () => clearTimeout(timer);
  const schedule = () => {
    stop();
    if (!paused && !motion.matches && !document.hidden && photos.length > 1) timer = setTimeout(() => show(index + 1), 7000);
  };
  async function show(next) {
    stop();
    index = (next + photos.length) % photos.length;
    const current = index;
    if (slideCounter) slideCounter.textContent = (current + 1) + ' / ' + photos.length;
    const request = ++version;
    const photo = new Image();
    photo.className = 'hero-photo hero-photo-enter';
    photo.alt = '';
    photo.src = photos[current];
    try {
      await photo.decode();
      if (request !== version) return;
      if (visual.firstElementChild.src !== photo.src) visual.replaceChildren(photo);
    } catch (error) {
      console.warn('A homepage photo could not load.', error.message);
    }
    if (request === version) schedule();
  }
  if (photos.length > 1) {
    if (controls) {
      controls.hidden = false;
      controls.querySelector('[data-hero-previous]').addEventListener('click',() => show(index - 1));
      controls.querySelector('[data-hero-next]').addEventListener('click',() => show(index + 1));
      pauseButton.addEventListener('click',() => {
        paused = !paused;
        pauseButton.textContent = paused ? '▶' : 'Ⅱ';
        pauseButton.setAttribute('aria-label',paused ? 'Play slideshow' : 'Pause slideshow');
        schedule();
      });
      if (motion.matches) pauseButton.hidden = true;
    }
    document.addEventListener('visibilitychange', schedule);
    motion.addEventListener('change', () => { if(pauseButton) pauseButton.hidden=motion.matches; schedule(); });
  }
  await show(0);
}

async function uploadDisplayImage(bucket, file) {
  const extension = imageTypes[file.type];
  if (!extension || file.size > 3145728) throw new Error('Choose a JPEG, PNG or WebP image up to 3 MB.');
  const name = crypto.randomUUID() + '.' + extension;
  const roleHeaders = workspaceHeader();
  const auth = await getStaffSession();
  const response = await fetch(config.url + featureMedia + '/' + bucket + '/' + name, {
    method:'POST', body:file,
    headers:{ apikey:config.key, Authorization:'Bearer ' + auth.access_token, 'Content-Type':file.type,...roleHeaders }
  });
  if (!response.ok) throw new Error('The picture could not be uploaded. Check the file and try again.');
  return name;
}

const galleryBucket = 'gallery-media';
const galleryLimit = 20;
const galleryQuery = 'order=created_at.desc,slot.desc';

async function compressUploadPhoto(file, thumbnail = false) {
  if (!imageTypes[file?.type] || !file.size || file.size > 20 * 1024 * 1024) {
    throw new Error('Choose a JPEG, PNG or WebP photo up to 20 MB.');
  }
  const image = await createImageBitmap(file).catch(() => {
    throw new Error('This photo could not be opened. Try another image.');
  });
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    const sizes = thumbnail ? [[640,.78],[512,.68],[400,.58],[320,.5]] :
      [[1440,.8],[1440,.62],[1080,.66],[800,.55],[560,.48]];
    for (const [edge,quality] of sizes) {
      const scale = Math.min(1,edge / Math.max(image.width,image.height));
      canvas.width = Math.max(1,Math.round(image.width * scale));
      canvas.height = Math.max(1,Math.round(image.height * scale));
      context.drawImage(image,0,0,canvas.width,canvas.height);
      const compressed = await new Promise((resolve) => canvas.toBlob(resolve,'image/webp',quality));
      if (compressed?.type !== 'image/webp') break;
      if (compressed.size <= (thumbnail ? 80000 : 400000)) {
        return new File([compressed],'upload.webp',{ type:compressed.type });
      }
    }
    throw new Error('This browser could not compress the photo. Try another photo or use Chrome or Edge.');
  } finally {
    image.close();
  }
}

function setupGuestGalleryViewer() {
  if (typeof globalThis.HTMLDialogElement?.prototype.showModal !== 'function') return;
  const gallery = select('#main');
  gallery.insertAdjacentHTML('afterend','<dialog class="gallery-viewer" aria-label="BiLORB photo viewer">' +
    '<div class="gallery-viewer-header"><strong>BiLORB Gallery</strong><span class="gallery-viewer-counter" aria-live="polite"></span>' +
    '<button type="button" class="gallery-viewer-close" aria-label="Close photo viewer">×</button></div>' +
    '<div class="gallery-viewer-stage"><button type="button" class="gallery-viewer-previous" aria-label="Previous photo">‹</button>' +
    '<figure><img alt=""><figcaption aria-live="polite"></figcaption></figure>' +
    '<button type="button" class="gallery-viewer-next" aria-label="Next photo">›</button></div>' +
    '<div class="gallery-viewer-mobile-controls"><button type="button" data-gallery-step="-1" aria-label="Previous photo">‹ Previous</button>' +
    '<button type="button" data-gallery-step="1" aria-label="Next photo">Next ›</button></div></dialog>');
  const viewer = select('.gallery-viewer');
  const photo = viewer.querySelector('figure img');
  const caption = viewer.querySelector('figcaption');
  const counter = viewer.querySelector('.gallery-viewer-counter');
  const close = viewer.querySelector('.gallery-viewer-close');
  const previous = [viewer.querySelector('.gallery-viewer-previous'),viewer.querySelector('[data-gallery-step="-1"]')];
  const next = [viewer.querySelector('.gallery-viewer-next'),viewer.querySelector('[data-gallery-step="1"]')];
  let photos = [];
  let index = 0;
  let opener;
  function showPhoto(position) {
    if (position < 0 || position >= photos.length) return;
    index = position;
    const button = photos[index];
    const image = button.querySelector('img');
    photo.src = image.currentSrc || image.src;
    photo.alt = image.alt || button.dataset.galleryCaption || 'BiLORB gallery photo';
    caption.textContent = button.dataset.galleryCaption || image.alt || 'BiLORB Gallery';
    counter.textContent = (index+1) + ' / ' + photos.length;
    previous.forEach(control => { control.disabled = index === 0; });
    next.forEach(control => { control.disabled = index === photos.length-1; });
  }
  gallery.addEventListener('click',event => {
    const selected = event.target.closest('[data-gallery-photo],[data-gallery-hero-open]');
    if (!selected) return;
    photos = [...gallery.querySelectorAll('[data-gallery-photo]')];
    const button = selected.hasAttribute('data-gallery-hero-open') ? photos[0] : selected;
    const position = photos.indexOf(button);
    if (position < 0) return;
    opener = selected;
    showPhoto(position);
    viewer.showModal();
    close.focus();
  });
  previous.forEach(control => control.addEventListener('click',() => showPhoto(index-1)));
  next.forEach(control => control.addEventListener('click',() => showPhoto(index+1)));
  close.addEventListener('click',() => viewer.close());
  viewer.addEventListener('close',() => { if (opener?.isConnected) opener.focus({preventScroll:true}); });
  viewer.addEventListener('keydown',event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      showPhoto(index+(event.key === 'ArrowLeft' ? -1 : 1));
    }
  });
  let swipe;
  const stage = viewer.querySelector('figure');
  stage.addEventListener('touchstart',event => {
    swipe = event.touches.length === 1 ? {x:event.touches[0].clientX,y:event.touches[0].clientY} : undefined;
  },{passive:true});
  stage.addEventListener('touchcancel',() => { swipe = undefined; },{passive:true});
  stage.addEventListener('touchend',event => {
    const start = swipe;
    swipe = undefined;
    if (!start || event.touches.length || event.changedTouches.length !== 1) return;
    const touch = event.changedTouches[0];
    const deltaX = touch.clientX-start.x;
    if (Math.abs(deltaX) >= 48 && Math.abs(deltaX) > 1.4*Math.abs(touch.clientY-start.y)) showPhoto(index+(deltaX < 0 ? 1 : -1));
  },{passive:true});
}

async function loadGuestGallery() {
  const gallery = select('#guest-gallery');
  try {
    const photos = (await rows('gallery_photos',galleryQuery,{ token:null }))
      .filter(photo => publishedImage(galleryBucket,photo.image_path));
    gallery.innerHTML = photos.length ? '<ul class="gallery-grid">' + photos.map((photo,index) => {
      const caption = photo.description?.trim() || 'BiLORB gallery photo ' + (index+1);
      return '<li><figure><button class="gallery-photo-trigger" type="button" data-gallery-photo data-gallery-caption="' + text(caption) +
        '" aria-label="View ' + text(caption) + '"><img src="' + text(publishedImage(galleryBucket,photo.image_path)) +
        '" alt="' + text(caption) + '" loading="lazy" decoding="async"><span class="gallery-expand-icon" aria-hidden="true">⤢</span></button><figcaption>' +
        text(caption) + '</figcaption></figure></li>';
    }).join('') + '</ul>' : '<p>More photos coming soon.</p>';
    const grid = gallery.querySelector('.gallery-grid');
    if (grid) {
      const elements = Array.from(grid.children);
      paginate(grid,'Gallery photos',visible => {
        const shown = new Set(visible);
        elements.forEach(item => { item.hidden = !shown.has(item); });
      },6)(elements);
    }
  } catch {
    gallery.textContent = 'The gallery is temporarily unavailable.';
  } finally {
    gallery.setAttribute('aria-busy','false');
  }
}
function featureMarkup(display) {
  const layout = Object.hasOwn(featureLayouts, display.feature_layout) ? display.feature_layout : 'image-right';
  const theme = Object.hasOwn(featureThemes, display.feature_theme) ? display.feature_theme : 'teal';
  const link = Object.hasOwn(featureLinks, display.feature_link) ? display.feature_link : '';
  const imageUrl = publishedImage('homepage-media', display.feature_image);
  const image = imageUrl ? '<img src="' + text(imageUrl) + '" alt="' +
    text(display.feature_alt) + '" loading="lazy" decoding="async">' : '';
  return '<div class="feature-card theme-' + theme + ' ' + layout + (image ? '' : ' feature-text-only') + '">' + image +
    '<div class="feature-copy"><h2 id="home-feature-title">' + text(display.feature_title) + '</h2>' +
    (display.feature_text ? '<p>' + text(display.feature_text) + '</p>' : '') +
    (link ? '<a class="button" href="' + link + '">' + featureLinks[link] + '</a>' : '') + '</div></div>';
}

function showAnnouncements(messages, direction) {
  const region = select('#home-announcements');
  region.dataset.direction = direction === 'right' ? 'right' : 'left';
  region.innerHTML = '<div class="announcement-window"></div>' +
    (messages.length > 1 ? '<button type="button" class="ticker-next">Next</button>' : '');
  const viewport = region.querySelector('.announcement-window');
  let index = 0;

  function render() {
    const line = document.createElement('span');
    line.className = 'announcement-text';
    line.textContent = messages[index];
    line.addEventListener('animationend', next, { once: true });
    viewport.replaceChildren(line);
  }
  function next() {
    index = (index + 1) % messages.length;
    render();
  }
  region.querySelector('.ticker-next')?.addEventListener('click', next);
  region.hidden = false;
  render();
}

async function loadHomepageDisplay() {
  try {
    const display = await rpc('read_homepage_display', {}, { token:null });
    if (!display) return;
    if (display.ticker_enabled && display.announcements.length) {
      showAnnouncements(display.announcements, display.ticker_direction);
    }
    if (display.feature_enabled && display.feature_title) {
      const feature = select('#home-feature');
      feature.innerHTML = featureMarkup(display);
      feature.hidden = false;
    }
  } catch (error) {
    console.warn('Homepage displays are unavailable.', error.message);
  }
}

const weekdays = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const programmeTypes = { '':'No label', music:'Live music & DJ', games:'Game House', dining:'Food & drinks', special:'Special event' };

const programmeDateFormat = new Intl.DateTimeFormat('en-NG',{ weekday:'long',day:'numeric',month:'short',timeZone:'Africa/Lagos' });
const programmePastDateFormat = new Intl.DateTimeFormat('en-NG',{ weekday:'long',day:'numeric',month:'short',year:'numeric',timeZone:'Africa/Lagos' });
const programmeTimeFormat = new Intl.DateTimeFormat('en-NG',{ hour:'numeric',minute:'2-digit',timeZone:'Africa/Lagos' });

function programmeDateForDay(day,previous = false) {
  const date = new Date(localDay() + 'T00:00:00Z');
  const isoDay = (date.getUTCDay() + 6) % 7 + 1;
  const offset = previous ? -((isoDay-day+7)%7) : (day-isoDay+7)%7;
  date.setUTCDate(date.getUTCDate()+offset);
  return date.toISOString().slice(0,10);
}

function programmeTiming(event) {
  const date = event.event_date || programmeDateForDay(Number(event.day_id ?? event.id),true);
  const localDateTime = (time) => new Date(date+'T'+(time || '00:00:00')+(time?.length === 5 ? ':00' : '')+'+01:00');
  const start = localDateTime(event.start_time);
  const end = localDateTime(event.end_time);
  if (!event.end_time || (event.start_time && end <= start)) end.setTime(end.getTime()+86400000);
  return { ...event,event_date:date,start,end };
}

function programmeDateLabel(event,completed = false) {
  return (completed ? programmePastDateFormat : programmeDateFormat).format(event.start) +
    (event.time_label ? ' · ' + event.time_label : event.start_time ? ' · ' + programmeTimeFormat.format(event.start) +
      (event.end_time ? ' – ' + programmeTimeFormat.format(event.end) : '') : '');
}

let displayedProgrammeMarkup = '';
let displayedPastMarkup = '';
let updatePastProgramme;
let programmeHistory = [];
let loadingProgramme = false;
function renderWeeklyProgramme(events, history) {
  const section = select('#weekly-programme');
  const now = Date.now();
  const dated = events.map(programmeTiming);
  const current = dated.filter(event => event.end.getTime() > now).sort((first,second) => first.start-second.start);
  const past = [...dated.filter(event => event.end.getTime() <= now),...history.map(programmeTiming)];
  const uniquePast = Array.from(new Map(past.map(event => [
    [event.day_id ?? event.id,event.event_date,event.title].join('|'),event
  ])).values()).sort((first,second) => second.end-first.end);
  const [nextEvent,...laterEvents] = current;
  const eventCard = (event,completed = false) => {
    const type = event.event_type && Object.hasOwn(programmeTypes,event.event_type) ? programmeTypes[event.event_type] : '';
    return '<li class="programme-event' + (completed ? ' programme-past-event' : '') + '">' +
      '<div class="programme-day"><span>' + text(programmeDateLabel(event,completed)) + '</span>' +
      (completed ? '<span class="programme-completed">Past event</span>' : '') + '</div>' +
      '<h3>' + text(completed ? event.title.replace(/\s+is coming[.!]?$/i,'') : event.title) + '</h3>' +
      (!completed && event.description ? '<p class="programme-description">' + text(event.description) + '</p>' : '') +
      (type ? '<p class="programme-type">' + text(type) + '</p>' : '') + '</li>';
  };
  const intro = '<div class="programme-intro"><div><p class="label">WHAT’S ON</p><h2 id="programme-title">What’s on <em>at BiLORB.</em></h2></div></div>';
  const featured = '<article class="programme-next"><img src="/bilorb-outdoor-stage.jpg" width="1435" height="1096" loading="lazy" decoding="async" alt="BiLORB outdoor stage and terrace"><div class="programme-next-copy">' +
    (nextEvent ? '<p class="label">' + (nextEvent.start_time && nextEvent.start.getTime() <= now ? 'Happening now' : 'Next scheduled event') + '</p><h3>' +
      text(nextEvent.title) + '</h3><p>' + text(programmeDateLabel(nextEvent)) + '</p>' +
      (nextEvent.description ? '<p>' + text(nextEvent.description) + '</p>' : '') :
      '<h3>New events coming soon</h3><p>Join us for food, drinks and an evening at the lounge while we prepare our next events.</p>') +
    '<a class="button bright" href="#book">Book a table</a></div></article>';
  const markup = intro + featured +
    (laterEvents.length ? '<ol class="programme-events">' + laterEvents.map(event => eventCard(event)).join('') + '</ol>' : '');
  if (markup !== displayedProgrammeMarkup) {
    let currentProgramme = section.querySelector('.programme-current');
    if (!currentProgramme) {
      currentProgramme = document.createElement('div');
      currentProgramme.className = 'programme-current';
      section.prepend(currentProgramme);
    }
    currentProgramme.innerHTML = markup;
    displayedProgrammeMarkup = markup;
  }
  const cards = uniquePast.map(event => eventCard(event,true));
  const pastMarkup = cards.join('');
  if (pastMarkup !== displayedPastMarkup) {
    let highlights = section.querySelector('.programme-highlights');
    if (cards.length) {
      if (!highlights) {
        highlights = document.createElement('section');
        highlights.className = 'programme-highlights';
        highlights.setAttribute('aria-labelledby','programme-highlights-title');
        highlights.innerHTML = '<h3 id="programme-highlights-title">BiLORB Highlights</h3><p>Past events</p><ol class="programme-events"></ol>';
        section.append(highlights);
        const list = highlights.querySelector('.programme-events');
        updatePastProgramme = paginate(list,'Past events',visible => { list.innerHTML = visible.join(''); },3);
      }
      updatePastProgramme(cards,{reset:false});
    } else if (highlights) {
      highlights.remove();
      updatePastProgramme = undefined;
    }
    displayedPastMarkup = pastMarkup;
  }
  section.hidden = false;
}

async function loadProgrammeHistory() {
  const batchSize = 100;
  const history = [];
  for (let offset=0;;offset+=batchSize) {
    const batch = await rows('weekly_programme_history','order=event_date.desc,id.desc&limit=' + batchSize + '&offset=' + offset,{ token:null });
    history.push(...batch);
    if (batch.length < batchSize) return history;
  }
}

async function loadWeeklyProgramme() {
  if (loadingProgramme) return;
  loadingProgramme = true;
  try {
    const [events,history] = await Promise.all([
      rows('weekly_programme','published=eq.true&order=id',{ token:null }),
      loadProgrammeHistory().catch(() => programmeHistory)
    ]);
    programmeHistory = history;
    renderWeeklyProgramme(events,history);
  } catch (error) {
    console.warn('Weekly programme is unavailable.',error.message);
  } finally {
    loadingProgramme = false;
  }
}const menuGroups = { food:'Food', drinks:'Drinks', 'shisha-vape-cigars':'Shisha & Tobacco', games:'Games & Entertainment' };
const guestMenuIcons = {
  food:'<path d="M4 3v7m3-7v7m3-7v7M4 8h6m-3 2v11m10-18c-3 2-4 6-4 10h4m0-10v18"/>',
  drinks:'<path d="M4 3h16l-8 9-8-9Zm8 9v8m-5 1h10M8 7h8"/>',
  'shisha-vape-cigars':'<path d="M7 20h10m-8-1-2-5h10l-2 5m-3-5V7m-3 0h6m-3 0V3m0 8c5 0 7-4 8-5"/>'
};
function guestMenuIcon(group) {
  return '<svg class="guest-menu-group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + guestMenuIcons[group] + '</svg>';
}
function guestMenuName(name) {
  if (name !== name.toLocaleUpperCase() || name === name.toLocaleLowerCase()) return name;
  return name.toLocaleLowerCase().replace(/\b[\p{L}][\p{L}\p{N}]*/gu,word =>
    /^(bbq|vsop|xo|vs|jp|ipa|xl|ps5|gin|ml)$/i.test(word) && word !== 'gin' ? word.toUpperCase() : word[0].toLocaleUpperCase()+word.slice(1));
}
const menuGroup = (category) => category.menu_group ??
  (/^(?:soft drinks|juice|water|cocktails|beer & wine|spirits)$/i.test(category.name.trim()) ? 'drinks' : 'food');

function menuArtwork(category = '') {
  const name = (category ?? '').toLowerCase();
  let artwork = 'menu';
  if (/cocktail|beer|wine|spirit|whisk|vodka/.test(name)) artwork = 'bar';
  else if (/drink|juice|water|coffee|\btea\b|smoothie|beverage/.test(name)) artwork = 'drinks';
  else if (/grill|barbecue|bbq|suya/.test(name)) artwork = 'grills';
  else if (/soup|swallow/.test(name)) artwork = 'soups';
  else if (/food|chop|rice|pasta|side|meal|snack|starter|dessert/.test(name)) artwork = 'meals';
  return '/menu-art/' + artwork + '.webp';
}

async function loadFeaturedMenu() {
  const section = select('#featured-menu');
  if (!section) return;
  try {
    const [items,stockPhotos,popular] = await Promise.all([
      publicMenuRows('select=id,name,price,photo_path,category_id,menu_categories(name,menu_group)&available=eq.true&order=name,id'),
      publicStockPhotos().catch(() => new Map()),
      rpc('homepage_popular_menu_items',{}, {token:null,cache:'no-store'}).catch(() => [])
    ]);
    const eligible = items.filter(item => item.menu_categories && ['food','drinks'].includes(menuGroup(item.menu_categories)));
    const byId = new Map(eligible.map(item => [String(item.id),item]));
    const ranked = popular.map(item => byId.get(String(item.menu_item_id))).filter(Boolean);
    const food = eligible.filter(item => menuGroup(item.menu_categories)==='food');
    const drinks = eligible.filter(item => menuGroup(item.menu_categories)==='drinks');
    const chosen = new Map();
    for (const item of ranked) chosen.set(String(item.id),item);
    for (let index=0; index<Math.max(food.length,drinks.length); index++) {
      for (const item of [food[index],drinks[index]]) if (item && !chosen.has(String(item.id))) chosen.set(String(item.id),item);
    }
    const selected = Array.from(chosen.values()).slice(0,4);
    if (!selected.length) return;
    if (ranked.length>=selected.length) section.querySelector('#featured-menu-title').textContent='Guest favourites';
    const grid = section.querySelector('.home-menu-cards');
    useMenuPhotoFallbacks(grid);
    grid.innerHTML = selected.map(item => {
      const menuPhoto = publishedImage('menu-media',item.photo_path);
      const photo = stockPhotos.get(String(item.id)) || menuPhoto;
      const artwork = menuArtwork(item.menu_categories.name);
      return '<li><a href="/menu/?category=' + encodeURIComponent(item.category_id) + '"><div class="home-menu-card-image">' +
        '<img src="' + text(photo || artwork) + '" data-menu-photo-fallback="' + text(menuPhoto || artwork) +
        '" data-menu-photo-artwork="' + text(artwork) + '" width="400" height="300" alt="" loading="lazy" decoding="async"></div>' +
        '<div class="home-menu-card-copy"><p class="home-card-category">' + text(item.menu_categories.name) + '</p><h3>' +
        text(guestMenuName(item.name)) + '</h3><p>' + text(money.format(item.price)) + ' <span aria-hidden="true">↗</span></p></div></a></li>';
    }).join('');
    section.hidden = false;
  } catch (error) {
    console.warn('Featured menu is unavailable.',error.message);
  }
}

async function loadHomepageGallery() {
  const grid=select('#home-gallery-grid');
  if(!grid) return;
  try {
    const photos=await rows('gallery_photos',galleryQuery + '&limit=4',{token:null});
    const fallback=Array.from(grid.children);
    photos.forEach((photo,index)=>{
      const url=publishedImage(galleryBucket,photo.image_path);
      if(!url || !fallback[index]) return;
      const card=document.createElement('li');
      const link=document.createElement('a');
      link.href='/gallery/';
      const img=document.createElement('img');
      img.alt=photo.description || 'BiLORB Lounge gallery photo';
      img.loading='lazy';
      img.decoding='async';
      img.addEventListener('error',()=>card.replaceWith(fallback[index]),{once:true});
      img.src=url;
      const label=document.createElement('span');
      label.textContent=photo.description || 'At BiLORB';
      link.append(img,label);
      card.append(link);
      fallback[index].replaceWith(card);
    });
  } catch(error) { console.warn('Using venue gallery photographs.',error.message); }
}

function setupHomepageReveal() {
  if(!('IntersectionObserver' in window) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries) if(entry.isIntersecting) {
      entry.target.classList.add('home-revealed');
      observer.unobserve(entry.target);
    }
  },{threshold:.12});
  document.querySelectorAll('[data-home-reveal]').forEach(section=>observer.observe(section));
}

function setupGuestNavigation() {
  const header = select('.guest-header');
  if (!header) return;
  const syncHeaderHeight = () => document.body.style.setProperty('--guest-header-height',
    header.getBoundingClientRect().height + 'px');
  syncHeaderHeight();
  new ResizeObserver(syncHeaderHeight).observe(header);
  if (typeof globalThis.HTMLDialogElement?.prototype.showModal !== 'function') return;
  const navigationIcons = {
    home:'<path d="m3 10 9-7 9 7v10H3Z"/><path d="M9 20v-7h6v7"/>',
    story:'<path d="M4 5h6a3 3 0 0 1 3 3v13a4 4 0 0 0-4-4H4Zm16 0h-4a3 3 0 0 0-3 3v13a4 4 0 0 1 4-4h3Z"/>',
    events:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2"/>',
    menu:'<path d="M5 3v7m3-7v7m3-7v7M5 8h6m-3 2v11m10-18c-3 2-4 6-4 10h4m0-10v18"/>',
    games:'<path d="M8 8h8a5 5 0 0 1 4.6 3l1.2 4a3 3 0 0 1-5 3l-2-2H9l-2 2a3 3 0 0 1-5-3l1.4-4A5 5 0 0 1 8 8Z"/><path d="M7 10v5m-2.5-2.5h5m6.5 0h.01m2-2h.01"/>',
    gallery:'<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 18 5-5 3 3 4-5 5 6"/>',
    location:'<path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
    contact:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    phone:'<path d="M7 3H4a1 1 0 0 0-1 1 17 17 0 0 0 17 17 1 1 0 0 0 1-1v-3l-5-2-2 2a12 12 0 0 1-7-7l2-2Z"/>',
    whatsapp:'<path d="M21 11.5a9 9 0 0 1-13.1 8L3 21l1.5-4.9A9 9 0 1 1 21 11.5Z"/><path d="m8 7 1 3-1 1a9 9 0 0 0 5 5l1-1 3 1"/>',
    arrow:'<path d="m9 6 6 6-6 6"/>',
    close:'<path d="m6 6 12 12M18 6 6 18"/>'
  };
  const icon = name => '<svg class="guest-drawer-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + navigationIcons[name] + '</svg>';
  const links = [
    ['Home','/#top','home','home'], ['Our story','/#the-lounge','home','story'], ['What’s on','/#whats-on','home','events'],
    ['Food & drinks','/menu/','menu','menu'], ['Game House','/games/','games','games'],
    ['Gallery','/gallery/','gallery','gallery'], ['Location','/visit/#location','visit','location'], ['Contact','/visit/#contact','visit','contact']
  ];
  header.insertAdjacentHTML('beforeend','<button class="guest-menu-toggle" type="button" aria-haspopup="dialog" ' +
    'aria-controls="guest-navigation" aria-expanded="false"><span class="guest-menu-icon" aria-hidden="true"></span>Menu</button>');
  header.insertAdjacentHTML('afterend','<dialog id="guest-navigation" class="guest-drawer" aria-labelledby="guest-drawer-title">' +
    '<div class="guest-drawer-top"><div class="guest-drawer-brand"><span class="guest-drawer-brand-mark"><img src="/bilorb-mark.svg" width="44" height="44" alt=""></span>' +
    '<div><img class="guest-drawer-wordmark" src="/bilorb-wordmark.svg" width="120" height="48" alt="BiLORB"><small>LOUNGE &amp; RESTAURANT</small></div></div>' +
    '<form method="dialog"><button type="submit" aria-label="Close menu" autofocus>' + icon('close') + '</button></form></div>' +
    '<h2 id="guest-drawer-title">Explore <em>BiLORB.</em></h2>' +
    '<nav class="guest-drawer-links" aria-label="Guest navigation">' + links.map(([label,href,activePage,symbol]) =>
      '<a href="' + href + '" data-guest-page="' + activePage + '">' + icon(symbol) + '<span>' + text(label) + '</span>' + icon('arrow') + '</a>'
    ).join('') + '</nav>' +
    '<div class="guest-drawer-actions"><a class="button bright guest-drawer-book" href="/#book">Book a table <span aria-hidden="true">↗</span></a>' +
    '<div class="guest-drawer-contact" aria-label="Contact BiLORB">' +
    '<a href="https://wa.me/2347025479682">' + icon('whatsapp') + '<span>WhatsApp</span></a>' +
    '<a href="tel:+2347025479682">' + icon('phone') + '<span>Call us</span></a>' +
    '<a href="https://www.google.com/maps/dir/?api=1&amp;destination=7.4422813%2C4.0137329">' + icon('location') + '<span>Directions</span></a></div></div></dialog>');
  const footer = select('.guest-footer');
  const footerBrand = footer?.querySelector('.footer-brand .wordmark');
  if (footerBrand) {
    const brandText = document.createElement('span');
    brandText.className = 'footer-brand-text';
    brandText.append(...footerBrand.childNodes);
    footerBrand.classList.add('footer-brand-lockup');
    footerBrand.innerHTML = '<span class="footer-brand-mark"><img src="/bilorb-mark.svg" width="48" height="48" alt=""></span>';
    footerBrand.append(brandText);
  }
  for (const action of footer?.querySelectorAll('.footer-actions a') || []) {
    const href = action.getAttribute('href');
    const symbol = href.startsWith('tel:') ? 'phone' : href.includes('google.com/maps') ? 'location' :
      href.includes('wa.me') ? 'whatsapp' : 'events';
    action.insertAdjacentHTML('afterbegin',icon(symbol));
  }
  for (const action of document.querySelectorAll('.home-visit-actions > a.button')) {
    const href = action.getAttribute('href');
    const symbol = href.includes('google.com/maps') ? 'location' : href.includes('wa.me') ? 'whatsapp' : 'events';
    action.insertAdjacentHTML('afterbegin',icon(symbol));
  }
  const mobileBar = select('.mobile-actions') || document.createElement('nav');
  mobileBar.className = 'mobile-actions';
  mobileBar.setAttribute('aria-label','Quick actions');
  const menuLink = page === 'menu' && new URLSearchParams(location.hash.slice(1)).has('table') ?
    '/menu/' + location.search + location.hash : '/menu/';
  const quickLinks = [['Home','/','home','home'],['Menu',menuLink,'menu','menu'],
    ['Games','/games/','games','games'],['Book','/#book','book','events']];
  mobileBar.innerHTML = quickLinks.map(([label,href,key,symbol]) =>
    '<a href="' + text(href) + '" data-mobile-page="' + key + '">' + icon(symbol) + '<span>' + label + '</span></a>'
  ).join('');
  if (!mobileBar.isConnected) document.body.append(mobileBar);
  document.body.classList.add('has-mobile-actions');
  function updateMobileCurrent() {
    const active = page === 'home' && location.hash === '#book' ? 'book' : page;
    for (const link of mobileBar.querySelectorAll('a')) {
      if (link.dataset.mobilePage === active) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
  }
  updateMobileCurrent();
  window.addEventListener('hashchange',updateMobileCurrent);
  const toggle = header.querySelector('.guest-menu-toggle');
  const drawer = select('#guest-navigation');
  header.classList.add('has-guest-drawer');
  function updateCurrentGuestLink() {
    const candidates = [...drawer.querySelectorAll('.guest-drawer-links a')].filter(link => link.dataset.guestPage === page);
    const selected = candidates.find(link => new URL(link.href).hash === location.hash) || candidates[0];
    for (const link of drawer.querySelectorAll('.guest-drawer-links a')) {
      if (link === selected) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
  }
  updateCurrentGuestLink();
  window.addEventListener('hashchange',updateCurrentGuestLink);
  toggle.addEventListener('click', () => {
    updateCurrentGuestLink();
    drawer.showModal();
    toggle.setAttribute('aria-expanded','true');
  });
  drawer.addEventListener('close', () => toggle.setAttribute('aria-expanded','false'));
  drawer.addEventListener('click', (event) => {
    if (event.target === drawer) {
      const bounds = drawer.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) drawer.close();
      return;
    }
    const link = event.target.closest('a');
    if (!link || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const destination = new URL(link.href);
    const section = destination.pathname === location.pathname && destination.hash
      ? document.getElementById(destination.hash.slice(1)) : null;
    drawer.close();
    if (!section) return;
    // Restore section focus after the dialog restores focus to the menu toggle.
    event.preventDefault();
    location.hash = destination.hash;
    requestAnimationFrame(() => {
      section.focus({ preventScroll:true });
      section.scrollIntoView({ block:'start' });
    });
  });
  matchMedia('(min-width: 901px)').addEventListener('change', ({ matches }) => {
    if (matches && drawer.open) drawer.close();
  });
}

setupGuestNavigation();

if (page === 'home') {
  void setupHeroSlideshow();
  void loadHomepageDisplay();
  void loadWeeklyProgramme();
  setInterval(() => { if (!document.hidden) void loadWeeklyProgramme(); },30000);
  document.addEventListener('visibilitychange',() => { if (!document.hidden) void loadWeeklyProgramme(); });
  void loadFeaturedMenu();
  void loadHomepageGallery();
  setupHomepageReveal();
  const form = select('#reservation');
  const status = form.querySelector('.status');
  const bookingDate = form.elements.visit_date;
  function syncBookingDates() {
    const today = localDay();
    const lastDay = new Date(today + 'T00:00:00Z');
    lastDay.setUTCDate(lastDay.getUTCDate() + 365);
    bookingDate.min = today;
    bookingDate.max = lastDay.toISOString().slice(0,10);
  }
  syncBookingDates();
  bookingDate.addEventListener('focus',syncBookingDates);
  submit(form, status, async (data) => {
    syncBookingDates();
    const requestedAt = new Date(data.visit_date + 'T' + data.visit_time + ':00+01:00');
    if (!Number.isFinite(requestedAt.getTime()) || requestedAt.getTime() <= Date.now() ||
      data.visit_date < bookingDate.min || data.visit_date > bookingDate.max) {
      status.dataset.tone = 'error';
      status.textContent = 'Choose a future date and time within the next year (Ibadan time).';
      form.elements.visit_time.focus();
      return;
    }
    status.textContent = 'Sending request...';
    const reference = await rpc('request_table_with_reference', {
      guest: data.guest_name, contact: data.phone, day: data.visit_date,
      slot: data.visit_time, guests: Number(data.party_size), message: data.notes
    }, { token: null });
    form.reset();
    const when = moment.format(requestedAt);
    status.dataset.tone = 'success';
    status.innerHTML = '<strong>Request received</strong><span>' + text('Awaiting confirmation · Booking BL-' + reference + ' · ' + when +
      ' · ' + data.party_size + (Number(data.party_size) === 1 ? ' guest.' : ' guests.') +
      ' Our team will call to confirm your table.') + '</span>';
  });
}

const welcomeLanguages = {
  'en-NG':'English (Nigeria)', 'en-GB':'English (UK)', 'en-US':'English (US)',
  'yo-NG':'Yoruba', 'ig-NG':'Igbo', 'ha-NG':'Hausa'
};

function setupWelcomeSpeech(button,status,getSettings,idleLabel,onPlayback = () => {}) {
  if (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== 'function') {
    button.hidden = true;
    return;
  }
  let current;
  function stop() {
    if (!current) return;
    current = null;
    window.speechSynthesis.cancel();
    button.textContent = idleLabel;
  }
  function play() {
    if (current) return;
    const settings = getSettings();
    if (!settings) return;
    status.textContent = '';
    const utterance = new SpeechSynthesisUtterance(settings.message);
    utterance.lang = settings.language;
    utterance.rate = Number(settings.rate);
    utterance.volume = Number(settings.volume);
    const voice = window.speechSynthesis.getVoices().find(({ lang }) => lang.toLowerCase() === settings.language.toLowerCase());
    if (voice) utterance.voice = voice;
    current = utterance;
    button.textContent = 'Stop greeting';
    function finish(error) {
      if (current !== utterance) return;
      current = null;
      button.textContent = idleLabel;
      if (error) status.textContent = 'Audio is unavailable on this device.';
    }
    utterance.onstart = onPlayback;
    utterance.onend = () => finish(false);
    utterance.onerror = () => finish(true);
    try { window.speechSynthesis.speak(utterance); }
    catch { finish(true); }
  }
  button.addEventListener('click',() => {
    onPlayback();
    if (current) stop();
    else play();
  });
  return { play,stop };
}

async function loadMenuWelcome() {
  const card = select('#menu-welcome');
  try {
    const settings = await rpc('read_menu_welcome',{}, { token:null });
    if (!settings?.message) return;
    card.querySelector('.menu-welcome-message').textContent = settings.message;
    card.querySelector('.menu-welcome-message').lang = settings.language;
    const button = card.querySelector('button');
    const autoplay = new AbortController();
    const speech = setupWelcomeSpeech(button,card.querySelector('[role="status"]'),
      () => settings,'Listen to welcome',() => autoplay.abort());
    card.hidden = false;
    if (!speech) return;
    window.addEventListener('pagehide',() => {
      autoplay.abort();
      speech.stop();
    });
    if (!settings.autoplay) return;

    const { signal } = autoplay;
    function playAfterInteraction(event) {
      if (!event.isTrusted || button.contains(event.target) ||
        (event.type === 'pointerup' && event.pointerType !== 'touch') ||
        (event.type === 'keydown' && !['Enter',' '].includes(event.key))) return;
      autoplay.abort();
      speech.play();
    }
    document.addEventListener('pointerup',playAfterInteraction,{ capture:true,signal });
    document.addEventListener('click',playAfterInteraction,{ capture:true,signal });
    document.addEventListener('keydown',playAfterInteraction,{ capture:true,signal });
  } catch (error) {
    console.warn('Menu welcome is unavailable.',error.message);
  }
}

async function loadGuestMenu() {
  const menu = select('#menu');
  const tableToken = new URLSearchParams(location.hash.slice(1)).get('table');
  const guestPrice = new Intl.NumberFormat('en-NG', {
    style: 'currency', currency: 'NGN', trailingZeroDisplay: 'stripIfInteger'
  });
  try {
    const initialStockPhotos = publicStockPhotos().catch(() => null);
    const [categories, items, tableLabel, orderStates] = await Promise.all([
      rows('menu_categories', 'order=id',{ token:null }), publicMenuRows('available=eq.true&game_kind=is.null&order=name'),
      receiptTokenPattern.test(tableToken ?? '') ?
        rpc('read_order_table',{ table_token:tableToken },{ token:null }).catch(() => null) : null,
      rpc('menu_order_states',{}, { token:null }).catch(() => null)
    ]);
    let stockPhotos = new Map();
    const itemPhoto = (item,category) => stockPhotos.get(String(item.id)) ||
      publishedImage('menu-media',item.photo_path) || menuArtwork(category);
    const orderStateById = new Map((orderStates ?? []).map((state) => [String(state.id),state]));
    let hasOrderStates = orderStates !== null;
    const availabilityOf = (item) => {
      const state = orderStateById.get(String(item.id));
      if (hasOrderStates && !state) return 'Unavailable';
      if (state?.sold_out) return 'Sold out';
      if (state?.ordering_paused ?? item.ordering_paused) return 'Ordering paused';
      return '';
    };
    const itemsByCategory = new Map();
    const categoryById = new Map(categories.map(category => [String(category.id),category]));
    const categoryNames = new Map(categories.map(({ id,name }) => [id,name]));
    for (const item of items) {
      const group = itemsByCategory.get(item.category_id);
      if (group) group.push(item);
      else itemsByCategory.set(item.category_id, [item]);
    }
    const listedCategories = categories.filter(({ id,merged_into }) => !merged_into && itemsByCategory.has(id));
    if (!listedCategories.length && !tableLabel) {
      menu.innerHTML = '<section class="menu-empty menu-awaiting"><div><h2>Ask us what’s on the menu.</h2>' +
        '<p>Our online menu is being prepared. If you’re at BiLORB, ask your server for today’s food, drinks, and prices.</p>' +
        '<a class="button" href="tel:+2347025479682">Call 0702 547 9682</a></div>' +
        '<img src="/menu-empty.jpg" alt="" width="1440" height="810" loading="lazy"></section>';
      return;
    }
    menu.classList.toggle('table-menu',Boolean(tableLabel));
    menu.innerHTML = (tableLabel ? '<div class="table-order-banner"><div class="guest-table-identity"><span>Ordering for</span><strong>' + text(tableLabel) +
      '</strong></div>' +
      '<div class="guest-table-actions"><button type="button" class="button" id="view-table-order">View order</button>' +
      '<button type="button" class="button outline" id="track-table-order" hidden>Track orders</button>' +
      '<button type="button" class="button outline" id="request-table-bill">Request bill</button></div></div>' +
      '<p class="guest-bill-status" role="status"></p>' +
      '<section class="guest-order-tracker" aria-labelledby="guest-tracker-title" hidden>' +
      '<h2 id="guest-tracker-title" tabindex="-1">Order updates · ' + text(tableLabel) +
      '</h2><ul aria-live="polite"></ul><p role="status"></p></section>' :
      tableToken ? '<p role="status">This table code is unavailable. Ask a staff member for help ordering.</p>' : '') +
      '<div class="menu-controls-start" aria-hidden="true"></div><div class="menu-controls">' +
      '<div class="menu-search-field"><label for="menu-search">Search food and drinks</label>' +
      '<input id="menu-search" type="search" placeholder="Search food and drinks" autocomplete="off"></div>' +
      '<div class="menu-filter-groups"><nav class="menu-links menu-main-groups" aria-label="Menu groups">' +
      Object.entries(menuGroups).filter(([id]) => id !== 'games').map(([id,label]) => '<button type="button" data-menu-group="' + id +
        '" aria-pressed="false" aria-controls="menu-subcategories menu-results">' + guestMenuIcon(id) + '<span>' + text(label) + '</span></button>').join('') +
      '</nav><nav id="menu-subcategories" class="menu-links menu-subcategories" aria-label="Menu subcategories"></nav></div>' +
      '</div><p class="menu-summary" role="status"></p><div class="menu-results" id="menu-results"></div>' +
      (tableLabel ? '<section class="guest-order" aria-labelledby="guest-order-title"><h2 id="guest-order-title" tabindex="-1">Your order</h2>' +
      '<form id="guest-order-form"><p class="guest-order-table">Ordering for <strong>' + text(tableLabel) +
        '</strong></p><ul class="guest-order-items"></ul><p class="guest-order-total"></p><p class="guest-order-unavailable" role="status"></p>' +
        '<button class="button bright" type="submit" disabled>Send order to staff</button></form></section>' : '') +
      (tableLabel ? '<p class="guest-order-status" role="status"></p>' : '');

    const search = select('#menu-search');
    const controls = menu.querySelector('.menu-controls');
    const controlsStart = menu.querySelector('.menu-controls-start');
    const tableBanner = menu.querySelector('.table-order-banner');
    const syncControls = () => {
      menu.style.setProperty('--menu-controls-height', controls.offsetHeight + 'px');
      if (tableBanner) menu.style.setProperty('--table-banner-height', tableBanner.offsetHeight + 'px');
    };
    const controlsObserver = new ResizeObserver(syncControls);
    controlsObserver.observe(controls);
    if (tableBanner) controlsObserver.observe(tableBanner);
    syncControls();

    let swipeStart;
    controls.addEventListener('touchstart', (event) => {
      swipeStart = undefined;
      if (event.touches.length !== 1 || event.target.closest('input')) return;
      const inset = parseFloat(getComputedStyle(controls).top);
      if (controlsStart.getBoundingClientRect().top >= inset - 2) return;
      const { clientX,clientY } = event.touches[0];
      swipeStart = { clientX,clientY,inset };
    },{ passive:true });
    controls.addEventListener('touchcancel', () => { swipeStart = undefined; },{ passive:true });
    controls.addEventListener('touchend', (event) => {
      const start = swipeStart;
      swipeStart = undefined;
      if (!start || event.touches.length || event.changedTouches.length !== 1) return;
      const { clientX,clientY } = event.changedTouches[0];
      const vertical = clientY - start.clientY;
      if (vertical < 48 || vertical < 1.5 * Math.abs(clientX - start.clientX)) return;
      const distance = controlsStart.getBoundingClientRect().top - start.inset;
      if (distance < 0) window.scrollBy({ top:distance - 12,behavior:'instant' });
    },{ passive:true });
    const results = select('.menu-results');
    useMenuPhotoFallbacks(results);
    const summary = select('.menu-summary');
    const filters = select('.menu-subcategories');
    const groupButtons = Array.from(menu.querySelectorAll('[data-menu-group]'));
    const requestedCategory = categoryById.get(new URLSearchParams(location.search).get('category'));
    const linkedCategory = requestedCategory?.merged_into ? categoryById.get(String(requestedCategory.merged_into)) : requestedCategory;
    const firstPopulatedGroup = Object.keys(menuGroups).find(group =>
      listedCategories.some(category => menuGroup(category) === group));
    const requestedGroup = new URLSearchParams(location.search).get('group');
    let activeGroup = linkedCategory && menuGroup(linkedCategory) !== 'games' ? menuGroup(linkedCategory) :
      (requestedGroup !== 'games' && Object.hasOwn(menuGroups,requestedGroup) ? requestedGroup : firstPopulatedGroup ?? 'food');
    let active = linkedCategory && itemsByCategory.has(linkedCategory.id) ? String(linkedCategory.id) : 'all';
    const refreshCart = tableLabel ? setupGuestOrder(menu,items,tableToken,tableLabel,availabilityOf) : null;
    const activeCategories = () => listedCategories.filter(category => menuGroup(category) === activeGroup);

    function renderSubcategories() {
      const visible = activeCategories();
      for (const button of groupButtons) button.setAttribute('aria-pressed',String(button.dataset.menuGroup === activeGroup));
      filters.innerHTML = visible.length ? [
        { id:'all', name:activeGroup === 'shisha-vape-cigars' ? 'All items' : 'All ' + menuGroups[activeGroup].toLowerCase(),
          count:visible.reduce((sum,category) => sum + itemsByCategory.get(category.id).length,0) },
        ...visible.map(category => ({ ...category,count:itemsByCategory.get(category.id).length }))
      ].map(({ id,name,count }) => '<button type="button" data-category="' + text(id) +
        '" aria-pressed="' + (String(id) === active) + '" aria-controls="menu-results">' + text(name) +
        '<span class="menu-category-count" aria-label="' + count + (count === 1 ? ' item' : ' items') + '">' +
        count + '</span></button>').join('') : '';
      filters.hidden = !visible.length;
    }

    function filterMenu() {
      const query = search.value.trim().toLocaleLowerCase();
      const matches = activeCategories()
        .filter((category) => active === 'all' || String(category.id) === active)
        .flatMap(({ id,name }) => itemsByCategory.get(id)
          .filter((item) => [item.name,item.description,item.spice_level,item.allergen_notes,name].join(' ').toLocaleLowerCase().includes(query))
          .map((item) => ({ category:name,item })));
      const count = matches.length;
      summary.textContent = query ? count + (count === 1 ? ' item found' : ' items found') : '';
      updateMenuPage(matches);
    }

    const updateMenuPage = paginate(results,'Menu items',(records) => {
      if (!records.length) {
        const query = search.value.trim();
        const title = query ? 'No items match your search in ' + menuGroups[activeGroup] + '.' :
          'No items listed in ' + menuGroups[activeGroup] + ' yet.';
        const details = query ? 'Try a different search or select another category.' :
          'Please ask a member of staff for the available items and prices.';
        results.innerHTML = '<div class="menu-empty" role="status"><h2>' + title +
          '</h2><p>' + details + '</p><button class="button bright" type="button" data-clear-menu>Clear filters</button></div>';
        return;
      }
      const groups = new Map();
      for (const { category,item } of records) {
        if (!groups.has(category)) groups.set(category,[]);
        groups.get(category).push(item);
      }
      results.innerHTML = Array.from(groups,([category,entries]) =>
        '<section class="menu-category"><h2>' + text(category) + '</h2><ul class="menu-items">' +
        entries.map((item) => {
          const photo = itemPhoto(item,category);
          const availability = availabilityOf(item);
          return '<li class="menu-item" data-menu-item="' + text(item.id) + '">' +
            '<img class="menu-item-photo" src="' + text(photo) + '" data-menu-photo-source="' + text(photo) + '" data-menu-photo-fallback="' +
            text(publishedImage('menu-media',item.photo_path) || menuArtwork(category)) + '" data-menu-photo-artwork="' +
            text(menuArtwork(category)) + '" width="480" height="300" loading="lazy" decoding="async" alt="">' +
            '<div class="menu-item-copy"><h3>' + text(guestMenuName(item.name)) + '</h3>' +
            (item.description ? '<p>' + text(item.description) + '</p>' : '') +
            (item.spice_level ? '<p class="menu-item-detail"><strong>Spice</strong> ' + text(item.spice_level) + '</p>' : '') +
            (item.allergen_notes ? '<p class="menu-item-detail"><strong>Allergens</strong> ' + text(item.allergen_notes) + '</p>' : '') +
            '<p class="menu-item-unavailable"' + (availability ? '' : ' hidden') + '>' + availability + '</p>' +
            '</div>' + (tableLabel ? '<div class="menu-item-order">' : '') +
            '<strong class="menu-price">' + guestPrice.format(item.price) +
              (item.selling_unit && item.selling_unit !== 'each' ? ' / ' + text(item.selling_unit) : '') + '</strong>' +
            (tableLabel ? '<button class="button" type="button" data-order-add="' + text(item.id) +
              '" aria-label="Add ' + text(item.name) + ' to order"' + (availability ? ' disabled' : '') +
              '>Add</button></div>' : '') + '</li>';
        }).join('') +
        '</ul></section>'
      ).join('');
    },10);

    function refreshResults() {
      filterMenu();
      const top = summary.textContent ? summary : results;
      const offset = top.getBoundingClientRect().top - controls.getBoundingClientRect().bottom;
      if (offset < 0) window.scrollBy(0, offset - 12);
    }
    function chooseCategory(category) {
      if (active === category.dataset.category) return;
      active = category.dataset.category;
      for (const control of filters.children) control.setAttribute('aria-pressed', String(control === category));
      refreshResults();
    }
    filters.addEventListener('click', (event) => {
      const category = event.target.closest('button[data-category]');
      if (category) chooseCategory(category);
    });
    for (const button of groupButtons) button.addEventListener('click',() => {
      if (button.dataset.menuGroup === activeGroup) return;
      activeGroup = button.dataset.menuGroup;
      active = 'all';
      renderSubcategories();
      filters.scrollLeft = 0;
      refreshResults();
    });
    results.addEventListener('click', (event) => {
      if (!event.target.closest('[data-clear-menu]')) return;
      search.value = '';
      active = 'all';
      renderSubcategories();
      refreshResults();
      filters.scrollLeft = 0;
      search.focus();
    });
    search.addEventListener('input', filterMenu);
    renderSubcategories();
    filterMenu();

    let availabilityTimer;
    let checkingAvailability = false;
    const itemById = new Map(items.map(item => [String(item.id),item]));
    function updateDisplayedPhotos() {
      for (const card of results.querySelectorAll('[data-menu-item]')) {
        const item = itemById.get(card.dataset.menuItem);
        const photo = itemPhoto(item,categoryNames.get(item.category_id));
        const image = card.querySelector('.menu-item-photo');
        image.dataset.menuPhotoFallback = publishedImage('menu-media',item.photo_path) || image.dataset.menuPhotoArtwork;
        if (image.dataset.menuPhotoSource !== photo) {
          image.dataset.menuPhotoSource = photo;
          image.src = photo;
        }
      }
    }
    let nextPhotoCheck = 0;
    let checkingPhotos = true;
    void initialStockPhotos.then(photos => {
      if (photos) {
        stockPhotos = photos;
        updateDisplayedPhotos();
      }
      nextPhotoCheck = Date.now() + (photos ? 60000 : 15000);
      checkingPhotos = false;
    });
    async function refreshMenuPhotos() {
      if (checkingPhotos || Date.now() < nextPhotoCheck) return;
      checkingPhotos = true;
      try {
        const [photosResult,stockPhotosResult] = await Promise.allSettled([
          publicMenuRows('select=id,photo_path&available=eq.true&order=id'),publicStockPhotos()
        ]);
        if (photosResult.status === 'fulfilled') {
          for (const { id,photo_path } of photosResult.value) {
            const item = itemById.get(String(id));
            if (item) item.photo_path = photo_path;
          }
        }
        if (stockPhotosResult.status === 'fulfilled') stockPhotos = stockPhotosResult.value;
        updateDisplayedPhotos();
      } finally {
        nextPhotoCheck = Date.now() + 60000;
        checkingPhotos = false;
      }
    }
    async function refreshMenuItems() {
      clearTimeout(availabilityTimer);
      if (document.hidden || checkingAvailability) return;
      checkingAvailability = true;
      try {
        void refreshMenuPhotos();
        const states = await rpc('menu_order_states',{}, { token:null });
        orderStateById.clear();
        for (const state of states) orderStateById.set(String(state.id),state);
        hasOrderStates = true;
        for (const card of results.querySelectorAll('[data-menu-item]')) {
          const item = itemById.get(card.dataset.menuItem);
          const availability = availabilityOf(item);
          const badge = card.querySelector('.menu-item-unavailable');
          if (badge.textContent !== availability) {
            badge.textContent = availability;
            badge.hidden = !availability;
          }
          const add = card.querySelector('[data-order-add]');
          if (add) add.disabled = Boolean(availability);
        }
        refreshCart?.();
      } catch {
        // Keep the last known availability. The server checks stock again when orders are sent.
      } finally {
        checkingAvailability = false;
        if (!document.hidden) availabilityTimer = setTimeout(refreshMenuItems,15000);
      }
    }
    availabilityTimer = setTimeout(refreshMenuItems,15000);
    document.addEventListener('visibilitychange',refreshMenuItems);
    window.addEventListener('pagehide',() => clearTimeout(availabilityTimer));
    window.addEventListener('pageshow',(event) => { if (event.persisted) void refreshMenuItems(); });
  } catch (error) {
    console.error(error);
    menu.innerHTML = '<div class="menu-empty" role="status"><h2>The online menu is temporarily unavailable.</h2>' +
      '<p>Ask a member of staff or call <a href="tel:+2347025479682">0702 547 9682</a> for today’s menu.</p></div>';
  } finally {
    menu.setAttribute('aria-busy', 'false');
  }
}
async function loadCustomerReceipt() {
  const view = select('#customer-receipt');
  const token = location.hash.slice(1);
  try {
    const receipt = receiptTokenPattern.test(token) ?
      await rpc('read_customer_receipt',{ receipt_token:token },{ token:null }) : null;
    if (!receipt) {
      view.innerHTML = '<h1>Receipt unavailable</h1><p>Scan the QR code on your receipt or ask BiLORB for help.</p>';
      return;
    }
    const date = new Intl.DateTimeFormat('en-NG',{ dateStyle:'long',timeZone:'UTC' })
      .format(new Date(receipt.business_date + 'T00:00:00Z'));
    view.innerHTML = '<h1>' + (receipt.refund_at ? 'Refunded receipt' : receipt.voided ? 'Voided receipt' : 'Sales receipt') + '</h1>' +
      '<dl class="customer-receipt-meta"><div><dt>Receipt</dt><dd>' + text(receipt.reference) +
      '</dd></div><div><dt>Business date</dt><dd>' + text(date) + '</dd></div>' +
      '<div><dt>Payment</dt><dd>' + text(paymentLabels[receipt.payment] || receipt.payment) + '</dd></div>' +
      (receipt.served_by ? '<div><dt>Served by</dt><dd>' + text(receipt.served_by) + '</dd></div>' : '') +
      (receipt.terminal_name ? '<div><dt>POS terminal</dt><dd>' + text(receipt.terminal_name) + '</dd></div>' : '') +
      (receipt.payment_reference_tail ? '<div><dt>Payment reference</dt><dd>Ending ' + text(receipt.payment_reference_tail) + '</dd></div>' : '') +
      '</dl>' +
      (receipt.items.length ? '<ul class="customer-receipt-items">' + receipt.items.map((item) =>
        '<li><div><strong>' + text(item.name) + '</strong><small>' + text(item.quantity) +
        ' × ' + text(money.format(item.price)) + '</small></div><strong>' +
        text(money.format(item.quantity * item.price)) + '</strong></li>').join('') + '</ul>' : '') +
      '<div class="customer-receipt-tax">' + paymentBreakdown(receipt.split_payments,receipt.discount_amount) + receiptVatRows(receipt.net_subtotal ?? receipt.total,
        receipt.vat_amount,receipt.vat_rate,receipt.vat_mode) + '</div>' +
      '<p class="customer-receipt-total"><strong>' + (receipt.refund_at ? 'Refunded total' : receipt.voided ? 'Voided total' : 'Total paid') +
      '</strong><strong>' + text(money.format(receipt.total)) + '</strong></p>';
  } catch {
    view.innerHTML = '<h1>Receipt temporarily unavailable</h1><p>Try refreshing the page in a moment.</p>';
  } finally {
    view.setAttribute('aria-busy','false');
  }
}

function setupGuestOrder(menu,items,tableToken,tableLabel,availabilityOf) {
  const form = menu.querySelector('#guest-order-form');
  const list = form.querySelector('.guest-order-items');
  const total = form.querySelector('.guest-order-total');
  const send = form.querySelector('[type="submit"]');
  const status = menu.querySelector('.guest-order-status');
  const viewOrder = menu.querySelector('#view-table-order');
  const trackOrder = menu.querySelector('#track-table-order');
  const requestBill = menu.querySelector('#request-table-bill');
  const billStatus = menu.querySelector('.guest-bill-status');
  requestBill.addEventListener('click',async () => {
    requestBill.disabled = true;
    billStatus.textContent = 'Sending your bill request…';
    try {
      await rpc('request_table_bill',{ table_token:tableToken },{ token:null });
      billStatus.textContent = 'Bill requested for ' + tableLabel + '. A member of staff will bring it to your table.';
    } catch (error) {
      requestBill.disabled = false;
      billStatus.textContent = error.message;
    }
  });
  const tracker = menu.querySelector('.guest-order-tracker');
  const trackingKey = 'bilorb-orders:' + tableToken;
  const stateLabels = { pending:'Received', accepted:'Being prepared', ready:'Ready to serve', served:'Served', cancelled:'Cancelled' };
  const isOpen = ({ state }) => ['pending','accepted','ready'].includes(state);
  const pendingKey = trackingKey + ':pending';
  let orders = [];
  let pendingOrder;
  try {
    orders = JSON.parse(sessionStorage.getItem(trackingKey) || '[]');
    const saved = JSON.parse(sessionStorage.getItem(pendingKey) || 'null');
    if (saved?.table_token === tableToken && receiptTokenPattern.test(saved.order_key) &&
      Array.isArray(saved.order_items) && saved.order_items.length) pendingOrder = saved;
  } catch {}
  let trackingTimer;
  let tracking = false;

  function showOrderUpdates(unavailable = false) {
    tracker.hidden = !orders.length;
    trackOrder.hidden = !orders.length;
    const list = tracker.querySelector('ul');
    const orderMarkup = orders.map(({ id,state }) =>
      '<li><span>Order #' + text(id) + '</span><strong data-guest-order-state="' + text(state) + '">' +
      text(stateLabels[state]) + '</strong></li>').join('');
    if (list.innerHTML !== orderMarkup) list.innerHTML = orderMarkup;
    const message = unavailable ? 'Live updates are temporarily unavailable. Retrying automatically.' :
      orders.some(isOpen) ? 'Order status updates automatically while this menu is open.' :
      'Ask a member of staff if you need help with an order.';
    const trackerStatus = tracker.querySelector('p');
    if (trackerStatus.textContent !== message) trackerStatus.textContent = message;
    try { sessionStorage.setItem(trackingKey,JSON.stringify(orders)); } catch {}
  }

  async function refreshOrders() {
    clearTimeout(trackingTimer);
    if (tracking || document.hidden) return;
    const open = orders.filter(isOpen);
    if (!open.length) return;
    tracking = true;
    try {
      const states = await Promise.allSettled(open.map(({ key }) =>
        rpc('read_guest_table_order',{ table_token:tableToken,order_key:key },{ token:null })));
      states.forEach(({ status:result,value },index) => {
        if (result === 'fulfilled' && Object.hasOwn(stateLabels,value) && open[index].state !== value) {
          open[index].state = value;
        }
      });
      showOrderUpdates(states.some(({ status:result,value }) => result !== 'fulfilled' || !Object.hasOwn(stateLabels,value)));
    } finally {
      tracking = false;
      if (!document.hidden && orders.some(isOpen)) {
        trackingTimer = setTimeout(refreshOrders,8000);
      }
    }
  }

  showOrderUpdates();
  trackOrder.addEventListener('click',() => {
    tracker.querySelector('h2').focus();
    void refreshOrders();
  });
  if (orders.length) void refreshOrders();
  document.addEventListener('visibilitychange',refreshOrders);
  window.addEventListener('pageshow',refreshOrders);
  window.addEventListener('pagehide',() => clearTimeout(trackingTimer));
  const byId = new Map(items.map((item) => [String(item.id),item]));
  const cart = new Map();
  const extras = items.filter(item => item.is_extra);
  const extraChoices = document.createElement('details');
  extraChoices.innerHTML = '<summary>Extras and sides</summary><ul class="guest-order-items"></ul>';
  if (extras.length) list.after(extraChoices);
  let sending = false;
  const unavailable = form.querySelector('.guest-order-unavailable');

  function updateTotal() {
    let units = 0;
    let sum = 0;
    for (const [id,quantity] of cart) {
      units += quantity;
      sum += Math.round(Number(byId.get(id).price) * 100) * quantity;
    }
    total.textContent = pendingOrder ? 'Retry to confirm your previous order.' :
      units ? 'Order total ' + money.format(sum / 100) : 'Add items from the menu to get started.';
    viewOrder.textContent = units ? 'View order (' + units + ')' : 'View order';
    if (extras.length) {
      extraChoices.hidden = !units || Boolean(pendingOrder);
      const choices = extraChoices.querySelector('ul');
      const markup = extras.map(item => {
        const availability = availabilityOf(item);
        return '<li><strong>' + text(item.name) + '</strong><span>' + text(money.format(item.price)) +
          '</span><button type="button" class="button" data-order-add="' + text(item.id) + '"' +
          (availability ? ' disabled' : '') + '>' + (availability || 'Add') + '</button></li>';
      }).join('');
      if (choices.innerHTML !== markup) choices.innerHTML = markup;
    }
    const blocked = [...cart.keys()].map(id => byId.get(id)).filter(availabilityOf);
    unavailable.textContent = blocked.length
      ? 'Remove unavailable items to send your order: ' + blocked.map(item => item.name).join(', ') + '.'
      : '';
    send.textContent = pendingOrder ? 'Retry order confirmation' : 'Send order to staff';
    send.disabled = sending || (!pendingOrder && (!cart.size || blocked.length > 0));
  }

  function render() {
    list.innerHTML = Array.from(cart,([id,quantity]) => {
      const item = byId.get(id);
      return '<li><strong>' + text(item.name) + '</strong><span>' + text(money.format(item.price) +
        (item.selling_unit && item.selling_unit !== 'each' ? ' / ' + item.selling_unit : ' each')) + '</span><label>Quantity <input type="number" min="1" max="20" step="1" inputmode="numeric" required value="' +
        quantity + '" data-order-quantity="' + id + '"></label><button type="button" class="button" data-order-remove="' +
        id + '" aria-label="Remove ' + text(item.name) + '">Remove</button></li>';
    }).join('');
    updateTotal();
  }

  viewOrder.addEventListener('click',() => menu.querySelector('#guest-order-title').focus());
  menu.addEventListener('click',(event) => {
    const add = event.target.closest('[data-order-add]');
    const remove = event.target.closest('[data-order-remove]');
    if (!add && !remove) return;
    if (sending || pendingOrder) {
      status.textContent = 'Confirm your previous order before adding or removing items.';
      return;
    }
    const id = add?.dataset.orderAdd ?? remove.dataset.orderRemove;
    if (!byId.has(id)) return;
    if (add) {
      if (availabilityOf(byId.get(id))) return;
      if ((cart.get(id) ?? 0) >= 20 || (!cart.has(id) && cart.size >= 25)) {
        status.textContent = 'An order can include up to 25 different items and 20 of each.';
        return;
      }
      cart.set(id,(cart.get(id) ?? 0) + 1);
    } else cart.delete(id);
    render();
    status.textContent = add ? byId.get(id).name + ' added to your order.' : byId.get(id).name + ' removed.';
    if (remove) menu.querySelector('#guest-order-title').focus({ preventScroll:true });
  });
  form.addEventListener('change',(event) => {
    const id = event.target.dataset.orderQuantity;
    if (sending || pendingOrder || !cart.has(id) || !event.target.validity.valid) return;
    if (cart.get(id) === event.target.valueAsNumber) return;
    cart.set(id,event.target.valueAsNumber);
    updateTotal();
  });
  form.addEventListener('submit',async (event) => {
    event.preventDefault();
    if (sending || (!pendingOrder && (!cart.size || [...cart.keys()].some(id => availabilityOf(byId.get(id)))))) return;
    sending = true;
    const controls = Array.from(form.elements);
    controls.forEach((control) => control.disabled = true);
    status.textContent = 'Sending your order…';
    try {
      pendingOrder ??= {
        table_token:tableToken, order_key:crypto.randomUUID(),
        order_items:Array.from(cart,([id,quantity]) => ({ id:Number(id),quantity,price:Number(byId.get(id).price) }))
      };
      try { sessionStorage.setItem(pendingKey,JSON.stringify(pendingOrder)); } catch {}
      const id = await rpc('submit_table_order',pendingOrder,{ token:null,signal:AbortSignal.timeout(15000) });
      if (!id) throw new Error('The order could not be confirmed. Try sending again.');
      if (!orders.some(({ key }) => key === pendingOrder.order_key)) {
        orders.unshift({ id,key:pendingOrder.order_key,state:'pending' });
      }
      orders = orders.filter((order,index) => index < 5 || isOpen(order));
      cart.clear();
      pendingOrder = undefined;
      render();
      status.textContent = 'Order #' + id + ' sent to staff at ' + tableLabel + '.';
      showOrderUpdates();
      try { sessionStorage.removeItem(pendingKey); } catch {}
      tracker.querySelector('h2').focus();
      void refreshOrders();
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        pendingOrder = undefined;
        try { sessionStorage.removeItem(pendingKey); } catch {}
        status.textContent = error.message;
      } else {
        status.textContent = 'We couldn’t confirm your order. Tap Retry order confirmation to check the same order.';
      }
    } finally {
      sending = false;
      controls.forEach((control) => control.disabled = Boolean(pendingOrder));
      updateTotal();
    }
  });
  render();
  return updateTotal;
}

const button = (label, extra = '') => '<button class="button" ' + extra + '>' + text(label) + '</button>';
const input = (label, name, attributes = '') => '<label>' + text(label) + '<input name="' + name + '" ' + attributes + '></label>';
const option = (value, label) => '<option value="' + text(value) + '">' + text(label) + '</option>';
const dropdown = (label, name, options, id = 'field-' + name) => '<div class="field"><label for="' + id + '">' + text(label) +
  '</label><select id="' + id + '" name="' + name + '" required><option value="">Select</option>' + options.join('') + '</select></div>';
const table = (columns, entries) => entries.length ? '<div class="table-wrap staff-record-table"><table role="table"><thead role="rowgroup"><tr role="row">' +
  columns.map((name) => '<th role="columnheader" scope="col">' + text(name) + '</th>').join('') +
  '</tr></thead><tbody role="rowgroup">' + entries.map((entry) => '<tr role="row">' +
    entry.map((cell,index) => '<td role="cell" data-column="' + text(columns[index] || '') + '">' + cell + '</td>').join('') +
    '</tr>').join('') + '</tbody></table></div>' : '<p>No records to show.</p>';
const dateField = (label, name) => input(label, name, 'type="date" required value="' + localDay() + '"');
const nameField = () => input('Name', 'name', 'maxlength="100" required');
const stockCostField = () => input('Cost price per stock unit (₦)', 'cost_price',
  'type="number" inputmode="decimal" min="0" max="9999999999.99" step="0.01" placeholder="Optional"');
const notesField = () => '<label>Notes <span>(optional)</span><textarea name="notes" maxlength="500" rows="2"></textarea></label>';

const jobWorkspaces = {
  admin: { label:'Admin', title:'Administration overview' },
  manager: { label:'Manager', title:'Manager overview' },
  staff: { label:'General staff', title:'Shift workspace', entries:['Shift update','Issue','Handover'] },
  snooker_attendant: { label:'Snooker attendant', title:'Game House desk', entries:['Table session','Equipment issue','Handover'],
    guidance:'Log snooker table use, equipment issues and handover notes.' },
  cashier: { label:'Cashier', title:'Cashier desk', entries:['Till handover','Payment issue','Handover'],
    guidance:'Record payments in Sales. Use your work log for till handovers and payment issues.' },
  server: { label:'Waitstaff', title:'Table service', entries:['Table service','Guest request','Handover'],
    guidance:'Record service updates and handover notes. The cashier records payments.' },
  cook: { label:'Cook', title:'Kitchen prep', entries:['Prep update','Ingredient shortage','Handover'],
    guidance:'Log prep updates and let the team know about ingredient shortages.' },
  driver: { label:'Driver', title:'Transport desk', entries:['Trip completed','Vehicle issue','Handover'],
    guidance:'Record completed trips, vehicle issues and handover notes.' },
  security: { label:'Security', title:'Security desk', entries:['Patrol update','Incident','Handover'],
    guidance:'Record patrol updates, incidents and handover notes.' },
  bartender: { label:'Bartender', title:'Bar station', entries:['Bar service','Stock shortage','Handover'],
    guidance:'Log bar service updates and flag stock shortages for a manager.' },
  chef: { label:'Chef', title:'Kitchen lead', entries:['Kitchen update','Ingredient shortage','Handover'],
    guidance:'Record kitchen updates, ingredient shortages and shift handovers.' }
};

const quickActionDestinations = {
  addMenu:['Add menu item','Add Menu Item','item'],
  addStock:['Add stock item','Stock Items','add-stock'],
  accounts:['Staff accounts','Staff Accounts'],
  reports:['Business reports','Business Reports'],
  close:['Day close','Day Close'],
  purchases:['Inventory purchases','Inventory Purchases'],
  counts:['Stock counts','Stock Counts'],
  reservations:['Reservation requests','Reservations'],
  stockAlerts:['Stock alerts','Stock Alerts'],
  teamAttendance:['Team attendance','Team Attendance'],
  salaryPayments:['Salary payments','Salary Payments'],
  sale:['Record sale','Sales','sale'],
  pending:['Pending sales','Pending Sales','pending-sales-heading'],
  saleHistory:['Sales history','Sales History'],
  book:['Book customer order','Sales','sale'],
  serviceOrders:['Take a table order','Service Orders','service-order'],
  tableBills:['Table bills','Service Orders'],
  bookings:['Pending bookings','Pending Bookings',
    'pending-sales-heading'],
  myTableOrders:['My table orders','My Table Orders'],
  myTransactions:['My transactions','My Transactions'],
  orders:['Table orders','Table Orders'],
  billRequests:['Bill requests','Bill Requests','bill-requests'],
  attendance:['Check in or out','Attendance'],
  attendanceHistory:['My shift history','Attendance History'],
  messages:['Message inbox','Messages'],
  newMessage:['New message','New Message'],
  pay:['My pay','Payroll'],
  paymentDetails:['Payment details','Payment Details'],
  work:['Work log','Work Log','job-log'],
  workHistory:['Work history','Work History'],
  kitchen:['Kitchen log','Work Log','job-log'],
  kitchenOrders:['Kitchen orders','Kitchen Orders'],
  kitchenHistory:['Kitchen order history','Kitchen Order History'],
  foodTransactions:['Food transactions','Food Transactions','kitchen-transaction-filters'],
  kitchenStock:['Kitchen stock','Kitchen Stock'],
  kitchenStockHistory:['Kitchen stock history','Kitchen Stock History'],
  foodMenu:['Food menu','Food Menu'],
  bar:['Bar log','Work Log','job-log'],
  patrol:['Patrol & incidents','Work Log','job-log'],
  trips:['Trip log','Work Log','job-log'],
  snooker:['Game House','Game House']
};

const quickActionIcons = {
  dashboard:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  addMenu:'<path d="M4 19V5a2 2 0 0 1 2-2h10v5M4 19a2 2 0 0 0 2 2h14M4 19a2 2 0 0 1 2-2h4M15 12h8m-4-4v8"/>',
  addStock:'<path d="m3 7 9-4 9 4-9 4-9-4Zm0 0v10l9 4 3-1m-3-9v10m9-14v5m-2 2v8m-4-4h8"/>',
  accounts:'<circle cx="9" cy="8" r="3"/><path d="M3 21v-2a6 6 0 0 1 12 0v2m2-16a3 3 0 0 1 0 6m1 3a5 5 0 0 1 4 5v2"/>',
  reports:'<path d="M3 3v18h18M8 16v-4m5 4V7m5 9V4"/>',
  close:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 6 2 2 5-5"/>',
  purchases:'<path d="M3 4h2l2 11h12l2-8H6m1 8-2 3h14"/><circle cx="8" cy="21" r="1"/><circle cx="18" cy="21" r="1"/>',
  counts:'<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V2h6v2M9 10l1 1 2-2m-3 6 1 1 2-2m3-4h1m-1 5h1"/>',
  reservations:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 4h2m4 0h2m-8 3h2"/>',
  password:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  stockAlerts:'<path d="M4 10a8 8 0 0 1 16 0v5l2 3H2l2-3v-5Zm5 11h6m-3-16v5m0 3h.01"/>',
  teamAttendance:'<circle cx="8" cy="7" r="3"/><path d="M2 20v-2a6 6 0 0 1 10-4m4-10a3 3 0 0 1 0 6"/><circle cx="17" cy="17" r="5"/><path d="M17 14v3l2 1"/>',
  salaryPayments:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20m-15 5h4m5 0h2"/>',
  sale:'<path d="M4 3h16v18l-4-2-4 2-4-2-4 2V3Zm4 5h8m-8 4h4m3 3h4m-2-2v4"/>',
  pending:'<path d="M4 3h14v9M4 3v18l4-2 4 2h1M8 7h6m-6 4h4"/><circle cx="18" cy="17" r="5"/><path d="M18 14v3l2 1"/>',
  saleHistory:'<path d="M4 3h11v10M4 3v17l4-2 4 2m-4-13h4m-4 4h4"/><circle cx="18" cy="17" r="5"/><path d="M18 14v3l2 1"/>',
  book:'<rect x="4" y="4" width="16" height="17" rx="2"/><path d="M8 4V2h8v2m-8 7h8m-4-4v8"/>',
  serviceOrders:'<path d="M3 15h18m-16 0a7 7 0 0 1 14 0M12 5V3M2 19h20m-10-8v1"/>',
  tableBills:'<path d="M5 3h14v18l-3-2-4 2-4-2-3 2V3Zm4 5h6m-6 4h6m-6 4h3"/>',
  bookings:'<rect x="3" y="4" width="14" height="17" rx="2"/><path d="M7 4V2h6v2M7 9h6m-6 4h4"/><circle cx="18" cy="17" r="5"/><path d="M18 14v3l2 1"/>',
  myTableOrders:'<path d="M4 6h16v4H4zM6 10v11m12-11v11m-12-5h12M9 3h6"/>',
  myTransactions:'<path d="M3 7h17l-4-4m4 4-4 4M21 17H4l4-4m-4 4 4 4"/>',
  orders:'<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V2h6v2M9 9h6m-6 4h6m-6 4h6"/>',
  billRequests:'<path d="M4 3h15v11M4 3v18l4-2 4 2m-4-14h7m-7 4h4"/><circle cx="18" cy="17" r="5"/><path d="M18 14v.5m-1.6.8c0-1.2 3.2-1.2 3.2 0 0 1-1.6 1-1.6 2m0 2h.01"/>',
  attendance:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2m-9 5 2-2"/>',
  attendanceHistory:'<path d="M3 12a9 9 0 1 1 2 6m-2-6V5m0 7h7m2-5v5l3 2"/>',
  messages:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
  newMessage:'<path d="M20 12v7H3V5h10m-10 2 9 6m3-6h8m-4-4v8"/>',
  pay:'<path d="M3 7h17a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 0 15-4v4m4 6h-6a2 2 0 0 0 0 4h6"/>',
  paymentDetails:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18m-14 6h4m5 0h2m-11 3h7"/>',
  work:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 3v18m4-14h4m-4 4h4m-4 4h4"/>',
  workHistory:'<path d="M4 3h13v9M4 3v18h8M8 7h5m-5 4h3"/><circle cx="18" cy="17" r="5"/><path d="M18 14v3l2 1"/>',
  kitchen:'<path d="M4 14h16l-1 7H5l-1-7Zm2 0a4 4 0 0 1 2-7 4 4 0 0 1 8 0 4 4 0 0 1 2 7M8 17h8"/>',
  kitchenOrders:'<path d="M3 16h18m-16 0a7 7 0 0 1 14 0M12 6V3M2 20h20"/>',
  kitchenHistory:'<path d="M2 15h12M4 15a6 6 0 0 1 12-2M10 6V3M2 19h10"/><circle cx="18" cy="17" r="5"/><path d="M18 14v3l2 1"/>',
  foodTransactions:'<path d="M4 3v7m3-7v7m3-7v7M4 8h6M7 10v11m10-18c-3 2-4 6-4 10h4m0-10v18"/>',
  kitchenStock:'<path d="M3 8h18v13H3zM2 3h20v5H2zM9 12h6m-6 4h6"/>',
  kitchenStockHistory:'<path d="M3 7h13M3 3h16v9M3 7v14h10m-6-10h5m-5 4h4"/><circle cx="18" cy="17" r="5"/><path d="M18 14v3l2 1"/>',
  foodMenu:'<path d="M5 3h14v18H5zM9 7h6m-6 4h6m-6 4h4"/>',
  bar:'<path d="M4 3h16l-8 9-8-9Zm8 9v8m-5 1h10m-9-14h8"/>',
  patrol:'<path d="M12 3 3 7v5c0 5 5 8 9 10 4-2 9-5 9-10V7l-9-4Zm-4 9 3 3 5-6"/>',
  trips:'<path d="m4 14 2-6h12l2 6M3 14h18v5H3zM6 19v2m12-2v2M7 16h2m6 0h2"/>',
  snooker:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 10h.01m-2 4h4"/>'
};

function quickActionIcon(key) {
  return '<svg class="quick-action-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    quickActionIcons[key] + '</svg>';
}

function workspaceQuickActions(role, canOpen) {
  const priorities = {
    admin:['addMenu','addStock','accounts','reports','close','salaryPayments','stockAlerts','attendance'],
    deputy_administrator:['accounts','addMenu','addStock','close','salaryPayments','reports','teamAttendance','attendance'],
    manager:['reports','close','addStock','purchases','counts','teamAttendance','stockAlerts','attendance'],
    cashier:['sale','pending','tableBills','saleHistory','orders','billRequests','attendance','messages'],
    server:['serviceOrders','myTableOrders','book','bookings','myTransactions','orders','attendance','messages'],
    staff:['attendance','reservations','orders','billRequests','work','messages','pay'],
    cook:['kitchen','attendance','messages','workHistory','pay','newMessage'],
    chef:['kitchenOrders','kitchenHistory','foodTransactions','kitchenStock','foodMenu','attendance','kitchenStockHistory','attendanceHistory'],
    bartender:['bar','attendance','messages','workHistory','pay','newMessage'],
    security:['patrol','attendance','messages','workHistory','pay','newMessage'],
    driver:['trips','attendance','messages','workHistory','pay','newMessage'],
    snooker_attendant:['snooker','attendance','messages','workHistory','pay','newMessage']
  };
  const limit = Math.max(6,priorities[role]?.length || 6);
  const candidates = [...(priorities[role] ?? []),'attendance','messages','work','pay',
    'attendanceHistory','newMessage','paymentDetails','saleHistory','reservations','orders','accounts'];
  const destinations = new Set();
  return candidates.filter(key => {
    const [,view] = quickActionDestinations[key];
    if (!canOpen(view) || destinations.has(view)) return false;
    destinations.add(view);
    return true;
  }).slice(0,limit);
}

function createStaffNotificationBell(openDestination) {
  const bell = select('#staff-notification-bell');
  const badge = select('#staff-notification-count');
  const dialog = select('#staff-notification-dialog');
  const list = select('#staff-notification-list');
  const status = select('#staff-notification-status');
  const noticeSearch = select('#staff-notification-search');
  const noticeSearchResults = select('#staff-notification-search-results');
  function filterNoticePage() {
    const words = noticeSearch.value.normalize('NFKC').trim().toLocaleLowerCase().split(/\s+/);
    let count = 0;
    for (const row of list.children) {
      const value = row.textContent.normalize('NFKC').toLocaleLowerCase();
      row.hidden = !words.every(word => value.includes(word));
      if (!row.hidden) count++;
    }
    noticeSearchResults.hidden = !noticeSearch.value.trim();
    noticeSearchResults.textContent = count ? count + (count === 1 ? ' match' : ' matches') : 'No matching notifications on this page.';
  }
  noticeSearch.addEventListener('input',filterNoticePage);
  const markAll = dialog.querySelector('[data-notice-command="read-all"]');
  const newer = dialog.querySelector('[data-notice-command="newer"]');
  const older = dialog.querySelector('[data-notice-command="older"]');
  const dateFormat = new Intl.DateTimeFormat('en-NG',{ dateStyle:'medium',timeStyle:'short',timeZone:'Africa/Lagos' });
  let accountId;
  let timer;
  let request = 0;
  let items = [];
  let cursors = [null];
  let lastRender = '';
  let busy = false;

  function updateBadge(unread) {
    badge.hidden = unread < 1;
    badge.textContent = unread > 99 ? '99+' : String(unread);
    bell.setAttribute('aria-label',unread ? 'Notifications, ' + unread + ' unread' : 'Notifications');
    markAll.disabled = busy || unread < 1;
  }

  async function refresh() {
    clearTimeout(timer);
    if (!accountId || document.hidden) return;
    const load = ++request;
    const open = dialog.open;
    const cursor = cursors.at(-1);
    try {
      const result = await rpc('staff_notification_inbox',{
        before_time:cursor?.updated_at ?? null,before_id:cursor?.id ?? null,summary_only:!open
      });
      if (load !== request || !accountId || accountId !== session?.user.id) return;
      updateBadge(result.unread);
      if (!open) return;
      items = result.items.slice(0,20);
      newer.hidden = cursors.length === 1;
      older.hidden = result.items.length <= 20;
      const message = items.length ? result.unread + (result.unread === 1 ? ' unread notification' : ' unread notifications') :
        'No notifications on this page.';
      if (status.textContent !== message) status.textContent = message;
      const signature = JSON.stringify(items);
      if (lastRender === signature) return;
      lastRender = signature;
      const focused = document.activeElement?.closest('[data-notice-id]');
      const focusedId = focused?.dataset.noticeId;
      const focusedCommand = document.activeElement?.dataset?.noticeCommand;
      list.innerHTML = items.map(notice => '<li class="staff-notification-item" data-notice-id="' + text(notice.id) +
        '" data-unread="' + !notice.read_at + '" data-urgent="' + notice.urgent + '"><div>' +
        (notice.urgent ? '<span class="staff-notification-priority">Priority</span>' : '') +
        '<strong>' + text(notice.title) + '</strong>' +
        (!notice.read_at ? '<span class="staff-notification-unread">Unread</span>' : '') +
        '</div><time datetime="' + text(notice.updated_at) + '">' + text(dateFormat.format(new Date(notice.updated_at))) +
        '</time><p>' + (notice.event_count > 1 ? text(notice.event_count + ' updates · Latest: ') : '') +
        text(notice.detail) + '</p><div>' +
        '<button type="button" class="button" data-notice-command="open">Open section</button>' +
        (!notice.read_at ? '<button type="button" class="button" data-notice-command="read">Mark read</button>' : '') +
        '</div></li>').join('');
      filterNoticePage();
      if (focusedId && focusedCommand) {
        const row = Array.from(list.children).find(element => element.dataset.noticeId === focusedId);
        const controls = row && Array.from(row.querySelectorAll('[data-notice-command]'));
        (controls?.find(control => control.dataset.noticeCommand === focusedCommand) || controls?.[0])?.focus({ preventScroll:true });
      }
    } catch {
      if (load !== request || !accountId) return;
      updateBadge(0);
      if (dialog.open) {
        items = [];
        lastRender = '';
        list.replaceChildren();
        newer.hidden = older.hidden = true;
        status.textContent = 'Notifications are temporarily unavailable.';
      }
    } finally {
      if (load === request && accountId && !document.hidden) timer = setTimeout(refresh,12000);
    }
  }

  function stop() {
    request++;
    accountId = undefined;
    busy = false;
    clearTimeout(timer);
    bell.hidden = true;
    updateBadge(0);
    cursors = [null];
    items = [];
    lastRender = '';
    list.replaceChildren();
    status.textContent = '';
    if (dialog.open) dialog.close();
  }

  bell.addEventListener('click',() => {
    if (!accountId || dialog.open) return;
    cursors = [null];
    noticeSearch.value = '';
    noticeSearchResults.hidden = true;
    status.textContent = 'Loading notifications…';
    dialog.showModal();
    bell.setAttribute('aria-expanded','true');
    void refresh();
  });
  dialog.addEventListener('close',() => {
    bell.setAttribute('aria-expanded','false');
    items = [];
    lastRender = '';
    list.replaceChildren();
    if (accountId && !dialog.open) void refresh();
  });
  dialog.addEventListener('click',async event => {
    const control = event.target.closest('[data-notice-command]');
    if (!control || !accountId) return;
    const command = control.dataset.noticeCommand;
    if (command === 'close') { dialog.close(); return; }
    if (busy) return;
    if (command === 'older' || command === 'newer') {
      if (command === 'older' && items.length) cursors.push(items.at(-1));
      else if (cursors.length > 1) cursors.pop();
      void refresh();
      dialog.scrollTop = 0;
      return;
    }
    const notice = items.find(item => String(item.id) === control.closest('[data-notice-id]')?.dataset.noticeId);
    if (!notice && command !== 'read-all') return;
    const owner = accountId;
    busy = true;
    markAll.disabled = true;
    control.disabled = true;
    try {
      const updated = notice
        ? await rpc('read_staff_notification',{ notice_id:notice.id,seen_events:notice.event_count })
        : await rpc('read_all_staff_notifications',{});
      if (owner !== accountId || !dialog.open) return;
      if (notice && !updated) {
        await refresh();
        status.textContent = 'This notification changed or is no longer available.';
        return;
      }
      if (command === 'open') {
        dialog.close();
        await openDestination(notice);
      }
    } catch {
      if (owner === accountId && dialog.open) status.textContent = 'Could not update notifications. Try again.';
    } finally {
      if (owner === accountId) {
        busy = false;
        if (control !== markAll) control.disabled = false;
        if (dialog.open) void refresh();
      }
    }
  });
  document.addEventListener('visibilitychange',() => {
    if (document.hidden) {
      clearTimeout(timer);
      request++;
    } else if (accountId) void refresh();
  });

  return {
    start(id) {
      stop();
      accountId = id;
      bell.hidden = false;
      void refresh();
    },
    stop
  };
}

async function staffDashboard() {
  const login = select('#login');
  const chooser = select('#staff-role-chooser');
  const switchRole = select('#staff-switch-role');
  const passwordInput = select('#team-password');
  const passwordToggle = select('#password-toggle');
  if (passwordInput && passwordToggle) {
    function showPassword(visible) {
      passwordInput.type = visible ? 'text' : 'password';
      passwordToggle.textContent = visible ? 'Hide password' : 'Show password';
    }
    passwordToggle.hidden = false;
    passwordToggle.addEventListener('click', () => showPassword(passwordInput.type === 'password'));
    login.addEventListener('reset', () => showPassword(false));
  }
  const status = select('#staff-status');
  const dismissToast = select('#dismiss-staff-toast');
  let toastTimer;
  const clearToast = () => {
    clearTimeout(toastTimer);
    status.textContent = '';
    delete status.dataset.tone;
  };
  dismissToast.addEventListener('click',clearToast);
  new MutationObserver(() => {
    clearTimeout(toastTimer);
    const message = status.textContent.trim();
    dismissToast.hidden = !message;
    if (message && status.dataset.tone !== 'error') {
      toastTimer = setTimeout(() => {
        if (document.activeElement !== dismissToast) clearToast();
      },5000);
    }
  }).observe(status,{ childList:true,characterData:true,subtree:true });
  const panel = select('#panel');
  const tabs = select('#tabs');
  const menuToggle = select('#team-menu-toggle');
  const currentSection = select('#team-current-section');
  const sectionSearch = select('#team-section-search');
  menuToggle.addEventListener('click',() => {
    const opening = menuToggle.getAttribute('aria-expanded') !== 'true';
    menuToggle.setAttribute('aria-expanded',String(opening));
    if (opening) {
      menuToggle.scrollIntoView({ block:'nearest' });
      tabs.querySelector('[aria-current="page"]')?.closest('details')?.setAttribute('open','');
      tabs.scrollTop = 0;
    }
  });
  select('.team-navigation').addEventListener('keydown',(event) => {
    if (event.key !== 'Escape' || menuToggle.getAttribute('aria-expanded') !== 'true' || !menuToggle.getClientRects().length) return;
    event.preventDefault();
    menuToggle.setAttribute('aria-expanded','false');
    menuToggle.focus();
  });
  const sectionSearchStatus = select('#team-search-status');
  const logout = select('#logout');
  const dashboard = select('#dashboard');
  let orderQueueTimer;
  let pendingSalesTimer;
  const identity = select('#identity');
  const shortcuts = select('#staff-shortcuts');
  let navigationRequest = 0;
  const confirmation = select('#staff-confirmation');
  const removal = select('#staff-removal');
  const removalForm = select('#staff-removal-form');
  const removalStatus = select('#staff-removal-status');
  const removalRecipient = select('#staff-removal-recipient');
  let staffRemoval;
  let removingStaff = false;
  select('#staff-removal-cancel').addEventListener('click',() => removal.close());
  removal.addEventListener('cancel',event => {
    if (removingStaff) event.preventDefault();
  });
  removalForm.elements.handling.addEventListener('change',() => {
    const choice = removalForm.elements.handling.value;
    const permanent = staffRemoval?.permanent;
    removalRecipient.hidden = removalForm.elements.recipient.disabled = choice !== 'transfer';
    removalForm.elements.recipient.required = choice === 'transfer';
    select('#staff-removal-detail').textContent = (permanent ? {
      keep:'The sign-in will be permanently deleted and cannot be reinstated. Existing sales, receipts and assignments will be retained.',
      transfer:'Sales attribution and eligible open orders and bills will transfer to the selected staff member. The recipient must have the required roles. Closed business days must be reopened first.',
      clear:'Related sales, including those shared with another cashier or waitstaff member, and receipts will be permanently removed. Stock will be restored and unfinished orders and bills cancelled. Closed business days must be reopened first. Audit and payroll records remain.'
    } : {
      keep:'The account will lose access and any open shift will close. Records and assignments stay as they are.',
      transfer:'The recipient takes eligible open orders and payment work. Finalized transactions keep their original staff names. A replacement cashier must be on shift.',
      clear:'Open orders and pending bills are cancelled. Served orders and finalized transactions are kept. A cashier can pick up any served order that still needs payment.'
    })[choice];
    removalStatus.textContent = '';
  });
  submit(removalForm,removalStatus,async ({ handling,recipient,confirmed_name }) => {
    const pending = staffRemoval;
    if (!pending || pending.request !== generation || !session) return;
    removingStaff = true;
    const back = select('#staff-removal-cancel');
    back.disabled = true;
    try {
      if (pending.permanent) {
        const previous = pending.preview.removal;
        const auth = await getStaffSession();
        const response = await fetch('/api/staff-permanent-removal',{ method:'POST',
          headers:{ Authorization:'Bearer ' + auth.access_token,'Content-Type':'application/json',...workspaceHeader() },
          body:JSON.stringify({ target:pending.person.id,handling:previous?.handling || handling,
            recipient:previous?.recipient || recipient || null,confirmed_name,reviewed:pending.preview }) });
        const result = await response.json().catch(() => null);
        if (response.status === 404 || response.status === 405) {
          throw new Error('The permanent deletion endpoint is unavailable on this deployment. Deploy the latest website and retry.');
        }
        if (!response.ok || typeof result?.message !== 'string') {
          throw new Error(result?.message || 'The server could not confirm permanent deletion (HTTP ' + response.status + '). Refresh Archived Staff before retrying.');
        }
        if (pending.request !== generation || !session) return;
        removal.close();
        staffRemoval = undefined;
        await show(current,result.message || 'Staff account permanently deleted.');
        return;
      }
      await rpc('remove_staff_account',{
        target:pending.person.id,handling,recipient:recipient || null,confirmed_name,reviewed:pending.preview
      });
      if (pending.request !== generation || !session) return;
      removal.close();
      staffRemoval = undefined;
      await show(current,{
        keep:'Staff account archived. Records kept.',
        transfer:'Staff account archived and open work transferred.',
        clear:'Staff account archived and unfinished work cleared.'
      }[handling]);
    } catch (error) {
      if (pending.request === generation && session && (pending.permanent || /changed.*preview/i.test(error.message))) {
        const preview = await rpc(pending.permanent ? 'preview_permanent_staff_removal' : 'preview_staff_removal',{ target:pending.person.id }).catch(() => null);
        if (preview && pending.request === generation && session) {
          populateStaffRemoval(pending.person,pending.people,preview,pending.permanent);
          const choice = removalForm.elements.handling;
          if (!choice.disabled && Array.from(choice.options).some(item => item.value === handling && !item.disabled)) {
            choice.value = handling;
            choice.dispatchEvent(new Event('change'));
            const picker = removalForm.elements.recipient;
            if (handling === 'transfer' && Array.from(picker.options).some(item => item.value === recipient)) {
              picker.value = recipient;
            }
          }
          removalForm.elements.confirmed_name.value = confirmed_name;
        }
      }
      throw error;
    } finally {
      removingStaff = false;
      back.disabled = false;
    }
  });
  function populateStaffRemoval(person,people,preview,permanent = false) {
    staffRemoval = { person,people,preview,permanent,request:generation };
    removalForm.reset();
    const handling = removalForm.elements.handling;
    handling.disabled = false;
    handling.closest('label').firstChild.textContent = permanent ? 'Sales and unfinished work' : 'Unfinished work';
    const labels = permanent ? ['Keep sales and orders','Transfer sales and open work','Clear sales and unfinished work'] :
      ['Keep records as they are','Transfer open work to another staff member','Clear unfinished orders and bills'];
    for (const [index,label] of labels.entries()) handling.options[index].textContent = label;
    removalForm.querySelector('[type=submit]').textContent = permanent ? 'Permanently delete staff' : 'Delete staff account';
    select('#staff-removal-title').textContent = (permanent ? 'Permanently delete ' : 'Delete staff account for ') + person.name;
    select('#staff-removal-summary').textContent =
      (permanent ? (preview.sales?.length || 0) + ' recorded sales · ' : '') +
      preview.orders.length + ' open orders · ' + preview.served.length + ' served orders awaiting payment · ' +
      preview.bills.length + ' pending bills · ' + preview.shifts.length + ' open shifts';
    const matches = people.filter(candidate => candidate.id !== person.id && candidate.status === 'active' &&
      (!(preview.cashier_needed || preview.sales_cashier_needed) || assignedWorkspaces(candidate).includes('cashier')) &&
      (!(preview.waitstaff_needed || preview.sales_waitstaff_needed) || assignedWorkspaces(candidate).includes('server')));
    removalForm.elements.recipient.innerHTML = option('','Choose a staff member') +
      matches.map(candidate => option(candidate.id,candidate.name)).join('');
    removalForm.elements.handling.querySelector('[value="transfer"]').disabled =
      matches.length === 0 || preview.orders.length + preview.served.length + preview.bills.length + (preview.sales?.length || 0) === 0;
    if (permanent && preview.removal) {
      const previous = preview.removal;
      removalForm.elements.handling.querySelector('[value="transfer"]').disabled = false;
      removalForm.elements.handling.value = previous.handling;
      removalForm.elements.handling.disabled = true;
      if (previous.recipient && !matches.some(candidate => candidate.id === previous.recipient)) {
        removalForm.elements.recipient.insertAdjacentHTML('beforeend',option(previous.recipient,'Previously selected staff member'));
      }
      removalForm.elements.recipient.value = previous.recipient || '';
    }
    removalForm.elements.handling.dispatchEvent(new Event('change'));
    if (permanent && preview.removal) removalForm.elements.recipient.disabled = true;
  }
  const notificationBell = createStaffNotificationBell(async notice => {
    if (notice.destination === 'orders' || notice.destination === 'bills') orderQueueFilter = '';
    const destination = {
      payroll:['Payroll'], menu:[staffWorkspace === 'chef' ? 'Food Menu' : admin() || managerCan('menu') ? 'Menu Management' :
        staffWorkspace === 'cashier' || staffWorkspace === 'server' ? 'Sales' : handlesSales() ? 'Sales History' : handlesOrders() ? 'Table Orders' : 'Dashboard'],
      'sales-history':['Sales History'], 'discount-approvals':['Discount Approvals'], 'refund-requests':['Refund Requests'],
      'pending-sales':[staffWorkspace === 'cashier' ? 'Pending Sales' : staffWorkspace === 'server' ? 'Pending Bookings' : 'Dashboard','pending-sales-heading'],
      dashboard:['Dashboard'], stock:[notice.kind === 'stock-received' && managerCan('inventory_purchases') ?
        'Purchases & Suppliers' : staffWorkspace === 'chef' ? 'Kitchen Stock' : 'Stock Management'], orders:['Table Orders'], bills:['Bill Requests','bill-requests'],
      access:[admin() || managerCan('accounts') ? 'Staff Accounts' : 'Dashboard'],
      reservations:['Reservations'], messages:['Messages'], attendance:['Attendance'],
      'stock-losses':['Stock Loss Reports','stock_losses-heading'], 'stock-counts':['Stock Counts','stock-count-heading'],
      cash:['Cash Reconciliation','cash-reconciliation-heading'], corrections:['Purchase Corrections','purchase-corrections-heading'],
      'day-close':['Day Close','business-day-close-heading'],
      'game-house':['Game House'], 'kitchen-orders':['Kitchen Orders'], 'kitchen-stock':['Kitchen Stock'], 'service-orders':[staffWorkspace === 'server' ? 'My Table Orders' : 'Service Orders']
    }[notice.destination];
    if (!destination || !session) return;
    let [view,anchor] = destination;
    if (notice.destination === 'reservations' && /^\d+$/.test(notice.reference) && handlesReservations()) {
      const request = generation;
      const [booking] = await rows('reservations','select=status,visit_date&id=eq.' + encodeURIComponent(notice.reference)).catch(() => []);
      if (request !== generation || !session) return;
      if (booking?.status === 'confirmed') view = booking.visit_date >= localDay() ? 'Confirmed Reservations' : 'Reservation History';
      else if (['declined','cancelled'].includes(booking?.status)) view = 'Reservation History';
    }
    if (!canOpenSection(view)) view = 'Dashboard';
    await navigate(view);
    if (!session || current !== view) return;
    if (['orders','reservations'].includes(notice.destination)) {
      const search = panel.querySelector(notice.destination === 'orders' ? '[name="table_order_search"]' : '[name="reservation_search"]');
      if (search && /^\d+$/.test(notice.reference)) {
        search.value = '#' + notice.reference;
        search.dispatchEvent(new Event('input'));
      }
    }
      if (notice.destination === 'payroll' && managerCan('payroll_payments')) {
      const picker = panel.querySelector('[name="payroll-staff"]');
      if (picker && Array.from(picker.options).some(option => option.value === notice.reference)) {
        picker.value = notice.reference;
        picker.dispatchEvent(new Event('change'));
      }
    }
    if (['cash','day-close'].includes(notice.destination) && /^\d{4}-\d{2}-\d{2}$/.test(notice.reference)) {
      const date = panel.querySelector(notice.destination === 'cash' ?
        '#cash-reconcile [name="day_to_check"]' : '#business-day-close-form [name="day_to_check"]');
      if (date) {
        date.value = notice.reference;
        date.dispatchEvent(new Event('change'));
      }
    }
    const target = anchor && document.getElementById(anchor);
    if (target && panel.contains(target)) {
      target.tabIndex = -1;
      target.focus({ preventScroll:true });
      target.scrollIntoView({ block:'start' });
    }
  });
  const storageKey = 'bilorb:staff-session:' + config.url;
  const readSession = () => {
    try { return JSON.parse(localStorage.getItem(storageKey)); }
    catch { return null; }
  };
  const saveSession = (auth) => {
    session = auth && {
      access_token:auth.access_token, refresh_token:auth.refresh_token,
      expires_at:auth.expires_at ?? Math.floor(Date.now() / 1000) + (auth.expires_in ?? 3600),
      user:{ id:auth.user.id }
    };
    try {
      if (session?.refresh_token) localStorage.setItem(storageKey, JSON.stringify(session));
      else localStorage.removeItem(storageKey);
    } catch { /* The current tab can still use its in-memory session. */ }
  };
  const withSessionLock = (work) => navigator.locks ? navigator.locks.request(storageKey,work) : work();

  function showSignIn(message) {
    resetShiftAccess();
    if (removal.open) removal.close();
    staffRemoval = undefined;
    clearToast();
    clearTimeout(orderQueueTimer);
    clearTimeout(pendingSalesTimer);
    if (confirmation.open) confirmation.close('cancel');
    stopOrderAlerts();
    notificationBell.stop();
    navigationRequest++;
    generation++;
    if (history.state?.staffSection) history.replaceState(null,'');
    session = null;
    staffWorkspace = null;
    select('#chef-footer-menu').hidden = true;
    profile = undefined;
    chooser.hidden = true;
    switchRole.hidden = true;
    login.hidden = false;
    dashboard.hidden = true;
    logout.hidden = true;
    panel.replaceChildren();
    identity.hidden = true;
    shortcuts.hidden = true;
    for (const element of identity.querySelectorAll('.staff-identity-initials,.staff-identity-name,.staff-identity-role,.staff-identity-email')) {
      element.textContent = '';
    }
    status.textContent = message;
  }

  async function refreshSession() {
    if (!session) throw new Error('Sign in to continue.');
    const saved = readSession();
    const auth = saved?.user?.id === session.user.id ? saved : session;
    if (!auth.refresh_token || auth.expires_at > Date.now() / 1000 + 60) return auth;
    try {
      const renewed = await api('/auth/v1/token?grant_type=refresh_token',{
        method:'POST', token:null, body:{ refresh_token:auth.refresh_token }
      });
      if (saved && readSession()?.refresh_token !== saved.refresh_token) {
        const latest = readSession();
        if (latest?.user?.id === auth.user.id) return latest;
        throw new Error('Sign in to continue.');
      }
      saveSession(renewed);
      return renewed;
    } catch (error) {
      if ([400,401,403].includes(error.status) && (!saved || readSession()?.refresh_token === saved.refresh_token)) {
        saveSession(null);
        showSignIn('Your session ended. Sign in again to continue.');
      }
      throw error;
    }
  }
  getStaffSession = () => withSessionLock(refreshSession);
  window.addEventListener('storage', (event) => {
    if ((event.key === storageKey || event.key === null) && session &&
        readSession()?.user?.id !== session.user.id) showSignIn('Signed out on this device.');
  });
  let profile, current, generation = 0, programmeDay, payrollStaff, payrollMonth, lastSaleId, recipeMenuId, inventoryFilter = 'all';
  const collapsedDashboardGroups = new Set();
  let orderQueueFilter = '';
  function confirmAction(title, detail, label, destructive = true) {
    if (confirmation.open || !session) return Promise.resolve(false);
    const request = generation;
    confirmation.dataset.destructive = String(destructive);
    confirmation.querySelector('#confirmation-title').textContent = title;
    confirmation.querySelector('#confirmation-detail').textContent = detail;
    confirmation.querySelector('.confirmation-accept').textContent = label;
    confirmation.returnValue = 'cancel';
    return new Promise((resolve) => {
      confirmation.showModal();
      confirmation.addEventListener('close',() => {
        resolve(confirmation.returnValue === 'confirm' && request === generation && Boolean(session));
      },{ once:true });
    });
  }
  function saleWorkflowDialog(title,detail,fields,label) {
    const request = generation;
    const dialog = document.createElement('dialog');
    dialog.className = 'staff-confirmation';
    dialog.setAttribute('aria-label',title);
    dialog.innerHTML = '<form method="dialog"><h2>' + text(title) + '</h2><p>' + text(detail) + '</p>' +
      '<div class="staff-menu-fields">' + fields + '</div><div class="confirmation-actions">' +
      '<button class="button confirmation-cancel" type="button">Go back</button><button class="button confirmation-accept" type="submit">' + text(label) + '</button></div></form>';
    document.body.append(dialog);
    const form = dialog.querySelector('form');
    return new Promise(resolve => {
      let values = null;
      form.addEventListener('submit',event => { event.preventDefault(); values = Object.fromEntries(new FormData(form)); dialog.close(); });
      dialog.querySelector('.confirmation-cancel').addEventListener('click',() => dialog.close());
      dialog.addEventListener('close',() => { dialog.remove(); resolve(request === generation && session ? values : null); },{once:true});
      dialog.showModal();
    });
  }
  const salesOfflineRoles = ['cashier','server'];
  let offlineSyncRunning=false;
  let offlineSnapshotRequest=0;
  let offlineMode=false;
  let offlineProfileRestored=false;
  const offlineStore = (accountId=profile?.id,workspace=staffWorkspace) => {
    try { return accountId && salesOfflineRoles.includes(workspace) ? createOfflineSalesStore(localStorage,config.url,accountId,workspace) : null; }
    catch { return null; }
  };
  const connectionLost = error => !navigator.onLine || isConnectionError(error);
  function savedOfflineSnapshot() {
    const snapshot=offlineStore()?.readSnapshot();
    return usableOfflineSnapshot(snapshot)?snapshot:null;
  }
  async function prepareOfflineSales() {
    const store=offlineStore();
    if (!store || !shiftAccess?.allowed || !session || !navigator.onLine) return;
    const request=++offlineSnapshotRequest;
    const accountId=profile.id, workspace=staffWorkspace;
    try {
      const [menu,ready,cashiers,servers] = await Promise.all([
        rows('menu_items','select=id,name,price,menu_categories(name,menu_group)&available=eq.true&order=name,id'),
        rpc('sale_ready_menu_items',{}),rpc('pending_sale_cashiers',{}),
        workspace==='cashier'?rows('waitresses','select=id,name,manually_entered&active=eq.true&order=name'):[]
      ]);
      if(request!==offlineSnapshotRequest || profile?.id!==accountId || staffWorkspace!==workspace || !shiftAccess?.allowed) return;
      const readyIds=new Set(ready.map(item=>String(item.menu_item_id)));
      store.saveSnapshot({allowed:true,verifiedAt:Date.now(),account:{id:accountId,name:profile.name,role:workspace,status:'active'},
        menuVerifiedAt:Date.now(),items:menu.filter(item=>readyIds.has(String(item.id))),cashiers,servers:servers.filter(person=>!person.manually_entered)});
    } catch(error) { console.warn('Offline menu could not refresh.',error.message); }
  }
  function syncOfflineBadge() {
    const count=offlineStore()?.listBookings().length || 0;
    if(session && offlineStore()) { pendingCounts['Offline Orders']=count; renderPendingCounts(); }
  }
  async function syncOfflineBookings(forceId=null) {
    if(!session || staffWorkspace!=='server' || !profile || !navigator.onLine || offlineSyncRunning) return;
    const store=offlineStore();
    if(!store) return;
    const accountId=profile.id;
    const queued=store.listBookings().filter(entry=>forceId ? entry.id===forceId : entry.state!=='review');
    if(!queued.length) return;
    offlineSyncRunning=true;
    async function send() {
      let synced=0;
      for(const entry of queued) {
        if(!session || profile?.id!==accountId || staffWorkspace!=='server' || !navigator.onLine) break;
        if(!store.readBooking(entry.id)) continue;
        try {
          await rpc('sync_offline_waitstaff_booking',{booking_key:entry.id,assigned_cashier:entry.assignedCashier||null,
            captured_at:entry.capturedAt,sale_notes:entry.notes||'',sale_lines:entry.items.map(({id,quantity,unit_price})=>({id,quantity,unit_price}))});
          store.removeBooking(entry.id);
          synced++;
        } catch(error) {
          if(!store.readBooking(entry.id)) continue;
          const interrupted=connectionLost(error) || error.status>=500 || error.status===429 || [401,403].includes(error.status);
          const waitingForCashier=!entry.assignedCashier && /cashier on shift|pending sale limit|room for another pending sale/i.test(error.message);
          const waitingForShift=/sign in under waitstaff|check in to synchronize/i.test(error.message);
          const retryable=interrupted || waitingForCashier || waitingForShift;
          store.saveBooking({...entry,state:retryable?'queued':'review',error:interrupted?'Waiting for connection or verified sign-in.':error.message});
          if(retryable) break;
        }
      }
      if(session && profile?.id===accountId && staffWorkspace==='server') {
        syncOfflineBadge();
        if(synced) {
          status.textContent=synced+' offline '+(synced===1?'booking synchronized.':'bookings synchronized.');
          void refreshPendingCounts();
        }
      }
    }
    try {
      if(navigator.locks) await navigator.locks.request('bilorb:offline-sync:'+config.url+':'+accountId,send);
      else await send();
    } finally {
      offlineSyncRunning=false;
      if(session && profile?.id===accountId && staffWorkspace==='server' && current==='Offline Orders') {
        renderOfflineQueue?.();
      }
    }
  }
  let renderOfflineQueue;
  if('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/staff/order-alert-worker.js',{scope:'/staff/'}).catch(()=>{});
  }
  window.addEventListener('online',async()=>{
    if(!session || !offlineStore()) return;
    try {
      const state=await syncShiftAccess(generation);
      if(state?.allowed) {
        offlineMode=false;
        await prepareOfflineSales();
        await syncOfflineBookings();
        if(current==='Offline Orders') await show(current);
      }
    } catch { /* Retry during the shift access monitor or on the next connection. */ }
  });
  window.addEventListener('offline',()=>{
    if(session && offlineStore()) {
      offlineMode=true;
      status.textContent='Connection lost. Open Offline Orders to review saved drafts and continue booking.';
    }
  });
  let welcomePreview;
  let openStockCostEditor;
  const manager = () => admin() ||
    (staffWorkspace === 'manager' && profile.manager_access_enabled !== false);
  const managerPermissions = {
    sales:'Sales and voids', reservations:'Reservations', orders:'Table orders and QR codes',
    programme:'Weekly programme', gallery:'Gallery', team:'Team updates', roster:'Waitstaff roster',
    stock:'Stock management', reports:'Business reports', audit:'Audit trail', menu:'Menu management',
    accounts:'Staff accounts', attendance:'Team attendance history', shortfalls:'Payroll stock shortfalls',
    payroll_payments:'View staff bank details and mark salary paid',
    inventory_purchases:'Inventory purchase costs', daily_profit:'Daily gross profit and margins', stock_losses:'Stock loss reports',
    cost_history:'Cost price history', stock_counts:'End-of-day stock counts', cash_reconciliation:'Daily cash reconciliation',
    day_close:'Close business days', operating_expenses:'Operating expenses',
    supplier_balances:'Supplier balances and payments', purchase_corrections:'Purchase corrections'
  };
  const managerCan = (permission) => admin() ||
    (manager() && !profile.manager_access_revoked?.includes(permission));
  const administrator = () => staffWorkspace === 'admin';
  const admin = () => administrator() || staffWorkspace === 'deputy_administrator';
  const job = () => staffWorkspace === 'deputy_administrator'
    ? { ...jobWorkspaces.admin,label:'Deputy Administrator' }
    : jobWorkspaces[staffWorkspace] || jobWorkspaces.staff;
  const workspaceLabel = role => role === 'deputy_administrator' ? 'Deputy Administrator' :
    jobWorkspaces[role]?.label || role;
  const assignedWorkspaces = account => account.deputy_administrator
    ? ['deputy_administrator',account.deputy_workspace_role || account.role]
    : [account.role,account.secondary_role].filter(Boolean);
  const handlesSales = () => managerCan('sales') || ['cashier','staff'].includes(staffWorkspace);
  const canOpenSales = () => handlesSales() || staffWorkspace === 'server';
  const handlesReservations = () => managerCan('reservations') || ['cashier','staff'].includes(staffWorkspace);
  const handlesOrders = () => managerCan('orders') || ['cashier','staff','server'].includes(staffWorkspace);
  const form = (id, fields, label) => '<form id="' + id + '">' + fields + button(label, 'type="submit"') + '</form>';
  const action = (id, label, data = '') => button(label, 'type="button" data-action="' + id + '" ' + data);
  const record = (id) => 'data-id="' + text(id) + '"';
  const sectionLabel = view => view === 'Reservations' ? 'Reservation Requests' : view === 'Messages' ? 'Message Inbox' : staffWorkspace === 'cashier' && view === 'Sales' ? 'Record a Sale' :
    staffWorkspace === 'server' && view === 'Sales' ? 'Book a Customer Order' :
    staffWorkspace === 'server' && view === 'Service Orders' ? 'Take a Table Order' :
    staffWorkspace === 'cashier' && view === 'Service Orders' ? 'Table Bills' : view;
  const workspaceLinks = (destinations) => {
    const links = destinations.filter(canOpenSection);
    return links.length ? '<nav class="workspace-related" aria-label="Related sections">' +
      links.map(view => button(sectionLabel(view),'type="button" data-workspace-link="' + text(view) + '"')).join('') + '</nav>' : '';
  };
  const register = (id, callback, success) => submit(document.getElementById(id), status, async (data) => {
    const view = current;
    const message = await callback(data);
    if (session && current === view) await show(view, typeof message === 'string' ? message : success);
  });
  const onActions = (handler) => {
    panel.onclick = async (event) => {
      const control = event.target.closest('[data-action]');
      if (!control || control.disabled) return;
      control.disabled = true;
      delete status.dataset.tone;
      status.textContent = '';
      try { await handler(control.dataset); void refreshPendingCounts(); }
      catch (error) { status.dataset.tone = 'error'; status.textContent = error.message; }
      finally { control.disabled = false; }
    };
  };
  const recent = (order = 'id.desc') => 'order=' + order + '&limit=100';
  const matchesSearch = (value, query) => {
    const searchable = value.normalize('NFKC').toLocaleLowerCase();
    return query.normalize('NFKC').trim().toLocaleLowerCase().split(/\s+/).every((word) => searchable.includes(word));
  };
  function createRecordSearch(container,label,placeholder = '') {
    const control = document.createElement('div');
    control.className = 'staff-list-search';
    control.innerHTML = input(label,'record_search','type="search" autocomplete="off" placeholder="' + text(placeholder) + '"') +
      '<p class="staff-search-status" role="status" hidden></p>';
    container.before(control);
    const field = control.querySelector('input');
    const result = control.querySelector('p');
    return { field, showCount(count) {
      result.hidden = !field.value.trim();
      result.textContent = count ? count + (count === 1 ? ' match' : ' matches') : 'No matching records.';
    } };
  }
  function searchRenderedRecords(container,label,selector,placeholder = '') {
    if (!container) return () => {};
    const search = createRecordSearch(container,'Search ' + label.toLowerCase(),placeholder);
    const updatePage = paginateRenderedRecords(container,label,selector);
    function filter(reset = false) {
      const matches = item => matchesSearch(item.dataset.searchText ?? item.textContent,search.field.value);
      const count = Array.from(container.querySelectorAll(selector)).filter(matches).length;
      updatePage(reset,matches);
      search.showCount(count);
    }
    search.field.addEventListener('input',() => filter(true));
    return filter;
  }
  function addListSearch(container, items, label) {
    if (!container || !items.length) return;
    const control = document.createElement('div');
    control.className = 'staff-list-search';
    const fieldLabel = document.createElement('label');
    fieldLabel.textContent = label;
    const field = document.createElement('input');
    field.type = 'search';
    field.autocomplete = 'off';
    fieldLabel.append(field);
    const result = document.createElement('p');
    result.className = 'staff-search-status';
    result.setAttribute('role','status');
    control.append(fieldLabel,result);
    container.before(control);
    const records = Array.from(items, (item) => {
      const copy = item.cloneNode(true);
      copy.querySelectorAll('button, pre').forEach((element) => element.remove());
      const value = item.dataset.searchText ?? Array.from(copy.children, ({ textContent }) => textContent).join(' ');
      return { item,value };
    });
    const updatePage = paginateElements(container,records.map(({ item }) => item),label.replace(/^Search /,''));
    field.addEventListener('input', () => {
      const matches = records.filter(({ value }) => matchesSearch(value,field.value));
      updatePage(matches.map(({ item }) => item));
      const count = matches.length;
      container.hidden = count === 0;
      result.textContent = field.value.trim() ? (count ? count + (count === 1 ? ' match' : ' matches') : 'No matching records.') : '';
    });
  }

  const recordSearchLabels = {
    'Work Log':'Search your work log'
  };
  const addTableSearch = (container,label) => addListSearch(container,container?.querySelectorAll('tbody tr'),label);
  const pickerSearches = new WeakMap();
  function addPickerSearch(picker,label) {
    if (!picker || picker.multiple || picker.size > 1) return;
    const existing = pickerSearches.get(picker);
    if (existing) {
      if (label) existing.field.setAttribute('aria-label',label);
      existing.refresh();
      return;
    }
    if (picker.options.length < 2) return;

    const implicitLabel = picker.closest('label');
    const search = document.createElement('div');
    search.className = 'staff-picker-search';
    const field = document.createElement('input');
    field.type = 'search';
    field.autocomplete = 'off';
    field.placeholder = 'Search options';
    const pickerLabel = picker.labels?.[0];
    const caption = pickerLabel && [...pickerLabel.childNodes]
      .filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent.trim()).join(' ').trim();
    field.setAttribute('aria-label',label || (caption ? 'Search ' + caption : 'Search options'));
    const status = document.createElement('span');
    status.className = 'staff-search-status';
    status.setAttribute('role','status');
    const results = document.createElement('ul');
    results.className = 'staff-picker-results';
    results.hidden = true;
    search.append(field,status,results);
    if (implicitLabel) {
      const wrapper = document.createElement('div');
      wrapper.className = 'staff-searchable-picker';
      implicitLabel.before(wrapper);
      wrapper.append(search,implicitLabel);
    } else {
      picker.before(search);
    }

    function refresh() {
      search.hidden = picker.disabled || picker.hidden || picker.options.length < 2;
      if (search.hidden || !field.value.trim()) {
        results.hidden = true;
        results.replaceChildren();
        status.textContent = '';
        return;
      }
      const matches = Array.from(picker.options).filter(option => option.value && !option.hidden &&
        !option.disabled && !option.closest('optgroup:disabled') &&
        matchesSearch([option.label,option.closest('optgroup')?.label].filter(Boolean).join(' '),field.value));
      const entries = matches.map(option => {
        const row = document.createElement('li');
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.textContent = option.label;
        choice.dataset.pickerValue = option.value;
        row.append(choice);
        return row;
      });
      results.replaceChildren(...entries);
      results.hidden = !matches.length;
      status.textContent = matches.length ?
        matches.length + (matches.length === 1 ? ' match' : ' matches') : 'No matching options.';
    }

    function choose(choice) {
      if (!choice || picker.disabled) return;
      picker.value = choice.dataset.pickerValue;
      field.value = '';
      picker.focus({ preventScroll:true });
      picker.dispatchEvent(new Event('input',{ bubbles:true }));
      picker.dispatchEvent(new Event('change',{ bubbles:true }));
    }
    field.addEventListener('input',refresh);
    field.addEventListener('keydown',event => {
      if (event.key === 'Escape' && field.value) {
        event.preventDefault();
        event.stopPropagation();
        field.value = '';
        refresh();
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        choose(results.querySelector('button'));
      }
      if (event.key === 'ArrowDown' && !results.hidden) {
        event.preventDefault();
        results.querySelector('button')?.focus();
      }
    });
    results.addEventListener('click',event => choose(event.target.closest('button')));
    picker.addEventListener('change',() => {
      field.value = '';
      refresh();
    });
    pickerSearches.set(picker,{ field,refresh });
    refresh();
  }

  const scanPickers = root => {
    const pickers = root.matches('select') ? [root] : root.querySelectorAll('select');
    for (const picker of pickers) addPickerSearch(picker);
  };
  scanPickers(document.body);
  new MutationObserver(records => {
    const changed = new Set();
    for (const record of records) {
      const parentPicker = record.target.closest?.('select');
      if (parentPicker) changed.add(parentPicker);
      for (const node of record.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && !node.closest('.staff-picker-search')) scanPickers(node);
      }
    }
    for (const picker of changed) if (picker.isConnected) addPickerSearch(picker);
  }).observe(document.body,{ subtree:true,childList:true,attributes:true,attributeFilter:['disabled','hidden','label'] });
  document.addEventListener('reset',event => {
    queueMicrotask(() => {
      for (const picker of event.target.querySelectorAll('select')) {
        const search = pickerSearches.get(picker);
        if (search) search.refresh();
      }
    });
  });
  const shiftControl = select('#staff-shift-control');
  let shiftAccess;
  let shiftAccessTimer;
  let pendingCounts = {};
  let pendingCountRequest = 0;
  let pendingCountRevision = 0;
  const localPendingRevisions = new Map();
  function publishPendingCount(view,count) {
    if (!session || !shiftAccess?.allowed || !canOpenSection(view)) return;
    pendingCounts[view] = Number.isSafeInteger(count) && count > 0 ? count : 0;
    localPendingRevisions.set(view,++pendingCountRevision);
    renderPendingCounts();
  }
  const pendingBadge = view => '<span class="workspace-pending-count" data-pending-count-for="' + text(view) + '" hidden></span>';
  function renderPendingCounts() {
    document.querySelectorAll('[data-pending-count-for]').forEach(badge => {
      const view = badge.dataset.pendingCountFor;
      const value = Number(pendingCounts[view] || 0);
      const count = Number.isSafeInteger(value) && value > 0 ? value : 0;
      badge.hidden = !count || !canOpenSection(view);
      badge.textContent = count || '';
      badge.setAttribute('aria-label',count + (view === 'Messages' ? ' unread' : ' outstanding'));
    });
    for (const group of tabs.querySelectorAll('details.team-nav-group')) {
      const badge = group.querySelector('.team-nav-group-count');
      const count = group.querySelectorAll('[data-pending-count-for]:not([hidden])').length;
      badge.hidden = !count;
      badge.textContent = count || '';
      badge.setAttribute('aria-label',count + ' sections with outstanding work');
    }
  }
  function resetPendingCounts() {
    pendingCountRequest++;
    pendingCounts = {};
    localPendingRevisions.clear();
    renderPendingCounts();
  }
  async function refreshPendingCounts() {
    if (!session || !staffWorkspace || !shiftAccess?.allowed) {
      resetPendingCounts();
      return;
    }
    const request = ++pendingCountRequest;
    const revision = pendingCountRevision;
    try {
      const counts = await rpc('staff_workspace_pending_counts',{});
      if (request !== pendingCountRequest) return;
      const fresh = counts || {};
      for (const [view,updated] of localPendingRevisions) {
        if (updated > revision) fresh[view] = pendingCounts[view];
      }
      pendingCounts = fresh;
      if(offlineStore()) pendingCounts['Offline Orders']=offlineStore().listBookings().length;
      renderPendingCounts();
    } catch {
      if (request === pendingCountRequest) { resetPendingCounts(); syncOfflineBadge(); }
    }
  }
  function resetShiftAccess() {
    clearTimeout(shiftAccessTimer);
    shiftAccess = undefined;
    resetPendingCounts();
    shiftControl.hidden = true;
  }
  async function syncShiftAccess(request) {
    const next = await rpc('staff_shift_access',{});
    if (request !== generation || !session) return null;
    if (!next) throw new Error('Choose an active staff workspace.');
    shiftAccess = next;
    offlineMode=false;
    const store=offlineStore();
    if(store) {
      try {
        if(!next.allowed) store.invalidateSnapshot();
        else {
          const snapshot=store.readSnapshot();
          if(snapshot) store.saveSnapshot({...snapshot,allowed:true,verifiedAt:Date.now()});
        }
      } catch { /* Online operations remain available if local storage is unavailable. */ }
    }
    shiftControl.hidden = false;
    shiftControl.textContent = next.shift ? 'Check out' : 'Check in';
    return next;
  }
  function monitorShiftAccess() {
    clearTimeout(shiftAccessTimer);
    if (!session || !staffWorkspace) return;
    shiftAccessTimer = setTimeout(async () => {
      const request = generation;
      const previous = shiftAccess?.allowed;
      try {
        const next = await syncShiftAccess(request);
        if (next) {
          void refreshPendingCounts();
          if(next.allowed && offlineStore()) {
            if(!savedOfflineSnapshot()) void prepareOfflineSales();
            void syncOfflineBookings();
          }
        }
        if (next && previous !== undefined && previous !== next.allowed && !['Attendance','Attendance History'].includes(current)) {
          await show(current,next.allowed ? 'Shift access restored.' : 'Check in to use your workspace.');
        }
      } catch (error) {
        if (request === generation && session) console.warn('Could not check shift access.',error.message);
      } finally {
        monitorShiftAccess();
      }
    },15000);
  }
  shiftControl.addEventListener('click',async () => {
    if (shiftControl.disabled) return;
    shiftControl.disabled = true;
    try {
      const state = await syncShiftAccess(generation);
      if (!state) return;
      await handleShift({ action:state.shift ? 'clock_out' : 'clock_in' });
    } catch (error) {
      status.dataset.tone = 'error';
      status.textContent = error.message;
    } finally {
      shiftControl.disabled = false;
    }
  });
  const getOpenShift = async () => {
    const [shift] = await rows('shifts', 'staff_id=eq.' + profile.id + '&clock_out=is.null&limit=1');
    return shift;
  };
  const orderAlert = select('#incoming-order-alert');
  const orderAlertSettings = select('#order-alert-settings');
  const orderAudioButton = orderAlertSettings.querySelector('button');
  const orderAudioStatus = orderAlertSettings.querySelector('[role="status"]');
  const supportsOrderVoice = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
  const pushButton = orderAlertSettings.querySelector('[data-enable-order-push]');
  const supportsOrderPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const orderAlertRoles = ['admin','deputy_administrator','manager','cashier','server','staff','chef','snooker_attendant'];
  let orderAlertTimer;
  let orderAlertRun = 0;
  let orderVoiceEnabled = false;
  let orderVoiceRetry = '';
  const voicePreferences = new Map();
  const voicePreferenceKey = accountId => 'bilorb:staff-voice-alerts:' + config.url + ':' + accountId;
  let orderAlertDestination = 'Table Orders';
  let pushEnabled = false;
  let pushConnected = false;
  let pushTask = Promise.resolve();
  const pushPreferences = new Map();
  const pushPreferenceKey = accountId => 'bilorb:staff-device-alerts:' + config.url + ':' + accountId;
  const pushOwnerKey = 'bilorb:staff-device-alert-owner:' + config.url;
  const seenOrders = new Set();

  function updateVoiceButton() {
    orderAudioButton.textContent = orderVoiceEnabled ? 'Mute voice alerts' : 'Enable voice alerts';
    orderAudioButton.setAttribute('aria-pressed',String(orderVoiceEnabled));
  }

  function restoreOrderVoice(accountId) {
    let saved = voicePreferences.get(accountId) ?? false;
    try {
      const stored = localStorage.getItem(voicePreferenceKey(accountId));
      if (stored !== null) saved = stored === 'enabled';
    } catch { /* The tab can retain the preference even when storage is unavailable. */ }
    orderVoiceEnabled = supportsOrderVoice && saved;
    orderVoiceRetry = '';
    updateVoiceButton();
  }

  function speakOrderAlert(message) {
    if (!supportsOrderVoice || !orderVoiceEnabled || !session) return;
    const accountId = session.user.id;
    const run = orderAlertRun;
    const utterance = new SpeechSynthesisUtterance(message);
    utterance.lang = 'en-NG';
    utterance.rate = .95;
    const stillActive = () => session?.user.id === accountId && run === orderAlertRun && orderVoiceEnabled;
    const resumePrompt = 'Voice alerts are enabled. Tap a portal control to resume sound.';
    const unavailablePrompt = 'Voice alerts remain enabled. Speech playback is temporarily unavailable.';
    utterance.onstart = () => {
      if (!stillActive()) return;
      orderVoiceRetry = '';
      if ([resumePrompt,unavailablePrompt].includes(orderAudioStatus.textContent)) orderAudioStatus.textContent = '';
    };
    utterance.onerror = ({ error }) => {
      if (error === 'canceled' || error === 'interrupted' || !stillActive()) return;
      if (error === 'not-allowed') {
        orderVoiceRetry = message;
        orderAudioStatus.textContent = resumePrompt;
      } else orderAudioStatus.textContent = unavailablePrompt;
    };
    try { window.speechSynthesis.speak(utterance); }
    catch { if (stillActive()) orderAudioStatus.textContent = unavailablePrompt; }
  }

  orderAudioButton.addEventListener('click',() => {
    if (!supportsOrderVoice || !session) return;
    orderVoiceEnabled = !orderVoiceEnabled;
    const accountId = session.user.id;
    voicePreferences.set(accountId,orderVoiceEnabled);
    try { localStorage.setItem(voicePreferenceKey(accountId),orderVoiceEnabled ? 'enabled' : 'muted'); }
    catch { /* Retain the preference for this tab. */ }
    updateVoiceButton();
    orderVoiceRetry = '';
    orderAudioStatus.textContent = '';
    if (orderVoiceEnabled) speakOrderAlert('BiLORB order alerts are ready.');
    else window.speechSynthesis.cancel();
  });
  // Browsers may require a fresh user gesture after reopening the site. Keep the
  // saved preference enabled and retry speech on a later interaction.
  document.addEventListener('click',event => {
    if (!session || !orderVoiceEnabled || !orderVoiceRetry || orderAlertSettings.hidden ||
        event.target.closest('#order-alert-settings, #logout, #staff-shift-control, #staff-switch-role')) return;
    const message = orderVoiceRetry;
    orderVoiceRetry = '';
    speakOrderAlert(message);
  });
  window.addEventListener('storage',event => {
    if (!session || event.key !== voicePreferenceKey(session.user.id)) return;
    voicePreferences.set(session.user.id,event.newValue === 'enabled');
    restoreOrderVoice(session.user.id);
    if (!orderVoiceEnabled && supportsOrderVoice) window.speechSynthesis.cancel();
  });

  function readPushPreference(accountId) {
    try {
      const saved = localStorage.getItem(pushPreferenceKey(accountId));
      if (saved !== null) return saved === 'enabled';
    } catch { /* Continue with the in-memory preference. */ }
    return pushPreferences.get(accountId);
  }
  function savePushPreference(accountId,enabled) {
    pushPreferences.set(accountId,enabled);
    try { localStorage.setItem(pushPreferenceKey(accountId),enabled ? 'enabled' : 'disabled'); }
    catch { /* Retain the preference in this tab. */ }
  }
  function updatePushButton(enabled) {
    pushEnabled = enabled;
    pushButton.textContent = enabled ? 'Turn off device alerts' : 'Enable device alerts';
    pushButton.setAttribute('aria-pressed',String(enabled));
  }
  function queuePushTask(task) {
    const next = pushTask.catch(() => {}).then(task);
    pushTask = next.catch(() => {});
    return next;
  }
  async function currentPushSubscription() {
    const registration = await navigator.serviceWorker.getRegistration('/staff/');
    return registration?.pushManager.getSubscription();
  }
  async function ensurePushSubscription() {
    const existing = await currentPushSubscription();
    if (existing) return existing;
    const result = await fetch('/api/staff-order-push-dispatch',{cache:'no-store'});
    if (!result.ok) throw new Error('Device notifications are awaiting server configuration.');
    const { publicKey } = await result.json();
    await navigator.serviceWorker.register('/staff/order-alert-worker.js',{scope:'/staff/'});
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) return subscription;
    const key = Uint8Array.from(atob(publicKey.replace(/-/g,'+').replace(/_/g,'/')),character => character.charCodeAt(0));
    return registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
  }
  async function disconnectPushAlerts(unsubscribe = false) {
    if (!supportsOrderPush) return;
    return queuePushTask(async () => {
      const subscription = await currentPushSubscription();
      if (subscription) {
        try { if (session) await rpc('unregister_staff_order_push',{push_endpoint:subscription.endpoint}); }
        finally { if (unsubscribe) await subscription.unsubscribe(); }
      }
      pushConnected = false;
    });
  }
  async function connectPushAlerts(accountId,workspace) {
    if (session?.user.id !== accountId || staffWorkspace !== workspace) return;
    const subscription = await ensurePushSubscription();
    if (session?.user.id !== accountId || staffWorkspace !== workspace || !readPushPreference(accountId)) return;
    await rpc('register_staff_order_push',{push_endpoint:subscription.endpoint});
    if (session?.user.id !== accountId || staffWorkspace !== workspace) return;
    try { localStorage.setItem(pushOwnerKey,accountId); } catch { /* Optional legacy ownership marker. */ }
    pushConnected = true;
    updatePushButton(true);
  }
  function restorePushAlerts() {
    if (!supportsOrderPush || !session) return Promise.resolve();
    const accountId = session.user.id;
    const workspace = staffWorkspace;
    const saved = readPushPreference(accountId);
    updatePushButton(saved === true);
    pushConnected = false;
    pushButton.disabled = true;
    return queuePushTask(async () => {
      if (session?.user.id !== accountId || staffWorkspace !== workspace) return;
      try {
        if (!orderAlertRoles.includes(workspace)) return;
        const subscription = await currentPushSubscription();
        let enabled = readPushPreference(accountId);
        // Adopt a subscription enabled by the previous portal version once, when
        // it belongs to the current browser's account; subsequent users opt in separately.
        if (enabled === undefined && subscription && Notification.permission === 'granted') {
          let owner;
          try { owner = localStorage.getItem(pushOwnerKey); } catch { /* Storage may be blocked. */ }
          if (!owner || owner === accountId) {
            enabled = true;
            savePushPreference(accountId,true);
            try { localStorage.setItem(pushOwnerKey,accountId); } catch { /* Optional legacy ownership marker. */ }
          }
        }
        updatePushButton(enabled === true);
        if (!enabled) return;
        if (Notification.permission !== 'granted') {
          orderAudioStatus.textContent = 'Device alerts are saved. Allow notifications in your phone or browser settings to reconnect.';
          return;
        }
        await connectPushAlerts(accountId,workspace);
      } catch (error) {
        if (session?.user.id === accountId && staffWorkspace === workspace && readPushPreference(accountId)) {
          orderAudioStatus.textContent = 'Device alerts are saved. Reconnection is temporarily unavailable: ' + error.message;
        }
      } finally {
        if (session?.user.id === accountId && staffWorkspace === workspace) pushButton.disabled = false;
      }
    });
  }
  pushButton.addEventListener('click',async () => {
    if (!supportsOrderPush || !session || pushButton.disabled) return;
    const accountId = session.user.id;
    const workspace = staffWorkspace;
    pushButton.disabled = true;
    try {
      if (pushEnabled) {
        savePushPreference(accountId,false);
        updatePushButton(false);
        // Explicitly turning alerts off is the only normal action that removes
        // the browser subscription; sign-out and role changes just disconnect it.
        await disconnectPushAlerts(true);
        orderAudioStatus.textContent = 'Device alerts turned off.';
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Allow notifications in your browser or phone settings to enable device alerts.');
      if (session?.user.id !== accountId || staffWorkspace !== workspace) return;
      savePushPreference(accountId,true);
      updatePushButton(true);
      await queuePushTask(() => connectPushAlerts(accountId,workspace));
      if (session?.user.id === accountId && staffWorkspace === workspace && pushConnected) {
        orderAudioStatus.textContent = 'Device alerts enabled. Your choice is saved for future sign-ins.';
      }
    } catch (error) {
      if (session?.user.id === accountId && staffWorkspace === workspace) orderAudioStatus.textContent = error.message;
    } finally {
      if (session?.user.id === accountId && staffWorkspace === workspace) pushButton.disabled = false;
    }
  });

  orderAlert.querySelector('[data-order-alert-open]').addEventListener('click',() => {
    orderAlert.hidden = true;
    if (session && canOpenSection(orderAlertDestination)) void navigate(orderAlertDestination);
  });
  orderAlert.querySelector('[data-order-alert-dismiss]').addEventListener('click',() => { orderAlert.hidden = true; });

  function stopOrderAlerts() {
    orderAlertRun++;
    clearTimeout(orderAlertTimer);
    seenOrders.clear();
    if (orderVoiceEnabled) window.speechSynthesis.cancel();
    orderVoiceEnabled = false;
    orderVoiceRetry = '';
    updateVoiceButton();
    pushConnected = false;
    updatePushButton(false);
    orderAudioStatus.textContent = '';
    orderAlertSettings.hidden = orderAlert.hidden = true;
    orderAlert.querySelector('[role="status"]').textContent = '';
  }

  async function checkOrderAlerts(run) {
    if (!session || run !== orderAlertRun) return;
    try {
      const shift = await getOpenShift();
      if (!session || run !== orderAlertRun) return;
      orderAlertSettings.hidden = !shift;
      orderAudioButton.hidden = !supportsOrderVoice;
      pushButton.hidden = !supportsOrderPush;
      if (!shift) {
        orderAlert.hidden = true;
        orderVoiceRetry = '';
        if (orderVoiceEnabled) window.speechSynthesis.cancel();
        return;
      }
      const notices = await rpc('staff_order_alerts',{});
      if (!session || run !== orderAlertRun) return;
      const fresh = notices.filter(notice => !seenOrders.has(notice.id + ':' + notice.event_count));
      if (!fresh.length) return;
      fresh.forEach(notice => seenOrders.add(notice.id + ':' + notice.event_count));
      const latest = fresh.at(-1);
      orderAlertDestination = {
        'sales-history':'Sales History','discount-approvals':'Discount Approvals','refund-requests':'Refund Requests','orders':'Table Orders','bills':'Bill Requests','kitchen-orders':'Kitchen Orders','game-house':'Game House',
        'pending-sales':staffWorkspace === 'cashier' ? 'Pending Sales' : 'Pending Bookings',
        'service-orders':staffWorkspace === 'server' ? 'My Table Orders' : 'Service Orders'
      }[latest.destination] || 'Dashboard';
      const message = fresh.length > 1 ? fresh.length + ' order updates. ' + latest.title + '. ' + latest.detail : latest.title + '. ' + latest.detail;
      orderAlert.hidden = false;
      orderAlert.querySelector('[role="status"]').textContent = message;
      if (orderVoiceEnabled && !document.hidden) speakOrderAlert(message);
    } catch (error) {
      if (session && run === orderAlertRun) console.warn('Order alerts are temporarily unavailable.',error.message);
    } finally {
      if (session && run === orderAlertRun) orderAlertTimer = setTimeout(() => checkOrderAlerts(run),8000);
    }
  }
  function refreshOrderAlerts() {
    if (!session || !orderAlertRoles.includes(staffWorkspace)) return;
    clearTimeout(orderAlertTimer);
    void checkOrderAlerts(++orderAlertRun);
  }
  navigator.serviceWorker?.addEventListener('message',event => {
    if (event.data?.type === 'order-push') refreshOrderAlerts();
  });
  document.addEventListener('visibilitychange',() => {
    if (document.hidden) return;
    refreshOrderAlerts();
    if (session && pushEnabled && !pushConnected && !pushButton.disabled) void restorePushAlerts();
  });
  const dutyCard = (shift) => '<div class="duty-card"><div><span class="duty-badge' + (shift ? ' is-active' : '') + '">' +
    (shift ? 'On duty' : 'Off duty') + '</span><h3>Current shift</h3><p>' +
    (shift ? 'Checked in at ' + moment.format(new Date(shift.clock_in)) : 'Your shift starts when you check in.') +
    '</p></div>' + action(shift ? 'clock_out' : 'clock_in', shift ? 'Check out' : 'Check in') + '</div>';
  const handleShift = async ({ action: name }) => {
    if (!['clock_in','clock_out'].includes(name)) return;
    if (name === 'clock_out' && staffWorkspace === 'cashier') {
      const pending = await rpc('list_pending_sales_with_kitchen',{});
      if (pending.length && await confirmAction('Pending bookings remain',pending.length +
        ' unpaid bookings are still assigned to you. Open Pending Sales to hand them to another cashier before leaving.',
        'Open pending sales',false)) {
        await navigate('Pending Sales');
        return;
      }
    }
    if (name === 'clock_out' && !await confirmAction('Check out?', 'This ends your shift.', 'Check out',false)) return;
    const view = current;
    await rpc(name, {});
    if (session && orderAlertRoles.includes(staffWorkspace)) {
      clearTimeout(orderAlertTimer);
      if (name === 'clock_out') {
        orderAlert.hidden = orderAlertSettings.hidden = true;
        orderVoiceRetry = '';
        if (orderVoiceEnabled) window.speechSynthesis.cancel();
      }
      if (name === 'clock_in' && !pushConnected) void restorePushAlerts();
      void checkOrderAlerts(++orderAlertRun);
    }
    if (current === view && session) await show(view, name === 'clock_in' ? 'You are checked in.' : 'You are checked out.');
  };
  let editingBookingId;
  let editingServiceOrderId;
  let pendingStockTask;
  let editingMenuItemId;
  let editingStaffId;
  const views = {
    async Dashboard() {
      const request = generation;
      const today = localDay();
      const [shift, restock, newOrders, upcoming] = await Promise.all([
        getOpenShift(),
        managerCan('stock') ? rows('inventory','select=id,name,quantity,unit&or=(needs_restock.eq.true,quantity.eq.0)&archived_at=is.null&order=quantity,id&limit=5').catch(() => []) : [],
        handlesOrders() ? rows('table_orders','select=id,table_id&status=eq.pending&order=id&limit=5').catch(() => []) : [],
        handlesReservations() ? rows('reservations','select=id,guest_name,visit_date,visit_time,status&or=(status.eq.pending,and(status.eq.confirmed,visit_date.gte.' +
          today + '))&order=visit_date,visit_time,id&limit=5').catch(() => []) : []
      ]);
      const tables = newOrders.length ? await rpc('order_table_labels',{}).catch(() => []) : [];
      if (request !== generation || !session) return;
      const tableNames = new Map(tables.map(({ id,label }) => [String(id),label]));
      const attention = [
        ...newOrders.map(({ id,table_id }) => ['Table Orders',id,tableNames.get(String(table_id)) ?? 'Table order','New order #' + id]),
        ...upcoming.map(({ id,guest_name,visit_date,visit_time,status }) => [status === 'pending' ? 'Reservations' : 'Confirmed Reservations',id,guest_name,
          (status === 'pending' ? 'Awaiting confirmation · ' : 'Confirmed · ') +
          moment.format(new Date(visit_date + 'T' + visit_time.slice(0,5) + ':00+01:00'))]),
        ...restock.map(({ id,name,quantity,unit }) => ['Stock Management',id,name,quantity + ' ' + unit + ' remaining'])
      ];
      const shortcuts = [['Attendance History','View shifts','Review check-in and check-out history.']];
      if (staffWorkspace === 'chef') shortcuts.unshift(['Kitchen Orders','Kitchen orders','Review live food orders.'],
        ['Kitchen Order History','Kitchen order history','Review completed food orders by date.'],
        ['Food Transactions','Food transactions','Review food-only sales by date and item.'],
        ['Kitchen Stock','Kitchen stock','Manage food ingredients and prepared stock.'],
        ['Food Menu','Food menu','Manage dishes and recipes.']);
      if (handlesOrders()) shortcuts.push(['Table Orders','Table orders','Review orders sent from table QR codes.']);
      shortcuts.push(['Messages','Message inbox','Read and reply to staff messages.'],
        ['New Message','New message','Send private updates to selected coworkers.']);
      if (canOpenSales()) shortcuts.unshift(staffWorkspace === 'server' ?
        ['Sales','Book customer order','Send a customer’s order to a cashier on shift.'] :
        [staffWorkspace === 'cashier' ? 'Sales' : 'Sales History',staffWorkspace === 'cashier' ? 'Record a sale' : 'Review sales',
          staffWorkspace === 'cashier' ? 'Park a sale, record payment, or print a receipt.' : 'Review recorded sales and receipts.']);
      if (handlesReservations()) shortcuts.push(['Reservations','Reservation requests','Review new booking requests.'],
        ['Confirmed Reservations','Confirmed reservations','Review upcoming guest visits.']);
      if (staffWorkspace === 'cashier') shortcuts.unshift(['Pending Sales','Pending sales','Resume unpaid sales.'],['Service Orders','Table bills','Review bills awaiting checkout.']);
      if (staffWorkspace === 'server') shortcuts.unshift(['Service Orders','Take a table order','Send food to the kitchen.'],['My Table Orders','My table orders','Track kitchen preparation and service.'],['Pending Bookings','Pending bookings','Review orders awaiting payment.'],['My Transactions','My transactions','Review completed customer sales.']);
      if (job().entries && staffWorkspace !== 'chef') shortcuts.unshift(['Work Log','Open work log',job().guidance || 'Record a shift update, issue, or handover.']);
      const account = [['Change password','Change password','Update your Team Portal sign-in.']];
      if (canOpenSection('Payroll')) account.unshift(['Payroll','My pay','View your pay, adjustments and payments.'],
        ['Payment Details','Payment details','Update your salary payment bank details.']);
      const management = [
        ['Stock Management','Manage stock','Check quantities and record stock movements.'],
        ['Team Updates','Review team updates','See reports and handovers submitted by the team.'],
        ['Day Close','Review the business day','Check cash and complete the day’s sign-off.'],
        ['Business Reports','Business reports','Review sales, profit and staff activity.'],
        ['Staff Accounts','Staff accounts','Edit staff details and manage account access.']
      ].filter(([view]) => canOpenSection(view));
      if (managerCan('payroll_payments')) management.push(['Salary Payments','Salary payments','Review bank details and record staff payments.']);
      if (admin()) management.push(['Pay Adjustments','Pay adjustments','Set base pay and record bonuses or deductions.']);
      const dashboardIcons = {
        'Sales':staffWorkspace === 'server' ? 'book' : 'sale',
        'Service Orders':staffWorkspace === 'cashier' ? 'tableBills' : 'serviceOrders',
        'Stock Management':'addStock','Team Updates':'workHistory','Pay Adjustments':'pay',
        'Confirmed Reservations':'reservations','Change password':'password'
      };
      const conciseDescriptions = {
        'Sales History':'Recorded sales and receipts.',
        'Attendance History':'Check-in and check-out history.',
        'Table Orders':'Guest QR orders.',
        'Messages':'Read and reply to messages.',
        'New Message':'Send a staff message.',
        'Reservations':'Review booking requests.',
        'Confirmed Reservations':'Upcoming guest visits.',
        'Stock Management':'Stock quantities and movements.',
        'Team Updates':'Reports and handovers.',
        'Day Close':'Cash and daily sign-off.',
        'Business Reports':'Revenue and staff activity.',
        'Staff Accounts':'Staff details and access.',
        'Salary Payments':'Review and record salary payments.',
        'Pay Adjustments':'Base pay, bonuses and deductions.',
        'Payroll':'Pay and payment history.',
        'Payment Details':'Update bank details.',
        'Change password':'Update your sign-in.',
        'Kitchen Orders':'Live food orders.',
        'Kitchen Order History':'Completed kitchen orders.',
        'Food Transactions':'Food sales by date and item.',
        'Kitchen Stock':'Ingredients and prepared stock.',
        'Food Menu':'Dishes and recipes.',
        'Service Orders':staffWorkspace === 'cashier' ? 'Bills awaiting payment.' : 'Send orders to the kitchen.',
        'My Table Orders':'Track preparation and service.',
        'Pending Bookings':'Orders awaiting payment.',
        'My Transactions':'Completed customer sales.',
        'Pending Sales':'Resume unpaid sales.',
        'Sales':staffWorkspace === 'server' ? 'Send orders to a cashier.' : 'Record or park a sale.'
      };
      const dashboardIcon = view => {
        const key = dashboardIcons[view] || Object.keys(quickActionDestinations)
          .find(name => quickActionDestinations[name][1] === view) || 'work';
        return '<span class="team-shortcut-icon" aria-hidden="true">' + quickActionIcon(key) + '</span>';
      };
      const groupMarkup = (heading,count,cards,attentionGroup = false) =>
        '<details class="team-shortcut-group' + (attentionGroup ? ' dashboard-attention' : '') +
        '" data-dashboard-group="' + text(heading) + '"' + (collapsedDashboardGroups.has(heading) ? '' : ' open') + '>' +
        '<summary class="team-shortcuts-title"><h3>' + text(heading) + '</h3>' +
        (attentionGroup ? '<span class="dashboard-attention-count" aria-label="' + count + ' items shown">' + count + '</span>' : '') +
        '<span class="dashboard-group-chevron" aria-hidden="true">⌄</span></summary>' +
        '<div class="team-shortcuts">' + cards + '</div></details>';
      const shortcutGroup = (heading,links,featured = false) => links.length ? groupMarkup(heading,links.length,
        links.map(([view,title,description],index) =>
          '<button class="team-shortcut' + (featured && index === 0 ? ' team-shortcut-featured' : '') +
          '" type="button" data-action="open" data-view="' + text(view) + '">' + dashboardIcon(view) +
          '<span class="team-shortcut-copy"><strong>' + text(title) + '</strong><span>' +
          text(conciseDescriptions[view] || description) + '</span></span>' +
          pendingBadge(view) + '<span class="team-shortcut-arrow" aria-hidden="true">→</span></button>').join('')) : '';
      const todayLabel = new Intl.DateTimeFormat('en-NG',{ dateStyle:'full',timeZone:'Africa/Lagos' }).format(new Date());
      panel.innerHTML = '<div class="team-overview"><div class="team-dashboard-heading"><div><h2>Dashboard</h2><p>' +
        text(job().title) + '</p></div><time datetime="' + text(localDay()) + '">' + text(todayLabel) + '</time></div>' + dutyCard(shift) +
        (attention.length ? groupMarkup('Needs attention',attention.length,
          attention.map(([view,id,title,description]) =>
            '<button class="team-shortcut team-attention-card" type="button" data-action="attention" data-view="' + text(view) +
            '" data-id="' + text(id) + '">' + dashboardIcon(view) +
            '<span class="team-shortcut-copy"><strong>' + text(title) + '</strong><span>' +
            text(description) + '</span></span><span class="team-shortcut-arrow" aria-hidden="true">→</span></button>').join(''),true) : '') +
        shortcutGroup('Daily work',shortcuts.filter(([view]) => canOpenSection(view)),true) +
        shortcutGroup('Management',management) +
        shortcutGroup('My account',account.filter(([view]) => canOpenSection(view))) + '</div>';
      for (const group of panel.querySelectorAll('[data-dashboard-group]')) {
        group.addEventListener('toggle',() => {
          if (current !== 'Dashboard' || request !== generation) return;
          if (group.open) collapsedDashboardGroups.delete(group.dataset.dashboardGroup);
          else collapsedDashboardGroups.add(group.dataset.dashboardGroup);
        });
      }
      onActions(async (data) => {
        if (data.action === 'attention') {
          if (data.view === 'Stock Management') inventoryFilter = 'all';
          if (data.view === 'Table Orders') orderQueueFilter = '';
          await navigate(data.view);
          if (current !== data.view) return;
          const search = panel.querySelector({
            'Table Orders':'[name="table_order_search"]',Reservations:'[name="reservation_search"]','Confirmed Reservations':'[name="reservation_search"]','Stock Management':'#stock-search'
          }[data.view]);
          if (!search) return;
          search.value = '#' + data.id;
          search.dispatchEvent(new Event('input'));
          search.focus();
          return;
        }
        return data.action === 'open' ? navigate(data.view) : handleShift(data);
      });
    },
    async 'Weekly Programme'() {
      const request = generation;
      const events = await rows('weekly_programme','order=id');
      if (request !== generation || !session) return;
      if (!events.length) throw new Error('The weekly programme has not been set up yet.');
      const typeChoices = Object.entries(programmeTypes).map(([value,label]) => option(value,label));
      panel.innerHTML = '<div class="staff-programme-heading"><div><h2>Weekly programme</h2>' +
        '<p>Schedule dated events. Completed events move automatically to BiLORB Highlights.</p></div></div>' +
        '<div class="staff-programme-days" role="group" aria-label="Choose an event day">' +
        events.map((event) => '<button type="button" data-action="programme-day" ' + record(event.id) +
          ' aria-pressed="false"><strong>' + text(weekdays[event.id - 1]) + '</strong><small>' +
          (event.published ? (programmeTiming(event).end.getTime() <= Date.now() ? 'Past event' : 'Published') : 'Hidden') + '</small></button>').join('') + '</div>' +
        '<section class="staff-programme-editor" aria-labelledby="programme-editor-heading"><h3 id="programme-editor-heading"></h3>' +
        form('programme-editor',
          '<input type="hidden" name="day"><div class="staff-programme-fields">' +
          input('Event name','title','maxlength="90"') +
          input('Event date','event_date','type="date"') +
          input('Start time (optional)','start_time','type="time"') +
          input('End time (optional)','end_time','type="time"') +
          input('Public time label (optional)','time_label','maxlength="50" placeholder="7 pm to 11 pm"') +
          '<label>Event label<select name="event_type">' + typeChoices.join('') + '</select></label></div>' +
          '<p>Choose a date matching the selected weekday. Events without an end time finish at midnight. An end time earlier than the start time means the following day.</p>' +
          '<label>Details (optional)<textarea name="description" maxlength="240" rows="3"></textarea></label>' +
          '<label class="check staff-programme-publish"><input name="published" type="checkbox"> Show on homepage</label>',
          'Save programme day') + '</section>';
      const editor = select('#programme-editor');
      function populate(event) {
        programmeDay = editor.elements.day.value = String(event.id);
        select('#programme-editor-heading').textContent = 'Edit ' + weekdays[event.id - 1];
        for (const button of panel.querySelectorAll('[data-action="programme-day"]')) {
          button.setAttribute('aria-pressed',String(button.dataset.id === programmeDay));
        }
        for (const field of ['title','time_label','event_type','description']) editor.elements[field].value = event?.[field] || '';
        editor.elements.event_date.value = event.event_date || programmeDateForDay(Number(event.id));
        for (const field of ['start_time','end_time']) editor.elements[field].value = event[field]?.slice(0,5) || '';
        editor.elements.published.checked = Boolean(event?.published);
      }
      populate(events.find(({ id }) => String(id) === programmeDay) || events[0]);
      onActions(({ action:operation,id }) => {
        const event = events.find((entry) => String(entry.id) === id);
        if (operation === 'programme-day' && event) populate(event);
      });
      register('programme-editor', ({ day,published,title,time_label,description,event_type,event_date,start_time,end_time }) => {
        if (published && !title.trim()) throw new Error('Add an event name before publishing this day.');
        if (published && !event_date) throw new Error('Choose the actual event date before publishing.');
        if (event_date && (new Date(event_date+'T00:00:00Z').getUTCDay()+6)%7+1 !== Number(day)) throw new Error('Choose a ' + weekdays[Number(day)-1] + ' date for this programme day.');
        return update('weekly_programme',day,{
          title:title.trim(), time_label:time_label.trim(), description:description.trim(),
          event_type, event_date:event_date || null, start_time:start_time || null, end_time:end_time || null, published:published === 'on'
        });
      },'Programme day saved.');
    },
    async 'Work Log'() {
      const work = job();
      panel.innerHTML = '<h2>' + text(work.title) + ' work log</h2>' +
        (work.guidance ? '<p>' + text(work.guidance) + '</p>' : '') +
        form('job-log', dropdown('Entry type','entry_type',work.entries.map((entry) => option(entry,entry))) +
          '<label>Update<textarea name="notes" maxlength="1000" rows="4" required></textarea></label>', 'Save work log') +
        workspaceLinks(['Work History']);
      register('job-log', ({ entry_type,notes }) => insert('job_logs',{ entry_type,notes:notes.trim() }), 'Work log saved.');
    },
    async 'Work History'() {
      const request = generation;
      const entries = await rows('job_logs','staff_id=eq.' + profile.id + '&' + recent('created_at.desc'));
      if (request !== generation || !session) return;
      panel.innerHTML = '<h2>My work history</h2>' + workspaceLinks(['Work Log']) +
        table(['Time','Type','Update'],entries.map(entry => [
          text(moment.format(new Date(entry.created_at))),text(entry.entry_type),text(entry.notes)
        ]));
      addTableSearch(panel.querySelector('.table-wrap'),'Search work history');
    },
    async 'Team Updates'() {
      const request = generation;
      const list = await rows('job_logs', 'select=*,staff_profiles(name)&' + recent('created_at.desc'));
      if (request !== generation || !session) return;
      const updates = list.map((entry) => ({
        name:entry.staff_profiles?.name || 'Staff member',
        role:jobWorkspaces[entry.job_role === 'waitress' ? 'server' : entry.job_role]?.label || entry.job_role,
        type:entry.entry_type,
        notes:entry.notes,
        timestamp:entry.created_at,
        date:moment.format(new Date(entry.created_at))
      }));
      const types = [...new Set(updates.map(({ type }) => type))].sort();
      panel.innerHTML = '<div class="team-updates-heading"><div><h2>Team updates</h2>' +
        '<p>Review shift handovers, incident reports, and other staff work logs.</p></div></div>' +
        '<div class="team-updates-filters">' +
        input('Search updates','update_search','type="search" placeholder="Staff name, date or note" autocomplete="off"') +
        '<label>Update type<select id="update-type">' + option('','All types') +
        types.map((type) => option(type,type)).join('') + '</select></label></div>' +
        '<p class="team-updates-count" role="status"></p><ul class="team-updates-list" aria-label="Recent team updates"></ul>';
      const search = panel.querySelector('[name="update_search"]');
      const typeFilter = select('#update-type');
      const count = panel.querySelector('.team-updates-count');
      const feed = panel.querySelector('.team-updates-list');
      const showPage = paginate(feed,'Team updates',(entries) => {
        feed.innerHTML = entries.map(({ name,role,type,notes,timestamp,date }) => '<li><div class="team-update-header">' +
          '<div><strong>' + text(name) + '</strong><div class="team-update-role">' + text(role) + '</div></div>' +
          '<div class="team-update-meta"><span>' + text(type) + '</span><time datetime="' + text(timestamp) + '">' +
          text(date) + '</time></div></div><p>' + text(notes) + '</p></li>').join('');
      });
      function filterUpdates() {
        const matches = updates.filter(({ name,role,type,date,notes }) =>
          (!typeFilter.value || typeFilter.value === type) &&
          matchesSearch([name,role,type,date,notes].join(' '),search.value));
        count.textContent = matches.length ? matches.length + (matches.length === 1 ? ' recent update' : ' recent updates') :
          updates.length ? 'No updates match your filters.' : 'No work log entries yet.';
        showPage(matches);
      }
      search.addEventListener('input',filterUpdates);
      typeFilter.addEventListener('change',filterUpdates);
      filterUpdates();
    },
    async 'My Table Orders'() { await views['Service Orders'](); },
    async 'Service Orders'() {
      const request = generation;
      const cashier = staffWorkspace === 'cashier';
      const tableQueue = !cashier && current === 'My Table Orders';
      const [orders,tables,menu,states,ready,cashiers,checkoutSettings] = await Promise.all([
        rpc('service_order_queue',{}),
        cashier ? [] : rpc('service_order_tables',{}),
        cashier ? [] : rows('menu_items','select=id,name,price,category_id,menu_categories(name,menu_group)&available=eq.true&order=name,id'),
        cashier ? [] : rpc('menu_order_states',{}),
        cashier ? [] : rpc('sale_ready_menu_items',{}),
        cashier ? [] : rpc('pending_sale_cashiers',{}),
        rpc('get_checkout_settings',{})
      ]);
      if (request !== generation || !session) return;
      const unavailable = new Set(states.filter(item => item.ordering_paused || item.sold_out).map(item => String(item.id)));
      const linked = new Set(ready.map(item => String(item.menu_item_id)));
      const available = menu.filter(item => linked.has(String(item.id)) && !unavailable.has(String(item.id)));
      const menuById = new Map(available.map(item => [String(item.id),item]));
      const pickerOptions = Object.entries(menuGroups).map(([group,label]) => {
        const entries = available.filter(item => item.menu_categories?.menu_group === group);
        return entries.length ? '<optgroup label="' + text(label) + '">' +
          entries.map(item => option(item.id,item.name + ' · ' + money.format(item.price))).join('') + '</optgroup>' : '';
      });
      panel.innerHTML = '<div class="sale-heading"><div><h2>' + (cashier ? 'Table bills' : tableQueue ? 'My table orders' : 'Take a table order') + '</h2><p>' +
        (cashier ? 'Pick up a served table bill and take payment in Pending Sales.' :
          'Send a table order to the kitchen, collect the food when ready, then send the full bill to a cashier.') +
        '</p></div>' + (cashier || tableQueue ? action('refresh-service-orders','Refresh orders') : '') + '</div>' +
        (!cashier ? workspaceLinks([tableQueue ? 'Service Orders' : 'My Table Orders']) : '') +
        (!cashier && !tableQueue && tables.length && available.length ? '<section class="staff-menu-section"><h3 id="service-order-title">New table order</h3>' +
          form('service-order',dropdown('Table','table_key',tables.map(item => option(item.id,item.label))) +
            '<fieldset class="sale-items"><legend>Food and drinks ordered</legend><div id="service-order-lines"></div>' +
            button('Add another item','type="button" id="service-add-line"') + '</fieldset>' +
            '<label>Food preparation note (optional)<textarea name="order_note" maxlength="200" rows="2"></textarea></label>' +
            '<p id="service-order-total" aria-live="polite"></p>','Send table order') +
          action('cancel-service-edit','Cancel edit','id="service-cancel-edit" hidden') + '</section>' :
          (!cashier && !tableQueue ? '<p>An active table and an available food or stock-backed drink are required.</p>' : '')) +
        (cashier || tableQueue ? '<section class="table-order-section"><h3>' + (cashier ? 'Served bills awaiting a cashier' : 'My table orders') +
        '</h3><div id="service-order-queue"></div></section>' : '');
      const list = select('#service-order-queue');
      const updateServicePage = searchRenderedRecords(list,cashier ? 'Table bills' : 'My table orders',':scope > ul > li','Order number, booking, table, item or waitstaff');
      const editor = select('#service-order');
      const lines = select('#service-order-lines');
      const labels = { sent:'Sent to kitchen',preparing:'Preparing',ready:'Ready to collect',drinks:'Ready for service',
        served:'Served',cancelled:'Cancelled' };
      let currentOrders = orders;
      let currentCashiers = cashiers;
      let selected;
      let orderKey = crypto.randomUUID();
      let lineNumber = 0;
      let refreshing = false;

      function renderQueue() {
        const visibleOrders = tableQueue ? currentOrders.filter(ticket => ticket.bill_state !== 'finalized' && ticket.stage !== 'cancelled') : currentOrders;
        publishPendingCount(cashier ? 'Service Orders' : 'My Table Orders',visibleOrders.length);
        list.innerHTML = visibleOrders.length ? '<ul class="table-orders-list">' + visibleOrders.map(ticket => {
          const bill = ticket.bill_state === 'finalized' ? 'Paid' : ticket.bill_state === 'pending' ?
            'Awaiting payment · BL-P-' + String(ticket.booking_number).padStart(6,'0') : labels[ticket.stage];
          const controls = ticket.stage === 'served' && !ticket.bill_state ?
            (cashier ? '' : '<label>Cashier on shift<select data-service-cashier>' + option('','Assign automatically') +
              currentCashiers.map(person => '<option value="' + text(person.cashier_id) + '"' +
                (person.pending_count >= 50 ? ' disabled' : '') + '>' + text(person.cashier_name +
                (person.pending_count >= 50 ? ' · Queue full' : '')) + '</option>').join('') + '</select></label>') +
            action('queue-service-bill',cashier ? 'Pick up bill' : 'Send full bill to cashier',record(ticket.id)) :
            ((ticket.stage === 'ready' || ticket.stage === 'drinks') ? action('serve-service-order','Mark served',record(ticket.id)) : '') +
            (tableQueue && ['sent','preparing','ready','drinks'].includes(ticket.stage) ? action('edit-service-order','Edit order',record(ticket.id)) : '');
          const searchText = [ticket.id,'#' + ticket.id,ticket.table_label,ticket.waitstaff_name,bill,ticket.note,
            ...ticket.items.map(item => item.name)].filter(Boolean).join(' ');
          return '<li class="table-order-card" data-search-text="' + text(searchText) + '"><div class="table-order-card-heading"><div><strong>' + text(ticket.table_label) +
            ' · Order #' + text(ticket.id) + '</strong><p>' + text(ticket.waitstaff_name + ' · ' + moment.format(new Date(ticket.created_at))) +
            '</p></div><div class="table-order-state"><span>' + text(bill) + '</span><strong>' + text(money.format(checkoutTotals(checkoutSettings,ticket.items).total)) +
            '</strong></div></div><ul class="table-order-items">' + ticket.items.map(item =>
              '<li><span>' + text(item.quantity) + ' ×</span> ' + text(item.name) + '</li>').join('') +
            '</ul>' + (ticket.note ? '<p>' + text(ticket.note) + '</p>' : '') +
            '<div class="table-order-actions">' + controls + '</div></li>';
        }).join('') + '</ul>' : '<p>' + (cashier ? 'No served bills awaiting a cashier.' : 'Your open service orders will appear here.') + '</p>';
        updateServicePage();
      }

      function updateTotal() {
        const items = Array.from(lines.children).flatMap(line => {
          const item = menuById.get(line.querySelector('select').value);
          const quantity = line.querySelector('input[type="number"]');
          return item && quantity.validity.valid ? [{ ...item,quantity:quantity.valueAsNumber }] : [];
        });
        const quote = checkoutTotals(checkoutSettings,items);
        select('#service-order-total').textContent = 'Estimated amount due ' + money.format(quote.total) +
          (checkoutSettings.mode === 'off' ? '' : ' | VAT ' + money.format(quote.tax));
        select('#service-add-line').disabled = lines.children.length >= 25;
        for (const remove of lines.querySelectorAll('[data-remove-service-line]')) remove.disabled = lines.children.length === 1;
      }

      function addLine(item,focus = false) {
        const line = document.createElement('div');
        line.className = 'sale-line';
        line.innerHTML = dropdown('Menu item','menu_item',pickerOptions,'service-item-' + ++lineNumber) +
          input('Quantity','quantity','type="number" min="1" max="20" step="1" value="1" required') +
          button('Remove','type="button" data-remove-service-line');
        const picker = line.querySelector('select');
        if (item) {
          picker.value = String(item.id);
          if (!picker.value) {
            picker.options[0].textContent = item.name + ' is unavailable. Remove or replace it.';
          }
          line.querySelector('input[type="number"]').value = item.quantity;
        }
        lines.append(line);
        if (focus) picker.focus();
        updateTotal();
      }

      if (editor) {
        addPickerSearch(editor.elements.table_key,'Find a table');
        addLine();
        select('#service-add-line').addEventListener('click',() => addLine(null,true));
        lines.addEventListener('input',updateTotal);
        lines.addEventListener('click',event => {
          const remove = event.target.closest('[data-remove-service-line]');
          if (!remove || lines.children.length <= 1) return;
          remove.closest('.sale-line').remove();
          select('#service-add-line').focus();
          updateTotal();
        });
        submit(editor,status,async ({order_note}) => {
          const order_lines = Array.from(lines.children,line => {
            const item = menuById.get(line.querySelector('select').value);
            return { id:item.id,quantity:line.querySelector('input[type="number"]').valueAsNumber,price:item.price };
          });
          const id = await rpc('save_service_order',{ order_key:orderKey,
            table_key:selected?.table_id ?? editor.elements.table_key.value,order_lines,order_note,
            existing_id:selected?.id ?? null,expected_version:selected?.version ?? null });
          if (request === generation && session) await show('Service Orders',
            selected ? 'Order #' + id + ' updated.' : 'Order #' + id + ' sent to service.');
        });
      }

      function openEditor(ticket) {
        selected = ticket;
        orderKey = crypto.randomUUID();
        editor.reset();
        editor.elements.table_key.disabled = Boolean(ticket);
        if (ticket) {
          editor.elements.table_key.value = ticket.table_id;
          editor.elements.order_note.value = ticket.note;
        }
        lines.replaceChildren();
        if (ticket) for (const item of ticket.items) addLine(item);
        else addLine();
        select('#service-order-title').textContent = ticket ? 'Edit order #' + ticket.id : 'New table order';
        select('#service-cancel-edit').hidden = !ticket;
        editor.querySelector('[type="submit"]').textContent = ticket ? 'Save order changes' : 'Send table order';
        editor.scrollIntoView({ block:'start' });
        lines.querySelector('select').focus({ preventScroll:true });
      }

      async function refresh() {
        clearTimeout(orderQueueTimer);
        if (refreshing || request !== generation || !session) return;
        refreshing = true;
        try {
          const [nextOrders,nextCashiers] = await Promise.all([
            rpc('service_order_queue',{}),cashier ? [] : rpc('pending_sale_cashiers',{})
          ]);
          if (request !== generation || !session) return;
          if (JSON.stringify([currentOrders,currentCashiers]) !== JSON.stringify([nextOrders,nextCashiers])) {
            const selectedCashiers = new Map(Array.from(list.querySelectorAll('[data-service-cashier]'),picker =>
              [picker.closest('li').querySelector('[data-action="queue-service-bill"]').dataset.id,picker.value]));
            currentOrders = nextOrders;
            currentCashiers = nextCashiers;
            renderQueue();
            for (const picker of list.querySelectorAll('[data-service-cashier]')) {
              const id = picker.closest('li').querySelector('[data-action="queue-service-bill"]').dataset.id;
              const value = selectedCashiers.get(id);
              if (Array.from(picker.options).some(entry => entry.value === value && !entry.disabled)) picker.value = value;
            }
          }
        } catch (error) {
          if (request === generation && session) status.textContent = error.message;
        } finally {
          refreshing = false;
          if (request === generation && session) orderQueueTimer = setTimeout(refresh,8000);
        }
      }

      onActions(async ({action:operation,id}) => {
        if (operation === 'refresh-service-orders') return refresh();
        if (operation === 'edit-service-order') {
          const ticket = currentOrders.find(item => String(item.id) === id);
          if (ticket) {
            editingServiceOrderId = ticket.id;
            try { await navigate('Service Orders','service-order'); }
            finally { editingServiceOrderId = undefined; }
          }
          return;
        }
        if (operation === 'cancel-service-edit') return openEditor();
        if (operation === 'serve-service-order') {
          await rpc('serve_service_order',{ order_key:id });
          if (request === generation && session) {
            status.textContent = 'Order marked served. You can send the full bill for payment.';
            await refresh();
          }
          return;
        }
        if (operation === 'queue-service-bill') {
          const control = list.querySelector('[data-action="queue-service-bill"][data-id="' + CSS.escape(id) + '"]');
          const picked = control?.closest('li').querySelector('[data-service-cashier]')?.value;
          const booking = await rpc('queue_service_bill',{ order_key:id,assigned_cashier:picked || null });
          if (request !== generation || !session) return;
          if (cashier) { await navigate('Pending Sales'); status.textContent = 'Table bill added to Pending Sales.'; }
          else {
            status.textContent = 'Bill BL-P-' + String(booking).padStart(6,'0') + ' sent for payment.';
            await refresh();
          }
        }
      });
      if (list) {
        renderQueue();
        orderQueueTimer = setTimeout(refresh,8000);
      } else if (editingServiceOrderId) {
        const ticket = orders.find(order => order.id === editingServiceOrderId && ['sent','preparing','ready','drinks'].includes(order.stage));
        editingServiceOrderId = undefined;
        if (ticket && editor) openEditor(ticket);
        else status.textContent = 'This order is no longer editable.';
      }
    },

    'Kitchen Order History': () => views['Kitchen Orders'](),
    async 'Kitchen Orders'() {
      const kitchenPage = current;
      const request = generation;
      const today = localDay();
      panel.innerHTML = '<div class="table-orders-heading"><h2>' + text(kitchenPage) + '</h2>' +
        action('refresh-kitchen','Refresh orders') + '</div>' +
        workspaceLinks(['Kitchen Orders','Kitchen Order History'].filter(view => view !== kitchenPage)) +
        '<section class="table-order-section"' + (kitchenPage === 'Kitchen Orders' ? '' : ' hidden') + '><h3>Live food orders</h3><div id="kitchen-open"></div></section>' +
        '<section class="table-order-section"' + (kitchenPage === 'Kitchen Order History' ? '' : ' hidden') + '><h3>Order history</h3>' +
        input('Completed on','kitchen_history_day','type="date" value="' + today + '" max="' + today + '"') +
        '<div id="kitchen-closed"></div></section>';
      const day = panel.querySelector('[name="kitchen_history_day"]');
      const open = select('#kitchen-open');
      const closed = select('#kitchen-closed');
      const updateKitchenOpenPage = searchRenderedRecords(open,'Kitchen orders',':scope > ul > li','Booking number, table, food item or waitstaff');
      const updateKitchenHistoryPage = searchRenderedRecords(closed,'Kitchen order history',':scope > ul > li','Booking number, table, food item or waitstaff');
      let liveMarkup;
      let historyMarkup;
      let historyDate;
      let loadSequence = 0;
      const orderCards = (orders,empty) => orders.length ? '<ul class="table-orders-list">' + orders.map(order =>
        '<li class="table-order-card" data-search-text="' + text([order.label,order.id,'#' + order.id,order.booking_number,
          order.waitstaff_name,order.stage,order.payment_state,order.note,...order.items.map(item => item.name)].filter(Boolean).join(' ')) +
        '"><div class="table-order-card-heading"><div><strong>' + text(order.label) + (order.source === 'booking' ? '' : ' · Order #' + text(order.id)) + '</strong><p>' +
        text((order.waitstaff_name ? order.waitstaff_name + ' · ' : '') + moment.format(new Date(order.created_at))) + '</p></div><div class="table-order-state">' +
        text(order.payment_state === 'finalized' ? 'Paid' : order.payment_state === 'cancelled' ? 'Cancelled' :
          { new:'New',preparing:'Preparing',ready:'Ready to serve',served:'Served · awaiting payment',cancelled:'Cancelled' }[order.stage]) +
        '</div></div><ul class="table-order-items">' + order.items.map(item =>
          '<li><span>' + text(item.quantity) + ' ×</span> ' + text(item.name) + '</li>').join('') + '</ul>' +
        (order.note ? '<p>' + text(order.note) + '</p>' : '') +
        (order.payment_state === 'pending' && order.stage === 'new' ? action('preparing','Start preparing',record(order.id) + ' data-source="' + text(order.source) + '"') :
          order.payment_state === 'pending' && order.stage === 'preparing' ? action('ready','Mark ready',record(order.id) + ' data-source="' + text(order.source) + '"') : '') + '</li>').join('') +
        '</ul>' : '<p>' + text(empty) + '</p>';
      async function refresh() {
        const sequence = ++loadSequence;
        clearTimeout(orderQueueTimer);
        try {
          const orders = await rpc('kitchen_orders',{ history_day:day.value || today });
          if (request !== generation || !session || sequence !== loadSequence) return;
          const liveOrders = orders.filter(order => order.payment_state === 'pending');
          publishPendingCount('Kitchen Orders',liveOrders.length);
          const live = orderCards(liveOrders.reverse(),'No open food orders.');
          const history = orderCards(orders.filter(order => order.payment_state !== 'pending'),'No completed food orders on this date.');
          if (liveMarkup !== live) {
            liveMarkup = live;
            open.innerHTML = live;
            updateKitchenOpenPage();
          }
          const date = day.value || today;
          if (historyMarkup !== history || historyDate !== date) {
            const dateChanged = historyDate !== date;
            historyDate = date;
            historyMarkup = history;
            closed.innerHTML = history;
            updateKitchenHistoryPage(dateChanged);
          }
        } catch (error) {
          if (request === generation && sequence === loadSequence) status.textContent = error.message;
        } finally {
          if (request === generation && session && sequence === loadSequence) orderQueueTimer = setTimeout(refresh,8000);
        }
      }
      day.addEventListener('change',refresh);
      onActions(async ({action: operation,id,source}) => {
        if (operation !== 'refresh-kitchen') {
          if (source === 'booking') await rpc('kitchen_set_booking_stage',{ booking_key:id,next_stage:operation });
          else await rpc('kitchen_set_order',{ order_key:id,next_stage:operation });
          if (request !== generation || !session) return;
          status.textContent = operation === 'ready' ? 'Food marked ready for service.' : 'Kitchen preparation started.';
        }
        await refresh();
      });
      await refresh();
    },
    async 'Food Transactions'() {
      await views.renderFilteredTransactions(true);
    },
    async 'My Transactions'() { await views.renderFilteredTransactions(false); },
    async 'Menu Transactions'() {
      await views.renderFilteredTransactions(false);
    },
    async 'Game Sales'() {
      await views.renderFilteredTransactions(false);
    },
    async renderFilteredTransactions(foodOnly) {
      const request = generation;
      const today = localDay();
      const gameOnly = current === 'Game Sales';
      const from = staffWorkspace === 'server' ? new Date(Date.parse(today + 'T00:00:00Z') - 6 * 86400000).toISOString().slice(0,10) : today;
      panel.innerHTML = '<h2>' + (gameOnly ? 'Game sales' : foodOnly ? 'Food transactions' : staffWorkspace === 'server' ? 'My transactions' : 'Menu transactions') + '</h2>' +
        form('kitchen-transaction-filters','<div class="staff-menu-fields">' +
          input('From','first_day','type="date" required max="' + today + '" value="' + from + '"') +
          input('To','last_day','type="date" required max="' + today + '" value="' + today + '"') +
          (foodOnly ? '' : '<label>Department<select name="department_filter">' +
            option('food_drinks','Food & drinks') + option('food','Food') + option('drinks','Drinks') +
            option('all','All departments') + option('shisha-vape-cigars','Shisha & tobacco') + option('games','Games & Entertainment') + '</select></label>') +
          '<label>Subcategory<select name="category_filter">' + option('','All subcategories') + '</select></label>' +
          '<label>Menu item<select name="item_filter">' + option('','All menu items') + '</select></label>' +
          '</div>','Apply filters') + '<div id="kitchen-transaction-results"></div>' +
          action('older-kitchen-sales','Load older transactions','id="kitchen-older-sales" hidden');
      const filters = select('#kitchen-transaction-filters');
      if (gameOnly) filters.elements.department_filter.value = 'games';
      else if (staffWorkspace === 'server') filters.elements.department_filter.value = 'all';
      const category = filters.elements.category_filter;
      const item = filters.elements.item_filter;
      const results = select('#kitchen-transaction-results');
      const older = select('#kitchen-older-sales');
      const updateTransactionPage = searchRenderedRecords(results,'Loaded transactions',':scope > ul > li','Receipt number, date, item or cashier');
      let options = [];
      let activeFilters;
      let last;
      let markup = '';
      let sequence = 0;
      let listing = false;

      function filterValue() {
        return foodOnly ? 'food' : filters.elements.department_filter.value;
      }
      function updateOptions() {
        const group = filterValue();
        const available = options.filter(row => group === 'all' || row.department === group ||
          (group === 'food_drinks' && ['food','drinks'].includes(row.department)));
        const priorCategory = category.value;
        const priorItem = item.value;
        const categories = new Map(available.filter(row => row.category_id != null)
          .map(row => [String(row.category_id),row.category_name]));
        category.innerHTML = option('','All subcategories') + Array.from(categories,([id,name]) => option(id,name)).join('');
        category.value = categories.has(priorCategory) ? priorCategory : '';
        const items = new Map(available.filter(row => !category.value || String(row.category_id) === category.value)
          .map(row => [String(row.item_id),row.item_name]));
        item.innerHTML = option('','All menu items') + Array.from(items,([id,name]) => option(id,name)).join('');
        item.value = items.has(priorItem) ? priorItem : '';
      }

      async function load(data,append = false) {
        const sales = await rpc('filtered_menu_transactions',{ ...data,
          before_day:append ? last.business_day : null,before_sale:append ? last.sale_id : null });
        if (request !== generation || !session) return;
        const page = sales.slice(0,50);
        last = page.at(-1);
        const entries = page.map(sale => '<li class="sales-record"><div class="sales-record-top"><div><strong>' +
          text(saleReference(sale.sale_number) || sale.sale_id.slice(0,8)) + '</strong><p>' + text(sale.business_day) +
          ' · ' + text(sale.cashier || 'Cashier unavailable') + '</p></div><strong>' +
          text(money.format(sale.matching_total)) + '</strong></div>' +
          saleItemSummary(sale.items,'Items sold') +
          '<span class="sales-state">' + (sale.voided ? 'Voided' : 'Finalized') + '</span></li>').join('');
        markup = append ? markup + entries : entries;
        results.innerHTML = markup ? '<p><strong>' + text(money.format(page[0]?.period_total ?? 0)) +
          '</strong> · ' + text(page[0]?.period_units ?? 0) + ' units sold in this selection</p><ul class="sales-list">' +
          markup + '</ul>' : '<p>No transactions match these filters.</p>';
        updateTransactionPage(!append);
        older.hidden = sales.length <= 50;
        activeFilters = data;
      }

      const dates = () => ({ first_day:filters.elements.first_day.value,last_day:filters.elements.last_day.value });
      async function updatePeriod() {
        const token = ++sequence;
        const next = await rpc('transaction_filter_options',dates());
        if (request !== generation || !session || token !== sequence) return false;
        options = next;
        updateOptions();
        return true;
      }

      async function apply() {
        if (listing) return;
        listing = true;
        older.disabled = true;
        try {
          if (!await updatePeriod()) return;
          await load({ ...dates(),department_filter:filterValue(),category_filter:category.value || null,item_filter:item.value || null });
        } finally {
          listing = false;
          older.disabled = false;
        }
      }
      filters.elements.department_filter?.addEventListener('change',updateOptions);
      category.addEventListener('change',updateOptions);
      filters.addEventListener('change',event => {
        if (!['first_day','last_day'].includes(event.target.name) || !filters.checkValidity() || listing) return;
        void updatePeriod().catch(error => { if (request === generation) status.textContent = error.message; });
      });
      submit(filters,status,apply);
      onActions(async () => {
        if (!activeFilters || !last || listing) return;
        listing = true;
        try { await load(activeFilters,true); }
        finally { listing = false; }
      });
      await apply();
    },

    async 'Kitchen Stock'() {
      const request = generation;
      const catalog = await rpc('kitchen_catalog',{});
      if (request !== generation || !session) return;
      publishPendingCount('Kitchen Stock',catalog.stock.filter(item => Number(item.quantity) === 0 ||
        Number(item.quantity) > 0 && item.needs_restock).length);
      const today = localDay();
      const stockOptions = catalog.stock.map(item => option(item.id,item.name + ' (' + item.unit + ')'));
      const plates = catalog.stock.filter(item => /^(plates?|portions?|servings?)$/i.test(item.unit.trim()));
      const number = new Intl.NumberFormat('en-NG',{ maximumFractionDigits:3 });
      const qty = 'type="number" min="0.001" max="999999999.999" step="0.001" required';
      panel.innerHTML = '<h2>Kitchen stock</h2>' + workspaceLinks(['Kitchen Stock History']) + '<section class="stock-summary"><h3>Food stock on hand</h3>' +
        table(['Item','On hand','Low-stock threshold','Status'],catalog.stock.map(item => [
          text(item.name),text(number.format(item.quantity) + ' ' + item.unit),
          item.reorder_level == null ? 'At zero' : text(number.format(item.reorder_level) + ' ' + item.unit),
          Number(item.quantity) === 0 ? 'Out of stock' : item.needs_restock ? 'Low stock' : 'In stock'
        ])) + '</section><section class="inventory-management"><h3>Kitchen stock tools</h3><div class="inventory-tool-grid">' +
        '<details class="inventory-tool"><summary>Add food stock</summary>' +
        form('chef-add-stock',nameField() + input('Stock unit','unit','maxlength="30" placeholder="plates, kg, portions" required') +
          input('Opening quantity','quantity','type="number" min="0" max="999999999.999" step="0.001" value="0" required'),'Add stock') + '</details>' +
        (stockOptions.length ? '<details class="inventory-tool"><summary>Record stock movement or waste</summary>' +
          form('chef-movement',dropdown('Food stock','stock_id',stockOptions) +
            dropdown('Movement','direction',[option('in','Stock in'),option('out','Stock out'),option('waste','Waste')]) +
            input('Quantity','quantity',qty) + input('Reason','note','maxlength="185" required'),'Save movement') + '</details>' +
          '<details class="inventory-tool"><summary>Low-stock alerts</summary>' +
          form('chef-threshold',dropdown('Food stock','stock_id',stockOptions,'chef-threshold-item') +
            input('Alert at or below (blank for zero)','threshold','type="number" min="0.001" max="999999999.999" step="0.001"'),'Save threshold') +
          '</details>' : '') +
        (plates.length ? '<details class="inventory-tool"><summary>Record kitchen batch</summary>' +
          form('chef-batch',dropdown('Prepared stock','output_stock',plates.map(item => option(item.id,item.name))) +
            dropdown('Ingredient recipe','recipe_menu',[option('none','Count prepared plates only'),
              ...catalog.menu.filter(item => catalog.recipes.some(link => link.menu_item_id === item.id)).map(item => option(item.id,item.name))]) +
            input('Plates prepared','plate_count','type="number" min="1" max="100000" step="1" required') +
            input('Batch note','batch_note','maxlength="120" required'),'Record batch') + '</details>' : '') +
        '</div></section>';
      const stockTable = panel.querySelector('.stock-summary > .table-wrap');
      if (stockTable) addTableSearch(stockTable,'Search kitchen stock');
      const stockForm = (id,operation,transform,message) => {
        const key = crypto.randomUUID();
        register(id,data => rpc('kitchen_save_stock',{ request_key:key,details:{ operation,...transform(data) } }),message);
      };
      stockForm('chef-add-stock','add',data => data,'Food stock added.');
      if (stockOptions.length) {
        stockForm('chef-movement','movement',({ stock_id,quantity:amount,direction,note }) => ({
          stock_id,quantity:Number(amount)*(direction === 'in' ? 1 : -1),note:direction === 'waste' ? 'Kitchen waste: ' + note : note
        }),'Food stock movement saved.');
        stockForm('chef-threshold','threshold',({ stock_id,threshold }) => ({ stock_id,threshold:threshold || null }),'Kitchen alert threshold saved.');
        const threshold = select('#chef-threshold');
        threshold.elements.stock_id.addEventListener('change',() => {
          threshold.elements.threshold.value = catalog.stock.find(item => String(item.id) === threshold.elements.stock_id.value)?.reorder_level ?? '';
        });
      }
      if (plates.length) {
        const key = crypto.randomUUID();
        select('#chef-batch').elements.recipe_menu.options[0].remove();
        register('chef-batch',data => rpc('kitchen_record_batch',{ ...data,batch_id:key,
          recipe_menu:data.recipe_menu === 'none' ? null : data.recipe_menu }), 'Kitchen batch recorded.');
      }
    },
    async 'Kitchen Stock History'() {
      const request = generation;
      const today = localDay();
      const number = new Intl.NumberFormat('en-NG',{ maximumFractionDigits:3 });
      panel.innerHTML = workspaceLinks(['Kitchen Stock']) +
        '<section class="inventory-movements"><h3>Food stock history</h3>' +
        form('chef-stock-history','<div class="staff-menu-fields">' +
          input('From','first_day','type="date" required value="' + today + '"') +
          input('To','last_day','type="date" required value="' + today + '"') + '</div>','Apply dates') +
        '<div id="chef-stock-history-results"></div></section>';
      const historyForm = select('#chef-stock-history');
      const historyResults = select('#chef-stock-history-results');
      const updateStockHistoryPage = searchRenderedRecords(historyResults,'Kitchen stock history','tbody tr','Item, date or reason');
      const load = async data => {
        const history = await rpc('kitchen_stock_history',data);
        if (request !== generation || !session) return;
        historyResults.innerHTML = table(['Date','Food stock','Movement','Balance','Reason'],history.map(row => [
          moment.format(new Date(row.created_at)),row.item_name,number.format(row.delta) + ' ' + row.unit,number.format(row.balance),row.reason
        ]));
        updateStockHistoryPage(true);
      };
      submit(historyForm,status,load);
      await load(Object.fromEntries(new FormData(historyForm)));
    },
    async 'Food Menu'() {
      const request = generation;
      const [catalog,orderStates] = await Promise.all([rpc('kitchen_catalog',{}),rpc('menu_order_states',{})]);
      if (request !== generation || !session) return;
      const soldOut = new Set(orderStates.filter(item => item.sold_out).map(item => String(item.id)));
      const categories = new Map(catalog.categories.map(item => [String(item.id),item.name]));
      const stock = new Map(catalog.stock.map(item => [String(item.id),item]));
      panel.innerHTML = '<div class="staff-menu-heading"><h2>Food menu</h2>' +
        '<a class="button" href="/menu/?group=food" target="_blank" rel="noopener">View public Food menu ↗</a></div>' +
        '<details class="staff-menu-section"><summary>Add a food category</summary>' +
        form('chef-category',input('Category name','category_name','maxlength="100" required'),'Add category') + '</details>' +
        '<section class="staff-menu-section"><h3 id="chef-food-title">Add a dish</h3>' +
        form('chef-food','<div class="staff-menu-fields">' + nameField() +
          dropdown('Food category','category_id',catalog.categories.map(item => option(item.id,item.name))) +
          dropdown('Selling unit','selling_unit',['plate','serving','platter','each'].map(unit => option(unit,unit))) +
          input('Price (₦)','price','type="number" min="0" max="9999999999.99" step="0.01" required') + '</div>' +
          '<label>Description<textarea name="description" maxlength="500" rows="3"></textarea></label>' +
          input('Photo (optional)','photo','type="file" accept="image/jpeg,image/png,image/webp"') +
          '<label class="check"><input name="is_extra" type="checkbox"> Offer as an extra or side</label>' +
          '<label class="check"><input name="ordering_paused" type="checkbox"> Pause table ordering</label>' +
          '<p>Prepared food has unlimited sales. Pause ordering when the dish is unavailable; recipes are optional for kitchen batches.</p>' +
          '<label class="check"><input name="available" type="checkbox" checked> Show on the public menu</label>','Save dish') +
          action('cancel-food-edit','Cancel edit','id="chef-food-cancel" hidden') + '</section>' +
        '<section class="staff-menu-section"><h3>Food items</h3><ul class="menu-management-list" id="chef-food-list">' +
        catalog.menu.map(item => '<li><div><strong>' + text(item.name) + '</strong><p>' +
          text((categories.get(String(item.category_id)) || 'Food') + ' · ' + money.format(item.price) + ' / ' + item.selling_unit) +
          ' · ' + (!item.available ? 'Hidden' : item.ordering_paused ? 'Ordering paused' : soldOut.has(String(item.id)) ? 'Sold out' : 'Visible') +
          '</p></div>' + action('edit-food','Edit dish',record(item.id)) + '</li>').join('') + '</ul></section>' +
        (catalog.menu.length && stock.size ? '<section class="staff-menu-section" id="chef-recipes"><h3>Food recipes</h3>' +
          form('chef-recipe',dropdown('Dish','food_id',catalog.menu.map(item => option(item.id,item.name))) +
            dropdown('Food stock','stock_id',catalog.stock.map(item => option(item.id,item.name + ' (' + item.unit + ')'))) +
            input('Quantity per serving','units','type="number" min="0.001" max="999999999.999" step="0.001" required'),'Save ingredient') +
          '<div id="chef-recipe-preview"></div></section>' : '') ;
      const editor = select('#chef-food');
      editor.elements.selling_unit.options[0].remove();
      let selected;
      let uploaded;
      register('chef-category',data => rpc('kitchen_food_category',data),'Food category added.');
      register('chef-food',async ({ photo,...data }) => {
        const details = { ...data,available:data.available === 'on',is_extra:data.is_extra === 'on',
          ordering_paused:data.ordering_paused === 'on',spice_level:selected?.spice_level ?? '',allergen_notes:selected?.allergen_notes ?? '' };
        if (photo?.size) {
          if (!uploaded || uploaded.name !== photo.name || uploaded.modified !== photo.lastModified) {
            uploaded = { name:photo.name,modified:photo.lastModified,path:
              await uploadDisplayImage('menu-media',await compressUploadPhoto(photo,true)) };
          }
          details.photo_path = uploaded.path;
        }
        await rpc('kitchen_save_food',{ food_id:selected?.id ?? null,details });
      },'Food menu item saved.');
      const listing = select('#chef-food-list');
      addListSearch(listing,listing.children,'Find a dish');
      const recipe = select('#chef-recipe');
      let previewRecipe;
      if (recipe) {
        addPickerSearch(recipe.elements.food_id,'Find a dish');
        addPickerSearch(recipe.elements.stock_id,'Find food stock');
        previewRecipe = () => {
          const ingredients = catalog.recipes.filter(link => String(link.menu_item_id) === recipe.elements.food_id.value);
          select('#chef-recipe-preview').innerHTML = ingredients.length ? '<h4>Deducted per serving</h4><ul class="stock-recipe-list">' +
            ingredients.map(link => {
              const item = stock.get(String(link.inventory_id));
              return '<li>' + text(link.units_per_sale + ' ' + item.unit + ' · ' + item.name) +
                action('remove-ingredient','Remove',record(item.id)) + '</li>';
            }).join('') + '</ul>' : '<p>Choose a dish with a recipe to review ingredient quantities for kitchen batches.</p>';
        };
        recipe.elements.food_id.addEventListener('change',previewRecipe);
        register('chef-recipe',data => rpc('kitchen_recipe',data),'Ingredient saved.');
      }
      onActions(async ({ action:operation,id }) => {
        if (operation === 'remove-ingredient') {
          if (!await confirmAction('Remove ingredient?','Future batches will stop using this ingredient in the selected recipe.','Remove ingredient')) return;
          await rpc('kitchen_recipe',{ food_id:recipe.elements.food_id.value,stock_id:id,units:null });
          if (request === generation && session) await show('Food Menu','Ingredient removed.');
          return;
        }
        selected = catalog.menu.find(item => String(item.id) === id);
        uploaded = undefined;
        editor.reset();
        select('#chef-food-title').textContent = selected ? 'Edit ' + selected.name : 'Add a dish';
        select('#chef-food-cancel').hidden = !selected;
        if (selected) {
          for (const field of ['name','category_id','price','description','selling_unit']) editor.elements[field].value = selected[field];
          for (const field of ['available','ordering_paused','is_extra']) editor.elements[field].checked = selected[field];
          if (recipe) {
            recipe.elements.food_id.value = selected.id;
            previewRecipe();
          }
        }
        editor.elements.name.focus();
      });
    },

    'Bill Requests': () => views['Table Orders'](),
    'Table Order History': () => views['Table Orders'](),
    async 'Table Orders'() {
      const orderPage = current;
      const request = generation;
      const fields = 'select=id,table_id,items,total,status,created_at,ready_at,taken_by&order=id.desc';
      const readOpen = () => rows('table_orders',fields + '&status=in.(pending,accepted)');
      const readBills = () => rows('table_bill_requests','select=id,table_id,requested_at&handled_at=is.null&order=id.asc');
      const [open,closed,labels,bills] = await Promise.all([
        readOpen(),
        rows('table_orders',fields + '&status=in.(served,cancelled)&limit=50'),
        rpc('order_table_labels',{}),
        readBills()
      ]);
      const kitchenProgress = await rpc('kitchen_order_progress',{ order_ids:open.map(order => order.id) });
      if (request !== generation || !session) return;
      const kitchenStates = new Map(kitchenProgress.map(item => [String(item.order_id),item.stage]));
      const names = new Map(labels.map(({ id,label }) => [String(id),label]));
      const orderCount = open.filter((order) => order.status === 'pending').length;
      publishPendingCount('Table Orders',open.length);
      publishPendingCount('Bill Requests',bills.length);
      const queue = [...open].sort((first,second) => (first.status === 'accepted') - (second.status === 'accepted') ||
        Date.parse(first.created_at) - Date.parse(second.created_at));
      panel.innerHTML = '<div class="table-orders-heading"><div><h2>' + text(orderPage) + '</h2>' +
        '<p class="table-queue-update" role="status"></p></div>' +
        action('order-refresh','Refresh orders') + '</div>' +
        workspaceLinks(['Table Orders','Bill Requests','Table Order History','Table Setup','Menu Management','Day Close'].filter(view => view !== orderPage)) +
        '<section class="table-order-section" id="bill-requests"' + (orderPage === 'Bill Requests' ? '' : ' hidden') + '><h3>Bill requests <span>' + bills.length + '</span></h3>' +
        (bills.length ? '<ul class="menu-management-list bill-request-list">' + bills.map((bill) =>
          '<li><div><strong>' + text(names.get(String(bill.table_id)) ?? 'Table') + '</strong><p>Requested ' +
          text(moment.format(new Date(bill.requested_at))) + '</p></div>' +
          action('handle-bill','Mark handled',record(bill.id)) + '</li>').join('') + '</ul>' :
          '<p>No outstanding bill requests.</p>') + '</section>' +
        '<div class="table-order-counts" role="group" aria-label="Filter open orders"' + (orderPage === 'Table Orders' ? '' : ' hidden') + '>' +
        [['','All open',open.length],['pending','New orders',orderCount],
          ['accepted','Preparing',open.filter(order => order.status === 'accepted' && !order.ready_at).length],
          ['ready','Ready to serve',open.filter(order => order.status === 'accepted' && order.ready_at).length]]
          .map(([value,label,count]) => '<button type="button" data-queue-filter="' + value + '" aria-pressed="false">' +
            '<span>' + label + '</span><strong>' + count + '</strong></button>').join('') + '</div>' +
        '<section class="table-order-section" aria-labelledby="open-orders-title"' + (orderPage === 'Table Orders' ? '' : ' hidden') + '><h3 id="open-orders-title">Open orders</h3>' +
        (queue.length ? input('Search open orders','table_order_search','type="search" placeholder="Table, order number or item" autocomplete="off"') +
          '<p class="table-order-results" role="status"></p>' : '') + orderList(queue,'No open table orders.') + '</section>' +
        '<section class="table-order-section table-order-history"' + (orderPage === 'Table Order History' ? '' : ' hidden') + '><h3>Recent closed orders <span>' + closed.length + '</span></h3>' +
        orderList(closed,'No served or cancelled orders.') + '</section>' +
        workspaceLinks(['Table Setup','Menu Management','Day Close']);

      function orderList(orders,empty) {
        if (!orders.length) return '<p class="table-order-empty">' + empty + '</p>';
        return '<ul class="table-orders-list">' + orders.map((order) =>
          '<li class="table-order-card" data-order-id="' + text(order.id) + '" data-order-status="' +
          text(order.status === 'accepted' && order.ready_at ? 'ready' : order.status) + '" data-search-text="' +
          text([names.get(String(order.table_id)) ?? 'Table','Order #' + order.id,String(order.id),
            ...order.items.map(({ name }) => name)].join(' ')) +
          '"><div class="table-order-card-heading"><div><strong>' +
          text(names.get(String(order.table_id)) ?? 'Table') + '</strong><p>Order #' + text(order.id) + ' · ' +
          text(moment.format(new Date(order.created_at))) + '</p></div><div class="table-order-state"><span>' +
          text(order.status === 'accepted' && order.ready_at ? 'Ready to serve' :
            { pending:'New · Awaiting confirmation',accepted:'Being prepared',served:'Served',cancelled:'Cancelled' }[order.status]) +
          '</span><strong>' + text(money.format(order.total)) + '</strong></div></div>' +
          '<ul class="table-order-items" aria-label="Items ordered">' + order.items.map((item) =>
          '<li><span>' + text(item.quantity) + ' ×</span> ' + text(item.name) + '</li>').join('') +
          '</ul>' + (kitchenStates.has(String(order.id)) ?
            '<p>Kitchen: ' + (kitchenStates.get(String(order.id)) === 'ready' ? 'Food ready' : 'Preparing food') + '</p>' : '') +
          '<div class="table-order-actions">' +
          (order.taken_by ? '<p>Handled in the waitstaff service queue.</p>' :
            order.status === 'pending' ? action('accept-order','Accept order',record(order.id)) :
            order.status === 'accepted' ?
              (order.ready_at ? '' : action('ready-order','Mark ready',record(order.id))) +
              action('serve-order','Mark served',record(order.id)) : '') +
          (!order.taken_by && ['pending','accepted'].includes(order.status) ? action('cancel-order','Cancel order',record(order.id)) : '') +
          '</div></li>').join('') + '</ul>';
      }
      const openList = panel.querySelector('.table-order-section .table-orders-list');
      const search = panel.querySelector('[name="table_order_search"]');
      const queueButtons = panel.querySelectorAll('[data-queue-filter]');
      const queueResults = panel.querySelector('.table-order-results');
      const cards = search ? Array.from(openList.children) : [];
      const updateQueue = search ? paginateElements(openList,cards,'Open orders') : null;
      function filterQueue() {
        for (const control of queueButtons) {
          control.setAttribute('aria-pressed',String(control.dataset.queueFilter === orderQueueFilter));
        }
        if (!updateQueue) return;
        const matches = cards.filter(({ dataset }) => (!orderQueueFilter || dataset.orderStatus === orderQueueFilter) &&
          (/^#\d+$/.test(search.value) ? '#' + dataset.orderId === search.value : matchesSearch(dataset.searchText,search.value)));
        updateQueue(matches);
        queueResults.textContent = matches.length ? matches.length + (matches.length === 1 ? ' matching order' : ' matching orders') :
          'No open orders match this filter.';
      }
      for (const control of queueButtons) control.addEventListener('click',() => {
        orderQueueFilter = control.dataset.queueFilter;
        filterQueue();
      });
      search?.addEventListener('input',filterQueue);
      filterQueue();
      const queueStatus = panel.querySelector('.table-queue-update');
      const liveSummary = orderPage === 'Table Order History' ? 'Last 50 closed orders' : 'Live queue · ' + orderCount + ' new · ' + bills.length + ' bill requests';
      queueStatus.textContent = liveSummary;
      const snapshot = JSON.stringify([open,bills,kitchenProgress]);
      function canRefreshQueue() {
        return request === generation && session && !document.hidden && !confirmation.open &&
          (document.activeElement === panel || !panel.contains(document.activeElement)) &&
          !panel.querySelector('[data-action]:disabled') && !panel.querySelector('details[open]') &&
          !search?.value && !panel.querySelector('[aria-current="page"]:not([data-page-number="1"])');
      }
      async function refreshQueue() {
        if (request !== generation || !session) return;
        try {
          if (!canRefreshQueue()) return;
          const next = await Promise.all([readOpen(),readBills()]);
          next.push(await rpc('kitchen_order_progress',{ order_ids:next[0].map(order => order.id) }));
          if (!canRefreshQueue()) return;
          if (JSON.stringify(next) !== snapshot) await show(orderPage);
          else if (queueStatus.textContent !== liveSummary) queueStatus.textContent = liveSummary;
        } catch {
          if (request === generation) queueStatus.textContent = 'Live updates interrupted. Retrying automatically.';
        } finally {
          if (request === generation && session) orderQueueTimer = setTimeout(refreshQueue,8000);
        }
      }
      if (orderPage !== 'Table Order History') orderQueueTimer = setTimeout(refreshQueue,8000);
      const closedList = panel.querySelector('.table-order-history .table-orders-list');
      if (closedList) addListSearch(closedList,closedList.children,'Search closed orders');
      const tableList = panel.querySelector('.display-editor .menu-management-list');
      if (tableList) addListSearch(tableList,tableList.children,'Search tables');
      const billList = panel.querySelector('.bill-request-list');
      if (billList) addListSearch(billList,billList.children,'Bill requests');

      onActions(async ({ action:operation,id }) => {
        if (operation === 'order-refresh') return show(orderPage);
        if (operation === 'handle-bill') {
          await rpc('handle_table_bill',{ bill_id:Number(id) });
          if (request === generation && session) await show(orderPage,'Bill request marked handled.');
          return;
        }
        const next = { 'accept-order':'accepted','ready-order':'ready','serve-order':'served','cancel-order':'cancelled' }[operation];
        if (!next || (next === 'cancelled' && !await confirmAction('Cancel order #' + id + '?',
          'The order will be marked cancelled and removed from the active queue.','Cancel order'))) return;
        await rpc('set_table_order_status',{ order_id:Number(id),next_status:next });
        if (request === generation && session) await show(orderPage,'Order ' + next + '.');
      });
    },
    'Add Dining Table': () => views['Table Setup'](),
    async 'Table Setup'() {
      const tablePage = current;
      const request = generation;
      const tables = await rows('dining_tables','select=id,label,scan_token,active&order=label,id');
      if (request !== generation || !session) return;
      const tablesById = new Map(tables.map(entry => [String(entry.id),entry]));
      panel.innerHTML = '<div class="report-heading"><div><h2>' + text(tablePage) + '</h2>' +
        '<p>Manage dining tables and their guest ordering QR codes.</p></div></div>' +
        workspaceLinks(['Table Setup','Add Dining Table','Table Orders','Menu Management'].filter(view => view !== tablePage)) +
        '<section class="display-editor table-order-section"><h3>Table QR codes</h3>' +
          '<p>Print a branded A5 card for each table. Choose Save as PDF in the print dialog to save a PDF copy.</p>' +
          '<div' + (tablePage === 'Add Dining Table' ? '' : ' hidden') + '>' + form('dining-table',input('Table name or number','label','maxlength="40" placeholder="e.g. Table 1" required'),'Add table') + '</div>' + '<div' + (tablePage === 'Table Setup' ? '' : ' hidden') + '>' +
          (tables.length ? '<ul class="menu-management-list">' + tables.map((entry) =>
            '<li><div><strong>' + text(entry.label) + '</strong><p>' +
            (entry.active ? 'Ordering enabled' : 'Ordering paused') + '</p></div><div class="menu-item-actions">' +
            action('print-table-qr','Print QR card',record(entry.id)) +
            action('download-table-qr','Download SVG',record(entry.id)) +
            action('toggle-table',entry.active ? 'Pause orders' : 'Enable orders',record(entry.id)) +
            '</div></li>').join('') + '</ul>' : '<p>No dining tables yet.</p>') + '</div></section>';
      const list = panel.querySelector('.menu-management-list');
      if (list) addListSearch(list,list.children,'Find a table');
      register('dining-table',({ label }) => insert('dining_tables',{ label:label.trim() }),'Table added.');
      onActions(async ({ action:operation,id }) => {
        if (['print-table-qr','download-table-qr','toggle-table'].includes(operation)) {
          const entry = tablesById.get(id);
          if (!entry) return;
          if (operation === 'toggle-table') {
            await update('dining_tables',id,{ active:!entry.active });
            if (request === generation && session) await show('Table Setup',entry.active ? 'Ordering paused.' : 'Ordering enabled.');
          } else {
            const { createTableQrCard } = await import('/table-qr-card.js');
            const destination = 'https://bilorblounge.com/menu/#table=' + entry.scan_token;
            const card = await createTableQrCard(entry.label,destination);
            if (request !== generation || !session) return;
            if (operation === 'print-table-qr') {
              select('.print-table-qr')?.remove();
              const printCard = document.createElement('section');
              printCard.className = 'print-table-qr';
              printCard.innerHTML = card;
              document.body.append(printCard);
              window.addEventListener('afterprint',() => printCard.remove(),{ once:true });
              window.print();
              return;
            }
            const url = URL.createObjectURL(new Blob([card],{ type:'image/svg+xml' }));
            const link = document.createElement('a');
            link.href = url;
            const slug = entry.label.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
            link.download = 'bilorb-table-' + entry.id + (slug ? '-' + slug : '') + '-qr.svg';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url),1000);
          }
          return;
        }
      });
    },
    async 'Pending Bookings'() { await views.Sales(); },
    async 'Pending Sales'() { await views.Sales(); },
    async 'Sales History'() { await views.Sales(); },
    async Sales() {
      const request = generation;
      const cashier = staffWorkspace === 'cashier';
      const waitstaff = staffWorkspace === 'server';
      const canEnter = cashier || waitstaff;
      const bookingQueue = waitstaff && current === 'Pending Bookings';
      const pendingQueue = bookingQueue || (cashier && current === 'Pending Sales');
      const historyOnly = !canEnter || current === 'Sales History';
      const saleFields = 'select=*,waitresses(name),cashier:staff_profiles!sales_recorded_by_fkey(name),sale_items(menu_item_id,item_name,quantity,unit_price)';
      const [serviceNames, menu, sales, ready, pending, onDuty, checkoutSettings] = await Promise.all([
        cashier ? rows('waitresses', 'select=id,name,manually_entered&active=eq.true&order=name') : [],
        rows('menu_items', 'select=id,name,price,photo_path,game_kind,ordering_paused,menu_categories(name,menu_group)&available=eq.true&order=name,id'),
        historyOnly ? rows('sales', saleFields + '&' + recent('created_at.desc')) : [],
        canEnter ? rpc('sale_ready_menu_items',{}) : [],
        canEnter ? rpc('list_pending_sales_with_kitchen',{}) : [],
        canEnter ? rpc('pending_sale_cashiers',{}) : [],
        canEnter ? rpc('get_checkout_settings',{}) : null
      ]);
      if (historyOnly && lastSaleId && !sales.some(({ id }) => id === lastSaleId)) {
        sales.unshift(...await rows('sales',saleFields + '&id=eq.' + encodeURIComponent(lastSaleId)));
      }
      if (request !== generation || !session) return;
      const servers = serviceNames.filter(person => !person.manually_entered);
      const manualServiceIds = new Set(serviceNames.filter(person => person.manually_entered).map(person => String(person.id)));
      const readyIds = new Set(ready.map(({ menu_item_id }) => String(menu_item_id)));
      const menuPhotos = new Map(menu.map((item) => [String(item.id),
        publishedImage('menu-media',item.photo_path) || menuArtwork(item.menu_categories?.name)]));
      const editingDraft = pending.find(draft => draft.id === editingBookingId);
      const existingFoodIds = new Set((editingDraft?.items || []).map(item => String(item.id)));
      const sellable = menu.filter(item => readyIds.has(String(item.id)) ||
        (item.menu_categories?.menu_group === 'food' && existingFoodIds.has(String(item.id))));
      if(canEnter && shiftAccess?.allowed && offlineStore()) {
        try {
          offlineStore().saveSnapshot({allowed:true,verifiedAt:Date.now(),account:{id:profile.id,name:profile.name,role:staffWorkspace,status:'active'},
            menuVerifiedAt:Date.now(),items:sellable.map(({id,name,price,menu_categories})=>({id,name,price,menu_categories})),
            cashiers:onDuty,servers:servers.map(({id,name})=>({id,name}))});
        } catch { /* Online selling works independently of local storage. */ }
      }
      const unlinked = menu.filter(item => item.menu_categories?.menu_group !== 'food' && !item.game_kind && !readyIds.has(String(item.id))).length;
      const latestSale = !waitstaff && sales.find(({ id }) => id === lastSaleId);
      const nameCounts = new Map();
      for (const { name } of servers) {
        const key = name.trim().toLocaleLowerCase();
        nameCounts.set(key,(nameCounts.get(key) || 0) + 1);
      }
      const today = localDay();
      const formatDay = new Intl.DateTimeFormat('en-NG',{dateStyle:'medium',timeZone:'UTC'});
      const receiptNumber = (id) => String(id).replaceAll('-','').slice(0,12).toUpperCase();
      const recordedBy = (sale) => sale.cashier?.name || (sale.recorded_by === profile.id ? profile.name : '—');
      const editorAvailable = canEnter && (sellable.length || (pendingQueue && pending.length));
      const hasEditor = !pendingQueue && !historyOnly && editorAvailable;
      const bookingRef = number => 'BL-P-' + String(number).padStart(6,'0');
      const terminalOptions = () => option('','Choose POS machine') + checkoutSettings.terminals.map(t => option(t.id,t.name)).join('');
      let terminalRefresh;
      function refreshPosMachines() {
        if(terminalRefresh) return terminalRefresh;
        terminalRefresh=(async()=>{
          const latest=await rpc('get_checkout_settings',{});
          if(request!==generation || !session) return false;
          if(JSON.stringify(latest.terminals)!==JSON.stringify(checkoutSettings.terminals)) {
            checkoutSettings.terminals=latest.terminals;
            let removed=false;
            for(const picker of panel.querySelectorAll('[data-checkout-fields] select[name="terminal_id"], [data-checkout-fields] select[name^="share_terminal_"]')) {
              const selected=picker.value;
              picker.innerHTML=terminalOptions();
              if(Array.from(picker.options).some(option=>option.value===selected)) picker.value=selected;
              else if(selected) removed=true;
            }
            if(removed) status.textContent='A selected POS machine is no longer active. Choose a current machine before finalizing.';
          }
          return true;
        })().finally(()=>{terminalRefresh=null;});
        return terminalRefresh;
      }
      async function monitorPosMachines() {
        if(request!==generation || !session) return;
        try { if(navigator.onLine) await refreshPosMachines(); }
        catch { /* Existing order items and payment fields stay intact. */ }
        if(request===generation && session) setTimeout(monitorPosMachines,12000);
      }
      if(cashier && (hasEditor || pendingQueue)) setTimeout(monitorPosMachines,12000);
      const paymentFields = () => '<div data-checkout-fields>' +
        '<label>Payment method<select name="payment">' + option('','Choose payment') +
        [...checkoutMethods,'Split'].map(method => option(method,paymentLabels[method])).join('') + '</select></label>' +
        '<label data-terminal-label hidden>POS machine<select name="terminal_id" disabled>' + terminalOptions() + '</select></label>' +
        '<div data-single-reference>' + input('Payment reference (optional)','payment_reference','maxlength="80" autocomplete="off"') + '</div>' +
        '<div data-split-payments hidden><h4>Split customer payments</h4><p>Enter each guest share or payment method. Collect the full bill before finalizing.</p>' +
        '<label>Number of payments<select name="split_count">' + Array.from({length:7},(_,i) => option(i+2,String(i+2))).join('') + '</select></label>' +
        Array.from({length:8},(_,i) => '<fieldset data-payment-share="' + i + '" class="sale-items" hidden disabled><legend>Payment ' + (i+1) + '</legend>' +
          input('Guest or share (optional)','share_guest_' + i,'maxlength="60"') +
          '<label>Method<select name="share_method_' + i + '">' + option('','Choose payment') + checkoutMethods.map(method => option(method,paymentLabels[method])).join('') + '</select></label>' +
          input('Amount (₦)','share_amount_' + i,'type="number" min="0.01" step="0.01" inputmode="decimal"') +
          '<label data-share-terminal>POS machine<select name="share_terminal_' + i + '">' + terminalOptions() + '</select></label>' +
          input('Reference (optional)','share_reference_' + i,'maxlength="80"') + '</fieldset>').join('') + '</div></div>';
      function syncPaymentFields(fields) {
        const method = fields.querySelector('[name="payment"]').value;
        const split = method === 'Split';
        const terminal = fields.querySelector('[name="terminal_id"]');
        const usesPos = ['Card','POS Transfer'].includes(method);
        terminal.disabled = fields.querySelector('[data-terminal-label]').hidden = !usesPos;
        if (!usesPos) terminal.value = '';
        const reference = fields.querySelector('[name="payment_reference"]');
        fields.querySelector('[data-single-reference]').hidden = reference.disabled = split;
        const shares = fields.querySelector('[data-split-payments]');
        shares.hidden = !split;
        const count = Number(fields.querySelector('[name="split_count"]').value);
        fields.querySelector('[name="split_count"]').disabled = !split;
        for (const share of shares.querySelectorAll('[data-payment-share]')) {
          const i = Number(share.dataset.paymentShare);
          share.disabled = share.hidden = !split || i >= count;
          const terminalField = share.querySelector('[name="share_terminal_' + i + '"]');
          const usePos = ['Card','POS Transfer'].includes(share.querySelector('[name="share_method_' + i + '"]').value);
          terminalField.disabled = share.querySelector('[data-share-terminal]').hidden = !usePos;
          if (!usePos) terminalField.value = '';
        }
      }
      function paymentDetails(fields,items,discountPercent = 0) {
        const method = fields.querySelector('[name="payment"]');
        const terminal = fields.querySelector('[name="terminal_id"]');
        const quote = checkoutTotals(checkoutSettings,items,discountPercent);
        if (!method.value) { method.focus(); throw new Error('Choose a payment method before finalizing.'); }
        if (!terminal.disabled && !terminal.value) { terminal.focus(); throw new Error('Choose the POS machine used for this payment.'); }
        const checkout = {terminal_id:terminal.value || null,reference:method.value === 'Split' ? null : fields.querySelector('[name="payment_reference"]').value.trim() || null,
          vat_version:checkoutSettings.version,expected_total:quote.total};
        if (method.value === 'Split') {
          checkout.payments = Array.from({length:Number(fields.querySelector('[name="split_count"]').value)},(_,i) => {
            const value = name => fields.querySelector('[name="share_' + name + '_' + i + '"]').value;
            const payment = {method:value('method'),amount:Number(value('amount')),terminal_id:value('terminal') || null,reference:value('reference').trim() || null,guest:value('guest').trim() || null};
            if (!payment.method || !(payment.amount>0) || !Number.isFinite(payment.amount) ||
              (['Card','POS Transfer'].includes(payment.method) && !payment.terminal_id)) throw new Error('Complete each split payment amount, method and POS machine.');
            return payment;
          });
          if (checkout.payments.reduce((sum,p) => sum + Math.round(p.amount*100),0) !== Math.round(quote.total*100)) throw new Error('Split payments must equal ' + money.format(quote.total) + '.');
        }
        return checkout;
      }
      panel.onchange = event => {
        if (request !== generation) return;
        const fields = event.target.closest('[data-checkout-fields]');
        if (fields) syncPaymentFields(fields);
      };
      panel.innerHTML = '<div class="sale-heading" id="sale-start"><div><h2>' +
        (bookingQueue ? 'Pending bookings' : pendingQueue ? 'Pending sales' : historyOnly ? 'Sales history' : waitstaff ? 'Book a customer order' : 'Record a sale') + '</h2><p>' +
        (pendingQueue ? 'Review unpaid bookings and resume or finalize their payments.' : historyOnly ? 'Review recorded sales and receipts.' : waitstaff ? 'Add the customer’s items and send the order to a cashier on shift for payment.' :
          cashier ? 'Save a payment or park an unpaid sale and start another.' : 'Review recorded sales and receipts.') +
        '</p></div></div>' +
        (waitstaff ? workspaceLinks(bookingQueue ? ['Sales','My Transactions','Offline Orders'] : ['Pending Bookings','Offline Orders']) : cashier ? workspaceLinks(historyOnly ? ['Sales','Pending Sales','Refund Requests','Menu Transactions','Offline Orders'] : pendingQueue ? ['Sales','Sales History','Service Orders','Shift Handover','Offline Orders'] : ['Pending Sales','Sales History','Offline Orders']) : workspaceLinks(['Menu Transactions','Discount Approvals','Refund Requests','Business Reports','POS & VAT'])) +
        (latestSale && !latestSale.voided ? '<aside class="sale-receipt-ready" aria-label="Most recent saved sale"><div><strong>Receipt ready</strong><p>' + text(money.format(latestSale.amount)) +
          ' · ' + text(latestSale.payment) + ' · ' + text(saleReference(latestSale.sale_number) || '#' + receiptNumber(latestSale.id)) + '</p></div>' +
          action('print-sale','Print receipt',record(latestSale.id)) + '</aside>' : '') +
        (canEnter && !pendingQueue && !historyOnly && unlinked ? '<aside class="inventory-alert"><div><strong>' + unlinked + (unlinked === 1 ?
          ' menu item needs' : ' menu items need') + ' a stock recipe</strong><p>Drinks and other stock-backed items need a recipe. Prepared food is unlimited.</p></div>' +
          (managerCan('stock') ? action('open-recipes','Set up recipes') : '') + '</aside>' : '') +
        (pendingQueue ? '<section class="sales-history pending-sale-section" aria-labelledby="pending-sales-heading">' +
          '<div class="sales-history-heading"><h3 id="pending-sales-heading">' + (waitstaff ? 'Awaiting payment' : 'Pending sales') +
          '</h3>' + action('refresh-pending-sales','Refresh queue') + '</div>' +
          input('Search pending orders','pending_order_search','type="search" placeholder="Booking number, item or waitstaff name" autocomplete="off"') +
          (cashier ? action('handover-bookings','Shift handover') : '') + '<p id="pending-sales-count" role="status"></p><p id="pending-search-results" role="status" hidden></p><div id="pending-sales-list"></div>' +
          '</section>' : '') +
        (hasEditor ? '<div class="sale-entry">' + form('sale','<p id="sale-booking-source" class="sale-booking-source" hidden></p>' +
        '<fieldset class="sale-items sale-payment"><legend id="sale-editor-title">' + (waitstaff ? 'Booking details' : 'Sale details') +
        '</legend><div class="sale-fields">' +
        (cashier ?
        dropdown('Served by', 'waitress_id', [...servers.map(({ id,name }) =>
          option(id,nameCounts.get(name.trim().toLocaleLowerCase()) > 1 ? name + ' (#' + id + ')' : name)),option('other','Other (enter name)')]) +
        '<div id="other-served-by" hidden>' + input('Served by name','served_by','maxlength="100" autocomplete="off" placeholder="Enter the person’s name" disabled') + '</div>' +
        paymentFields() +
        input('Business date (Ibadan)','sale_date','type="date" value="' + today + '" max="' + today + '" required') :
        dropdown('Cashier on shift','assigned_cashier',[option('auto','Assign an available cashier')])) + '</div></fieldset>' +
        '<fieldset class="sale-items"><legend>Items sold</legend><div id="sale-lines"></div>' +
        '<button type="button" id="add-sale-line" class="button">Add another item</button></fieldset>' +
        '<details class="sale-notes"' + (waitstaff ? ' open' : '') + '><summary>Add a reference or note</summary><label>' +
        (waitstaff ? 'Customer, table, or order reference (optional)' : 'Receipt reference or notes (optional)') +
        '<textarea name="notes" maxlength="500" rows="2" placeholder="e.g. Receipt 1042 or Table 6"></textarea></label></details>' +
        '<div class="sale-preview"><div><span>Sale total</span><p id="sale-unit-count">No items selected</p></div>' +
        '<output id="sale-preview" aria-live="polite">—</output></div>' +
        '<p id="sale-vat-preview" aria-live="polite"></p>' +
        (cashier ? '<div class="sale-pending-eligibility" id="sale-pending-eligibility" hidden>' +
          '<p id="sale-pending-message" role="status"></p>' +
          '<button type="button" class="button" id="sale-cashier-check-in" hidden>Check in for shift</button></div>' +
          '<div class="pending-sale-actions"><button type="button" class="button" id="park-sale">Save as pending</button>' +
          '<button type="button" class="button" id="new-sale" hidden>Start another sale</button></div>' :
          '<button type="button" class="button" id="new-sale" hidden>Cancel editing</button>'),
        waitstaff ? 'Send order to cashier' : 'Finalize sale') + '</div>' : canEnter && !pendingQueue && !historyOnly ?
        '<p class="sale-entry">No menu items are ready for sale. Ask a manager to set up recipes in Stock Management.</p>' : '') +
        (!historyOnly ? '' :
        '<section class="sales-history" aria-labelledby="sales-history-heading"><div class="sales-history-heading">' +
        '<h3 id="sales-history-heading">Recent sales</h3></div>' +
        (sales.length ? '<div class="sales-history-filters">' +
          input('Search recent sales','sales_history_search','type="search" placeholder="Receipt number, staff or item" autocomplete="off"') +
          input('Business date','sales_history_date','type="date"') +
          '<label>Sale status<select id="sales-history-status">' + option('','All statuses') +
          option('recorded','Recorded') + option('voided','Voided') + option('refunded','Refunded') + '</select></label></div>' +
          '<p id="sales-history-count" role="status"></p><ul class="sales-list">' + sales.map((sale) => {
          const date = formatDay.format(new Date(sale.sale_date + 'T00:00:00Z'));
          const server = sale.waitresses?.name || 'Waitstaff';
          const amount = money.format(sale.amount);
          const state = sale.refund_at ? 'Refunded' : sale.voided ? 'Voided' : 'Recorded';
          const items = sale.sale_items || [];
          const reference = saleReference(sale.sale_number);
          return '<li class="sales-record" data-business-date="' + text(sale.sale_date) +
            '" data-sale-status="' + state.toLowerCase() + '" data-search-text="' +
            text([date,sale.sale_date,server,recordedBy(sale),amount,sale.payment,state,sale.notes,reference,receiptNumber(sale.id),
              ...items.map((item) => item.item_name)].join(' ')) + '">' +
            '<div class="sales-record-top"><div><strong>' + text(reference ? 'Sale ' + reference : 'Receipt #' + receiptNumber(sale.id)) + '</strong><p><time datetime="' +
            text(sale.sale_date) + '">' + text(date) + '</time> · ' + text(sale.payment) +
            '</p></div><strong>' + text(amount) + '</strong></div>' +
            '<dl class="sales-record-staff"><div><dt>Served by</dt><dd>' + text(server) +
            '</dd></div><div><dt>Recorded by</dt><dd>' + text(recordedBy(sale)) + '</dd></div></dl>' +
            saleItemSummary(items,'Items sold',{ vatMode:sale.vat_mode,vatAmount:sale.vat_amount,
              photoFor:item => menuPhotos.get(String(item.menu_item_id)) || menuArtwork() }) +
            paymentBreakdown(sale.split_payments,sale.discount_amount) + (sale.refund_reason ? '<p>' + text('Refund: ' + sale.refund_reason) + '</p>' : '') +
            '<div class="sales-record-bottom"><span class="sales-state" data-voided="' + Boolean(sale.voided) + '">' + state + '</span>' +
            action('print-sale','Print receipt',record(sale.id)) +
            (managerCan('sales') && !sale.voided ? action('refund-sale','Record full refund',record(sale.id)) + action('void','Void sale',record(sale.id)) : '') +
            (cashier && !sale.voided && sale.recorded_by===profile.id ? action('request-refund','Request refund',record(sale.id)) : '') + '</div>' +
            (sale.notes ? '<details><summary>Receipt or notes</summary><p>' + text(sale.notes) + '</p></details>' : '') + '</li>';
        }).join('') + '</ul>' : '<p>No sales have been recorded yet.</p>') + '</section>');
      const list = panel.querySelector('[aria-labelledby="sales-history-heading"] .sales-list');
      if (list) {
        const search = panel.querySelector('[name="sales_history_search"]');
        const date = panel.querySelector('[name="sales_history_date"]');
        const state = select('#sales-history-status');
        const count = select('#sales-history-count');
        const cards = Array.from(list.children);
        const updatePage = paginateElements(list,cards,'Recent sales');
        function filterSales() {
          const matches = cards.filter(({ dataset }) =>
            (!date.value || dataset.businessDate === date.value) &&
            (!state.value || dataset.saleStatus === state.value) &&
            matchesSearch(dataset.searchText,search.value));
          updatePage(matches);
          count.textContent = matches.length ? matches.length + (matches.length === 1 ? ' recent sale' : ' recent sales') :
            'No recent sales match your filters.';
        }
        search.addEventListener('input',filterSales);
        date.addEventListener('change',filterSales);
        state.addEventListener('change',filterSales);
        filterSales();
      }
      let openPendingSale;
      let currentPending = pending;
      let cashierChoices = onDuty;
      const queue = select('#pending-sales-list');
      const queueCount = select('#pending-sales-count');
      const pendingSearch = panel.querySelector('[name="pending_order_search"]');
      const pendingSearchResults = select('#pending-search-results');
      const updatePendingPage = paginateRenderedRecords(queue,waitstaff ? 'Pending bookings' : 'Pending sales','[data-pending-card]');
      const cashierPicker = panel.querySelector('[name="assigned_cashier"]');
      let refreshingPending = false;
      let cashierChoiceRequest = 0;
      let showCashierEligibility = () => {};
      function filterPendingSales(reset = false) {
        if (!queue || !pendingSearch) return;
        const query = pendingSearch.value.trim();
        const matches = card => matchesSearch(card.dataset.searchText,query);
        const count = Array.from(queue.querySelectorAll('[data-pending-card]')).filter(matches).length;
        updatePendingPage(reset,matches);
        pendingSearchResults.hidden = !query;
        pendingSearchResults.textContent = count ? count + (count === 1 ? ' matching booking' : ' matching bookings') : 'No pending bookings match your search.';
      }
      pendingSearch?.addEventListener('input',() => filterPendingSales(true));
      function renderPendingSales() {
        if (!queue) return;
        const draftedPayments = new Map(Array.from(queue.querySelectorAll('[data-pending-card]'),card => [
          card.dataset.pendingCard,Array.from(card.querySelectorAll('[data-checkout-fields] :is(input,select)'),
            field => [field.name,field.value])
        ]));
        publishPendingCount(waitstaff ? 'Pending Bookings' : 'Pending Sales',currentPending.length);
        queueCount.textContent = cashier ? currentPending.length + ' of 50 pending sales' :
          currentPending.length + (currentPending.length === 1 ? ' pending booking' : ' pending bookings');
        queue.innerHTML = currentPending.length ? '<ul class="sales-list">' + currentPending.map(draft => {
          const customerOrder = draft.booked_role === 'server';
          const quote = checkoutTotals(checkoutSettings,draft.items,draft.discount_percent || 0);
          const searchText = [bookingRef(draft.booking_number),draft.booking_number,'#' + draft.booking_number,
            draft.booked_by_name,draft.server_name,...draft.items.map(item => item.name)].filter(Boolean).join(' ');
          return '<li class="sales-record" data-pending-card="' + text(draft.id) +
          '" data-search-text="' + text(searchText) + '"><div class="sales-record-top"><div><strong>' +
          (customerOrder ? 'Customer order ' : 'Parked sale ') + text(bookingRef(draft.booking_number)) +
          '</strong><p>' + text(moment.format(new Date(draft.updated_at))) + '</p></div><strong>' +
          text(money.format(quote.total)) + '</strong></div><dl class="sales-record-staff"><div><dt>' +
          (customerOrder ? 'Booked by waitstaff' : 'Parked by') + '</dt><dd>' + text(draft.booked_by_name || draft.server_name) +
          '</dd></div><div><dt>Served by</dt><dd>' + text(draft.server_name) + '</dd></div><div><dt>Assigned cashier</dt><dd>' + text(draft.cashier_name) +
          '</dd></div><div><dt>Items</dt><dd>' + text(draft.items.reduce((sum,line) => sum + line.quantity,0)) +
          '</dd></div></dl>' +
          saleItemSummary(draft.items,'Items ordered',{ vatMode:checkoutSettings.mode,vatAmount:quote.tax }) +
          (draft.notes ? '<p>' + text(draft.notes) + '</p>' : '') +
          (draft.overdue_alert_at || Date.now()-Date.parse(draft.created_at)>=30*60000 ? '<p class="sales-state pending-sale-state">Overdue · unpaid 30+ minutes</p>' : '') +
          (draft.discount_status ? '<p>Discount ' + text(draft.discount_status) + (quote.discount ? ' · ' + text(money.format(quote.discount)) : '') + '</p>' : '') +
          '<div class="sales-record-bottom"><span class="sales-state pending-sale-state">Awaiting payment</span>' +
          (draft.kitchen_stage ? '<span class="sales-state">' + text({new:'Kitchen · New',preparing:'Kitchen · Preparing',ready:'Food ready',served:'Food served'}[draft.kitchen_stage]) + '</span>' : '') +
          (draft.kitchen_stage === 'ready' ? action('serve-booking-food','Mark food served',record(draft.id)) : '') +
          (cashier && draft.service_order_id ?
            paymentFields() +
              action('finalize-table-bill','Finalize table bill',record(draft.id)) :
            editorAvailable && !draft.service_order_id && (cashier || (waitstaff && customerOrder)) ? action('resume-pending-sale',
              waitstaff ? 'Edit booking' : customerOrder ? 'Review customer order' : 'Resume sale',record(draft.id)) : '') +
          (cashier && !draft.discount_status ? action('request-discount','Request discount',record(draft.id)) : '') +
          (cashier && !draft.service_order_id && !['pending','approved'].includes(draft.discount_status) && (!draft.kitchen_stage || ['new','served'].includes(draft.kitchen_stage)) ? action('merge-bookings','Merge booking',record(draft.id)) + action('split-booking','Split bill by items',record(draft.id)) : '') +
          action('print-booking','Print booking slip',record(draft.id)) +
          action('cancel-pending-sale','Cancel booking',record(draft.id)) + '</div></li>';
        }).join('') + '</ul>' :
          '<p>' + (cashier ? 'Park a sale or wait for a booking from waitstaff.' : 'Bookings you send to a cashier will appear here.') + '</p>';
        for (const card of queue.querySelectorAll('[data-pending-card]')) {
          const fields = card.querySelector('[data-checkout-fields]');
          if (!fields) continue;
          for (const [name,value] of draftedPayments.get(card.dataset.pendingCard) ?? []) {
            fields.querySelector('[name="' + name + '"]').value = value;
          }
          syncPaymentFields(fields);
        }
        filterPendingSales();
      }
      function updateCashierPicker() {
        if (!cashierPicker) return;
        const previous = cashierPicker.value || 'auto';
        cashierPicker.innerHTML = option('auto','Assign an available cashier') + cashierChoices.map(person =>
          '<option value="' + text(person.cashier_id) + '"' + (person.pending_count >= 50 ? ' disabled' : '') + '>' +
          text(person.cashier_name + (person.pending_count >= 50 ? ' · Queue full' : '')) + '</option>').join('');
        cashierPicker.value = Array.from(cashierPicker.options).some(entry => entry.value === previous && !entry.disabled) ?
          previous : 'auto';
      }
      async function refreshCashierChoices() {
        const load = ++cashierChoiceRequest;
        const choices = await rpc('pending_sale_cashiers',{});
        if (request !== generation || !session || load !== cashierChoiceRequest) return;
        if (JSON.stringify(cashierChoices) !== JSON.stringify(choices)) {
          cashierChoices = choices;
          updateCashierPicker();
        }
        showCashierEligibility();
      }
      async function refreshPendingSales(showError = false) {
        clearTimeout(pendingSalesTimer);
        if (refreshingPending || request !== generation || !session) return;
        refreshingPending = true;
        try {
          const [updated] = await Promise.all([
            rpc('list_pending_sales_with_kitchen',{}),
            refreshCashierChoices(),rpc('alert_overdue_bookings',{}).catch(() => {})
          ]);
          if (request !== generation || !session) return;
          publishPendingCount(waitstaff ? 'Pending Bookings' : 'Pending Sales',updated.length);
          if (JSON.stringify(currentPending) !== JSON.stringify(updated) &&
              !queue?.querySelector('[data-checkout-fields]:focus-within')) {
            currentPending = updated;
            renderPendingSales();
          }
        } catch (error) {
          if (showError && request === generation && session) status.textContent = error.message;
        } finally {
          refreshingPending = false;
          if (request === generation && session) pendingSalesTimer = setTimeout(refreshPendingSales,12000);
        }
      }
      updateCashierPicker();
      if (queue) {
        renderPendingSales();
        pendingSalesTimer = setTimeout(refreshPendingSales,12000);
      }
      if (hasEditor) {
        const saleForm = select('#sale');
        function syncServedBy(focus = false) {
          if (!cashier) return;
          const picker = saleForm.elements.waitress_id;
          const field = saleForm.elements.served_by;
          const other = picker.value === 'other';
          select('#other-served-by').hidden = !other;
          field.disabled = !other;
          field.required = other;
          if (other && focus) field.focus();
        }
        if (cashier) {
          saleForm.elements.waitress_id.addEventListener('change',() => syncServedBy(true));
          syncServedBy();
        }
        const lines = select('#sale-lines');
        const preview = select('#sale-preview');
        const unitCount = select('#sale-unit-count');
        const itemsById = new Map(sellable.map((item) => [String(item.id),item]));
        const itemOptions = Object.entries(menuGroups).map(([group,label]) => {
          const entries = sellable.filter(item => (item.menu_categories?.menu_group || 'food') === group);
          return entries.length ? '<optgroup label="' + text(label) + '">' + entries.map(({id,name,price}) => option(id,name + ' · ' + money.format(price))).join('') + '</optgroup>' : '';
        }).join('');
        const addLine = () => {
          lines.insertAdjacentHTML('beforeend','<div class="sale-line"><div class="sale-line-product">' +
            '<img class="sale-item-photo" width="48" height="48" alt="" hidden>' +
            '<label>Menu item<select required>' + option('','Choose an item') + itemOptions + '</select></label></div>' +
            '<label>Quantity<input type="number" inputmode="numeric" min="1" max="2147483647" step="1" value="1" required></label>' +
            '<span class="sale-line-total"><span>Subtotal</span><strong>—</strong></span>' +
            '<button type="button" class="button sale-line-remove">Remove</button></div>');
          return lines.lastElementChild.querySelector('select');
        };
        let draftInEditor;
        let draftChanged = false;
        function updateTotal() {
          let total = 0;
          const pricingItems = [];
          let units = 0;
          let complete = true;
          const selected = new Set();
          for (const line of lines.children) {
            const item = line.querySelector('select');
            const quantity = line.querySelector('input[type="number"]');
            const product = itemsById.get(item.value);
            const image = line.querySelector('.sale-item-photo');
            const photo = menuPhotos.get(item.value);
            image.hidden = !photo;
            if (photo) {
              if (image.getAttribute('src') !== photo) image.src = photo;
            } else image.removeAttribute('src');
            const subtotal = product && quantity.validity.valid ?
              Math.round(Number(product.price) * 100) * quantity.valueAsNumber : null;
            item.setCustomValidity(selected.has(item.value) ? 'Change the quantity on the existing line for this item.' : '');
            if (item.value) selected.add(item.value);
            if (subtotal == null || !item.validity.valid) complete = false;
            if (subtotal != null) {
              total += subtotal;
              units += quantity.valueAsNumber;
              pricingItems.push({ id:product.id,unit_price:product.price,quantity:quantity.valueAsNumber });
            }
            line.querySelector('strong').textContent = subtotal == null ? '—' : money.format(subtotal / 100);
            line.querySelector('.sale-line-remove').hidden = lines.children.length === 1;
          }
          const quote = complete ? checkoutTotals(checkoutSettings,pricingItems,!draftChanged ? draftInEditor?.discount_percent || 0 : 0) : null;
          preview.textContent = quote ? money.format(quote.total) : '—';
          select('#sale-vat-preview').textContent = quote && checkoutSettings.mode !== 'off' ?
            'Subtotal before VAT ' + money.format(quote.subtotal) + ' | VAT ' + money.format(quote.tax) + (quote.discount ? ' | Discount ' + money.format(quote.discount) : '') : quote?.discount ? 'Approved discount ' + money.format(quote.discount) : '';
          unitCount.textContent = units ? units + (units === 1 ? ' unit selected' : ' units selected') : 'No items selected';
          return total;
        }
        addLine();
        updateTotal();
        lines.addEventListener('input',updateTotal);
        lines.addEventListener('change',updateTotal);
        select('#add-sale-line').addEventListener('click', () => {
          addLine().focus();
          if(draftInEditor) draftChanged=true;
          updateTotal();
          persistEditorDraft();
        });
        lines.addEventListener('click', (event) => {
          const control = event.target.closest('.sale-line-remove');
          if (control && lines.children.length > 1) {
            control.closest('.sale-line').remove();
            if(draftInEditor) draftChanged=true;
            updateTotal();
            select('#add-sale-line').focus();
            persistEditorDraft();
          }
        });
        let saleId = crypto.randomUUID();
        let capturedAt=new Date().toISOString();
        let savingSale = false;
        const park = select('#park-sale');
        const startAnother = select('#new-sale');
        const editorTitle = select('#sale-editor-title');
        const bookingSource = select('#sale-booking-source');
        const eligibility = select('#sale-pending-eligibility');
        const eligibilityMessage = select('#sale-pending-message');
        const checkIn = select('#sale-cashier-check-in');
        if (cashier) showCashierEligibility = (message = '') => {
          const block = pendingSaleBlock(cashierChoices,profile.id,!draftInEditor);
          const notice = message || pendingSaleMessages[block] || '';
          eligibility.hidden = !notice;
          checkIn.hidden = block !== 'shift';
          if (eligibilityMessage.textContent !== notice) eligibilityMessage.textContent = notice;
        };
        async function canSavePending() {
          if (!cashier) return true;
          if (!pendingSaleBlock(cashierChoices,profile.id,!draftInEditor)) return true;
          await refreshCashierChoices();
          if (request !== generation || !session) return false;
          const block = pendingSaleBlock(cashierChoices,profile.id,!draftInEditor);
          if (!block) return true;
          showCashierEligibility();
          if (block === 'shift') checkIn.focus({ preventScroll:true });
          return false;
        }
        async function explainPendingError(error) {
          if (!cashier || request !== generation || !session ||
            !/check in|cashier has checked out/i.test(error.message)) return false;
          try { await refreshCashierChoices(); } catch { return false; }
          if (request !== generation || !session || !pendingSaleBlock(cashierChoices,profile.id,!draftInEditor)) return false;
          showCashierEligibility();
          return true;
        }
        showCashierEligibility();
        function persistEditorDraft() {
          if(!session || request!==generation || !offlineStore()) return;
          const draftItems=Array.from(lines.children,line=>{
            const item=itemsById.get(line.querySelector('select').value);
            const quantity=line.querySelector('input[type="number"]').valueAsNumber;
            return item && Number.isInteger(quantity) && quantity>0 ? {id:item.id,name:item.name,quantity,unit_price:item.price}:null;
          }).filter(Boolean);
          const value=name=>saleForm.elements[name]?.value || '';
          const draft={id:draftInEditor?.id || saleId,capturedAt,items:draftItems,notes:value('notes'),businessDate:value('sale_date'),
            serverId:value('waitress_id'),servedBy:value('served_by'),assignedCashier:value('assigned_cashier')==='auto'?null:value('assigned_cashier')||null,
            serverVersion:draftInEditor?.version??null};
          if(!draftItems.length && !draft.notes) { offlineStore()?.clearDraft(draft.id); return; }
          try { offlineStore().saveDraft(draft); }
          catch(error) { status.textContent=error.message; }
        }
        const markDraftChanged = event => {
          if (!event.target.closest('[data-checkout-fields],.staff-picker-search')) {
            if(draftInEditor) { draftChanged=true; updateTotal(); }
            persistEditorDraft();
          }
        };
        saleForm.addEventListener('input',markDraftChanged);
        saleForm.addEventListener('change',markDraftChanged);
        function collectSale() {
          const total = updateTotal();
          if (cashier && saleForm.elements.waitress_id.value === 'other' && !saleForm.elements.served_by.value.trim()) {
            saleForm.elements.served_by.focus();
            throw new Error('Enter the name of the person who served the customer.');
          }
          if (!saleForm.reportValidity()) throw new Error('Check the items and quantities before saving.');
          if (total <= 0 || total > 999999999999) throw new Error('Enter items with a valid positive sale total.');
          const items = Array.from(lines.children,(line) => {
            const item = itemsById.get(line.querySelector('select').value);
            return { id:item.id, quantity:line.querySelector('input[type="number"]').valueAsNumber, unit_price:item.price };
          });
          return { data:Object.fromEntries(new FormData(saleForm)),items };
        }
        async function savePending(data,items) {
          persistEditorDraft();
          if(waitstaff && !draftInEditor) {
            const store=offlineStore();
            const entry={id:saleId,capturedAt,items:items.map(item=>({...item,name:itemsById.get(String(item.id))?.name||''})),
              notes:data.notes||'',assignedCashier:data.assigned_cashier==='auto'?null:data.assigned_cashier||null,state:'queued'};
            try { store.saveBooking(entry); }
            catch(error) {
              if(!navigator.onLine) throw error;
              await rpc('sync_offline_waitstaff_booking',{booking_key:entry.id,assigned_cashier:entry.assignedCashier,captured_at:entry.capturedAt,sale_notes:entry.notes,sale_lines:items});
              store?.clearDraft(entry.id);
              return {queued:false};
            }
            store.clearDraft(entry.id);
            await syncOfflineBookings(entry.id);
            return {queued:Boolean(store.readBooking(entry.id))};
          }
          const draftDetails = { draft_key:draftInEditor?.id || saleId,business_date:data.sale_date ?? today,
            sale_notes:data.notes,sale_lines:items,expected_version:draftInEditor?.version ?? null };
          if (cashier && data.waitress_id === 'other') {
            await rpc('save_other_served_pending_sale',{ ...draftDetails,served_by:data.served_by.trim() });
          } else {
            await rpc('save_pending_sale',{ ...draftDetails,
              assigned_cashier:waitstaff && !draftInEditor && data.assigned_cashier !== 'auto' ? data.assigned_cashier : null,
              server_id:cashier ? Number(draftInEditor?.booked_role === 'server' ? draftInEditor.waitress_id : data.waitress_id) : null });
          }
          offlineStore()?.clearDraft(draftDetails.draft_key);
          if (draftInEditor) {
            draftInEditor = { ...draftInEditor,version:draftInEditor.version + 1,discount_percent:0,discount_status:null };
            draftChanged = false;
          }
        }
        openPendingSale = async draft => {
          if (savingSale) return;
          const previousId=draftInEditor?.id || saleId;
          if (draft && draftInEditor?.id !== draft.id && (draftChanged ||
            (!draftInEditor && Array.from(lines.querySelectorAll('select')).some(item => item.value))) &&
            !await confirmAction('Are you sure?','The current form has unsaved items. Save it as pending first if you need to keep it.',
              'Open pending sale')) return;
          if (request !== generation || !session) return;
          if(!draft) offlineStore()?.clearDraft(previousId);
          saleForm.reset();
          if (cashier) syncPaymentFields(saleForm.querySelector('[data-checkout-fields]'));
          lines.replaceChildren();
          draftInEditor = draft;
          draftChanged = false;
          if (!draft) {
            saleId = crypto.randomUUID();
            capturedAt=new Date().toISOString();
            addLine();
          } else {
            if (cashier) {
              if (manualServiceIds.has(String(draft.waitress_id))) {
                saleForm.elements.waitress_id.value = 'other';
                saleForm.elements.served_by.value = draft.server_name;
              } else {
                saleForm.elements.waitress_id.value = String(draft.waitress_id);
              }
              saleForm.elements.sale_date.value = draft.sale_date;
            }
            saleForm.elements.notes.value = draft.notes;
            if (draft.notes) saleForm.elements.notes.closest('details').open = true;
            for (const item of draft.items) {
              const itemSelect = addLine();
              itemSelect.value = String(item.id);
              itemSelect.closest('.sale-line').querySelector('input[type="number"]').value = item.quantity;
            }
          }
          const customerOrder = draft?.booked_role === 'server';
          if (cashier) {
            saleForm.elements.waitress_id.disabled = customerOrder;
            syncServedBy();
            park.textContent = draft ? 'Save pending changes' : 'Save as pending';
          } else {
            cashierPicker.disabled = Boolean(draft);
            cashierPicker.closest('.field').hidden = Boolean(draft);
            saleForm.querySelector('[type="submit"]').textContent = draft ? 'Save booking changes' : 'Send order to cashier';
          }
          bookingSource.hidden = !customerOrder;
          bookingSource.textContent = customerOrder ? 'Booked by ' + (draft.booked_by_name || draft.server_name) + ' · Awaiting payment' : '';
          if (waitstaff && draft) bookingSource.textContent = 'Assigned cashier: ' + draft.cashier_name + ' · Awaiting payment';
          if (cashier && draft?.discount_status) {
            bookingSource.hidden = false;
            bookingSource.textContent = 'Discount ' + draft.discount_status + (draft.discount_percent ? ' · ' + draft.discount_percent + '%' : '');
          }
          editorTitle.textContent = draft ? (customerOrder ? 'Customer order ' : 'Pending sale ') +
            bookingRef(draft.booking_number) : waitstaff ? 'Booking details' : 'Sale details';
          startAnother.hidden = !draft;
          showCashierEligibility();
          updateTotal();
          if (draft && ((cashier && !customerOrder && !saleForm.elements.waitress_id.value) || draft.items.some(item => !itemsById.has(String(item.id)) ||
            Number(itemsById.get(String(item.id)).price) !== Number(item.unit_price)))) {
            draftChanged = true;
            status.textContent = waitstaff ? 'Check available items and updated prices before saving.' :
              'Check the waitstaff, available items and updated prices before finalizing.';
          }
          saleForm.scrollIntoView({ block:'start' });
          const focusTarget = waitstaff ? (draft ? lines.querySelector('select') : cashierPicker) :
            (customerOrder ? saleForm.elements.payment : saleForm.elements.waitress_id);
          focusTarget?.focus({ preventScroll:true });
        };
        async function restoreEditorDraft(saved) {
          if(!saved || request!==generation || !session) return;
          const currentDraft=saved.serverVersion==null?null:currentPending.find(entry=>entry.id===saved.id);
          if(cashier && saved.serverVersion==null && navigator.onLine) {
            const [recorded]=await rows('sales','select=id&id=eq.'+encodeURIComponent(saved.id)).catch(()=>[]);
            if(recorded) {
              offlineStore()?.clearDraft(saved.id);
              lastSaleId=recorded.id;
              await navigate('Sales History');
              status.textContent='This sale was already finalized. Its receipt is ready.';
              return;
            }
          }
          if(saved.serverVersion!=null && (!currentDraft || currentDraft.version!==saved.serverVersion)) {
            status.textContent='A shared booking changed or was finalized. Review its current status in Pending Sales or Pending Bookings before restoring your changes.';
            return;
          }
          if(saved.items.some(item=>!itemsById.has(String(item.id)))) {
            status.textContent='An unfinished order contains an unavailable item. Review the saved order in Offline Orders.';
            return;
          }
          if(currentDraft) await openPendingSale(currentDraft);
          else {
            saleForm.reset();
            if(cashier) syncPaymentFields(saleForm.querySelector('[data-checkout-fields]'));
            lines.replaceChildren();
            draftInEditor=undefined;
            saleId=saved.id;
          }
          capturedAt=saved.capturedAt;
          lines.replaceChildren();
          for(const item of saved.items) {
            const picker=addLine();
            picker.value=String(item.id);
            picker.closest('.sale-line').querySelector('input[type="number"]').value=item.quantity;
          }
          if(!lines.children.length) addLine();
          saleForm.elements.notes.value=saved.notes||'';
          if(saved.notes) saleForm.elements.notes.closest('details').open=true;
          if(cashier && !currentDraft) {
            saleForm.elements.waitress_id.value=saved.serverId||'';
            saleForm.elements.served_by.value=saved.servedBy||'';
            if(saved.businessDate) saleForm.elements.sale_date.value=saved.businessDate;
            syncServedBy();
          }
          if(waitstaff && !currentDraft && saved.assignedCashier) cashierPicker.value=Array.from(cashierPicker.options).some(o=>o.value===saved.assignedCashier&&!o.disabled)?saved.assignedCashier:'auto';
          draftChanged=Boolean(currentDraft);
          updateTotal();
          persistEditorDraft();
          status.textContent='Unfinished order restored. Review current prices and check payment history before collecting money.';
        }
        const locallySaved=offlineStore()?.readDraft();
        if(locallySaved && !editingBookingId) {
          const restore=document.createElement('button');
          restore.type='button';
          restore.className='button';
          restore.textContent='Restore unfinished order';
          saleForm.before(restore);
          restore.addEventListener('click',async()=>{
            if(lines.querySelector('select')?.value && !await confirmAction('Restore previous draft?','Replace the current unsaved items with the saved order?','Restore order')) return;
            await restoreEditorDraft(locallySaved);
            restore.remove();
          });
        }
        startAnother.addEventListener('click',async () => {
          if (savingSale) return;
          if (draftChanged && !await confirmAction('Discard changes?','Your unsaved changes will be lost.',
            waitstaff ? 'Cancel editing' : 'Start another sale')) return;
          openPendingSale(null);
        });
        if (cashier) {
          checkIn.addEventListener('click',async () => {
            checkIn.disabled = true;
            try {
              await rpc('clock_in',{});
              if (request !== generation || !session) return;
              // Refresh the queue eligibility without rebuilding the active sale.
              await refreshCashierChoices();
              if (request !== generation || !session) return;
              if (pendingSaleBlock(cashierChoices,profile.id,false) === 'shift') {
                showCashierEligibility('Check-in could not be confirmed for this cashier. Refresh the queue and try again.');
                return;
              }
              showCashierEligibility('Shift started. Your items are still in the form.');
              park.focus({ preventScroll:true });
            } catch (error) {
              if (request === generation && session) showCashierEligibility(error.message);
            } finally {
              checkIn.disabled = false;
            }
          });
          park.addEventListener('click',async () => {
            if (savingSale) return;
            savingSale = true;
            park.disabled = true;
            try {
              if (!await canSavePending()) return;
              const { data,items } = collectSale();
              await savePending(data,items);
              if (request === generation && session) await show('Sales','Sale saved as pending. You can start another.');
            } catch (error) {
              if (!await explainPendingError(error) && request === generation && session) status.textContent = error.message;
            } finally {
              savingSale = false;
              park.disabled = false;
            }
          });
        }
        submit(saleForm,status,async () => {
          if (savingSale) return;
          savingSale = true;
          try {
            const { data,items } = collectSale();
            if (waitstaff) {
              const result=await savePending(data,items);
              if(result?.queued) { if(request===generation && session) await show('Offline Orders','Booking saved on this device. It will be sent when the connection and cashier assignment are available.'); return; }
              if (request === generation && session) await show('Sales',draftInEditor ?
                'Booking updated. Payment is pending.' : 'Customer order sent to the cashier. Payment is pending.');
              return;
            }
            if (draftInEditor?.discount_status==='pending' && !draftChanged) throw new Error('Wait for the discount approval before taking payment.');
            persistEditorDraft();
            if(!navigator.onLine) throw new Error('Your order is saved locally. Reconnect before collecting or finalizing payment.');
            if(!await refreshPosMachines()) return;
            const checkout = paymentDetails(saleForm.querySelector('[data-checkout-fields]'),items,!draftChanged ? draftInEditor?.discount_percent || 0 : 0);
            if (draftInEditor) {
              if (!await canSavePending()) return;
              if (draftChanged) await savePending(data,items);
              if (request !== generation || !session) return;
              const finalized = await rpc('finalize_pending_sale',{ draft_key:draftInEditor.id,
                payment_method:data.payment,expected_version:draftInEditor.version,checkout });
              if (request === generation && session) lastSaleId = finalized;
            } else {
              const saleDetails = { sale_key:saleId,payment_method:data.payment,business_date:data.sale_date,
                sale_notes:data.notes,items,checkout };
              if (data.waitress_id === 'other') {
                await rpc('record_other_served_sale',{ ...saleDetails,served_by:data.served_by.trim() });
              } else {
                await rpc('record_itemised_sale',{ ...saleDetails,server_id:Number(data.waitress_id) });
              }
              if (request === generation && session) lastSaleId = saleId;
            }
            offlineStore()?.clearDraft(draftInEditor?.id || saleId);
            if (request === generation && session) {
              await navigate('Sales History');
              status.textContent = 'Sale finalized. Receipt ready.';
            }
          } catch (error) {
            if (await explainPendingError(error)) return;
            if (error.message === 'Choose an active server.') throw new Error('Choose an active waitstaff member.');
            if (error.message === 'Check the server, payment method, date and notes.') {
              throw new Error('Check the waitstaff selection, payment method, date and notes.');
            }
            throw error;
          } finally {
            savingSale = false;
          }
        });
      }
      function printBookingSlip(draft) {
        select('.print-receipt')?.remove();
        const slip = document.createElement('section');
        slip.className = 'print-receipt';
        slip.innerHTML = '<header class="receipt-brand"><h1>BiLORB Lounge &amp; Restaurant</h1></header>' +
          '<h2>' + (draft.booked_role === 'server' ? 'Customer order booking' : 'Pending sale booking') +
          '</h2><p class="receipt-print-status">UNPAID · BOOKING SLIP</p>' +
          '<dl class="receipt-meta"><div><dt>Booking</dt><dd>' + text(bookingRef(draft.booking_number)) +
          '</dd></div><div><dt>Booked by</dt><dd>' + text(draft.booked_by_name || draft.server_name) +
          '</dd></div><div><dt>Served by</dt><dd>' + text(draft.server_name) + '</dd></div><div><dt>Cashier</dt><dd>' + text(draft.cashier_name) +
          '</dd></div><div><dt>Business date</dt><dd>' + text(formatDay.format(new Date(draft.sale_date + 'T00:00:00Z'))) +
          '</dd></div></dl>' + (draft.notes ? '<p>' + text(draft.notes) + '</p>' : '') +
          '<table class="receipt-items"><thead><tr><th scope="col">Item</th><th scope="col">Amount</th></tr></thead><tbody>' +
          draft.items.map(item => '<tr><td>' + text(item.quantity + ' × ' + item.name) + '</td><td>' +
            text(money.format(item.quantity * item.unit_price)) + '</td></tr>').join('') + '</tbody></table>' +
          '<p class="receipt-total"><strong>Estimated amount due</strong><strong>' +
            text(money.format(checkoutTotals(checkoutSettings,draft.items,draft.discount_percent || 0).total)) + '</strong></p>';
        document.body.append(slip);
        const receiptPage = Array.from(select('#staff-styles').sheet.cssRules)
          .find(rule => rule.selectorText === 'bilorb-receipt');
        slip.classList.add('receipt-measuring');
        if (receiptPage) receiptPage.style.setProperty('size','80mm ' + Math.ceil(slip.getBoundingClientRect().height * 25.4 / 96 + 10) + 'mm');
        slip.classList.remove('receipt-measuring');
        window.addEventListener('afterprint',() => slip.remove(),{ once:true });
        window.print();
      }
      if (canEnter && !pendingQueue && !historyOnly && editingBookingId) {
        const draft = currentPending.find(entry => entry.id === editingBookingId);
        editingBookingId = undefined;
        if (draft && openPendingSale) await openPendingSale(draft);
        else status.textContent = 'This booking is no longer editable.';
      }
      let printingReceipt = false;
      async function printReceipt(sale) {
        select('.print-receipt')?.remove();
        const receipt = document.createElement('section');
        const items = sale.sale_items || [];
        const units = items.reduce((sum,item) => sum + Number(item.quantity),0);
        const businessDate = formatDay.format(new Date(sale.sale_date + 'T00:00:00Z'));
        const details = [
          ['Receipt no.',receiptNumber(sale.id)],
          ['Business date',businessDate],
          ...(sale.created_at ? [['Recorded (Ibadan)',moment.format(new Date(sale.created_at))]] : []),
          ['Served by',sale.waitresses?.name || '—'],
          ['Recorded by',recordedBy(sale)],
          ['Payment',paymentLabels[sale.payment] || sale.payment],
          ...(sale.terminal_name ? [['POS terminal',sale.terminal_name]] : []),
          ...(sale.payment_reference ? [['Payment reference','Ending ' + sale.payment_reference.slice(-4)]] : [])
        ];
        receipt.className = 'print-receipt';
        receipt.innerHTML = '<header class="receipt-brand"><img src="/bilorb-wordmark.svg" width="132" height="53" alt="BiLORB">' +
          '<h1>Lounge &amp; Restaurant</h1><p>Okeomi Junction, Olodo, Iwo Road</p><p>Ibadan, Oyo State · 0702 547 9682</p></header>' +
          '<h2>' + (sale.refund_at ? 'Refunded receipt' : sale.voided ? 'Voided receipt' : 'Sales receipt') + '</h2>' +
          '<p class="receipt-print-status"></p>' +
          '<dl class="receipt-meta">' + details.map(([label,value]) =>
            '<div><dt>' + text(label) + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl>' +
          (items.length ? '<table class="receipt-items"><thead><tr><th scope="col">Item</th><th scope="col">Amount</th></tr></thead><tbody>' +
            items.map((item) => '<tr><td><strong>' + text(item.item_name) + '</strong><small>' +
              text(item.quantity) + ' × ' + text(money.format(item.unit_price)) + '</small></td><td>' +
              text(money.format(item.unit_price * item.quantity)) + '</td></tr>').join('') + '</tbody></table>' : '') +
          '<div class="receipt-summary">' + (items.length ? '<p>' + units + (units === 1 ? ' unit sold' : ' units sold') + '</p>' : '') +
          paymentBreakdown(sale.split_payments,sale.discount_amount) + receiptVatRows(sale.net_subtotal ?? sale.amount,sale.vat_amount,sale.vat_rate,sale.vat_mode) +
          '<p class="receipt-total"><strong>' + (sale.refund_at ? 'Refunded total' : sale.voided ? 'Voided total' : 'Total paid') + '</strong><strong>' +
          text(money.format(sale.amount)) + '</strong></p></div>' +
          '<footer class="receipt-footer"><p>' + (sale.voided ? 'This sale was voided.' : 'Thank you for visiting BiLORB.') +
          '</p><div class="receipt-transaction-qr"><img width="96" height="96" alt="QR code for this transaction">' +
          '<p><strong>Scan to view this receipt</strong></p><p>bilorblounge.com</p></div></footer>';
        const { default:createQr } = await import('/receipt-qr.js');
        if (request !== generation || !session) return;
        const issue = await rpc('issue_sale_receipt',{ target_sale:sale.id });
        if (request !== generation || !session) return;
        if (!Number.isInteger(issue?.print_number) || issue.print_number < 1 || !receiptTokenPattern.test(issue.token)) {
          throw new Error('The receipt could not be issued. Try printing again.');
        }
        const qr = createQr(0,'M');
        qr.addData('https://bilorblounge.com/receipt/#' + issue.token);
        qr.make();
        const qrImage = receipt.querySelector('.receipt-transaction-qr img');
        qrImage.src = qr.createDataURL(4,16);
        receipt.querySelector('.receipt-print-status').textContent = issue.print_number === 1 ?
          'ORIGINAL' : 'COPY · PRINT ' + issue.print_number;
        await Promise.all([qrImage.decode(),receipt.querySelector('.receipt-brand img').decode().catch(() => {})]);
        if (request !== generation || !session) return;
        const receiptPage = Array.from(select('#staff-styles').sheet.cssRules)
          .find((rule) => rule.selectorText === 'bilorb-receipt');
        // Measure with the print typography and the 72 mm printable width.
        receipt.classList.add('receipt-measuring');
        document.body.append(receipt);
        const contentMillimetres = receipt.getBoundingClientRect().height * 25.4 / 96;
        receipt.classList.remove('receipt-measuring');
        receiptPage.style.setProperty('size','80mm ' + (Math.ceil(contentMillimetres) + 10) + 'mm');
        window.addEventListener('afterprint',() => receipt.remove(),{ once:true });
        window.print();
      }
      onActions(async ({ action:operation,id }) => {
        if (operation === 'refresh-pending-sales') return refreshPendingSales(true);
        if (operation === 'handover-bookings') {
          const choices = (await rpc('pending_sale_cashiers',{})).filter(person => person.cashier_id !== profile.id);
          if (!choices.length) throw new Error('No other cashier is checked in.');
          const data = await saleWorkflowDialog('Shift handover','Transfer all your pending bookings to the incoming cashier.',
            '<label>Incoming cashier<select name="recipient" required>' + option('','Choose cashier') +
            choices.map(person => option(person.cashier_id,person.cashier_name + ' · ' + person.pending_count + '/50 pending')).join('') + '</select></label>','Transfer bookings');
          if (!data) return;
          const transferred = await rpc('handover_pending_sales',{recipient:data.recipient});
          return show(current,transferred + ' bookings handed over.');
        }
        if (['request-discount','merge-bookings','split-booking'].includes(operation)) {
          const draft = currentPending.find(entry => entry.id === id);
          if (!draft) throw new Error('Refresh the pending queue.');
          if (operation === 'request-discount') {
            const data = await saleWorkflowDialog('Request a discount',bookingRef(draft.booking_number) + ' · Management approval required.',
              input('Discount (%)','rate','type="number" min="0.01" max="99.99" step="0.01" required') +
              input('Reason','reason','maxlength="300" required'),'Send request');
            if (!data) return;
            await rpc('request_booking_discount',{booking_key:id,expected_version:draft.version,discount_rate:Number(data.rate),explanation:data.reason});
          } else if (operation === 'merge-bookings') {
            const choices = currentPending.filter(entry => entry.id !== id && entry.waitress_id === draft.waitress_id && entry.sale_date === draft.sale_date && !entry.service_order_id);
            if (!choices.length) throw new Error('No compatible booking is available to merge.');
            const data = await saleWorkflowDialog('Merge bookings','Combine another unpaid booking into ' + bookingRef(draft.booking_number) + '.',
              '<label>Booking to merge<select name="other" required>' + option('','Choose booking') +
              choices.map(entry => option(entry.id,bookingRef(entry.booking_number) + ' · ' + entry.server_name + ' · ' + money.format(entry.amount))).join('') + '</select></label>','Merge bookings');
            if (!data) return;
            const other = choices.find(entry => entry.id === data.other);
            await rpc('merge_pending_bookings',{booking_key:id,other_key:other.id,expected_version:draft.version,other_version:other.version});
          } else {
            const data = await saleWorkflowDialog('Split customer bill','Choose how many of each item to move to a second unpaid booking. Both bills can be paid separately.',
              draft.items.map(item => input(item.name + ' (available ' + item.quantity + ')',String(item.id),'type="number" min="0" max="' + item.quantity + '" step="1" value="0" required')).join(''),'Create second bill');
            if (!data) return;
            await rpc('split_pending_booking',{booking_key:id,expected_version:draft.version,new_key:crypto.randomUUID(),quantities:data});
          }
          return show(current,'Booking updated.');
        }
        if (['resume-pending-sale','print-booking','cancel-pending-sale','finalize-table-bill','serve-booking-food'].includes(operation)) {
          const draft = currentPending.find(entry => entry.id === id);
          if (!draft) return;
          if (operation === 'serve-booking-food') {
            await rpc('kitchen_set_booking_stage',{booking_key:id,next_stage:'served'});
            await refreshPendingSales(true);
            return;
          }
          if (operation === 'finalize-table-bill') {
            const control = queue.querySelector('[data-action="finalize-table-bill"][data-id="' + CSS.escape(id) + '"]');
            const fields = control.closest('li').querySelector('[data-checkout-fields]');
            const payment = fields.querySelector('[name="payment"]').value;
            if (draft.discount_status==='pending') throw new Error('Wait for the discount approval before taking payment.');
            if(!await refreshPosMachines()) return;
            const checkout = paymentDetails(fields,draft.items,draft.discount_percent || 0);
            if (!await confirmAction('Finalize table bill?', 'Record ' + money.format(checkout.expected_total) +
              ' as paid by ' + paymentLabels[payment] + '?','Finalize bill')) return;
            const sale = await rpc('finalize_pending_sale',{ draft_key:id,payment_method:payment,expected_version:draft.version,checkout });
            if (request === generation && session) {
              lastSaleId = sale;
              await navigate('Sales History');
              status.textContent = 'Table bill finalized. Receipt ready.';
            }
            return;
          }
          if (operation === 'resume-pending-sale') {
            if (pendingQueue) {
              editingBookingId = draft.id;
              try { await navigate('Sales','sale'); }
              finally { editingBookingId = undefined; }
              return;
            }
            return openPendingSale?.(draft);
          }
          if (operation === 'print-booking') return printBookingSlip(draft);
          if (!await confirmAction('Are you sure?','This pending booking will be cancelled. No payment or stock movement will be recorded.',
            'Cancel booking')) return;
          await rpc('cancel_pending_sale',{ draft_key:id,expected_version:draft.version });
          if (request === generation && session) await show(current,'Pending sale cancelled.');
          return;
        }
        if (operation === 'open-recipes' && managerCan('stock')) {
          await navigate('Stock Recipes & Batches');
          const recipes = select('#inventory-recipes');
          if (recipes) {
            recipes.open = true;
            recipes.querySelector('summary').focus();
          }
          return;
        }
        const sale = sales.find((entry) => String(entry.id) === id);
        if (!sale) return;
        if (operation === 'print-sale') {
          if (printingReceipt) return;
          printingReceipt = true;
          try { await printReceipt(sale); }
          finally { printingReceipt = false; }
          return;
        }
        if (operation === 'request-refund' && cashier) {
          const data = await saleWorkflowDialog('Request full refund','Management must approve this request before payment is returned.',
            input('Refund reason','reason','maxlength="300" required'),'Send request');
          if (!data) return;
          await rpc('request_sale_refund',{target_sale:sale.id,explanation:data.reason});
          return navigate('Refund Requests');
        }
        if (operation === 'refund-sale' && managerCan('sales')) {
          const data = await saleWorkflowDialog('Record full refund','Confirm ' + money.format(sale.amount) +
            ' was returned to the customer. The sale will be excluded from revenue and its deducted stock restored.',
            input('Refund reason','reason','maxlength="300" required'),'Confirm refund');
          if (!data) return;
          await rpc('record_full_refund',{target_sale:sale.id,explanation:data.reason});
          return show(current,'Refund recorded and stock restored.');
        }
        if (operation !== 'void' || !managerCan('sales')) return;
        const reference = saleReference(sale.sale_number);
        if (!await confirmAction(reference ? 'Void sale ' + reference + '?' : 'Void this sale?',
          'The sale will be excluded from revenue. Any stock deducted for it will be returned.','Void sale')) return;
        await update('sales', id, { voided: true });
        if (session && request === generation) await show(current, 'Sale voided. Any deducted stock was returned.');
      });
    },
    async 'Offline Orders'() {
      const request=generation;
      const store=offlineStore();
      if(!store) throw new Error('Select Cashier or Waitstaff to use offline orders.');
      if(!offlineMode && navigator.onLine) await prepareOfflineSales();
      const snapshot=store.readSnapshot();
      if(request!==generation || !session) return;
      if(!usableOfflineSnapshot(snapshot)) throw new Error('Connect while checked in to download the current menu before working offline.');
      const waitstaff=staffWorkspace==='server';
      const menu=new Map(snapshot.items.map(item=>[String(item.id),item]));
      let saved=store.readDraft();
      let draftId=saved?.id || crypto.randomUUID();
      let capturedAt=saved?.capturedAt || new Date().toISOString();
      let serverVersion=saved?.serverVersion??null;
      let openedPriceReview=Boolean(saved?.priceReview);
      const originalDate=saved?.businessDate || localDay();
      const itemOptions=()=>option('','Choose item')+snapshot.items.map(item=>option(item.id,item.name+' · '+money.format(item.price))).join('');
      panel.innerHTML='<div class="sale-heading"><div><h2>Offline orders</h2><p>Keep unfinished orders safely on this device while the connection is interrupted.</p></div></div>'+
        '<section class="offline-status-card" aria-live="polite"><strong>' + (offlineMode||!navigator.onLine?'Offline · device storage':'Connected · local recovery') +
        '</strong><p>' + (waitstaff?'Orders are sent to the cashier and kitchen after synchronization.':'You can prepare an unpaid sale. Payment and finalization require an internet connection.') +
        '</p><p>Menu last verified ' + text(moment.format(new Date(snapshot.menuVerifiedAt||snapshot.verifiedAt))) + '</p></section>' +
        workspaceLinks(['Sales','Pending Bookings','Pending Sales']) +
        (waitstaff?'<section class="sales-history"><div class="sales-history-heading"><h3>Bookings awaiting synchronization</h3>'+action('sync-local-bookings','Sync now')+
          '</div><div id="offline-queue"></div></section>':'') +
        '<section class="sale-entry"><h3>' + (saved?'Unfinished '+(waitstaff?'booking':'sale'):'New '+(waitstaff?'booking':'sale draft')) + '</h3>'+
        '<p id="offline-draft-message" role="status"></p>'+
        '<form id="offline-order-form">' +
        (waitstaff?'<label>Assign cashier<select name="assigned_cashier">'+option('auto','Assign an available cashier')+
          snapshot.cashiers.map(c=>option(c.cashier_id,c.cashier_name+' · last known '+c.pending_count+'/50 pending')).join('')+'</select></label>':
          '<label>Served by<select name="server_id">'+option('','Choose waitstaff')+snapshot.servers.map(person=>option(person.id,person.name)).join('')+option('other','Other (enter name)')+'</select></label>'+
          input('Served by name (if Other)','served_by','maxlength="100" autocomplete="off"')+
          input('Business date (Ibadan)','business_date','type="date" value="'+text(originalDate)+'" max="'+localDay()+'" required')) +
        '<fieldset class="sale-items"><legend>Order items</legend><div id="offline-order-lines"></div>'+
        '<button type="button" class="button" id="offline-add-line">Add another item</button></fieldset>'+
        '<label>Customer, table or order reference (optional)<textarea name="notes" maxlength="500" rows="2"></textarea></label>'+
        '<div class="sale-preview"><div><strong>Estimated order value</strong><p>Current cached menu prices</p></div><output id="offline-order-total"></output></div>'+
        '<div class="sales-record-bottom"><button type="submit" class="button">'+(waitstaff?'Save booking for synchronization':'Save unfinished sale')+'</button>'+
        '<button type="button" class="button" id="offline-new-draft">Start another order</button></div></form></section>';
      const form=panel.querySelector('#offline-order-form');
      const lines=panel.querySelector('#offline-order-lines');
      const message=panel.querySelector('#offline-draft-message');
      function addLine(item=null) {
        const row=document.createElement('div');
        row.className='sale-line offline-order-line';
        const itemId=String(item?.id||'');
        const unavailable=item && !menu.has(itemId);
        row.innerHTML='<label>Menu item<select name="item" required>'+itemOptions()+
          (unavailable?option(itemId,item.name+' · Review unavailable item'):'')+'</select></label>'+
          '<label>Quantity<input type="number" name="quantity" min="1" step="1" required value="'+text(item?.quantity||1)+'"></label>'+
          '<button type="button" class="button" data-remove-line>Remove</button>';
        lines.append(row);
        row.querySelector('select').value=itemId;
      }
      function readDraft() {
        const records=Array.from(lines.children,row=>{
          const id=row.querySelector('select').value;
          const quantity=row.querySelector('[name=quantity]').valueAsNumber;
          const cached=menu.get(id);
          const original=saved?.items?.find(item=>String(item.id)===id);
          const item=cached||original;
          return item && Number.isInteger(quantity)&&quantity>0?{id:item.id,name:item.name,quantity,unit_price:Number(item.price??item.unit_price)}:null;
        }).filter(Boolean);
        const value=name=>form.elements[name]?.value||'';
        return {id:draftId,capturedAt,items:records,notes:value('notes'),businessDate:value('business_date')||originalDate,
          assignedCashier:value('assigned_cashier')==='auto'?null:value('assigned_cashier')||null,serverId:value('server_id'),
          servedBy:value('served_by'),serverVersion,priceReview:openedPriceReview};
      }
      function updateDraft() {
        const draft=readDraft();
        panel.querySelector('#offline-order-total').textContent=money.format(draft.items.reduce((sum,item)=>sum+item.unit_price*item.quantity,0));
        try {
          if(draft.items.length||draft.notes) store.saveDraft(draft);
          else store.clearDraft(draft.id);
          message.textContent=serverVersion!=null?'Changes to an existing booking will require online review before saving.':'Draft saved automatically on this device.';
        } catch(error) { message.textContent=error.message; }
      }
      function populate(draft) {
        saved=draft;
        draftId=draft?.id||crypto.randomUUID();
        capturedAt=draft?.capturedAt||new Date().toISOString();
        serverVersion=draft?.serverVersion??null;
        openedPriceReview=Boolean(draft?.priceReview);
        form.reset();
        lines.replaceChildren();
        for(const item of draft?.items||[]) addLine(item);
        if(!lines.children.length) addLine();
        form.elements.notes.value=draft?.notes||'';
        if(waitstaff) {
          const selected=draft?.assignedCashier;
          if(selected && !Array.from(form.elements.assigned_cashier.options).some(o=>o.value===selected)) form.elements.assigned_cashier.add(new Option('Previously selected cashier · verify online',selected));
          form.elements.assigned_cashier.value=selected||'auto';
        } else {
          form.elements.server_id.value=draft?.serverId||'';
          form.elements.served_by.value=draft?.servedBy||'';
          form.elements.business_date.value=draft?.businessDate||localDay();
        }
        updateDraft();
      }
      populate(saved);
      form.addEventListener('input',updateDraft);
      form.addEventListener('change',updateDraft);
      panel.querySelector('#offline-add-line').onclick=()=>{addLine();updateDraft();};
      lines.addEventListener('click',event=>{
        const remove=event.target.closest('[data-remove-line]');
        if(!remove) return;
        remove.closest('.offline-order-line').remove();
        if(!lines.children.length) addLine();
        updateDraft();
      });
      panel.querySelector('#offline-new-draft').onclick=async()=>{
        if(readDraft().items.length && !await confirmAction('Start another order?','Discard the current unfinished local draft?','Start another')) return;
        store.clearDraft(draftId);
        populate(null);
      };
      renderOfflineQueue=()=>{
        const list=panel.querySelector('#offline-queue');
        if(!list || request!==generation || !session) return;
        const records=store.listBookings();
        list.innerHTML=records.length?'<ul class="sales-list">'+records.map(entry=>'<li class="sales-record"><div class="sales-record-top"><strong>Device booking '+text(entry.id.slice(0,8).toUpperCase())+'</strong><span class="sales-state pending-sale-state">'+
          (entry.state==='review'?'Needs review':'Awaiting sync')+'</span></div><p>'+text(moment.format(new Date(entry.capturedAt)))+'</p>'+
          saleItemSummary(entry.items,'Items ordered')+(entry.notes?'<p>'+text(entry.notes)+'</p>':'')+
          (entry.error?'<p role="status">'+text(entry.error)+'</p>':'')+
          '<div class="sales-record-bottom">'+action('retry-local-booking','Retry sync',record(entry.id))+
          action('review-local-booking','Review booking',record(entry.id))+'</div></li>').join('')+'</ul>':'<p>No bookings waiting for synchronization.</p>';
        syncOfflineBadge();
      };
      renderOfflineQueue();
      submit(form,message,async()=>{
        const draft=readDraft();
        if(!draft.items.length || draft.items.length!==lines.children.length) throw new Error('Choose all items and quantities.');
        if(new Set(draft.items.map(item=>String(item.id))).size!==draft.items.length) throw new Error('Use one line per item and adjust the quantity.');
        store.saveDraft(draft);
        if(!waitstaff || serverVersion!=null) {
          message.textContent='Draft saved on this device. Open the online sales form to restore and complete it.';
          return;
        }
        if(draft.items.some(item=>!menu.has(String(item.id)))) throw new Error('An item is no longer available. Reconnect to refresh menu prices.');
        const entry={id:draft.id,capturedAt:draft.capturedAt,notes:draft.notes,items:draft.items,assignedCashier:draft.assignedCashier,state:'queued'};
        store.saveBooking(entry);
        store.clearDraft(draft.id);
        populate(null);
        renderOfflineQueue();
        await syncOfflineBookings(entry.id);
        if(request===generation && session) {
          renderOfflineQueue();
          message.textContent=store.readBooking(entry.id)?'Booking saved on this device. It will be sent after synchronization.':'Booking synchronized and sent to the cashier.';
        }
      });
      onActions(async({action:operation,id})=>{
        if(operation==='sync-local-bookings') { if(!navigator.onLine) throw new Error('Reconnect to synchronize your bookings.'); await syncOfflineBookings();renderOfflineQueue();return; }
        const entry=store.readBooking(id);
        if(!entry) return;
        if(operation==='retry-local-booking') {
          if(!navigator.onLine) throw new Error('Reconnect before trying to synchronize.');
          await syncOfflineBookings(entry.id);
          renderOfflineQueue();
          return;
        }
        if(operation==='review-local-booking') {
          if(!navigator.onLine) throw new Error('Connect to confirm whether this booking has already reached the cashier.');
          const inspect=async()=>rpc('offline_waitstaff_booking_state',{booking_key:entry.id});
          const existing=navigator.locks?await navigator.locks.request('bilorb:offline-sync:'+config.url+':'+profile.id,inspect):await inspect();
          if(existing) {
            store.removeBooking(entry.id);
            renderOfflineQueue();
            status.textContent='This booking already reached the server. Check Pending Bookings for its current status.';
            return;
          }
          if(readDraft().items.length && !await confirmAction('Review queued booking?','Replace the current unfinished draft with this queued booking?','Review booking')) return;
          // Do not change the queued ID; check the current menu and preserve the original capture time.
          await prepareOfflineSales();
          if(request!==generation || !session) return;
          store.saveDraft({...entry,serverVersion:null,priceReview:true});
          store.removeBooking(entry.id);
          await show('Offline Orders','Review current item prices and cashier assignment, then save this booking again.');
        }
      });
      if(waitstaff && navigator.onLine && !offlineMode) void syncOfflineBookings();
    },
    async 'Shift Handover'() {
      const request=generation;
      const queues=await rpc('handover_cashier_queues',{});
      if (request!==generation || !session) return;
      const sources=queues.filter(q=>q.may_transfer && Number(q.pending_count)>0);
      const recipients=queues.filter(q=>q.on_shift);
      const label=q=>q.name + ' · ' + q.pending_count + '/50 pending' + (q.on_shift ? ' · On shift' : ' · Checked out');
      panel.innerHTML='<div class="sale-heading"><div><h2>Shift handover</h2><p>Transfer all unpaid bookings to an incoming cashier without changing the original waitstaff attribution.</p></div></div>' +
        workspaceLinks(['Pending Sales','Sales History','Attendance']) +
        (sources.length && recipients.length ? form('queue-handover','<label>Outgoing cashier<select name="source" required>' + option('','Choose outgoing cashier') +
          sources.map(q=>option(q.id,label(q))).join('') + '</select></label><label>Incoming cashier<select name="recipient" required>' + option('','Choose incoming cashier') +
          recipients.map(q=>option(q.id,label(q))).join('') + '</select></label>','Transfer pending bookings') : '<p>No unpaid bookings or incoming cashier available.</p>');
      if (sources.length && recipients.length) submit(select('#queue-handover'),status,async data=>{
        if(data.source===data.recipient) throw new Error('Choose a different incoming cashier.');
        if(!await confirmAction('Transfer bookings?','All pending bookings of the outgoing cashier will move to the selected cashier.','Transfer bookings',false)) return;
        const count=await rpc('handover_pending_sales_from',{source_cashier:data.source,recipient:data.recipient});
        if (request===generation && session) await show(current,count + ' bookings handed over.');
      });
    },
    async 'Discount Approvals'() {
      const request = generation;
      const requests = await rpc('list_booking_discounts',{});
      if (request!==generation || !session) return;
      panel.innerHTML = '<div class="sale-heading"><div><h2>Discount approvals</h2><p>Review cashier requests for unpaid bookings.</p></div></div>' +
        workspaceLinks(['Sales History','Refund Requests']) + '<div id="discount-request-list">' +
        (requests.length ? '<ul class="sales-list">' + requests.map(entry => '<li class="sales-record"><strong>BL-P-' +
          text(String(entry.booking_number).padStart(6,'0')) + ' · ' + text(entry.percent) + '% discount</strong><p>' +
          text(entry.cashier_name + ' · ' + entry.reason) + '</p><p>Order amount ' + text(money.format(entry.amount)) + '</p><div class="sales-record-bottom">' +
          action('approve-discount','Approve',record(entry.id)) + action('reject-discount','Reject',record(entry.id)) + '</div></li>').join('') + '</ul>' : '<p>No pending discount requests.</p>') + '</div>';
      const list=panel.querySelector('#discount-request-list');
      if (requests.length) addListSearch(list,list.querySelectorAll('.sales-record'),'Search discount approvals');
      publishPendingCount('Discount Approvals',requests.length);
      onActions(async ({action:operation,id}) => {
        if (!['approve-discount','reject-discount'].includes(operation)) return;
        if (!await confirmAction('Review discount?',operation==='approve-discount'?'Apply the discount to the current booking.':'Reject the discount request.','Confirm',false)) return;
        await rpc('decide_booking_discount',{request_key:Number(id),approved:operation==='approve-discount'});
        await show(current,'Discount decision saved.');
      });
    },
    async 'Refund Requests'() {
      const request=generation;
      const requests=await rpc('list_sale_refund_requests',{});
      if (request!==generation || !session) return;
      const canApprove=managerCan('sales');
      panel.innerHTML='<div class="sale-heading"><div><h2>Refund requests</h2><p>Review full refund requests and their decisions.</p></div></div>' +
        workspaceLinks(['Sales History','Discount Approvals']) + '<div id="refund-request-list">' +
        (requests.length?'<ul class="sales-list">' + requests.map(entry => '<li class="sales-record"><strong>' +
          text(saleReference(entry.sale_number)) + ' · ' + text(money.format(entry.amount)) + '</strong><p>' +
          text(entry.cashier_name + ' · ' + entry.reason) + '</p><p>' + text(entry.voided && entry.status==='pending' ? 'Sale no longer active' : entry.status) + '</p>' +
          (canApprove && !entry.voided && entry.status==='pending' ? '<div class="sales-record-bottom">' +
            action('approve-refund','Approve and record refund',record(entry.id)) + action('reject-refund','Reject',record(entry.id)) + '</div>' : '') +
          '</li>').join('') + '</ul>' : '<p>No refund requests.</p>') + '</div>';
      const list=panel.querySelector('#refund-request-list');
      if (requests.length) addListSearch(list,list.querySelectorAll('.sales-record'),'Search refund requests');
      publishPendingCount('Refund Requests',requests.filter(entry => entry.status==='pending' && !entry.voided).length);
      onActions(async ({action:operation,id}) => {
        if (!canApprove || !['approve-refund','reject-refund'].includes(operation)) return;
        const entry=requests.find(r => String(r.id)===id);
        if (!entry) return;
        if (!await confirmAction('Review refund?',operation==='approve-refund' ? 'Confirm ' + money.format(entry.amount) +
          ' has been returned to the customer. Recording this refund restores deducted stock.' : 'Reject this refund request.','Confirm')) return;
        await rpc('decide_sale_refund',{request_key:Number(id),approved:operation==='approve-refund'});
        await show(current,'Refund decision saved.');
      });
    },
    async Attendance() {
      const request = generation;
      const shift = await getOpenShift();
      if (request !== generation || !session) return;
      panel.innerHTML = '<div class="staff-attendance"><div class="attendance-heading">' +
        '<h2>My shift</h2><p>Check in when your shift starts and check out when it ends.</p></div>' +
        dutyCard(shift) + workspaceLinks(['Attendance History','Team Attendance','Shift Access']) + '</div>';
      onActions(handleShift);
    },
    'Attendance History': () => views.renderAttendanceHistory(false),
    'Team Attendance': () => views.renderAttendanceHistory(true),
    async renderAttendanceHistory(team) {
      const request = generation;
      const shifts = await rows('shifts','select=*,staff_profiles(name)&' +
        (team ? '' : 'staff_id=eq.' + encodeURIComponent(profile.id) + '&') + recent('clock_in.desc'));
      if (request !== generation || !session) return;
      const records = shifts.map((entry) => {
        const name = entry.staff_profiles?.name || (entry.staff_id === profile.id ? profile.name : 'Staff member');
        const start = moment.format(new Date(entry.clock_in));
        const end = entry.clock_out ? moment.format(new Date(entry.clock_out)) : '';
        const minutes = Math.floor((Date.parse(entry.clock_out) - Date.parse(entry.clock_in)) / 60000);
        const duration = minutes >= 0 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : '—';
        return { name,start,end,duration };
      });
      panel.innerHTML = '<div class="staff-attendance"><div class="attendance-heading">' +
        '<h2>' + (team ? 'Team attendance' : 'My attendance history') + '</h2><p>Review shift times in Ibadan.</p></div>' +
        workspaceLinks(team ? ['Attendance','Attendance History','Shift Access'] : ['Attendance','Team Attendance']) +
        '<section class="attendance-history" aria-labelledby="attendance-history-title">' +
        '<h3 id="attendance-history-title">Shift history</h3><div class="attendance-filters">' +
        input('Search shifts','attendance_search','type="search" placeholder="Staff name or check-in date" autocomplete="off"') +
        '<label>Shift status<select id="attendance-status"><option value="">All shifts</option>' +
        '<option value="open">On duty</option><option value="closed">Completed</option></select></label></div>' +
        '<p class="attendance-results" role="status"></p><ul class="attendance-list" aria-label="Recent shifts"></ul></section></div>';
      const search = panel.querySelector('[name="attendance_search"]');
      const filter = select('#attendance-status');
      const results = panel.querySelector('.attendance-results');
      const list = panel.querySelector('.attendance-list');
      const showPage = paginate(list,'Shift history',(entries) => {
        list.innerHTML = entries.map(({ name,start,end,duration }) => '<li class="attendance-record">' +
          '<div class="attendance-person"><strong>' + text(name) + '</strong><span class="duty-badge' +
          (end ? '">Completed' : ' is-active">On duty') + '</span></div><dl>' +
          '<div><dt>Checked in</dt><dd>' + text(start) + '</dd></div>' +
          '<div><dt>Checked out</dt><dd>' + text(end || '—') + '</dd></div>' +
          '<div><dt>Duration</dt><dd>' + text(end ? duration : 'In progress') + '</dd></div></dl></li>').join('');
      });
      function applyFilters() {
        const matches = records.filter(({ name,start,end }) =>
          (!filter.value || filter.value === (end ? 'closed' : 'open')) &&
          matchesSearch([name,start,end].join(' '),search.value));
        results.textContent = matches.length ? matches.length + (matches.length === 1 ? ' shift' : ' shifts') :
          records.length ? 'No shifts match your filters.' : 'No shifts recorded yet.';
        showPage(matches);
      }
      search.addEventListener('input',applyFilters);
      filter.addEventListener('change',applyFilters);
      applyFilters();
    },
    'Confirmed Reservations': () => views.Reservations(),
    'Reservation History': () => views.Reservations(),
    async Reservations() {
      const reservationPage = current;
      const request = generation;
      const today = localDay();
      const historyStart = new Date(today + 'T00:00:00Z');
      historyStart.setUTCDate(historyStart.getUTCDate() - 30);
      const fields = 'select=id,visit_date,visit_time,guest_name,phone,party_size,notes,status';
      const fetchReservations = () => rows('reservations',fields + '&or=(status.eq.pending,visit_date.gte.' +
        historyStart.toISOString().slice(0,10) + ')&order=visit_date.desc,visit_time.asc,id.asc');
      let list = await fetchReservations();
      if (request !== generation || !session) return;
      publishPendingCount('Reservations',list.filter(entry => entry.status === 'pending').length);
      const names = { pending:'Pending',confirmed:'Confirmed',declined:'Declined',cancelled:'Cancelled' };
      const inSection = entry => reservationPage === 'Reservations' ? entry.status === 'pending' :
        reservationPage === 'Confirmed Reservations' ? entry.status === 'confirmed' && entry.visit_date >= today :
        ['declined','cancelled'].includes(entry.status) || (entry.status === 'confirmed' && entry.visit_date < today);
      const dateLabel = new Intl.DateTimeFormat('en-NG',{ dateStyle:'medium',timeZone:'UTC' });
      const timeLabel = new Intl.DateTimeFormat('en-NG',{ hour:'numeric',minute:'2-digit',timeZone:'UTC' });
      const dateText = (day) => dateLabel.format(new Date(day + 'T00:00:00Z'));
      const timeText = (time) => timeLabel.format(new Date('2000-01-01T' + time.slice(0,5) + ':00Z'));
      panel.innerHTML = '<div class="reservation-heading"><div><h2>' + text(sectionLabel(reservationPage)) + '</h2>' +
        '<p>Review booking requests, prepare for arrivals, and open Sales when a guest pays. Times are local to Ibadan.</p></div>' +
        '<div class="reservation-heading-actions">' + (reservationPage === 'Confirmed Reservations' ? action('today','Today’s bookings') : '') +
        action('refresh','Refresh bookings') + '</div></div>' +
        workspaceLinks(['Reservations','Confirmed Reservations','Reservation History'].filter(view => view !== reservationPage)) +
        '<dl class="reservation-metrics" aria-label="Reservation summary"></dl>' +
        '<div class="reservation-filters">' +
        input('Search reservations','reservation_search','type="search" placeholder="Name, phone or notes" autocomplete="off"') +
        '<label>Status<select id="reservation-filter">' + option('','All statuses') +
        Object.entries(names).filter(([key]) => reservationPage === 'Reservations' ? key === 'pending' : reservationPage === 'Confirmed Reservations' ? key === 'confirmed' : key !== 'pending').map(([key,label]) => option(key,label)).join('') +
        '</select></label>' + input('Visit date','reservation_date','type="date"') + '</div>' +
        '<p class="reservation-count" role="status"></p><div class="reservation-results"></div>';
      const search = panel.querySelector('[name="reservation_search"]');
      const filter = select('#reservation-filter');
      const day = panel.querySelector('[name="reservation_date"]');
      const metrics = panel.querySelector('.reservation-metrics');
      const count = panel.querySelector('.reservation-count');
      const results = panel.querySelector('.reservation-results');
      const saving = new Set();
      let refreshing = false;
      const updatePage = paginate(results,'Table reservations',(visible) => {
        results.innerHTML = visible.length ? '<ul class="reservation-list">' + visible.map((entry) => {
          const phone = entry.phone.replace(/[^+0-9]/g,'');
          const partySize = Number(entry.party_size);
          const controls = entry.status === 'pending' ? action('confirmed','Confirm booking',record(entry.id)) +
            action('declined','Decline',record(entry.id)) : entry.status === 'confirmed' && entry.visit_date >= today ?
            action('cancelled','Cancel booking',record(entry.id)) : '';
          const saleControl = entry.status === 'confirmed' && entry.visit_date <= today && staffWorkspace === 'cashier' ?
            action('reservation-sale','Record a sale',record(entry.id)) : '';
          return '<li class="reservation-card" data-reservation-status="' + text(entry.status) + '" data-reservation-id="' +
            text(entry.id) + '"><div class="reservation-card-top"><div><h3>' + text(entry.guest_name) +
            '</h3><p><time datetime="' + text(entry.visit_date + 'T' + entry.visit_time.slice(0,5)) + '">' +
            text(dateText(entry.visit_date) + ' · ' + timeText(entry.visit_time)) + '</time></p><p>Booking BL-' +
            text(entry.id) + '</p></div>' +
            '<span class="reservation-state" data-state="' + text(entry.status) + '">' + text(names[entry.status]) + '</span></div>' +
            '<dl class="reservation-details"><div><dt>Party</dt><dd>' + text(partySize + (partySize === 1 ? ' guest' : ' guests')) +
            '</dd></div><div><dt>Phone</dt><dd><a href="tel:' + text(phone) + '">' + text(entry.phone) + '</a></dd></div>' +
            (entry.notes ? '<div><dt>Notes</dt><dd>' + text(entry.notes) + '</dd></div>' : '') +
            '</dl><div class="reservation-actions"><a class="button reservation-call" href="tel:' + text(phone) +
            '" aria-label="Call ' + text(entry.guest_name) + '">Call guest</a>' + saleControl + controls + '</div></li>';
        }).join('') + '</ul>' : '<p class="reservation-empty">' + (list.length ?
          'No reservations match these filters.' : 'No reservations or pending requests in this period.') + '</p>';
      });

      function render(reset = true) {
        const pending = list.filter((entry) => entry.status === 'pending').length;
        const todayConfirmed = list.filter((entry) => entry.status === 'confirmed' && entry.visit_date === today).length;
        const upcoming = list.filter((entry) => entry.status === 'confirmed' && entry.visit_date > today).length;
        metrics.innerHTML = [['Pending requests',pending],['Confirmed today',todayConfirmed],['Upcoming confirmed',upcoming]]
          .map(([label,value]) => '<div><dt>' + text(label) + '</dt><dd>' + value + '</dd></div>').join('');
        const matches = list.filter((entry) => inSection(entry) && (!filter.value || entry.status === filter.value) &&
          (!day.value || entry.visit_date === day.value) && (/^(?:BL-|#)\d+$/i.test(search.value) ?
            Number(search.value.replace(/\D/g,'')) === Number(entry.id) : matchesSearch([
            entry.guest_name,entry.phone,entry.phone.replace(/\D/g,''),entry.notes,entry.visit_date,dateText(entry.visit_date)
          ].join(' '),search.value)));
        matches.sort((a,b) => Number(b.status === 'pending') - Number(a.status === 'pending') ||
          Number(a.visit_date < today) - Number(b.visit_date < today) ||
          (a.visit_date < today ? b.visit_date.localeCompare(a.visit_date) : a.visit_date.localeCompare(b.visit_date)) ||
          a.visit_time.localeCompare(b.visit_time));
        count.textContent = matches.length + (matches.length === 1 ? ' reservation' : ' reservations') +
          ' · ' + (reservationPage === 'Reservation History' ? 'Last 30 days and cancelled future visits' : 'Current bookings');
        updatePage(matches,{ reset });
      }
      search.addEventListener('input',() => render());
      for (const control of [filter,day]) control.addEventListener('change',() => render());
      render();
      onActions(async ({ action:next,id }) => {
        if (next === 'today') {
          search.value = '';
          filter.value = '';
          day.value = today;
          render();
          day.focus();
          return;
        }
        if (next === 'refresh') {
          if (saving.size) return;
          refreshing = true;
          try {
            const fresh = await fetchReservations();
            if (request !== generation || !session) return;
            list = fresh;
            publishPendingCount('Reservations',list.filter(entry => entry.status === 'pending').length);
            render(false);
            status.textContent = 'Reservations refreshed.';
          } finally { refreshing = false; }
          return;
        }
        const entry = list.find((item) => String(item.id) === id);
        if (next === 'reservation-sale') {
          if (staffWorkspace !== 'cashier' || entry?.status !== 'confirmed' || entry.visit_date > today) return;
          const navigation = navigate('Sales');
          const salesRequest = generation;
          await navigation;
          if (!session || generation !== salesRequest || current !== 'Sales') return;
          const notes = panel.querySelector('#sale textarea[name="notes"]');
          if (notes) {
            notes.value = 'Reservation #' + entry.id;
            notes.closest('details').open = true;
          }
          return;
        }
        const allowed = { pending:['confirmed','declined'],confirmed:['cancelled'] };
        if (!allowed[entry?.status]?.includes(next) || saving.has(id) || refreshing) return;
        if (next !== 'confirmed') {
          const label = next === 'declined' ? 'Decline booking' : 'Cancel booking';
          if (!await confirmAction(label + ' for ' + entry.guest_name + '?',
            'The booking status will be updated. Call the guest to let them know.',label)) return;
        }
        saving.add(id);
        try {
          const updated = await api('/rest/v1/reservations?select=id,status&id=eq.' + encodeURIComponent(id) +
            '&status=eq.' + entry.status,{ method:'PATCH',body:{ status:next },prefer:'return=representation' });
          if (request !== generation || !session) return;
          if (!updated?.length) throw new Error('This reservation has changed. Refresh bookings to see its latest status.');
          entry.status = updated[0].status;
          render(false);
          (results.querySelector('[data-reservation-id="' + CSS.escape(id) + '"] .reservation-call') ?? filter)
            .focus({ preventScroll:true });
          status.textContent = 'Reservation ' + next + '. Call the guest to let them know.';
        } finally { saving.delete(id); }
      });
    },
    async 'Waitstaff Roster'() {
      const request = generation;
      const list = await rows('waitresses', 'manually_entered=eq.false&order=name');
      if (request !== generation || !session) return;
      const active = list.filter((entry) => entry.active).length;
      panel.innerHTML = '<div class="server-heading"><div><h2>Waitstaff roster</h2>' +
        '<p>See who’s available in Sales. Staff with the Waitstaff role are added automatically.</p></div></div>' +
        '<dl class="server-totals"><div><dt>Active in Sales</dt><dd>' + active +
        '</dd></div><div><dt>Inactive</dt><dd>' + (list.length - active) + '</dd></div></dl>' +
        '<h3 class="server-roster-title">Team members</h3>' +
        (list.length ? '<ul class="server-roster" aria-label="Waitstaff entries">' + list.map((entry) => {
          const account = entry.staff_id ? 'Linked staff account' : 'Manual entry';
          const state = entry.active ? 'Active' : 'Inactive';
          return '<li class="server-card" data-active="' + Boolean(entry.active) + '" data-search-text="' +
            text([entry.name,account,state].join(' ')) + '">' +
            '<div class="server-card-main"><div><h3>' + text(entry.name) + '</h3><p>' + account + '</p></div>' +
            '<span class="server-status' + (entry.active ? ' is-active' : '') + '">' + state + '</span></div>' +
            '<div class="server-actions">' +
            (entry.active && staffWorkspace === 'cashier' ? action('waitstaff-sale','Record a sale',record(entry.id)) : '') +
            (entry.staff_id ? action('staff-access','Manage staff account') :
              action('rename','Rename',record(entry.id)) +
              action(entry.active ? 'deactivate' : 'activate',entry.active ? 'Deactivate' : 'Activate',record(entry.id))) +
            '</div>' +
            (!entry.staff_id ? '<div id="server-editor-' + text(entry.id) + '" class="server-editor" hidden>' +
              form('server-rename-' + text(entry.id),input('New name','name','maxlength="100" required value="' +
                text(entry.name) + '"'),'Save name') + action('cancel-rename','Cancel',record(entry.id)) + '</div>' : '') +
            '</li>';
        }).join('') + '</ul>' : '<p>No waitstaff entries yet. An admin can assign the Waitstaff role in Staff Accounts.</p>');
      const roster = panel.querySelector('.server-roster');
      addListSearch(roster,roster?.children,'Search waitstaff');
      for (const entry of list.filter(({ staff_id }) => !staff_id)) {
        register('server-rename-' + entry.id, ({ name }) => update('waitresses',entry.id,{ name:name.trim() }), 'Waitstaff name updated.');
      }
      onActions(async ({ action: change, id }) => {
        if (change === 'staff-access' && managerCan('accounts')) return navigate('Staff Accounts');
        const entry = list.find((w) => String(w.id) === id);
        if (change === 'waitstaff-sale') {
          if (!entry?.active || staffWorkspace !== 'cashier') return;
          const navigation = navigate('Sales');
          const salesRequest = generation;
          await navigation;
          if (!session || generation !== salesRequest || current !== 'Sales') return;
          const picker = panel.querySelector('#sale select[name="waitress_id"]');
          if (picker && Array.from(picker.options).some(({ value }) => value === id)) picker.value = id;
          return;
        }
        if (!entry || entry.staff_id) return;
        if (change === 'rename' || change === 'cancel-rename') {
          const editor = document.getElementById('server-editor-' + id);
          editor.hidden = change === 'cancel-rename';
          if (editor.hidden) {
            editor.querySelector('form').reset();
            editor.closest('li').querySelector('[data-action="rename"]').focus();
          } else editor.querySelector('input').focus();
          return;
        }
        if (change !== 'activate' && change !== 'deactivate') return;
        await update('waitresses', id, { active: change === 'activate' });
        if (request === generation && session) await show('Waitstaff Roster','Waitstaff entry updated.');
      });
    },
    async 'Stock Movements'() {
      const request = generation;
      const movements = await rows('stock_movements','select=*,inventory(name,unit)&' + recent());
      const movementSaleIds = [...new Set(movements.map(({ reason }) => movementSale(reason)?.id).filter(Boolean))];
      const movementSales = movementSaleIds.length ? await rpc('stock_movement_sale_numbers',{ sale_ids:movementSaleIds }) : [];
      if (request !== generation || !session) return;
      const movementReferences = new Map(movementSales.map(({ id,sale_number }) => [id,saleReference(sale_number)]));
      const quantityFormat = new Intl.NumberFormat('en-NG',{maximumFractionDigits:3});
      panel.innerHTML = workspaceLinks(['Stock Management']) +
        '<section class="inventory-movements" aria-labelledby="inventory-movements-title">' +
        '<header class="inventory-movements-banner"><img src="/bilorb-mark.svg" width="44" height="44" alt=""><div>' +
        '<p>BiLORB Lounge &amp; Restaurant</p><h3 id="inventory-movements-title">Stock movement history</h3></div></header>' +
        (movements.length ? '<ul class="inventory-movement-list">' + movements.map((movement) => {
          const name = movement.inventory?.name || 'Stock item';
          const unit = movement.inventory?.unit || '';
          const date = moment.format(new Date(movement.created_at));
          const added = Number(movement.delta) > 0;
          const change = (added ? '+' : '') + quantityFormat.format(movement.delta);
          const reference = movement.loss_key ? 'Missing stock #' + movement.id : '';
          const reason = movement.reason?.trim() || '';
          const sale = movementSale(reason);
          const saleLabel = sale?.label;
          const transaction = movementReferences.get(sale?.id);
          const opening = reason.toLowerCase() === 'opening stock';
          const kind = saleLabel || (reference ? 'Missing stock' : opening ? 'Opening stock' : added ? 'Stock added' : 'Stock removed');
          const detail = !saleLabel && !opening ? reason : '';
          const unitLabel = unit ? '<span class="inventory-movement-unit">' + text(unit) + '</span>' : '';
          return '<li data-direction="' + (added ? 'in' : 'out') + '" data-search-text="' +
            text([name,date,change,movement.balance,unit,reason,reference,kind,transaction].join(' ')) +
            '"><div class="inventory-movement-heading"><div><h4>' + text(name) + '</h4><time datetime="' +
            text(movement.created_at) + '">' + text(date) + '</time></div><div class="inventory-movement-tags"><span class="inventory-movement-kind">' +
            text(kind) + '</span>' + (transaction ? '<span class="inventory-sale-reference" aria-label="Sales ID ' + text(transaction) + '">' +
              text(transaction) + '</span>' : '') + '</div></div><dl><div><dt>Stock change</dt><dd>' + text(change) + unitLabel +
            '</dd></div><div><dt>Balance after</dt><dd>' + text(quantityFormat.format(movement.balance)) + unitLabel +
            '</dd></div></dl>' + (reference ? '<p class="stock-loss-reference">' + text(reference) + '</p>' : '') +
            (detail ? '<p class="inventory-movement-note">' + text(detail) + '</p>' : '') + '</li>';
        }).join('') + '</ul>' : '<p>No stock movements recorded yet.</p>') + '</section>';
      const movementList = panel.querySelector('.inventory-movement-list');
      addListSearch(movementList,movementList?.children,'Search stock movements');
    },
    'Stock Items': () => views['Stock Management'](),
    'Stock Adjustments': () => views['Stock Management'](),
    'Stock Alerts': () => views['Stock Management'](),
    'Stock Recipes & Batches': () => views['Stock Management'](),
    async 'Stock Management'() {
      const request = generation;
      const stockPage = current;
      const overview = stockPage === 'Stock Management';
      const toolsByPage = {
        'Stock Items':['inventory-editor'],
        'Stock Adjustments':['inventory-loss','inventory-adjust'],
        'Stock Alerts':['inventory-thresholds'],
        'Stock Recipes & Batches':['inventory-kitchen-batch','inventory-recipes']
      };
      const canEditStockCost = managerCan('inventory_purchases');
      const [items, menu, links, payrollPeople, unitCosts] = await Promise.all([
        rows('inventory', 'order=name'),
        rows('menu_items','select=id,name,available,photo_path,menu_categories(name)&game_kind=is.null&order=name,id'), rows('menu_stock_links'),
        admin() ? rows('staff_profiles','select=id,name,role&status=neq.archived&order=name,id') : [],
        canEditStockCost ? rpc('staff_inventory_unit_costs',{}) : []
      ]);
      if (request !== generation || !session) return;
      const costByItem = new Map(unitCosts.map(({ item_id,unit_cost }) => [String(item_id),unit_cost]));
      const stock = items.filter((item) => !item.archived_at);
      const photos = new Map();
      const linkedPhotos = new Map();
      const linkedArtwork = new Map();
      const linksByMenu = new Map();
      const countableUnit = /^(?:bottles?|cans?|packs?|packets?|plates?|pieces?|pcs?|units?|items?|portions?|servings?|each)$/i;
      const byId = new Map(items.map((item) => [String(item.id),item]));
      for (const link of links) {
        const id = String(link.menu_item_id);
        const recipe = linksByMenu.get(id) ?? [];
        recipe.push(link);
        linksByMenu.set(id,recipe);
      }
      for (const item of menu) {
        const recipe = linksByMenu.get(String(item.id));
        if (recipe?.length !== 1 || Number(recipe[0].units_per_sale) !== 1) continue;
        const stockId = String(recipe[0].inventory_id);
        if (!countableUnit.test(byId.get(stockId)?.unit.trim() ?? '')) continue;
        const artwork = menuArtwork(item.menu_categories?.name);
        linkedArtwork.set(stockId,linkedArtwork.has(stockId) && linkedArtwork.get(stockId) !== artwork ? menuArtwork() : artwork);
        const photo = publishedImage('menu-media',item.photo_path);
        if (!photo) continue;
        // Shared stock gets a photo only when all qualifying menu photos agree.
        linkedPhotos.set(stockId,linkedPhotos.has(stockId) && linkedPhotos.get(stockId) !== photo ? null : photo);
      }
      const outCount = stock.filter((item) => Number(item.quantity) === 0).length;
      const lowCount = stock.filter((item) => Number(item.quantity) > 0 && item.needs_restock).length;
      publishPendingCount('Stock Alerts',lowCount + outCount);
      const stockOptions = stock.map(({ id,name,unit }) => option(id,name + ' (' + unit + ')'));
      const plateStock = stock.filter(item => /^(plates?|portions?|servings?)$/i.test(item.unit.trim()));
      const quantityFormat = new Intl.NumberFormat('en-NG',{maximumFractionDigits:3});
      const linkedMenuIds = new Set(links.map((link) => String(link.menu_item_id)));
      const menuEntries = menu.map(({ id,name,available }) =>
        option(id,name + (available ? '' : ' (hidden)') + (linkedMenuIds.has(String(id)) ? ' · Ready' : ' · Needs recipe')));
      const tool = (id,title,content) => '<details class="inventory-tool" id="' + id + '"' +
        (toolsByPage[stockPage]?.includes(id) ? ' open' : ' hidden') + '><summary>' + title + '</summary>' +
        '<div class="inventory-tool-content">' + content + '</div></details>';
      panel.innerHTML = '<div class="inventory-heading"><div><h2>' + text(stockPage) + '</h2>' +
        '<p>' + text(overview ? 'Review quantities, stock levels and availability.' :
          stockPage === 'Stock Items' ? 'Add stock or edit item details.' :
          stockPage === 'Stock Adjustments' ? 'Record stock movements and missing stock.' :
          stockPage === 'Stock Alerts' ? 'Set low-stock notification thresholds.' :
          'Manage ingredients and record prepared batches.') + '</p></div>' +
        (overview ? '<div class="inventory-heading-actions">' + action('new-item','Add stock item') + '</div>' : '') + '</div>' +
        workspaceLinks(['Stock Management','Stock Items','Stock Adjustments','Stock Alerts','Stock Recipes & Batches','Stock Movements']
          .filter(view => view !== stockPage)) +
        '<dl class="inventory-metrics"><div><dt>Stock items</dt><dd>' + stock.length + '</dd></div>' +
        '<div data-alert="' + Boolean(lowCount) + '"><dt>Running low</dt><dd>' + lowCount +
        '</dd></div><div data-alert="' + Boolean(outCount) + '"><dt>Out of stock</dt><dd>' + outCount + '</dd></div></dl>' +
        (lowCount + outCount ? '<aside class="inventory-alert"><div><strong>Stock needs attention</strong>' +
          '<p>Review the items at or below their threshold, including items with zero remaining.</p></div>' +
          action('filter-stock','Show affected items') + '</aside>' : '') +
        '<section class="stock-summary" aria-labelledby="inventory-stock-title"><h3 id="inventory-stock-title">Stock on hand</h3><div class="inventory-filters">' +
        '<label>Find a stock item<input id="stock-search" type="search" placeholder="Search by item or unit" autocomplete="off"></label>' +
        '<label>Stock status<select id="inventory-filter">' + option('all','All items') + option('attention','Needs attention') +
          option('low','Running low') + option('out','Out of stock') + option('archived','Archived') + '</select></label></div>' +
        '<p id="inventory-filter-status" class="staff-search-status" role="status"></p>' +
        '<div id="stock-results"></div></section><section class="inventory-management" aria-labelledby="inventory-tools-title">' +
        '<h3 id="inventory-tools-title">Stock tools</h3><div class="inventory-tool-grid">' +
        (stock.length ? tool('inventory-loss','Record missing stock',
          '<p>Record the missing quantity and why it was removed from stock.</p>' +
          form('stock-loss',dropdown('Stock item','loss_item',stockOptions) +
            input('Quantity missing','missing_quantity','type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001" required') +
            input('Incident details or reference','incident_note','maxlength="200" required') +
            (admin() ? '<fieldset class="sale-items"><legend>Optional payroll charge</legend>' +
              '<label>Staff member<select name="staff_account">' + option('','No payroll charge') +
              payrollPeople.map(({ id,name,role }) => option(id,name + ' · ' + (jobWorkspaces[role]?.label || role))).join('') +
              '</select></label>' + input('Approved charge (₦)','approved_charge',
              'type="number" inputmode="decimal" min="0.01" max="9999999999.99" step="0.01"') +
              '<p>The approved amount goes to the staff member’s outstanding balance. Recording it does not deduct pay.</p></fieldset>' : ''),
          'Save missing stock')) : '') +
        (stock.length ? tool('inventory-adjust','Adjust stock',form('adjust-stock',
          dropdown('Item','item',stockOptions) +
          dropdown('Movement','direction',[option('in','Stock in'),option('out','Stock out')]) +
          input('Quantity','change','type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001" required') +
          input('Reason','note','maxlength="200" required'), 'Save adjustment')) : '') +
        tool('inventory-editor','<span id="inventory-editor-title">Add a stock item</span>',
          '<p id="inventory-auto-link-note">Use the same name as the menu item and a countable unit such as bottles or portions to link it to Sales automatically.</p>' +
          form('add-stock', nameField() +
          input('Unit', 'unit', 'placeholder="bottles, portions, kg" maxlength="30" required') +
          '<div id="inventory-opening-stock">' + input('Quantity available','opening_quantity',
            'type="number" inputmode="decimal" min="0" max="999999999.999" step="0.001" value="0" required') + '</div>' +
          (canEditStockCost ? stockCostField() +
            '<p class="report-note">Set the cost for future sales and losses. Leave it blank to keep the current cost. Use Purchases &amp; Suppliers for a supplier delivery.</p>' : '') +
          input('Photo (optional)','photo','type="file" accept="image/jpeg,image/png,image/webp"') +
          '<p id="inventory-photo-note" hidden></p><label id="inventory-photo-remove" class="check" hidden>' +
          '<input name="remove_photo" type="checkbox"> Remove current photo</label>', 'Add stock item') +
          action('new-item','Cancel edit','id="inventory-cancel-edit" hidden')) +
        (stock.length ? tool('inventory-thresholds','Low-stock thresholds',
          '<p>Set a threshold in the item’s stock unit. Leave it blank to alert only when stock reaches zero.</p>' +
          form('stock-threshold',dropdown('Stock item','threshold_item',stockOptions) +
            input('Alert at or below','level','type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001"'),'Save threshold')) : '') +
        (plateStock.length ? tool('inventory-kitchen-batch','Record kitchen batch',
          '<p>Add prepared plates to stock. Choose a recipe to deduct its ingredients for every plate produced.</p>' +
          form('kitchen-batch',
            dropdown('Prepared plate stock','output_stock',plateStock.map(item => option(item.id,item.name + ' (' + item.unit + ')'))) +
            dropdown('Ingredient recipe','recipe_menu',[option('none','Count prepared plates only'),
              ...menu.filter(item => linksByMenu.has(String(item.id))).map(item => option(item.id,item.name))]) +
            input('Plates prepared','plate_count','type="number" min="1" max="100000" step="1" required') +
            input('Batch reference or note','batch_note','maxlength="120" required') +
            '<p id="kitchen-batch-preview" aria-live="polite"></p>',
            'Record batch')) : '') +
        tool('inventory-recipes','Menu stock recipes',
        '<p>Set what one serving uses. A bottled drink can use 1 bottle. A plate of peppered meat can use 1 prepared portion, or separate measured ingredients from the kitchen.</p>' +
        (stock.length && menu.length ? form('menu-stock-link',
          dropdown('Menu item','menu_id',menuEntries) +
          dropdown('Stock item','stock_id',stockOptions) +
          input('Stock units used per serving','units','type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001" value="1" required'),
          'Save ingredient') + '<div id="stock-recipe-results" aria-live="polite"></div>' :
          '<p>Add a stock item and a menu item to create your first link.</p>')) + '</div></section>' ;
      for (const section of panel.querySelectorAll('.inventory-metrics,.inventory-alert,.stock-summary')) section.hidden = !overview;
      const toolsSection = panel.querySelector('.inventory-management');
      toolsSection.hidden = overview;
      if (!overview && !toolsSection.querySelector('.inventory-tool:not([hidden])')) {
        toolsSection.insertAdjacentHTML('beforeend','<p>Add a stock item before using this section.</p>');
      }
      const search = select('#stock-search');
      const filter = select('#inventory-filter');
      const results = select('#stock-results');
      filter.value = inventoryFilter;
      const thresholdForm = select('#stock-threshold');
      const itemForm = select('#add-stock');
      let selectedItem;
      let uploaded;
      function openItem(item) {
        itemForm.closest('details').open = true;
        selectedItem = item;
        uploaded = undefined;
        itemForm.reset();
        itemForm.elements.name.value = item?.name ?? '';
        itemForm.elements.unit.value = item?.unit ?? '';
        if (canEditStockCost) itemForm.elements.cost_price.value = costByItem.get(String(item?.id)) ?? '';
        itemForm.elements.opening_quantity.disabled = Boolean(item);
        select('#inventory-opening-stock').hidden = Boolean(item);
        select('#inventory-auto-link-note').hidden = Boolean(item);
        select('#inventory-editor-title').textContent = item ? 'Edit stock item' : 'Add a stock item';
        itemForm.querySelector('button[type="submit"]').textContent = item ? 'Save changes' : 'Add stock item';
        select('#inventory-cancel-edit').hidden = !item;
        select('#inventory-photo-remove').hidden = !item?.photo_path;
        const note = select('#inventory-photo-note');
        const menuPhoto = linkedPhotos.get(String(item?.id));
        const artwork = linkedArtwork.get(String(item?.id));
        note.hidden = !item?.photo_path && !menuPhoto && !artwork;
        note.textContent = item?.photo_path ? 'Choose a new photo to replace the current one.' :
          menuPhoto ? 'This stock item uses its linked menu photo. Upload a stock photo here to override it.' :
          'This stock item uses BiLORB menu artwork until a photo is added.';
        itemForm.elements.name.focus();
      }
      openStockCostEditor = id => {
        const item = byId.get(String(id));
        if (!item || item.archived_at || !canEditStockCost || !itemForm.isConnected) return;
        openItem(item);
        itemForm.elements.cost_price.focus();
      };
      function renderStock(reset = true) {
        const matches = (filter.value === 'archived' ? items.filter((item) => item.archived_at) : stock).filter((item) => {
          const out = Number(item.quantity) === 0;
          return (/^#\d+$/.test(search.value) ? '#' + item.id === search.value : matchesSearch(item.name + ' ' + item.unit,search.value)) &&
            ({ all:true, archived:true, attention:item.needs_restock || out, low:item.needs_restock && !out, out })[filter.value];
        });
        select('#inventory-filter-status').textContent = stock.length && (search.value.trim() || filter.value !== 'all') ?
          matches.length + (matches.length === 1 ? ' matching item' : ' matching items') : '';
        updateStockPage(matches,{ reset });
      }
      const updateStockPage = paginate(results,'Stock on hand',(visible) => {
        results.innerHTML = visible.length ? '<ul class="inventory-list">' + visible.map((item) => {
          const state = item.archived_at ? 'archived' : Number(item.quantity) === 0 ? 'out' : item.needs_restock ? 'low' : 'available';
          const photo = photos.get(item.photo_path) || linkedPhotos.get(String(item.id)) || linkedArtwork.get(String(item.id));
          return '<li class="inventory-item" data-state="' + state + '"><div class="inventory-item-heading"><h4>' + text(item.name) + '</h4><span class="inventory-state" data-state="' +
            state + '">' + { out:'Out of stock', low:'Running low', available:'In stock', archived:'Archived' }[state] + '</span></div>' +
            (photo ? '<img class="inventory-photo" src="' + text(photo) + '" loading="lazy" decoding="async" alt="">' : '') +
            '<div class="inventory-item-balance"><p class="inventory-quantity"><strong>' + text(quantityFormat.format(item.quantity)) + '</strong> <span>' + text(item.unit) +
            ' remaining</span></p><p class="inventory-threshold">' +
            (item.reorder_level == null ? 'Alerts at zero' : 'Alerts at ' + text(quantityFormat.format(item.reorder_level)) + ' ' + text(item.unit)) +
            '</p></div><div class="inventory-item-actions">' + (item.archived_at ? action('restore-item','Restore',record(item.id)) :
            action('edit-item','Edit',record(item.id)) + action('adjust','Adjust',record(item.id)) +
            action('threshold','Set alert',record(item.id)) + action('delete-item','Delete',record(item.id))) + '</div></li>';
        }).join('') + '</ul>' : '<p>' + (items.length ? 'No stock items match these filters.' : 'No stock items yet.') + '</p>';
      });
      search.addEventListener('input', () => renderStock());
      filter.addEventListener('change', () => {
        inventoryFilter = filter.value;
        renderStock();
      });
      renderStock();
      async function handleStockAction({ action:operation,id }) {
        const destination = {
          'new-item':'Stock Items','edit-item':'Stock Items','adjust':'Stock Adjustments','threshold':'Stock Alerts'
        }[operation];
        if (destination && current !== destination) {
          pendingStockTask = { action:operation,id };
          try { await navigate(destination); }
          finally { pendingStockTask = undefined; }
          return;
        }
        if (operation === 'remove-ingredient') {
          const menuId = select('#menu-stock-link')?.elements.menu_id.value;
          if (!menuId) return;
          await rpc('set_menu_stock_link',{ menu_id:menuId, stock_id:id, units:null });
          if (session && current === stockPage) await show(stockPage,'Ingredient removed.');
          return;
        }
        if (operation === 'new-item' || operation === 'edit-item') {
          openItem(byId.get(id));
          return;
        }
        if (operation === 'delete-item' || operation === 'restore-item') {
          const item = byId.get(id);
          if (!item) return;
          const restore = operation === 'restore-item';
          if (!restore && !await confirmAction('Remove ' + item.name + ' from stock?',
            'Items with stock or movement history will be archived. An empty item without history will be deleted.','Remove stock item')) return;
          const outcome = await rpc('remove_inventory_item',{ item:id, restore });
          if (outcome === 'deleted' && item.photo_path) {
            await api(featureMedia + '/inventory-media',{ method:'DELETE',body:{ prefixes:[item.photo_path] } }).catch(() => {});
          }
          if (session && current === 'Stock Management') {
            if (restore) inventoryFilter = 'all';
            await show('Stock Management','Stock item ' + outcome + '.');
          }
          return;
        }
        if (operation === 'filter-stock') {
          search.value = '';
          filter.value = inventoryFilter = 'attention';
          renderStock(false);
          filter.focus();
          return;
        }
        if (operation === 'threshold') {
          thresholdForm.closest('details').open = true;
          thresholdForm.elements.threshold_item.value = id;
          thresholdForm.elements.threshold_item.dispatchEvent(new Event('change'));
          thresholdForm.elements.level.focus();
          return;
        }
        const editor = select('#adjust-stock');
        editor.closest('details').open = true;
        editor.elements.namedItem('item').value = id;
        editor.elements.direction.focus();
      }
      onActions(handleStockAction);
      register('add-stock', async ({ name,unit,opening_quantity,remove_photo,cost_price }) => {
        const item = selectedItem;
        const file = itemForm.elements.photo.files[0];
        if (file && uploaded?.file !== file) {
          uploaded = { file, path:await uploadDisplayImage('inventory-media',await compressUploadPhoto(file,true)) };
        }
        const details = { item_name:name, item_unit:unit, image_path:file ? uploaded.path : null };
        const previousCost = costByItem.get(String(item?.id));
        const saveCost = canEditStockCost && cost_price !== '' &&
          (previousCost == null || Number(cost_price) !== Number(previousCost));
        if (saveCost) details.cost_price = cost_price;
        if (!item) {
          const result = await rpc(saveCost ? 'create_inventory_stock_with_cost' : 'create_inventory_stock',
            { ...details,opening_quantity });
          inventoryFilter = 'all';
          return result.linked.length ? 'Stock added and linked to Sales for ' + result.linked.join(', ') + '.' :
            'Stock added. Menu recipes can be managed below.';
        }
        await rpc(saveCost ? 'save_inventory_item_with_cost' : 'save_inventory_item',
          { ...details,item:item.id,remove_photo:remove_photo === 'on' });
        if (item?.photo_path && (file || remove_photo === 'on')) {
          await api(featureMedia + '/inventory-media',{ method:'DELETE',body:{ prefixes:[item.photo_path] } }).catch(() => {});
        }
        return 'Stock item updated.';
      });
      const photoPaths = [...new Set(items.map((item) => item.photo_path).filter((path) => validImageName.test(path ?? '')))];
      if (photoPaths.length) {
        void api(featureMedia + '/sign/inventory-media',{ method:'POST',body:{ paths:photoPaths,expiresIn:900 } }).then((signed) => {
          if (request !== generation || !session) return;
          for (const { path,signedURL } of signed) {
            if (signedURL?.startsWith('/object/sign/inventory-media/')) photos.set(path,config.url + '/storage/v1' + signedURL);
          }
          renderStock();
        }).catch(() => {});
      }
      if (stock.length) register('adjust-stock', ({ item,change,direction,note }) =>
        rpc('adjust_stock',{ item:Number(item),change:Number(change) * (direction === 'out' ? -1 : 1),note }), 'Stock adjusted.');
      if (plateStock.length) {
        const batchKey = crypto.randomUUID();
        const batchForm = select('#kitchen-batch');
        batchForm.elements.recipe_menu.options[0].remove();
        addPickerSearch(batchForm.elements.output_stock,'Find prepared plate stock');
        addPickerSearch(batchForm.elements.recipe_menu,'Find ingredient recipe');
        batchForm.addEventListener('input',() => {
          const count = batchForm.elements.plate_count.valueAsNumber;
          const recipe = linksByMenu.get(batchForm.elements.recipe_menu.value) ?? [];
          const parts = Number.isFinite(count) && count > 0 ? recipe.map(link => {
            const item = byId.get(String(link.inventory_id));
            return quantityFormat.format(Number(link.units_per_sale) * count) + ' ' + item.unit + ' of ' + item.name;
          }) : [];
          select('#kitchen-batch-preview').textContent = parts.length ? 'Uses ' + parts.join(', ') + '.' : '';
        });
        register('kitchen-batch',({ output_stock,recipe_menu,plate_count,batch_note }) =>
          rpc('record_kitchen_batch',{ batch_id:batchKey,output_stock,plate_count,
            recipe_menu:recipe_menu === 'none' ? null : recipe_menu,batch_note }), 'Kitchen batch recorded.');
      }
      const lossForm = select('#stock-loss');
      if (lossForm) {
        const lossId = crypto.randomUUID();
        addPickerSearch(lossForm.elements.loss_item,'Find a stock item');
        register('stock-loss',async ({ loss_item,missing_quantity,incident_note,staff_account,approved_charge }) => {
          if (Boolean(staff_account) !== Boolean(approved_charge)) {
            throw new Error('Choose a staff member and enter the approved charge, or leave both blank.');
          }
          const reference = await rpc('record_stock_loss',{
            loss_id:lossId, stock_item:loss_item, missing_quantity,
            incident_note:incident_note.trim(), staff_account:staff_account || null, approved_charge:approved_charge || null
          });
          return 'Missing stock #' + reference + ' recorded. ' +
            (staff_account ? 'Stock reduced and payroll balance updated.' : 'Stock reduced.');
        });
      }
      if (thresholdForm) {
        const picker = thresholdForm.elements.threshold_item;
        picker.addEventListener('change', () => { thresholdForm.elements.level.value = byId.get(picker.value)?.reorder_level ?? ''; });
        addPickerSearch(picker,'Find a stock item');
        register('stock-threshold', ({ threshold_item,level }) => rpc('set_stock_reorder_level',{
          item:threshold_item, level:level || null
        }), 'Low-stock threshold saved.');
      }
      const linkForm = select('#menu-stock-link');
      if (linkForm) {
        const { menu_id,stock_id,units } = linkForm.elements;
        const recipe = select('#stock-recipe-results');
        const components = () => links.filter((link) => String(link.menu_item_id) === menu_id.value);
        function showRecipe() {
          const ingredients = components();
          recipe.innerHTML = !menu_id.value ? '' : !ingredients.length ?
            '<p>This menu item needs at least one ingredient or prepared portion before it can be sold.</p>' :
            '<h4>Deducted per serving</h4><ul class="stock-recipe-list">' + ingredients.map((ingredient) => {
              const item = byId.get(String(ingredient.inventory_id));
              return '<li><span><strong>' + text(item?.name) + '</strong> · ' +
                text(quantityFormat.format(ingredient.units_per_sale)) + ' ' + text(item?.unit) + '</span>' +
                action('remove-ingredient','Remove',record(ingredient.inventory_id)) + '</li>';
            }).join('') + '</ul>';
        }
        menu_id.value = recipeMenuId ?? '';
        showRecipe();
        menu_id.addEventListener('change', () => {
          recipeMenuId = menu_id.value;
          stock_id.value = '';
          stock_id.dispatchEvent(new Event('change'));
          showRecipe();
        });
        stock_id.addEventListener('change', () => {
          units.value = components().find(({ inventory_id }) => String(inventory_id) === stock_id.value)?.units_per_sale ?? 1;
        });
        addPickerSearch(menu_id,'Find a menu item');
        addPickerSearch(stock_id,'Find a stock item');
        register('menu-stock-link', ({ menu_id,stock_id,units }) => rpc('set_menu_stock_link',{ menu_id,stock_id,units }),
          'Stock ingredient saved.');
      }
      if (pendingStockTask) {
        const task = pendingStockTask;
        pendingStockTask = undefined;
        await handleStockAction(task);
      }
    },
    async 'Payment Details'() {
      const request = generation;
      const [account] = await rpc('staff_payment_account',{ target:profile.id });
      if (request !== generation || !session) return;
      panel.innerHTML = '<div class="staff-access-heading"><div><h2>Payment details</h2>' +
        '<p>Manage the bank account BiLORB uses to pay you.</p></div></div>' +
        '<section class="payroll-section" aria-labelledby="payroll-bank-title"><h3 id="payroll-bank-title">' +
        (account ? 'Update bank account' : 'Add bank account') + '</h3>' +
        (account ? '<p>Current account ending in <strong>' + text(account.last_four) + '</strong></p>' : '') +
        '<p>Only you and staff with permission to handle your payroll can see these details.</p>' +
        form('my-payment-account','<div class="staff-menu-fields">' +
          input('Bank name','bank','maxlength="100" autocomplete="off" required') +
          input('Account holder name','holder','maxlength="120" autocomplete="off" required') +
          input('Account number','account','inputmode="numeric" pattern="[0-9]{10}" minlength="10" maxlength="10" autocomplete="off" required') +
          '</div>','Save bank account') + '</section>';
      const editor = select('#my-payment-account');
      editor.elements.bank.value = account?.bank_name ?? '';
      editor.elements.holder.value = account?.account_holder ?? '';
      register(editor.id,(data) => rpc('save_my_payment_account',data),'Bank account saved.');
    },
    'Salary Payments': () => views.Payroll(),
    'Pay Adjustments': () => views.Payroll(),
    'Payroll Shortfalls': () => views.Payroll(),
    'Shortfall History': () => views.Payroll(),
    'Payroll History': () => views.Payroll(),
    async Payroll() {
      const request = generation;
      const payrollPage = current;
      const managesPayments = managerCan('payroll_payments');
      const [paymentStaff,shortfallPeople] = await Promise.all([
        managesPayments ? rpc('payroll_payment_staff',{}) : [],
        managerCan('shortfalls') ? rows('staff_profiles','select=id,name,role,status&order=name,id') : []
      ]);
      if (request !== generation || !session) return;
      const people = Array.from(new Map([[profile.id,profile],...paymentStaff.map(person => [person.id,person])]).values());
      const person = people.find(({ id }) => id === payrollStaff) ||
        (payrollPage === 'Salary Payments' ? paymentStaff[0] || profile : profile);
      const canPaySelected = paymentStaff.some(({ id }) => id === person.id);
      const currentMonth = localDay().slice(0,7);
      const selectedMonth = payrollMonth || currentMonth;
      const next = new Date(currentMonth + '-01T00:00:00Z');
      next.setUTCMonth(next.getUTCMonth() + 1);
      const nextMonth = next.toISOString().slice(0,7);
      const [summary, entries, shortfallStock, shortfalls, initialMonth, banks, outstandingPay] = await Promise.all([
        rpc('payroll_summary',{ target:person.id }),
        rows('payroll_entries','staff_id=eq.' + encodeURIComponent(person.id) + '&' + recent()),
        managerCan('shortfalls') ? rpc('payroll_shortfall_stock',{}) : [],
        managerCan('shortfalls') ? rpc('payroll_stock_shortfalls',{}) : [],
        rpc('staff_payroll_month',{ target:person.id,period:selectedMonth + '-01' }),
        canPaySelected ? rpc('staff_payment_account',{ target:person.id }) : [],
        rows('payroll_entries','select=id,pay_month,amount,created_at&staff_id=eq.' + encodeURIComponent(profile.id) +
          '&kind=eq.payment&acknowledged_at=is.null&order=pay_month.desc,id.desc')
      ]);
      if (request !== generation || !session) return;
      publishPendingCount('Payroll',outstandingPay.length);
      const entryLabels = { salary:'Base pay set', bonus:'Weekly bonus', debt:'Shortfall or missing goods',
        repayment:'Debt repayment', payment:'Pay recorded' };
      const amount = (label) => input(label,'value','type="number" inputmode="decimal" min="0.01" max="9999999999.99" step="0.01" required');
      const period = input('Payroll month','month','type="month" required');
      const reason = (label) => input(label,'reason','maxlength="500" required');
      const editors = [
        ['salary','Set monthly base pay',amount('Monthly base pay (₦)') + reason('Reason for changing base pay'),'Save base pay'],
        ['bonus','Award a weekly bonus',amount('Bonus (₦)') + dateField('Week ending','week') + period + reason('Reason for bonus'),'Save bonus'],
        ['debt','Record a non-stock shortfall','<p>Use the stock shortfall form above for missing goods.</p>' +
          amount('Outstanding amount (₦)') + reason('Incident details or reference'),'Record shortfall'],
        ['repayment','Record a debt repayment',amount('Amount repaid (₦)') + reason('Repayment reference or note'),'Record repayment']
      ];
      const chargeable = shortfallPeople.filter(({ status,role }) => status === 'active' && (admin() || !['admin','manager'].includes(role)));
      panel.innerHTML = '<div class="payroll"><div class="payroll-heading"><h2>' +
        text(payrollPage === 'Payroll' ? managesPayments ? 'Staff payroll' : 'My pay' : payrollPage) + '</h2>' +
        '<p>' + text({
          Payroll:'Review monthly salary accrual and outstanding balances.',
          'Salary Payments':'Review bank details and record completed salary payments.',
          'Pay Adjustments':'Set base salary and record bonuses, shortfalls or repayments.',
          'Payroll Shortfalls':'Record staff stock shortfalls.',
          'Shortfall History':'Review staff stock shortfall charges.',
          'Payroll History':'Review recorded adjustments, payments and acknowledgments.'
        }[payrollPage]) + '</p></div>' +
        (managesPayments ? '<div class="payroll-person">' + dropdown('Staff member','payroll-staff',people.map(({ id,name,role }) =>
          option(id,name + ' · ' + (jobWorkspaces[role]?.label || role)))) + '</div>' : '') +
        workspaceLinks(['Payroll','Salary Payments','Pay Adjustments','Payroll Shortfalls','Shortfall History','Payroll History','Payment Details'].filter(view => view !== payrollPage)) +
        (outstandingPay.length ? '<section class="payroll-section" aria-labelledby="payroll-pending-title"><h3 id="payroll-pending-title">My salary payments awaiting acknowledgment</h3>' +
          '<ul class="payroll-history" id="outstanding-pay-list">' + outstandingPay.map(entry => '<li><div class="payroll-entry-heading"><div><strong>' +
            text(entry.pay_month?.slice(0,7) || 'Salary payment') + '</strong><p>' + text(moment.format(new Date(entry.created_at))) +
            '</p></div><strong>' + text(money.format(entry.amount)) + '</strong></div>' +
            action('acknowledge-salary','Acknowledge receipt',record(entry.id)) + '</li>').join('') + '</ul></section>' : '') +
        '<section class="payroll-section" aria-labelledby="payroll-month-title"><h3 id="payroll-month-title">Monthly salary</h3>' +
        input('Payroll month','salary_month','type="month" min="2000-01" max="' + nextMonth + '" required') +
        '<div id="salary-month-summary" aria-live="polite"></div></section>' +
        (canPaySelected ? '<section class="payroll-section" aria-labelledby="payroll-payment-title">' +
          '<h3 id="payroll-payment-title">Bank payment</h3><div id="payroll-bank-account"></div>' +
          '<div id="payroll-payment-editor"></div></section>' : '') +
        (managerCan('shortfalls') ? '<section class="payroll-section" aria-labelledby="payroll-shortfall-title"><h3 id="payroll-shortfall-title">Record a stock shortfall</h3>' +
          (shortfallStock.length && chargeable.length ? form('payroll-stock-shortfall',
            '<p>Choose an item and enter the missing quantity. A matching menu price fills in automatically. Review the total before saving.</p>' +
            dropdown('Staff member','shortfall_staff',chargeable.map(({ id,name }) => option(id,name))) +
            dropdown('Missing stock item','shortfall_item',shortfallStock.map(({ id,name,unit }) => option(id,name + ' (' + unit + ')'))) +
            '<div class="display-choices">' +
            input('Quantity missing','shortfall_quantity','type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001" required') +
            input('Unit price (₦)','shortfall_price','type="number" inputmode="decimal" min="0.01" max="9999999999.99" step="0.01" required') + '</div>' +
            '<p id="shortfall-price-source"></p><label>Reason<textarea name="shortfall_note" maxlength="200" rows="2" required></textarea></label>' +
            '<div class="sale-preview"><span>Shortfall amount</span><output id="shortfall-total" aria-live="polite">—</output></div>',
            'Record stock shortfall') : '<p>No active stock items or eligible staff accounts are available.</p>') +
          '<div id="stock-shortfall-records"><h3>Recent stock shortfalls</h3>' + (shortfalls.length ? '<ul class="payroll-history" id="stock-shortfall-history">' +
            shortfalls.map((incident) => '<li><div class="payroll-entry-heading"><strong>' + text(incident.staff_name) +
              ' · #' + text(incident.movement_id) + '</strong><strong>' + text(money.format(incident.amount)) +
              '</strong></div><p>' + text(incident.note) + '</p><p>Recorded by ' + text(incident.recorded_by_name) +
              ' · ' + text(moment.format(new Date(incident.created_at))) + '</p></li>').join('') + '</ul>' :
            '<p>No stock shortfalls recorded yet.</p>') + '</div></section>' : '') +
        '<section class="payroll-section" aria-labelledby="payroll-summary-title"><h3 id="payroll-summary-title">Pay summary</h3>' +
        (admin() ? '<p class="payroll-context">' + text(person.name) + ' · ' +
          text(jobWorkspaces[person.role]?.label || person.role) + '</p>' : '') +
        '<div class="payroll-balances"><div><span>Monthly base pay</span><strong>' +
        (summary.salary == null ? 'Awaiting setup' : money.format(summary.salary)) +
        '</strong></div><div><span>Outstanding balance</span><strong>' + money.format(summary.balance) + '</strong></div></div></section>' +
        (admin() ? '<section class="payroll-section" aria-labelledby="payroll-manage-title"><h3 id="payroll-manage-title">Manage pay</h3><div class="payroll-editors">' +
          editors.map(([kind,title,fields,label]) =>
          '<details><summary>' + title + '</summary>' + form('payroll-' + kind,fields,label) + '</details>').join('') + '</div></section>' : '') +
        '<section class="payroll-section" aria-labelledby="payroll-history-title"><h3 id="payroll-history-title">Payroll history</h3>' +
        (entries.length ? '<div class="payroll-filters">' +
          input('Search payroll history','payroll_search','type="search" placeholder="Search by month, amount or note" autocomplete="off"') +
          '<label>Entry type<select id="payroll-kind-filter">' + option('','All entry types') +
          Object.entries(entryLabels).map(([kind,label]) => option(kind,label)).join('') + '</select></label></div>' +
          '<p class="payroll-context" id="payroll-results-count" role="status"></p><ul class="payroll-history">' + entries.map((entry) =>
          '<li data-kind="' + text(entry.kind) + '"><div class="payroll-entry-heading"><div><strong>' +
          text(entry.stock_movement_id ? 'Missing stock charge' : entryLabels[entry.kind]) + '</strong><time datetime="' +
          text(entry.created_at) + '">' + text(moment.format(new Date(entry.created_at))) + '</time></div><strong>' +
          text(money.format(entry.amount)) + '</strong></div><div class="payroll-entry-details">' +
          (entry.stock_movement_id ? '<span>Missing stock #' + text(entry.stock_movement_id) + '</span>' : '') +
          (entry.pay_month ? '<span>Pay month ' + text(entry.pay_month.slice(0,7)) + '</span>' : '') +
          (entry.week_ending ? '<span>Week ending ' + text(entry.week_ending) + '</span>' : '') +
          (entry.kind === 'payment' ? '<span>Base ' + money.format(entry.base_salary) + '</span><span>Bonus ' +
            money.format(entry.bonus_total) + '</span><span>Deduction ' + money.format(entry.deducted) + '</span><span>' +
            (entry.acknowledged_at ? 'Acknowledged ' + text(moment.format(new Date(entry.acknowledged_at))) : 'Awaiting staff acknowledgment') +
            '</span>' : '') +
          '</div>' + (entry.note ? '<p>' + text(entry.note) + '</p>' : '') +
          (entry.kind === 'payment' && !entry.acknowledged_at && person.id === profile.id ?
            action('acknowledge-salary','Acknowledge receipt',record(entry.id)) : '') + '</li>').join('') +
          '</ul>' : '<p class="payroll-empty">No payroll entries yet.</p>') + '</section></div>';
      const sections = {
        Payroll:['payroll-pending-title','payroll-month-title','payroll-summary-title'],
        'Salary Payments':['payroll-month-title','payroll-payment-title','payroll-summary-title'],
        'Pay Adjustments':['payroll-summary-title','payroll-manage-title'],
        'Payroll Shortfalls':['payroll-shortfall-title'],
        'Shortfall History':['payroll-shortfall-title'],
        'Payroll History':['payroll-history-title']
      };
      for (const section of panel.querySelectorAll('.payroll-section')) {
        section.hidden = !sections[payrollPage].includes(section.getAttribute('aria-labelledby'));
      }
      if (['Payroll Shortfalls','Shortfall History'].includes(payrollPage)) {
        const picker = panel.querySelector('.payroll-person');
        if (picker) picker.hidden = true;
        const records = select('#stock-shortfall-records');
        if (records) records.hidden = payrollPage !== 'Shortfall History';
        const entry = select('#payroll-stock-shortfall');
        if (entry) entry.hidden = payrollPage === 'Shortfall History';
        const heading = select('#payroll-shortfall-title');
        if (heading && payrollPage === 'Shortfall History') heading.textContent = 'Stock shortfall history';
      }
      if (payrollPage === 'Salary Payments' && !canPaySelected) {
        panel.querySelector('.payroll-heading').insertAdjacentHTML('afterend',
          '<p>Choose an eligible staff member to view bank details and record their payment.</p>');
      }
      const monthField = panel.querySelector('[name="salary_month"]');
      const monthSummary = select('#salary-month-summary');
      const paymentEditor = select('#payroll-payment-editor');
      const bankView = select('#payroll-bank-account');
      const monthLabel = new Intl.DateTimeFormat('en-NG',{ month:'long',year:'numeric',timeZone:'UTC' });
      let bankAccount = banks[0];
      let monthRequest = 0;
      const asMonth = value => monthLabel.format(new Date(value + 'T00:00:00Z'));
      monthField.value = selectedMonth;
      function renderBank(account, visible = false) {
        if (!bankView) return;
        bankView.innerHTML = account ?
          '<dl class="payroll-bank-summary"><div><dt>Bank</dt><dd>' + text(account.bank_name) +
          '</dd></div><div><dt>Account holder</dt><dd>' + text(account.account_holder) +
          '</dd></div><div><dt>Account number</dt><dd>' +
          text(visible ? account.account_number : '••••••' + account.last_four) + '</dd></div></dl>' +
          action(visible ? 'hide-bank-account' : 'show-bank-account',visible ? 'Hide account number' : 'Show account number') :
          '<p>This staff member hasn’t added a bank account in Payment Details.</p>';
      }
      function renderSalaryMonth(month) {
        const paid = Boolean(month.paid_at);
        const current = month.month === currentMonth + '-01';
        const future = month.month > currentMonth + '-01';
        monthSummary.innerHTML = '<p class="payroll-month-status"><strong>' +
          (paid ? 'Paid' : 'Pending') + '</strong> · ' + text(asMonth(month.month)) +
          (paid ? ' · ' + text(moment.format(new Date(month.paid_at))) : '') + '</p>' +
          '<dl class="payroll-bank-summary">' + (paid ?
            [['Paid amount',money.format(month.amount_paid)],['Acknowledgment',month.acknowledged_at ?
              moment.format(new Date(month.acknowledged_at)) : 'Awaiting staff acknowledgment']] :
            [['Base pay accrued',money.format(month.accrued)],['Expected base for month',money.format(month.monthly_base)],
              ['Bonus',money.format(month.bonus)],...(current ? [['Today’s accrual',money.format(month.daily_amount)]] : [])])
            .map(([label,value]) => '<div><dt>' + label + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl>' +
          (!paid ? '<p>' + text(month.days_earned) + ' of ' + text(month.days_in_month) +
            ' calendar days accrued. Salary is calculated using Ibadan time.</p>' : '') +
          (current && paid ? '<p>Next payroll month · <strong>Pending</strong> · ' + text(asMonth(nextMonth + '-01')) + '</p>' : '') +
          (paid && !month.acknowledged_at && person.id === profile.id &&
            (payrollPage !== 'Payroll' || !outstandingPay.some(entry => String(entry.id) === String(month.payment_id))) ?
            action('acknowledge-salary','Acknowledge receipt',record(month.payment_id)) : '');
        if (!paymentEditor) return;
        paymentEditor.innerHTML = !paid && !future && Number(month.monthly_base) > 0 && bankAccount ?
          form('mark-staff-paid','<p>Record the full month’s payment after completing the bank transfer.</p>' +
            input('Approved deduction (₦)','deduction','type="number" min="0" max="9999999999.99" step="0.01" inputmode="decimal" value="0" required') +
            input('Bank payment reference','payment_reference','maxlength="500" required') +
            '<p>Net payment <strong id="payroll-net-payment"></strong></p>', 'Mark paid') :
          !paid && !future && Number(month.monthly_base) <= 0 ? '<p>Base salary needs to be set for this month.</p>' : '';
        const paymentForm = select('#mark-staff-paid');
        if (!paymentForm) return;
        const net = value => ((Math.round(Number(month.monthly_base)*100) + Math.round(Number(month.bonus)*100)) -
          Math.round(Number(value)*100)) / 100;
        const preview = select('#payroll-net-payment');
        const updateNet = () => { preview.textContent = money.format(net(paymentForm.elements.deduction.value)); };
        paymentForm.addEventListener('input',updateNet);
        updateNet();
        submit(paymentForm,status,async ({ deduction,payment_reference }) => {
          const expected_net = net(deduction);
          if (expected_net <= 0) throw new Error('The net payment must be greater than zero.');
          if (!await confirmAction('Are you sure?', 'Record ' + money.format(expected_net) + ' as paid to ' +
            person.name + ' for ' + asMonth(month.month) + '?','Mark paid',false)) return;
          if (request !== generation || !session) return;
          await rpc('mark_staff_salary_paid',{ target:person.id,period:month.month,deduction,
            payment_reference,bank_revision:bankAccount.revision,expected_net });
          if (request === generation && session) await show(payrollPage,'Salary marked paid. Awaiting staff acknowledgment.');
        });
      }
      let viewedMonth = initialMonth;
      monthField.addEventListener('change',async () => {
        if (!monthField.validity.valid) return;
        const load = ++monthRequest;
        monthSummary.textContent = 'Loading payroll month…';
        paymentEditor?.replaceChildren();
        try {
          const result = await rpc('staff_payroll_month',{ target:person.id,period:monthField.value + '-01' });
          if (request !== generation || load !== monthRequest || !session) return;
          payrollMonth = result.month.slice(0,7);
          viewedMonth = result;
          renderSalaryMonth(viewedMonth);
        } catch (error) {
          if (request === generation && load === monthRequest && session) monthSummary.textContent = error.message;
        }
      });
      renderBank(bankAccount);
      renderSalaryMonth(viewedMonth);
      onActions(async ({ action:operation,id }) => {
        if (operation === 'show-bank-account' || operation === 'hide-bank-account') {
          const [account] = await rpc('staff_payment_account',{ target:person.id,reveal:operation === 'show-bank-account' });
          if (request !== generation || !session) return;
          const changed = account?.revision !== bankAccount?.revision;
          bankAccount = account;
          renderBank(bankAccount,operation === 'show-bank-account');
          if (changed) renderSalaryMonth(viewedMonth);
          return;
        }
        if (operation !== 'acknowledge-salary' || (person.id !== profile.id &&
          !outstandingPay.some(entry => String(entry.id) === id))) return;
        if (!await confirmAction('Are you sure?','Confirm that you received this salary payment.','Acknowledge receipt',false)) return;
        if (request !== generation || !session) return;
        await rpc('acknowledge_staff_salary_payment',{ payment_id:id });
        if (request === generation && session) await show(payrollPage,'Salary payment acknowledged.');
      });
      const outstandingList = select('#outstanding-pay-list');
      if (outstandingList) addListSearch(outstandingList,outstandingList.children,'Search outstanding salary payments');
      const history = panel.querySelector('[aria-labelledby="payroll-history-title"] .payroll-history');
      const shortfallHistory = select('#stock-shortfall-history');
      addListSearch(shortfallHistory,shortfallHistory?.children,'Search stock shortfalls');
      const shortfallForm = select('#payroll-stock-shortfall');
      if (shortfallForm) {
        const incidentId = crypto.randomUUID();
        const { shortfall_staff,shortfall_item,shortfall_price,shortfall_quantity } = shortfallForm.elements;
        if (chargeable.some(({ id }) => id === person.id)) shortfall_staff.value = person.id;
        const stockById = new Map(shortfallStock.map((item) => [String(item.id),item]));
        const total = select('#shortfall-total');
        function showTotal() {
          const amount = shortfall_price.valueAsNumber * shortfall_quantity.valueAsNumber;
          total.textContent = amount > 0 ? money.format(amount) : '—';
        }
        shortfall_item.addEventListener('change',() => {
          const item = stockById.get(shortfall_item.value);
          shortfall_price.value = item?.unit_price ?? '';
          shortfall_price.readOnly = item?.unit_price != null;
          select('#shortfall-price-source').textContent = !item ? '' : item.unit_price != null ?
            'Linked menu price per ' + item.unit + ' · ' + item.quantity + ' on hand' :
            'No single linked menu price. Enter the approved price per ' + item.unit + '.';
          showTotal();
        });
        shortfallForm.addEventListener('input',showTotal);
        register(shortfallForm.id,async (data) => {
          const reference = await rpc('record_payroll_stock_shortfall',{
            incident_id:incidentId,stock_item:data.shortfall_item,missing_quantity:data.shortfall_quantity,
            incident_note:data.shortfall_note,staff_account:data.shortfall_staff,quoted_unit_price:data.shortfall_price
          });
          return 'Stock shortfall #' + reference + ' recorded and linked to payroll.';
        });
      }
      if (history) {
        const search = panel.querySelector('[name="payroll_search"]');
        const kind = select('#payroll-kind-filter');
        const results = select('#payroll-results-count');
        const cards = Array.from(history.children,(item) => ({ item, searchable:item.innerText }));
        const updatePage = paginateElements(history,cards.map(({ item }) => item),'Payroll history');
        function filterHistory() {
          const matches = cards.filter(({ item,searchable }) =>
            (!kind.value || item.dataset.kind === kind.value) && matchesSearch(searchable,search.value));
          updatePage(matches.map(({ item }) => item));
          results.textContent = matches.length ? matches.length + (matches.length === 1 ? ' recent entry' : ' recent entries') :
            'No payroll entries match your filters.';
        }
        search.addEventListener('input',filterHistory);
        kind.addEventListener('change',filterHistory);
        filterHistory();
      }
      const staffPicker = panel.querySelector('[name="payroll-staff"]');
      if (staffPicker) {
        staffPicker.value = person.id;
        staffPicker.onchange = ({ target }) => {
          if (!target.value) { target.value = person.id; return; }
          payrollStaff = target.value;
          void show(payrollPage);
        };
      }
      if (admin()) for (const [kind] of editors) {
        register('payroll-' + kind, ({ value,reason,month,week }) => rpc('record_payroll_entry',{
          target:person.id, entry_kind:kind, value, reason,
          period:month ? month + '-01' : null, earned_week:week || null
        }), 'Payroll entry saved.');
      }
    },
    'Business Reports': () => views.renderBusinessWorkspace('Business Reports'),
    'Daily Profit': () => views.renderBusinessWorkspace('Daily Profit'),
    'Stock Loss Reports': () => views.renderBusinessWorkspace('Stock Loss Reports'),
    'Inventory Purchases': () => views.renderBusinessWorkspace('Inventory Purchases'),
    'Supplier Balances': () => views.renderBusinessWorkspace('Supplier Balances'),
    'Purchase Corrections': () => views.renderBusinessWorkspace('Purchase Corrections'),
    'Cash Reconciliation': () => views.renderBusinessWorkspace('Cash Reconciliation'),
    'Shift Summary': () => views.renderBusinessWorkspace('Shift Summary'),
    'Cost Price History': () => views.renderBusinessWorkspace('Cost Price History'),
    'Day Close': () => views.renderBusinessWorkspace('Day Close'),
    'Operating Expenses': () => views.renderBusinessWorkspace('Operating Expenses'),
    'Purchases & Suppliers': () => views.renderBusinessWorkspace('Purchases & Suppliers'),
    'Stock Counts': () => views.renderBusinessWorkspace('Stock Counts'),
    'Stock Costs': () => views.renderBusinessWorkspace('Stock Costs'),
    async renderBusinessWorkspace(view) {
      const request = generation;
      const reporting = view === 'Business Reports';
      const closing = view === 'Day Close';
      const purchasing = view === 'Purchases & Suppliers';
      const canViewOperations = reporting && managerCan('reports');
      const canViewShiftSummary = view === 'Shift Summary' && managerCan('reports');
      const financialReports = [
        [view === 'Inventory Purchases','inventory_purchases','Inventory purchases','inventory_purchases_report'],
        [view === 'Daily Profit','daily_profit','Daily gross profit','daily_profit_report'],
        [view === 'Operating Expenses','operating_expenses','Operating expense activity','operating_expenses_report'],
        [view === 'Stock Loss Reports','stock_losses','Stock losses','stock_losses_report'],
        [view === 'Cost Price History','cost_history','Cost price history','inventory_cost_history_report']
      ].filter(([inView,permission]) => inView && managerCan(permission)).map(([, ...report]) => report);
      const showMissingCosts = view === 'Stock Costs' && managerCan('inventory_purchases');
      const canCountStock = view === 'Stock Counts' && managerCan('stock_counts');
      const canReviewCounts = canCountStock && managerCan('stock');
      const canReconcileCash = view === 'Cash Reconciliation' && managerCan('cash_reconciliation');
      const canCloseDay = closing && managerCan('day_close');
      const canManageExpenses = view === 'Operating Expenses' && managerCan('operating_expenses');
      const canManageSupplierBalances = view === 'Supplier Balances' && managerCan('supplier_balances');
      const canCorrectPurchases = view === 'Purchase Corrections' && managerCan('purchase_corrections');
      const canReceive = purchasing && managerCan('stock') && managerCan('inventory_purchases');
      const [people,incomingStock] = await Promise.all([
        canViewOperations ? rows('staff_profiles','select=id,name,role,status&order=name,id') : [],
        canReceive ? rows('inventory','select=id,name,unit&archived_at=is.null&order=name,id') : []
      ]);
      if (request !== generation || !session) return;
      const peopleById = new Map(people.map((person) => [person.id,person]));
      const today = localDay();
      const dateLabel = new Intl.DateTimeFormat('en-NG',{ dateStyle:'medium',timeZone:'UTC' });
      const dateText = (day) => dateLabel.format(new Date(day + 'T00:00:00Z'));
      const number = new Intl.NumberFormat('en-NG');
      const hours = new Intl.NumberFormat('en-NG',{ maximumFractionDigits:2 });
      const cost = value => value == null ? 'Unavailable' : money.format(value);
      const stockQuantity = ({ quantity,stock_unit }) => number.format(quantity) + ' ' + stock_unit;
      const reportTable = (output,heading,columns,records) => {
        const recordsView = document.createElement('div');
        output.append(recordsView);
        if (!records.length) {
          recordsView.textContent = 'No records in this date range.';
          return;
        }
        const search = createRecordSearch(recordsView,'Search ' + heading.toLowerCase(),'Find a record');
        const updatePage = paginate(recordsView,heading,entries => {
          recordsView.innerHTML = table(columns,entries.map(row => row.map(text)));
        },10);
        function filterRecords() {
          const matches = records.filter(row => matchesSearch(row.join(' '),search.field.value));
          updatePage(matches);
          search.showCount(matches.length);
        }
        search.field.addEventListener('input',filterRecords);
        filterRecords();
      };
      const totalLabel = (label,value) => '<dl class="report-metrics"><div><dt>' + label +
        '</dt><dd>' + text(value) + '</dd></div></dl>';
      const paymentOptions = ['Cash','Transfer','POS','Other'].map(method => option(method,method));
      const amountAttributes = 'type="number" min="0.01" max="9999999999.99" step="0.01" inputmode="decimal" required';
      const metricColumns = ['Net sales (NGN)','Recorded sales','Voided sales','Confirmed reservations','Staff shifts started'];
      const staffColumns = ['Sales served','Served sales value (NGN)','Sales recorded','Recorded sales value (NGN)',
        'Associated voids','Shifts started','Completed shift hours','Work log entries'];
      const counts = (r) => [r.sales,r.voids,r.reservations,r.shifts];
      const totals = (r) => [r.revenue,...counts(r)];
      const staffTotals = (r) => [r.served,r.served_value,r.recorded,r.recorded_value,r.voided,r.shifts,r.hours,r.work_logs];
      const staffValues = (r) => staffTotals(r).map((value,index) =>
        index === 1 || index === 3 ? money.format(value) : index === 6 ? hours.format(value) : number.format(value));
      const staffLabel = ({ name,role,status }) => name + ' · ' + (jobWorkspaces[role]?.label || role) +
        (status && status !== 'active' ? ' · ' + status : '');
      const introductions = {
        'Business Reports':'Review sales and staff activity by Ibadan date.',
        'Daily Profit':'Review revenue, cost, gross profit and margin by date.',
        'Stock Loss Reports':'Review missing stock and its recorded costs.',
        'Inventory Purchases':'Review supplier purchases and inventory costs by date.',
        'Supplier Balances':'Review outstanding supplier invoices and record payments.',
        'Purchase Corrections':'Review and correct supplier invoices.',
        'Cash Reconciliation':'Compare counted cash with recorded cash sales.',
        'Shift Summary':'Review payment totals and open service work.',
        'Cost Price History':'Review changes to inventory unit costs.',
        'Day Close':'Review the closing summary and sign off the business day.',
        'Operating Expenses':'Record and review non-inventory expenses.',
        'Purchases & Suppliers':'Receive supplier invoices and add purchased stock.',
        'Stock Counts':'Record physical inventory and review submitted counts.',
        'Stock Costs':'Review stock items with missing costs.'
      };
      const pageSections = [
        [canViewOperations,'report-setup-title','Build a report'],
        [canViewShiftSummary,'shift-close-title','Shift summary'],
        [canReconcileCash,'cash-reconciliation-heading','Cash reconciliation'],
        [canCloseDay,'business-day-close-heading','Sign off the day'],
        [canReceive && incomingStock.length,'receive-invoice-title','Receive an invoice'],
        [canManageSupplierBalances,'supplier-balance-heading','Supplier balances'],
        [canCorrectPurchases,'purchase-corrections-heading','Purchase corrections'],
        [canManageExpenses,'expense-entry-heading','Record an expense'],
        [showMissingCosts,'missing-cost-heading','Missing stock costs'],
        ...financialReports.map(([permission,title]) => [true,permission + '-heading',title])
      ].filter(([visible]) => visible);
      panel.innerHTML = '<div class="report-heading"><div><h2>' + text(view) + '</h2><p>' +
        text(introductions[view]) + '</p></div></div>' +
        (pageSections.length > 1 ? '<nav class="workspace-jump-links" aria-label="On this page">' +
          pageSections.map(([,id,title]) => '<a href="#' + id + '">' + text(title) + '</a>').join('') + '</nav>' : '') +
        workspaceLinks({
          'Business Reports':['Menu Transactions','Daily Profit','Stock Loss Reports','Inventory Purchases','Shift Summary','Operating Expenses'],
          'Daily Profit':['Business Reports','Stock Costs','Cost Price History'],
          'Stock Loss Reports':['Business Reports','Stock Movements','Stock Adjustments'],
          'Inventory Purchases':['Purchases & Suppliers','Supplier Balances','Purchase Corrections'],
          'Supplier Balances':['Purchases & Suppliers','Inventory Purchases','Purchase Corrections'],
          'Purchase Corrections':['Purchases & Suppliers','Inventory Purchases','Supplier Balances'],
          'Day Close':['Shift Summary','Cash Reconciliation','Stock Counts'],
          'Shift Summary':['Day Close','Cash Reconciliation','Sales History','Table Orders'],
          'Cash Reconciliation':['Day Close','Shift Summary'],
          'Purchases & Suppliers':['Inventory Purchases','Supplier Balances','Purchase Corrections','Stock Management'],
          'Operating Expenses':['Day Close','Business Reports'],
          'Stock Counts':['Stock Management','Day Close'],
          'Stock Costs':['Stock Items','Cost Price History','Daily Profit'],
          'Cost Price History':['Stock Costs','Inventory Purchases','Daily Profit']
        }[view]) +
        (canReceive && incomingStock.length ? '<section class="report-setup" aria-labelledby="receive-invoice-title"><h3 id="receive-invoice-title">Receive a supplier invoice</h3>' +
          '<p>Enter the supplier and reference once, then add each item received.</p>' +
          form('inventory-purchase-form',input('Supplier','supplier_name','maxlength="120" required') +
            input('Invoice reference','invoice_reference','maxlength="120" required') +
            '<div id="invoice-lines" class="invoice-lines"></div>' +
            '<button type="button" class="button" id="invoice-add-line">Add invoice item</button>' +
            '<p id="invoice-total" class="invoice-total" aria-live="polite"></p>',
          'Save invoice and receive stock') + '</section>' :
          canReceive ? '<p class="report-note">Add a stock item in Stock Management before receiving an invoice.</p>' : '') +

        (canViewShiftSummary ? '<section class="report-setup" aria-labelledby="shift-close-title"><h3 id="shift-close-title">Shift summary</h3>' +
          '<p>Sales use the selected Ibadan business date. Open orders and bills show the current queue.</p>' +
          form('shift-close',dateField('Business date','business_day'),'Refresh summary') +
          '<div id="shift-close-results" aria-live="polite"></div></section>' : '') +

        (canManageExpenses ? '<section class="report-setup" aria-labelledby="expense-entry-heading"><h3 id="expense-entry-heading">Operating expenses</h3>' +
          '<p>Record non-inventory costs such as fuel, rent and utilities. Review the totals below in Operating expense activity.</p>' +
          form('expense-entry','<div class="staff-menu-fields">' + dateField('Expense date','expense_day') +
            dropdown('Expense category','expense_category',['Rent','Utilities','Fuel','Maintenance','Cleaning','Supplies','Other'].map(label => option(label,label))) +
            input('Amount (₦)','expense_amount',amountAttributes) + dropdown('Payment method','payment_method',paymentOptions,'expense-payment') +
            '</div>' + input('Description','expense_description','maxlength="300" required'),'Record expense') +
          '<p id="expense-entry-status" class="status" role="status"></p>' +
          '<details class="count-review"><summary>Void an expense</summary><p>Use the date range on this page to find expenses from an open day.</p>' +
          form('expense-void',dropdown('Expense','expense_key',[],'expense-to-void') +
            input('Reason for voiding','reason','maxlength="300" required'),'Void expense') +
          '<p id="expense-void-status" class="status" role="status"></p></details></section>' : '') +
        (canManageSupplierBalances ? '<section class="report-setup" aria-labelledby="supplier-balance-heading"><h3 id="supplier-balance-heading">Supplier balances</h3>' +
          '<div id="supplier-balance-results"></div><details class="count-review"><summary>Update a supplier invoice</summary>' +
          dropdown('Supplier invoice','supplier_invoice_picker',[],'supplier-invoice-picker') +
          '<div id="supplier-invoice-details"></div><div id="supplier-invoice-tools" hidden>' +
          form('supplier-due-form',input('Due date (optional)','due_on','type="date"'),'Save due date') +
          form('supplier-payment-form','<div class="staff-menu-fields">' + dateField('Payment date','payment_day') +
            input('Payment amount (₦)','paid_amount',amountAttributes) +
            dropdown('Payment method','payment_method',paymentOptions,'supplier-payment-method') + '</div>' +
            input('Payment reference (optional)','payment_reference','maxlength="120"'),'Record supplier payment') +
          '</div><p id="supplier-balance-status" class="status" role="status"></p></details></section>' : '') +
        (canCorrectPurchases ? '<section class="report-setup" aria-labelledby="purchase-corrections-heading"><h3 id="purchase-corrections-heading">Purchase corrections</h3>' +
          '<p>Reverse an incorrect or duplicate supplier invoice. The original purchase stays in history, and the full received quantity is removed from available stock.</p>' +
          '<div id="purchase-corrections-results"></div><details class="count-review"><summary>Reverse a supplier invoice</summary>' +
          form('purchase-reversal-form',dropdown('Unpaid supplier invoice','invoice_key',[],'invoice-to-reverse') +
            '<div id="purchase-reversal-lines"></div>' +
            '<label>Correction reason<textarea name="correction_reason" rows="2" maxlength="300" required></textarea></label>',
          'Reverse invoice') + '<p id="purchase-corrections-status" class="status" role="status"></p></details></section>' : '') +
        (showMissingCosts ? '<section class="report-setup" aria-labelledby="missing-cost-heading"><h3 id="missing-cost-heading">Missing stock costs</h3>' +
          '<p>Set costs on the items below so future sales can be included in gross profit.</p><div id="missing-cost-results"></div></section>' : '') +
        (canCountStock ? '<section class="report-setup" aria-labelledby="stock-count-heading"><h3 id="stock-count-heading">End-of-day stock count</h3>' +
          '<p>Enter the quantities you counted. Leave items you did not count blank. Inventory changes after an authorized reviewer applies the count.</p>' +
          form('stock-count-form',dateField('Ibadan business date','counted_day') +
            action('load-stock-count','Load current stock balances') +
            '<div id="stock-count-inputs"></div>','Submit count for review') +
          '<p id="stock-count-status" class="status" role="status"></p><h4>Recent counts</h4><div id="stock-count-history"></div></section>' : '') +
        (canReconcileCash ? '<section class="report-setup" aria-labelledby="cash-reconciliation-heading"><h3 id="cash-reconciliation-heading">Daily cash reconciliation</h3>' +
          '<p>Compare the counted drawer cash with opening cash and recorded cash sales. Include expenses or supplier payments taken from the drawer in cash removed.</p>' +
          form('cash-reconcile',dateField('Ibadan business date','day_to_check') + '<div class="staff-menu-fields">' +
            ['Opening float','Cash added outside sales','Cash removed','Cash counted'].map((label,index) =>
              input(label + ' (₦)',['opening','added','removed','cash_counted'][index],
                'type="number" inputmode="decimal" min="0" max="9999999999.99" step="0.01" required' + (index < 3 ? ' value="0"' : ''))).join('') +
            '</div>' + input('Note (optional)','explanation','maxlength="300"') +
            '<button class="button" type="button" id="cash-refresh-sales">Refresh cash sales</button>' +
            '<div id="cash-reconcile-preview" aria-live="polite"></div>','Save reconciliation') +
          '<p id="cash-reconcile-status" class="status" role="status"></p><div id="cash-reconcile-history"></div></section>' : '') +
        (canCloseDay ? '<section class="report-setup" aria-labelledby="business-day-close-heading"><h3 id="business-day-close-heading">End-of-day close</h3>' +
          '<p>Review payments, cash, stock counts, and the open service queue before signing off.</p>' +
          form('business-day-close-form',dateField('Ibadan business date','day_to_check') +
            '<div id="business-day-close-results" aria-live="polite"></div>' +
            '<label id="business-day-close-note">Close note<textarea name="reason" rows="2" maxlength="300"></textarea></label>',
          'Close business day') + '<p id="business-day-close-status" class="status" role="status"></p></section>' : '') +
        (financialReports.length ? '<section class="report-setup" aria-labelledby="inventory-report-title"><h3 id="inventory-report-title">Date range</h3>' +
          form('inventory-report-dates','<div class="report-dates">' +
            input('From','start_day','type="date" value="' + today.slice(0,8) + '01" required') +
            input('To','end_day','type="date" value="' + today + '" required') + '</div>','Run reports') +
          '<p id="inventory-report-status" class="status" role="status"></p></section>' +
          financialReports.map(([permission,title]) => '<section class="report-setup financial-report" aria-labelledby="' + permission +
            '-heading"><h3 id="' + permission + '-heading">' + title + '</h3><div id="' + permission + '-results"></div></section>').join('') : '') +
        (canViewOperations ? '<section class="report-setup" aria-labelledby="report-setup-title"><h3 id="report-setup-title">Build a report</h3>' +
        '<p>Choose who to report on and a date range. Dates use Ibadan time.</p>' +
        form('report', '<div class="field"><label for="report-staff">Report for</label><select id="report-staff" name="staff_id">' +
          option('','Whole business') + people.map((person) => option(person.id,staffLabel(person))).join('') +
          '</select></div><div class="report-presets" aria-label="Date shortcuts">' +
          '<button class="button" type="button" data-period="today">Today</button>' +
          '<button class="button" type="button" data-period="week">Last 7 days</button>' +
          '<button class="button" type="button" data-period="month">This month</button></div><div class="report-dates">' +
          input('From','start_day','type="date" value="' + today.slice(0,8) + '01" required') +
          input('To','end_day','type="date" value="' + today + '" required') +
          '</div>','Run report') + '</section><div id="report-results"></div>' : '');
      let refreshFinancialReports;
      const financeForm = select('#inventory-report-dates');
      if (financeForm) {
        const reportStatus = select('#inventory-report-status');
        let reportLoad = 0;
        async function showFinancialReports({ start_day,end_day }) {
          if (start_day > end_day) throw new Error('Choose an end date on or after the start date.');
          const load = ++reportLoad;
          const range = { start_day,end_day };
          await Promise.all(financialReports.map(async ([permission,title,method]) => {
            const output = select('#' + permission + '-results');
            output.textContent = 'Loading…';
            try {
              const report = await rpc(method,range);
              if (request !== generation || load !== reportLoad || !session) return;
              if (permission === 'inventory_purchases') {
                output.innerHTML = totalLabel('Total recorded purchases',money.format(report.total)) +
                  '<p class="report-note">Purchases appear on the date they were recorded. Opening stock and adjustments are excluded.</p>';
                if (report.corrections?.length) {
                  output.insertAdjacentHTML('beforeend',totalLabel('Purchases less corrections in this period',
                    money.format(Number(report.total) - Number(report.correction_total))) + '<h4>Purchase corrections</h4>');
                  reportTable(output,'Purchase corrections',['Business date','Supplier','Invoice','Reason','Amount reversed'],
                    report.corrections.map(entry => [dateText(entry.business_day),entry.supplier,entry.reference,entry.reason,cost(entry.total)]));
                }
                if (report.invoices?.length) {
                  output.insertAdjacentHTML('beforeend','<h4>Supplier invoices</h4>');
                  reportTable(output,'Supplier invoices',['Recorded (Ibadan)','Supplier','Invoice','Items','Total'],
                    report.invoices.map(entry => [moment.format(new Date(entry.recorded_at)),entry.supplier,
                      entry.reference,number.format(entry.items),cost(entry.total)]));
                  output.insertAdjacentHTML('beforeend','<h4>Purchased items</h4>');
                }
                reportTable(output,title,['Recorded (Ibadan)','Stock item','Supplier','Reference','Quantity','Unit cost','Total'],
                  report.entries.map(entry => [moment.format(new Date(entry.recorded_at)),entry.item_name,entry.supplier,
                    entry.reference || '—',stockQuantity(entry),cost(entry.unit_cost),cost(entry.total)]));
              } else if (permission === 'daily_profit') {
                output.innerHTML = '<p class="report-note">Estimated using the stock unit cost saved at the time of each sale. ' +
                  'Voided sales are excluded. Days with missing costs show no profit or margin.</p>';
                reportTable(output,title,['Business date','Net sales','Stock cost','Gross profit','Margin','Sales missing costs'],
                  report.map(day => [dateText(day.day),cost(day.revenue),cost(day.cost),cost(day.profit),
                    day.margin == null ? 'Unavailable' : number.format(day.margin) + '%',number.format(day.missing_cost_sales)]));
              } else if (permission === 'operating_expenses') {
                output.innerHTML = totalLabel('Total operating expenses',money.format(report.total)) +
                  '<p class="report-note">These costs are shown separately from gross profit. Voided expenses stay in the history.</p>';
                reportTable(output,title,['Date','Category','Description','Payment','Amount','Recorded by','Status'],
                  report.entries.map(entry => [dateText(entry.business_day),entry.category,entry.description,entry.payment,cost(entry.amount),
                    entry.recorded_by,entry.voided_at ? 'Voided by ' + entry.voided_by + ' · ' + entry.void_reason : entry.day_closed ? 'Day closed' : 'Recorded']));
                const picker = select('#expense-to-void');
                picker.innerHTML = option('','Select an expense') + report.entries.filter(entry => !entry.voided_at && !entry.day_closed)
                  .map(entry => option(entry.id,dateText(entry.business_day) + ' · ' + entry.description + ' · ' + cost(entry.amount))).join('');
              } else if (permission === 'stock_losses') {
                output.innerHTML = totalLabel('Estimated value of losses with known costs',money.format(report.known_cost)) +
                  '<p class="report-note">' + text(number.format(report.missing_cost_count)) +
                  ' incidents have no saved cost. This report includes recorded stock losses and excludes routine adjustments.</p>';
                reportTable(output,title,['Recorded (Ibadan)','Stock item','Quantity lost','Reason','Estimated cost'],
                  report.entries.map(entry => [moment.format(new Date(entry.created_at)),entry.item_name,
                    stockQuantity(entry),entry.reason,cost(entry.cost)]));
              } else {
                output.innerHTML = '<p class="report-note">Changes are recorded from the date this feature is enabled.</p>';
                reportTable(output,title,['Changed (Ibadan)','Stock item','Unit','Previous cost','New cost','Source','Changed by'],
                  report.map(entry => [moment.format(new Date(entry.changed_at)),entry.item_name,entry.stock_unit,
                    cost(entry.old_cost),cost(entry.new_cost),entry.source,entry.changed_by]));
              }
            } catch (error) {
              if (request === generation && load === reportLoad && session) output.textContent = error.message;
            }
          }));
        }
        submit(financeForm,reportStatus,showFinancialReports);
        refreshFinancialReports = () => showFinancialReports(Object.fromEntries(new FormData(financeForm)));
        void refreshFinancialReports().catch(error => { if (request === generation && session) reportStatus.textContent = error.message; });
      }
      if (canCloseDay) {
        const dayForm = select('#business-day-close-form');
        const dayField = dayForm.elements.day_to_check;
        const dayResults = select('#business-day-close-results');
        const dayStatus = select('#business-day-close-status');
        const noteLabel = select('#business-day-close-note');
        const submitDay = dayForm.querySelector('[type="submit"]');
        let dayState;
        let dayRequest = 0;
        function showDayAction() {
          const canAct = Boolean(dayState) && (dayState.status === 'open' || admin());
          submitDay.hidden = noteLabel.hidden = !canAct;
          if (!canAct) return;
          const reopening = dayState.status === 'closed';
          noteLabel.firstChild.textContent = reopening ? 'Reason for reopening' : 'Close note';
          dayForm.elements.reason.required = reopening;
          submitDay.textContent = reopening ? 'Reopen business day' : 'Close business day';
        }
        async function loadBusinessDay() {
          const load = ++dayRequest;
          dayState = undefined;
          showDayAction();
          dayResults.textContent = 'Loading the business day…';
          if (!dayField.value) {
            dayResults.textContent = 'Select an Ibadan business date.';
            return;
          }
          try {
            const result = await rpc('business_day_close_report',{ day_to_check:dayField.value });
            if (request !== generation || load !== dayRequest || !session) return;
            dayState = result;
            const summary = result.summary;
            const cash = summary.cash;
            dayResults.innerHTML = '<p><strong>' + (result.status === 'closed' ? 'Day closed · Saved sign-off' : 'Day open') +
              '</strong></p><dl class="report-metrics">' + [
                ['Total collected',cost(summary.sales_total)],
                ...[...checkoutMethods,'POS'].map(method => [paymentLabels[method],cost(summary.payments[method] ?? 0)]),
                ['Cash over / short',cash ? cost(cash.variance) : 'Awaiting reconciliation'],
                ['Pending bookings',summary.pending_sales || 0],
                ['Pending stock counts',summary.pending_counts],
                ['Stock losses',summary.stock_losses],
                ['Open orders',summary.open_orders],['Outstanding bills',summary.unresolved_bills]
              ].map(([label,value]) => '<div><dt>' + label + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl>' +
              closingPosTable(summary) +
              '<h4>POS reconciliation</h4>' +
              (summary.pos_reconciliation ? '<p>Last saved ' + text(moment.format(new Date(summary.pos_reconciliation.recorded_at))) + '</p>' : '<p>No POS reconciliation saved for this date.</p>') +
              (summary.pos?.terminals || []).map(terminal => {
                const actual = summary.pos_reconciliation?.actual?.[terminal.id];
                return '<p>' + text(terminal.name + ' · Expected ' + money.format(terminal.total) +
                  (actual == null ? '' : ' · Actual ' + money.format(actual) + ' · Difference ' + money.format(Number(actual)-Number(terminal.total)))) + '</p>';
              }).join('') +
              (result.status === 'open' ? '<button type="button" class="button" id="record-pos-reconciliation">Record POS reconciliation</button>' : '') +
              (cash && Number(cash.cash_sales) !== Number(summary.payments.Cash ?? 0)
                ? '<p class="report-note">Recorded cash sales changed after the last reconciliation.</p>' : '') +
              (result.events.length ? '<details class="count-review"><summary>Close history</summary>' +
                table(['Action','Recorded (Ibadan)','By','Note'],result.events.map(entry =>
                  [entry.event === 'closed' ? 'Closed' : 'Reopened',moment.format(new Date(entry.recorded_at)),
                    entry.actor,entry.note || '—'].map(text))) + '</details>' : '');
            dayResults.querySelector('#record-pos-reconciliation')?.addEventListener('click',async () => {
              const day = dayField.value;
              const data = await saleWorkflowDialog('Reconcile POS machines','Enter the actual settlement total for each machine and explain any difference.',
                (summary.pos?.terminals || []).map(terminal => input(terminal.name + ' (expected ' + money.format(terminal.total) + ')','pos_' + terminal.id,
                  'type="number" min="0" step="0.01" required')).join('') + input('Note','note','maxlength="300"'),'Save reconciliation');
              if (!data || dayField.value !== day) return;
              try {
                await rpc('record_pos_reconciliation',{day_to_check:day,counted:Object.fromEntries(Object.entries(data)
                  .filter(([key]) => key.startsWith('pos_')).map(([key,value]) => [key.slice(4),Number(value)])),explanation:data.note});
                await loadBusinessDay();
                dayStatus.textContent = 'POS reconciliation saved.';
              } catch(error) { dayStatus.textContent = error.message; }
            });
            const historyTable = dayResults.querySelector('.count-review > .table-wrap');
            if (historyTable) addTableSearch(historyTable,'Search day close history');
            showDayAction();
          } catch (error) {
            if (request === generation && load === dayRequest && session) dayResults.textContent = error.message;
          }
        }
        dayField.addEventListener('change',() => {
          dayForm.elements.reason.value = '';
          dayStatus.textContent = '';
          void loadBusinessDay();
        });
        submit(dayForm,dayStatus,async ({ day_to_check,reason }) => {
          if (!dayState) return;
          const reopening = dayState.status === 'closed';
          if (reopening && !admin()) return;
          if (!await confirmAction(reopening ? 'Reopen this business day?' : 'Close this business day?',
            reopening ? 'Financial entries can be recorded against this date again.' :
              'The sign-off will be saved and financial entries for this date will be locked until an administrator reopens it.',
            reopening ? 'Reopen day' : 'Close day')) return;
          await rpc('set_business_day_close',{ day_to_check,decision:reopening ? 'reopened' : 'closed',reason });
          if (request !== generation || !session) return;
          if (dayField.value === day_to_check) dayForm.elements.reason.value = '';
          dayStatus.textContent = reopening ? 'Business day reopened.' : 'Business day closed.';
          await loadBusinessDay();
        });
        void loadBusinessDay();
      }
      if (canManageExpenses) {
        const expenseForm = select('#expense-entry');
        const expenseStatus = select('#expense-entry-status');
        const voidForm = select('#expense-void');
        const voidStatus = select('#expense-void-status');
        let expenseKey = crypto.randomUUID();
        submit(expenseForm,expenseStatus,async data => {
          await rpc('record_operating_expense',{ ...data,expense_key:expenseKey });
          if (request !== generation || !session) return;
          expenseKey = crypto.randomUUID();
          expenseForm.reset();
          expenseForm.elements.expense_day.value = data.expense_day;
          expenseStatus.textContent = 'Operating expense recorded.';
          await refreshFinancialReports();
        });
        submit(voidForm,voidStatus,async data => {
          if (!await confirmAction('Void this expense?','The original expense and void reason will stay in the report history.','Void expense')) return;
          await rpc('void_operating_expense',data);
          if (request !== generation || !session) return;
          voidForm.reset();
          voidStatus.textContent = 'Expense voided.';
          await refreshFinancialReports();
        });
      }
      const stockOptions = incomingStock.map(({ id,name,unit }) => option(id,name + ' (' + unit + ')'));
      const purchaseForm = select('#inventory-purchase-form');
      if (purchaseForm) {
        const invoiceKey = crypto.randomUUID();
        const lines = select('#invoice-lines');
        const addLine = select('#invoice-add-line');
        const invoiceTotal = select('#invoice-total');
        let nextLine = 0;
        function showInvoiceTotal() {
          let cents = 0;
          for (const line of lines.children) {
            const amount = Number(line.querySelector('[data-invoice-quantity]').value);
            const unitCost = Number(line.querySelector('[data-invoice-cost]').value);
            cents += Math.round(amount * Math.round(unitCost * 100));
            const bulk = Boolean(line.querySelector('[name="pack_kind"]').value);
            const units = line.querySelector('[name="units_per_pack"]');
            const quantityField = line.querySelector('[data-invoice-quantity]');
            units.disabled = units.closest('label').hidden = !bulk;
            quantityField.step = bulk ? '1' : '0.001';
            quantityField.min = quantityField.step;
            quantityField.previousSibling.textContent = bulk ? 'Packages received' : 'Quantity received';
            const costField = line.querySelector('[data-invoice-cost]');
            costField.previousSibling.textContent = bulk ? 'Cost per package (₦)' : 'Cost per stock unit (₦)';
            line.querySelector('[data-pack-preview]').textContent = bulk && amount > 0 && units.valueAsNumber > 0 ?
              (amount * units.valueAsNumber).toLocaleString('en-NG') + ' base units received' +
                (unitCost > 0 ? ' · ' + money.format(unitCost / units.valueAsNumber) + ' per base unit' : '') : '';
            line.querySelector('[data-remove-invoice-line]').disabled = lines.children.length === 1;
          }
          invoiceTotal.textContent = 'Invoice total ' + money.format(cents / 100);
          addLine.disabled = lines.children.length >= 100;
        }
        function addInvoiceLine(focus) {
          const line = document.createElement('fieldset');
          line.className = 'invoice-line staff-menu-form-group';
          line.innerHTML = '<legend>Invoice item</legend><div class="staff-menu-fields">' +
            dropdown('Stock item','stock_item',stockOptions,'invoice-stock-' + ++nextLine) +
            '<label>Purchase unit<select name="pack_kind">' + option('','Stock units') +
            ['Crates','Cartons','Cases','Packs'].map(unit => option(unit,unit)).join('') + '</select></label>' +
            input('Stock units per package','units_per_pack','type="number" min="1" max="999999999" step="1" required') +
            input('Quantity received','quantity','data-invoice-quantity type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001" required') +
            input('Cost per stock unit (₦)','unit_cost','data-invoice-cost type="number" inputmode="decimal" min="0.01" max="9999999999.99" step="0.01" required') +
            '</div><p data-pack-preview aria-live="polite"></p><button type="button" class="button" data-remove-invoice-line>Remove item</button>';
          lines.append(line);
          showInvoiceTotal();
          if (focus) line.querySelector('select').focus();
        }
        addInvoiceLine(false);
        addLine.addEventListener('click',() => addInvoiceLine(true));
        lines.addEventListener('input',showInvoiceTotal);
        lines.addEventListener('click',event => {
          const remove = event.target.closest('[data-remove-invoice-line]');
          if (!remove || lines.children.length < 2) return;
          remove.closest('fieldset').remove();
          showInvoiceTotal();
          addLine.focus();
        });
        register('inventory-purchase-form',async ({ supplier_name,invoice_reference }) => {
          const invoice_lines = Array.from(lines.children,line => ({
            stock_item:line.querySelector('[name="stock_item"]').value,
            quantity:line.querySelector('[data-invoice-quantity]').value,
            unit_cost:line.querySelector('[data-invoice-cost]').value,
            pack_kind:line.querySelector('[name="pack_kind"]').value || null,
            units_per_pack:line.querySelector('[name="units_per_pack"]').value || null
          }));
          if (new Set(invoice_lines.map(line => line.stock_item)).size !== invoice_lines.length) {
            throw new Error('Combine duplicate stock items on one invoice line.');
          }
          await rpc('record_inventory_invoice',{ invoice_key:invoiceKey,supplier_name,invoice_reference,invoice_lines });
        },'Supplier invoice saved and stock updated.');
      }
      let refreshSupplierBalances;
      let refreshPurchaseCorrections;
      if (canManageSupplierBalances) {
        const balances = select('#supplier-balance-results');
        const picker = select('#supplier-invoice-picker');
        const details = select('#supplier-invoice-details');
        const tools = select('#supplier-invoice-tools');
        const dueForm = select('#supplier-due-form');
        const paymentForm = select('#supplier-payment-form');
        const supplierStatus = select('#supplier-balance-status');
        let invoices = [];
        let paymentKey = crypto.randomUUID();
        function showSupplierInvoice() {
          const invoice = invoices.find(row => row.id === picker.value);
          tools.hidden = !invoice || invoice.status === 'Reversed';
          details.replaceChildren();
          if (!invoice) return;
          dueForm.elements.due_on.value = invoice.due_date ?? '';
          paymentForm.hidden = Number(invoice.balance) <= 0;
          details.innerHTML = totalLabel(invoice.status + ' · Outstanding',cost(invoice.balance));
          if (invoice.payments.length) reportTable(details,'Recorded supplier payments',['Date','Amount','Method','Reference'],
            invoice.payments.map(payment => [dateText(payment.day),cost(payment.amount),payment.payment,payment.reference || '—']));
        }
        refreshSupplierBalances = async () => {
          try {
            const report = await rpc('supplier_balances_report',{});
            if (request !== generation || !session) return;
            const previous = picker.value;
            invoices = report.invoices;
            balances.innerHTML = totalLabel('Outstanding supplier balance',cost(report.outstanding));
            reportTable(balances,'Supplier balances',['Supplier','Invoice','Due date','Total','Paid','Outstanding','Status'],
              invoices.map(invoice => [invoice.supplier,invoice.reference,invoice.due_date ? dateText(invoice.due_date) : '—',
                cost(invoice.total),cost(invoice.paid),cost(invoice.balance),invoice.status]));
            picker.innerHTML = option('','Select a supplier invoice') + invoices.map(invoice =>
              option(invoice.id,invoice.supplier + ' · ' + invoice.reference + ' · ' + invoice.status)).join('');
            if (invoices.some(invoice => invoice.id === previous)) picker.value = previous;
            showSupplierInvoice();
          } catch (error) {
            if (request === generation && session) balances.textContent = error.message;
          }
        };
        picker.addEventListener('change',() => {
          paymentKey = crypto.randomUUID();
          paymentForm.reset();
          supplierStatus.textContent = '';
          showSupplierInvoice();
        });
        submit(dueForm,supplierStatus,async ({ due_on }) => {
          if (!picker.value) throw new Error('Choose a supplier invoice.');
          await rpc('set_supplier_invoice_due_date',{ invoice_key:picker.value,due_on:due_on || null });
          if (request !== generation || !session) return;
          supplierStatus.textContent = 'Invoice due date updated.';
          await refreshSupplierBalances();
        });
        submit(paymentForm,supplierStatus,async data => {
          if (!picker.value) throw new Error('Choose a supplier invoice.');
          const key = paymentKey;
          await rpc('record_supplier_payment',{ ...data,invoice_key:picker.value,payment_key:key });
          if (request !== generation || !session) return;
          if (paymentKey === key) {
            paymentKey = crypto.randomUUID();
            paymentForm.reset();
          }
          supplierStatus.textContent = 'Supplier payment recorded.';
          await Promise.all([refreshSupplierBalances(),refreshPurchaseCorrections?.()]);
        });
        balances.textContent = 'Loading supplier balances…';
        void refreshSupplierBalances();
      }
      if (canCorrectPurchases) {
        const corrections = select('#purchase-corrections-results');
        const reversalForm = select('#purchase-reversal-form');
        const picker = reversalForm.elements.invoice_key;
        const reversalLines = select('#purchase-reversal-lines');
        const reversalStatus = select('#purchase-corrections-status');
        let invoices = [];
        function showReversalLines() {
          const invoice = invoices.find(row => row.id === picker.value);
          reversalForm.querySelector('[type="submit"]').disabled = !invoice || invoice.has_payments || Boolean(invoice.reversed_at);
          reversalLines.innerHTML = invoice ? table(['Stock item','Quantity to remove','Unit'],
            invoice.items.map(line => [line.item,number.format(line.quantity),line.unit].map(text))) : '';
        }
        refreshPurchaseCorrections = async () => {
          try {
            const entries = await rpc('purchase_corrections_report',{});
            if (request !== generation || !session) return;
            const previous = picker.value;
            invoices = entries;
            const reversible = invoices.filter(invoice => !invoice.has_payments && !invoice.reversed_at);
            picker.innerHTML = option('','Select an unpaid invoice') + reversible.map(invoice =>
              option(invoice.id,invoice.supplier + ' · ' + invoice.reference)).join('');
            if (reversible.some(invoice => invoice.id === previous)) picker.value = previous;
            showReversalLines();
            corrections.innerHTML = '<p class="report-note">Invoices with recorded payments require a separate supplier credit or refund.</p>';
            reportTable(corrections,'Purchase correction history',['Reversed (Ibadan)','Supplier','Invoice','By','Reason'],
              invoices.filter(invoice => invoice.reversed_at).map(invoice => [moment.format(new Date(invoice.reversed_at)),
                invoice.supplier,invoice.reference,invoice.reversed_by,invoice.reason]));
          } catch (error) {
            if (request === generation && session) corrections.textContent = error.message;
          }
        };
        picker.addEventListener('change',showReversalLines);
        submit(reversalForm,reversalStatus,async data => {
          if (!await confirmAction('Reverse this invoice?','This will remove its full quantity from inventory. The original invoice and correction reason will stay in history.','Reverse invoice')) return;
          await rpc('reverse_inventory_invoice',data);
          if (request !== generation || !session) return;
          reversalForm.reset();
          reversalStatus.textContent = 'Invoice reversed and inventory updated.';
          await Promise.all([refreshPurchaseCorrections(),refreshSupplierBalances?.(),refreshFinancialReports?.()]);
        });
        showReversalLines();
        void refreshPurchaseCorrections();
      }
      if (showMissingCosts) {
        const missing = select('#missing-cost-results');
        missing.textContent = 'Loading…';
        void rpc('missing_inventory_costs',{}).then(items => {
          if (request !== generation || !session) return;
          missing.innerHTML = items.length ? '<ul class="menu-management-list">' + items.map(item =>
            '<li><div><strong>' + text(item.item_name) + '</strong><p>' + text(item.stock_unit) + '</p>' +
            (item.menu_items.length ? '<p>Menu items: ' + text(item.menu_items.join(', ')) + '</p>' : '') +
            '</div>' + (managerCan('stock') ? action('edit-stock-cost','Edit stock cost',record(item.item_id)) : '') + '</li>').join('') +
            '</ul>' : '<p>All active stock items have a cost price.</p>';
          const list = missing.querySelector('ul');
          if (list) addListSearch(list,list.children,'Find a stock item');
        }).catch(error => { if (request === generation && session) missing.textContent = error.message; });
      }

      let refreshCountHistory;
      if (canCountStock) {
        const countForm = select('#stock-count-form');
        const countInputs = select('#stock-count-inputs');
        const countStatus = select('#stock-count-status');
        const countHistory = select('#stock-count-history');
        const updateCountHistoryPage = searchRenderedRecords(countHistory,'Stock count history',':scope > .count-review','Date, staff, item or status');
        const submitCount = countForm.querySelector('[type="submit"]');
        let countKey = crypto.randomUUID();
        let candidates = [];
        submitCount.hidden = true;
        refreshCountHistory = async () => {
          try {
            const counts = await rpc('inventory_counts_report',{});
            if (request !== generation || !session) return;
            publishPendingCount('Stock Counts',counts.filter(count => count.status === 'pending').length);
            countHistory.innerHTML = counts.length ? counts.map(count => '<details class="count-review"><summary>' +
              text(dateText(count.business_day) + ' · ' + ({pending:'Awaiting review',applied:'Applied',discarded:'Discarded'}[count.status]) +
                ' · ' + count.submitted_by) + '</summary><p>Submitted ' + text(moment.format(new Date(count.submitted_at))) +
              (count.reviewed_by ? ' · Reviewed by ' + text(count.reviewed_by) : '') + '</p>' +
              table(['Item','Unit','Expected','Counted','Difference'],count.lines.map(line =>
                [line.name,line.unit,number.format(line.expected),number.format(line.counted),number.format(line.variance)].map(text))) +
              (count.status === 'pending' && canReviewCounts ? '<div class="table-order-actions">' +
                action('apply-stock-count','Apply adjustments',record(count.id)) +
                action('discard-stock-count','Discard count',record(count.id)) + '</div>' : '') + '</details>').join('') :
              '<p>No stock counts recorded yet.</p>';
            updateCountHistoryPage();
          } catch (error) {
            if (request === generation && session) countHistory.textContent = error.message;
          }
        };
        countForm.querySelector('[data-action="load-stock-count"]').addEventListener('click',async event => {
          const control = event.currentTarget;
          if (control.disabled) return;
          if (Array.from(countInputs.querySelectorAll('input')).some(input => input.value !== '') &&
              !await confirmAction('Reload stock balances?','Your unsaved quantities will be cleared.','Reload balances')) return;
          control.disabled = submitCount.disabled = true;
          countStatus.textContent = 'Loading current stock…';
          try {
            const fresh = await rpc('inventory_count_candidates',{});
            if (request !== generation || !session) return;
            candidates = fresh;
            countKey = crypto.randomUUID();
            countInputs.innerHTML = candidates.length ? '<div class="count-input-grid">' + candidates.map((item,index) =>
              input(item.item_name + ' · ' + number.format(item.expected) + ' expected (' + item.stock_unit + ')','count_' + index,
                'type="number" inputmode="decimal" min="0" max="999999999.999" step="0.001" placeholder="Counted quantity"')).join('') + '</div>' : '';
            submitCount.hidden = !candidates.length;
            countStatus.textContent = candidates.length ? 'Enter the physical quantities, including zero where applicable.' : 'No active stock items to count.';
          } catch (error) {
            if (request === generation && session) countStatus.textContent = error.message;
          } finally {
            control.disabled = false;
            submitCount.disabled = !candidates.length;
          }
        });
        submit(countForm,countStatus,async ({ counted_day,...data }) => {
          const counted_items = candidates.flatMap(({ item_id,stock_unit,expected,revision },index) => {
            const value = data['count_' + index];
            return value ? [{ item_id,stock_unit,expected,revision,counted:Number(value) }] : [];
          });
          if (!counted_items.length) throw new Error('Enter at least one counted quantity.');
          await rpc('submit_inventory_count',{ count_key:countKey,counted_day,counted_items });
          if (request !== generation || !session) return;
          countInputs.replaceChildren();
          candidates = [];
          submitCount.hidden = true;
          countStatus.textContent = 'Stock count submitted for review.';
          await refreshCountHistory();
        });
        void refreshCountHistory();
      }

      if (canReconcileCash) {
        const cashForm = select('#cash-reconcile');
        const cashPreview = select('#cash-reconcile-preview');
        const cashStatus = select('#cash-reconcile-status');
        const cashHistory = select('#cash-reconcile-history');
        const drawerDay = cashForm.elements.day_to_check;
        let savedCashSales;
        let cashRequest = 0;
        let reconciliationKey = crypto.randomUUID();
        function showCashPreview() {
          if (savedCashSales == null) return;
          const amount = field => Math.round(100 * Number(cashForm.elements[field].value));
          const expected = Math.round(100 * savedCashSales) + amount('opening') + amount('added') - amount('removed');
          const variance = cashForm.elements.cash_counted.value === '' ? '—' : money.format((amount('cash_counted') - expected) / 100);
          cashPreview.innerHTML = '<dl class="report-metrics">' +
            [['Recorded cash sales',money.format(savedCashSales)],['Expected drawer cash',money.format(expected / 100)],
              ['Over / short',variance]].map(([label,value]) => '<div><dt>' + label + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl>';
        }
        async function loadCashDay() {
          const load = ++cashRequest;
          savedCashSales = undefined;
          cashPreview.textContent = 'Loading recorded cash sales…';
          cashHistory.replaceChildren();
          try {
            const report = await rpc('cash_reconciliation_day',{ day_to_check:drawerDay.value });
            if (request !== generation || load !== cashRequest || !session) return;
            savedCashSales = Number(report.cash_sales);
            showCashPreview();
            cashHistory.innerHTML = '<h4>Saved reconciliations for ' + text(dateText(drawerDay.value)) + '</h4>';
            reportTable(cashHistory,'Saved reconciliations',
              ['Recorded (Ibadan)','Staff member','Cash sales','Expected','Counted','Over / short','Note'],
              report.entries.map(entry => [moment.format(new Date(entry.recorded_at)),entry.recorded_by,cost(entry.cash_sales),
                cost(entry.expected),cost(entry.counted),cost(entry.variance),entry.note || '—']));
          } catch (error) {
            if (request === generation && load === cashRequest && session) cashPreview.textContent = error.message;
          }
        }
        drawerDay.addEventListener('change',() => { reconciliationKey = crypto.randomUUID(); void loadCashDay(); });
        select('#cash-refresh-sales').addEventListener('click',loadCashDay);
        cashForm.addEventListener('input',showCashPreview);
        submit(cashForm,cashStatus,async (data) => {
          const key = reconciliationKey;
          await rpc('record_cash_reconciliation',{ ...data,reconciliation_key:key });
          if (request !== generation || !session) return;
          if (reconciliationKey === key) reconciliationKey = crypto.randomUUID();
          cashStatus.textContent = 'Cash reconciliation saved.';
          await loadCashDay();
        });
        void loadCashDay();
      }
      onActions(async ({ action:operation,id }) => {
        if (operation === 'edit-stock-cost' && showMissingCosts && managerCan('stock')) {
          await navigate('Stock Items');
          if (current === 'Stock Items' && session) openStockCostEditor?.(id);
          return;
        }
        if (!canReviewCounts || !['apply-stock-count','discard-stock-count'].includes(operation)) return;
        const apply = operation === 'apply-stock-count';
        if (!await confirmAction(apply ? 'Apply stock count?' : 'Discard stock count?',
          apply ? 'Inventory will be updated and shortages will be recorded as stock losses.' :
            'This count will be closed without changing inventory.',
          apply ? 'Apply adjustments' : 'Discard count')) return;
        await rpc('review_inventory_count',{ count_key:id,decision:apply ? 'applied' : 'discarded' });
        if (request === generation && session) {
          status.textContent = apply ? 'Stock count applied.' : 'Stock count discarded.';
          await refreshCountHistory();
        }
      });
      if (canViewShiftSummary) {
        const closeForm = select('#shift-close');
        const closeResults = select('#shift-close-results');
        let summaryRequest = 0;
        async function showShiftClose(day) {
          const load = ++summaryRequest;
          closeResults.textContent = 'Loading shift summary…';
          try {
            const summary = await rpc('shift_close_summary',{ business_day:day });
            if (request !== generation || !session) return;
            if (load !== summaryRequest) return;
            closeResults.innerHTML = '<dl class="shift-close-metrics">' +
              [...checkoutMethods,'POS'].map((payment) =>
                '<div><dt>' + paymentLabels[payment] + '</dt><dd>' + text(money.format(summary.payments[payment] ?? 0)) + '</dd></div>'
              ).join('') + [
                ['Voided sales',summary.voids],...(summary.losses == null ? [] : [['Stock loss incidents',summary.losses]]),
                ['Open orders',summary.orders],['Unresolved bills',summary.bills]
              ].map(([label,value]) => '<div><dt>' + label + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl>' +
              closingPosTable(summary) +
              (summary.recent_losses?.length ? '<details><summary>Recent stock losses</summary><ul class="menu-management-list">' +
                summary.recent_losses.map((loss) => '<li><div><strong>' + text(loss.name) + '</strong><p>' +
                  text(loss.quantity + ' ' + loss.unit + ' · ' + loss.reason) + '</p></div><time>' +
                  text(moment.format(new Date(loss.created_at))) + '</time></li>').join('') + '</ul></details>' : '') +
              '<div class="table-order-actions">' + (handlesOrders() ? action('close-orders','Review orders and bills') : '') +
              (managerCan('stock') && managerCan('stock_losses') ? action('close-stock','Review stock losses') : '') + '</div>';
            const lossList = closeResults.querySelector('details > .menu-management-list');
            if (lossList) addListSearch(lossList,lossList.children,'Search recent stock losses');
          } catch (error) {
            if (request === generation && load === summaryRequest && session) closeResults.textContent = error.message;
          }
        }
        submit(closeForm,closeResults,({ business_day }) => showShiftClose(business_day));
        closeResults.addEventListener('click',(event) => {
          const target = event.target.closest('[data-action]')?.dataset.action;
          if (target === 'close-orders') void navigate('Table Orders');
          if (target === 'close-stock') void navigate('Stock Loss Reports');
        });
        void showShiftClose(today);
      }
      if (!canViewOperations) return;
      const editor = select('#report');
      const results = select('#report-results');
      addPickerSearch(editor.elements.staff_id,'Find a staff member');
      editor.querySelector('.report-presets').addEventListener('click',(event) => {
        const preset = event.target.closest('[data-period]')?.dataset.period;
        if (!preset) return;
        const weekStart = new Date(today + 'T00:00:00Z');
        weekStart.setUTCDate(weekStart.getUTCDate() - 6);
        editor.elements.start_day.value = preset === 'today' ? today :
          preset === 'week' ? weekStart.toISOString().slice(0,10) : today.slice(0,8) + '01';
        editor.elements.end_day.value = today;
      });
      const csvCell = (value) => {
        const content = String(value ?? '');
        const safe = typeof value === 'string' && /^[\s\uFEFF]*[=+\-@\t\r\n]/u.test(content) ? "'" + content : content;
        return '"' + safe.replaceAll('"','""') + '"';
      };
      function download(lines,filename) {
        const url = URL.createObjectURL(new Blob(['\uFEFF' + lines.map((line) => line.map(csvCell).join(',')).join('\r\n')],
          { type:'text/csv;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url),1000);
      }
      function businessExport(report,start,end) {
        download([
          ['BiLORB business report'],['From',start,'To',end,'Time zone','Africa/Lagos'],[],
          metricColumns,totals(report),[],
          ['Business date',...metricColumns],...report.daily.map((r) => [r.day,...totals(r)]),[],
          ['Waitstaff','Recorded sales','Net sales (NGN)'],...report.waitresses.map((r) => [r.name,r.sales,r.revenue]),[],
          ['Payment method','Recorded sales','Net sales (NGN)'],...report.payments.map((r) => [r.payment,r.sales,r.revenue])
        ],'bilorb-business-report-' + start + '-to-' + end + '.csv');
      }
      const breakdown = (heading,columns,entries) => '<section class="report-breakdown"><h3>' + text(heading) + '</h3>' +
        (entries.length ? '<ul class="report-records">' + entries.map(([title,...values]) =>
          '<li><strong>' + text(title) + '</strong><dl>' + values.map((value,index) => '<div><dt>' +
            text(columns[index + 1]) + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl></li>').join('') +
          '</ul>' : '<p class="report-note">No records in this date range.</p>') + '</section>';
      function searchBreakdowns(labels) {
        results.querySelectorAll('.report-breakdown').forEach((section,index) => {
          const list = section.querySelector('.report-records');
          addListSearch(list,list?.children,labels[index]);
        });
      }
      const metrics = (columns,values) => '<dl class="report-metrics">' + columns.map((label,index) =>
        '<div><dt>' + text(label) + '</dt><dd>' + text(values[index]) + '</dd></div>').join('') + '</dl>';
      const reportHeading = (title,period) => '<div class="report-results-heading"><div><h3>' + text(title) + '</h3>' +
        (period ? '<p>' + text(period) + '</p>' : '') +
        '</div><button type="button" id="report-download" class="button">Download CSV</button></div>';
      const shiftColumns = ['Checked in (Ibadan)','Checked out (Ibadan)','Hours in selected period'];
      const shiftValues = (shift) => [
        moment.format(new Date(shift.clock_in)),
        shift.clock_out ? moment.format(new Date(shift.clock_out)) : 'Still open',
        shift.hours
      ];
      function renderStaffReport(report,person,start,end,period) {
        results.innerHTML = reportHeading(staffLabel(person),period) + metrics(staffColumns,staffValues(report)) +
          '<p class="report-note">Served and recorded sales describe different roles and can include the same transaction. ' +
          'Sales totals exclude voids. Hours count completed shifts within the selected dates.</p>' +
          (report.daily.length ? breakdown('Daily staff activity',['Date',...staffColumns],report.daily.map((entry) =>
            [dateText(entry.day),...staffValues(entry)])) : '<p>No daily staff activity was recorded in this date range.</p>') +
          '<div class="report-shifts">' + breakdown('Shift details',shiftColumns,report.shift_details.map((shift) => {
            const [clockIn,clockOut,worked] = shiftValues(shift);
            return ['Check-in · ' + clockIn,clockOut,worked == null ? '—' : hours.format(worked)];
          })) + '</div>';
        searchBreakdowns(report.daily.length ? ['Search daily staff activity','Search shifts'] : ['Search shifts']);
        results.querySelector('#report-download').onclick = () => download([
          ['BiLORB individual staff report'],['Staff member',person.name,'Job role',jobWorkspaces[person.role]?.label || person.role],
          ['From',start,'To',end,'Time zone','Africa/Lagos'],[],
          staffColumns,staffTotals(report),[],
          ['Business date',...staffColumns],...report.daily.map((entry) => [entry.day,...staffTotals(entry)]),[],
          shiftColumns,...report.shift_details.map(shiftValues)
        ],'bilorb-staff-report-' + start + '-to-' + end + '.csv');
      }
      submit(editor,status,async ({ start_day,end_day,staff_id }) => {
        if (start_day > end_day) throw new Error('Choose an end date on or after the start date.');
        results.textContent = 'Loading report…';
        let report;
        const person = peopleById.get(staff_id);
        try {
          report = person ? await rpc('staff_activity_report',{ target:person.id,start_day,end_day }) :
            await rpc('business_report',{ start_day,end_day });
        }
        catch (error) {
          if (!results.isConnected || !session) return;
          results.textContent = '';
          throw error;
        }
        if (!results.isConnected || !session) return;
        const period = start_day === end_day ? dateText(start_day) : dateText(start_day) + ' – ' + dateText(end_day);
        if (person) return renderStaffReport(report,person,start_day,end_day,period);
        const values = [money.format(report.revenue),...counts(report).map((value) => number.format(value))];
        results.innerHTML = reportHeading('Business summary',period) + metrics(metricColumns,values) +
          (report.daily.length ? '<p class="report-note">Net sales exclude voided transactions.</p>' +
            breakdown('Daily activity',['Date',...metricColumns],report.daily.map((r) => [
              dateText(r.day),money.format(r.revenue),...counts(r).map((value) => number.format(value))
            ])) + '<div class="report-breakdowns">' +
            breakdown('Sales by waitstaff',['Waitstaff','Sales','Net sales'],report.waitresses.map((r) => [
              r.name,number.format(r.sales),money.format(r.revenue)
            ])) +
            breakdown('Payment methods',['Method','Sales','Net sales'],report.payments.map((r) => [
              r.payment,number.format(r.sales),money.format(r.revenue)
            ])) + '</div>' : '<p class="report-note">No business activity was recorded in this date range.</p>');
        searchBreakdowns(['Search daily activity','Search sales by waitstaff','Search payment methods']);
        results.querySelector('#report-download').onclick = () => businessExport(report,start_day,end_day);
      });
    },
    async 'Daily Management Summary'() {
      const request=generation;
      const yesterday=new Date(Date.now()-24*60*60*1000);
      const previousDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos'}).format(yesterday);
      panel.innerHTML='<div class="sale-heading"><div><h2>Daily management summary</h2><p>Branded emails are queued for active administrators and deputy administrators each morning from 9:00 AM West Africa Time.</p></div></div>'+
        workspaceLinks(['Email Delivery','Business Reports','Day Close'])+
        '<section class="report-setup"><h3>Preview a completed business date</h3>'+
        '<form id="daily-summary-form"><label>Business date<input name="report_day" type="date" value="'+previousDay+'" max="'+previousDay+'" required></label>'+
        '<button type="submit" class="button">Preview summary</button></form><div id="daily-summary-results" aria-live="polite"></div></section>';
      const results=panel.querySelector('#daily-summary-results');
      const form=panel.querySelector('#daily-summary-form');
      let report=null;
      async function loadSummary() {
        const day=form.elements.report_day.value;
        const value=await rpc('preview_management_summary',{report_day:day});
        if(request!==generation || !session || form.elements.report_day.value!==day) return;
        report=value;
        const amount=value=>value==null?'Unavailable · missing costs':money.format(value);
        results.innerHTML='<p><strong>'+text(value.closed?'Business day closed':'Business day open · figures may change')+'</strong></p>'+
          '<dl class="report-metrics">'+[
            ['Finalized sales',value.sales_count],['Collected (including VAT)',amount(value.collected)],['Revenue excluding VAT',amount(value.revenue)],
            ['VAT',amount(value.vat)],['Refunds',amount(value.refunds_amount)],['Recorded cost of goods',amount(value.cost)],['Gross profit',amount(value.gross_profit)],
            ['Operating expenses',amount(value.expenses)],['Profit after recorded expenses',amount(value.profit_after_operating_expenses)],
            ['Sales missing costs',value.missing_cost_sales],['Outstanding bookings',value.pending_count],
            ['Unpaid booking value (menu prices)',amount(value.pending_listed)],['Supplier invoices outstanding',amount(value.supplier_outstanding)],
            ['Recipients already queued',value.queued_recipients]
          ].map(([label,value])=>'<div><dt>'+text(label)+'</dt><dd>'+text(value)+'</dd></div>').join('')+'</dl>'+
          action('queue-daily-summary','Queue summary email');
      }
      submit(form,status,loadSummary);
      onActions(async({action:operation})=>{
        if(operation!=='queue-daily-summary'||!report) return;
        const day=report.business_day;
        if(!await confirmAction('Queue management summary?','Send the selected business date to active administrators and deputy administrators who have not already received a queued summary.','Queue email',false)) return;
        const count=await rpc('send_management_summary',{report_day:day});
        await loadSummary();
        status.textContent=count?count+' management email(s) queued. Check Email Delivery for delivery status.':'The summary has already been queued for all eligible recipients.';
      });
      await loadSummary();
    },
    'Test Email': () => views['Email Delivery'](),
    async 'Email Delivery'() {
      const emailPage = current;
      const request = generation;
      const emails = await rpc('staff_email_delivery_log',{});
      if (request !== generation || !session) return;
      publishPendingCount('Email Delivery',emails.filter(email => ['queued','retrying','delivery_delayed'].includes(email.delivery_status)).length);
      const labels = {
        queued:'Queued', retrying:'Retry queued', sent:'Sent to Resend', delivered:'Delivered',
        delivery_delayed:'Delivery delayed', bounced:'Bounced', failed:'Failed',
        complained:'Marked as spam', suppressed:'Suppressed'
      };
      const emailDate = new Intl.DateTimeFormat('en-NG', {
        month:'short',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
        timeZone:'Africa/Lagos'
      });
      const timestamp = value => value
        ? '<time datetime="' + text(value) + '">' + text(emailDate.format(new Date(value))) + '</time>' : '—';
      panel.innerHTML = '<div class="staff-access-heading"><div><h2>' + text(emailPage) + '</h2>' +
        '<p>Track staff account emails and test delivery to your registered inbox.</p></div>' +
        action('reload-email-delivery','Refresh status') + '</div>' +
        workspaceLinks(['Email Delivery','Test Email','Daily Management Summary'].filter(view => view !== emailPage)) +
        '<section class="staff-access-card staff-email-test" aria-labelledby="staff-email-test-title"' + (emailPage === 'Test Email' ? '' : ' hidden') + '>' +
        '<h3 id="staff-email-test-title">Send a test email</h3>' +
        '<p>' + (profile.signInEmail ? 'Send to <strong>' + text(profile.signInEmail) + '</strong>.' :
          'Send to the registered email for this account.') + '</p>' +
        form('send-staff-test-email','','Send test email') + '</section>' +
        '<section class="staff-email-history" aria-labelledby="staff-email-history-title"' + (emailPage === 'Email Delivery' ? '' : ' hidden') + '>' +
        '<div class="staff-email-toolbar"><div><h3 id="staff-email-history-title">Recent emails</h3>' +
        '<p class="staff-email-count" role="status"></p></div>' +
        dropdown('Delivery status','email_delivery_status',Object.entries(labels).map(([value,label]) => option(value,label))) + '</div>' +
        '<details class="staff-email-help"><summary>What do these statuses mean?</summary>' +
        '<p>Sent to Resend means Resend accepted the message. Delivered means the receiving mail server accepted it.</p></details>' +
        '<div class="staff-email-results"></div></section>';
      const results = panel.querySelector('.staff-email-results');
      const emailSearch = createRecordSearch(results,'Search recent emails','Subject or recipient');
      const filter = panel.querySelector('[name="email_delivery_status"]');
      const count = panel.querySelector('.staff-email-count');
      filter.options[0].textContent = 'All statuses';
      const pages = paginate(results,'Emails',entries => {
        results.innerHTML = entries.length ? '<ul class="staff-email-list" role="list">' + entries.map(email =>
          '<li class="staff-email-record"><div class="staff-email-record-heading"><div class="staff-email-identity">' +
          '<h4>' + text(email.subject) + '</h4><p><span>To</span> ' + text(email.recipient) + '</p></div>' +
          '<span class="staff-email-status" data-email-status="' + text(email.delivery_status) + '">' +
          text(labels[email.delivery_status] || email.delivery_status) + '</span></div>' +
          '<dl class="staff-email-record-meta"><div><dt>Queued</dt><dd>' + timestamp(email.created_at) +
          '</dd></div><div><dt>Last update</dt><dd>' + timestamp(email.updated_at) +
          '</dd></div><div><dt>Attempts</dt><dd>' + text(email.attempts) + '</dd></div></dl>' +
          (email.last_error || email.delivery_status === 'retrying' ? '<div class="staff-email-detail">' +
            (email.last_error ? '<p>' + text(email.last_error) + '</p>' : '') +
            (email.delivery_status === 'retrying' ? '<p>Next attempt ' + timestamp(email.next_attempt_at) + '</p>' : '') +
            '</div>' : '') + '</li>').join('') + '</ul>' :
          '<p class="staff-email-empty">' + (filter.value || emailSearch.field.value.trim() ? 'No emails match your search or status.' : 'No emails have been queued yet.') + '</p>';
      },10);
      function filterEmails() {
        const matches = emails.filter(email => (!filter.value || email.delivery_status === filter.value) &&
          matchesSearch([email.subject,email.recipient,labels[email.delivery_status],email.last_error].filter(Boolean).join(' '),emailSearch.field.value));
        count.textContent = matches.length + (matches.length === 1 ? ' email' : ' emails');
        pages(matches);
      }
      filter.addEventListener('change',filterEmails);
      emailSearch.field.addEventListener('input',filterEmails);
      filterEmails();
      register('send-staff-test-email',async () => { await rpc('queue_staff_test_email',{}); },
        'Test email queued. Refresh status in about a minute.');
      onActions(({ action }) => {
        if (action === 'reload-email-delivery') return show(emailPage);
      });
    },
    async 'Audit Trail'() {
      const pageSize = 50;
      const request = generation;
      const fields = 'select=id,actor,action,entity,record_id,before_record,after_record,created_at';
      const [initial, people] = await Promise.all([
        rows('audit_log',fields + '&order=id.desc&limit=' + pageSize),
        rows('staff_profiles','select=id,name')
      ]);
      if (request !== generation || !session) return;
      const names = new Map(people.map((person) => [person.id,person.name]));
      const entities = {
        staff_profiles:'Staff accounts', menu_categories:'Menu categories', menu_items:'Menu items',
        reservations:'Reservations', waitresses:'Waitstaff Roster', sales:'Sales', shifts:'Attendance',
        inventory:'Stock Management', stock_movements:'Stock movements', job_logs:'Work logs',
        homepage_display:'Homepage display', homepage_hero_slides:'Homepage slideshow', weekly_programme:'Weekly programme',
        menu_welcome:'Menu welcome'
      };
      const actions = { INSERT:'Created', UPDATE:'Updated', DELETE:'Deleted' };
      const humanize = (value) => String(value).replaceAll('_',' ').replace(/^./, (letter) => letter.toUpperCase());
      const fieldNames = { staff_id:'Staff account ID', recorded_by:'Recorded by', clock_in:'Checked in', clock_out:'Checked out',
        manager_access_enabled:'Manager access enabled', manager_access_revoked:'Revoked manager permissions',
        deputy_administrator:'Deputy Administrator access', secondary_role:'Second job role',
        deputy_workspace_role:'Deputy work role' };
      const dateFields = new Set(['clock_in','clock_out','created_at','updated_at']);
      const auditDay = new Intl.DateTimeFormat('en-CA',{ timeZone:'Africa/Lagos' });
      function displayValue(key,value) {
        if (value == null || value === '') return '—';
        if (typeof value === 'boolean') return value ? 'Yes' : 'No';
        if (dateFields.has(key) && Number.isFinite(Date.parse(value))) return moment.format(new Date(value));
        if (typeof value === 'object') return Array.isArray(value) ? value.join(', ') : JSON.stringify(value);
        return String(value);
      }

      let entries = initial;
      let hasMore = initial.length === pageSize;
      panel.innerHTML = '<div class="audit-heading"><h2>Audit trail</h2><p>See who made a change, when it happened, and what was updated. Times are local to Ibadan.</p></div>' +
        '<section class="audit-filter-panel" aria-labelledby="audit-filter-title"><div class="audit-filter-heading">' +
        '<h3 id="audit-filter-title">Filter activity</h3><button type="button" id="audit-clear" class="button">Clear filters</button></div>' +
        '<div class="audit-filters">' +
        '<label>Search activity<input id="audit-search" type="search" placeholder="Staff, record or action" autocomplete="off"></label>' +
        '<label>Record type<select id="audit-entity"></select></label>' +
        '<label>Action<select id="audit-action">' + option('','All actions') +
          Object.entries(actions).map(([value,label]) => option(value,label)).join('') + '</select></label>' +
        '<label>Activity date<input id="audit-date" type="date"></label></div></section>' +
        '<p id="audit-count" class="staff-search-status" role="status"></p>' +
        '<ol id="audit-events" class="audit-events"></ol>' +
        '<button id="audit-more" type="button" class="button">Load older activity</button>';
      const search = select('#audit-search');
      const entityFilter = select('#audit-entity');
      const actionFilter = select('#audit-action');
      const dateFilter = select('#audit-date');
      const count = select('#audit-count');
      const events = select('#audit-events');
      const more = select('#audit-more');
      const category = (entry) => entities[entry.entity] || humanize(entry.entity);
      function render(reset = true) {
        const selectedEntity = entityFilter.value;
        const types = [...new Set(entries.map(category))].sort((a,b) => a.localeCompare(b));
        entityFilter.innerHTML = option('','All record types') + types.map((type) => option(type,type)).join('');
        entityFilter.value = selectedEntity;
        const matches = entries.filter((entry) => {
          const timestamp = new Date(entry.created_at);
          const actor = names.get(entry.actor) || (entry.actor ? 'Staff account' : 'System or public activity');
          const label = actions[entry.action] || humanize(entry.action);
          const name = entry.after_record?.name ?? entry.before_record?.name ?? '';
          return (!selectedEntity || category(entry) === selectedEntity) && (!actionFilter.value || entry.action === actionFilter.value) &&
            (!dateFilter.value || dateFilter.value === auditDay.format(timestamp)) &&
            matchesSearch([actor,label,category(entry),entry.record_id,name,moment.format(timestamp)].join(' '),search.value);
        });
        count.textContent = !entries.length ? 'No audit activity recorded yet.' : !matches.length ?
          'No matches in the loaded activity.' : matches.length + ' of ' + entries.length + ' loaded events';
        more.hidden = !hasMore;
        updateAuditPage(matches,{ reset });
      }
      const updateAuditPage = paginate(events,'Audit activity',(visible) => {
        events.innerHTML = visible.map((entry) => {
          const before = entry.before_record || {};
          const after = entry.after_record || {};
          const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) =>
            key !== 'id' && JSON.stringify(before[key]) !== JSON.stringify(after[key]));
          const actor = names.get(entry.actor) || (entry.actor ? 'Staff account' : 'System or public activity');
          const label = actions[entry.action] || humanize(entry.action);
          const recordName = after.name ?? before.name;
          return '<li class="audit-event"><div class="audit-event-top"><span class="audit-action" data-kind="' +
            text(entry.action) + '">' + text(label) + '</span><time datetime="' + text(entry.created_at) + '">' +
            text(moment.format(new Date(entry.created_at))) + '</time></div><h3>' + text(category(entry)) +
            (recordName ? ' · ' + text(recordName) : '') + '</h3><p>' + text(actor) +
            ' <span class="audit-record-id">· Record ' + text(entry.record_id) + '</span></p>' +
            '<details><summary>View changes' + (keys.length ? ' <span>' + keys.length +
              (keys.length === 1 ? ' field' : ' fields') + '</span>' : '') + '</summary>' + (keys.length ?
              '<dl class="audit-changes">' + keys.map((key) => '<div><dt>' + text(fieldNames[key] || humanize(key)) +
                '</dt><dd>' + (key in before ? '<span><small>Before</small>' + text(displayValue(key,before[key])) + '</span>' : '') +
                (key in after ? '<span><small>After</small>' + text(displayValue(key,after[key])) + '</span>' : '') +
                '</dd></div>').join('') + '</dl>' : '<p>No field differences recorded.</p>') + '</details></li>';
        }).join('');
      });
      search.addEventListener('input',() => render());
      entityFilter.addEventListener('change',() => render());
      actionFilter.addEventListener('change',() => render());
      dateFilter.addEventListener('change',() => render());
      select('#audit-clear').addEventListener('click',() => {
        for (const field of [search,entityFilter,actionFilter,dateFilter]) field.value = '';
        render();
        search.focus();
      });
      more.addEventListener('click',async () => {
        more.disabled = true;
        try {
          const batch = await rows('audit_log',fields + '&order=id.desc&limit=' + pageSize +
            '&id=lt.' + encodeURIComponent(entries.at(-1).id));
          if (request !== generation || !session) return;
          entries = entries.concat(batch);
          hasMore = batch.length === pageSize;
          render(false);
        } catch (error) {
          if (request === generation && session) status.textContent = error.message;
        } finally { more.disabled = false; }
      });
      render();
    },
    'Sent Messages': () => views.Messages(),
    'New Message': () => views.Messages(),
    async Messages() {
      const messagePage = current;
      const request = generation;
      const [people, inbox] = await Promise.all([
        rpc('staff_message_directory',{}),
        messagePage === 'New Message' ? Promise.resolve([]) : rpc('list_staff_messages',{ sent:messagePage === 'Sent Messages' })
      ]);
      if (request !== generation || !session) return;
      const peopleById = new Map(people.map((person) => [person.id,person]));
      let sent = messagePage === 'Sent Messages';
      let messages = [];
      let loading = false;
      const pageSize = 25;
      panel.innerHTML = '<div class="staff-messages"><div class="staff-message-heading"><div><h2>' + text(sectionLabel(messagePage)) + '</h2>' +
        '<p>Send updates directly to the coworkers you select.</p></div>' +
        (people.length && messagePage !== 'New Message' ? action('compose','New message') : '') + '</div>' + workspaceLinks(['Messages','Sent Messages','New Message'].filter(view => view !== messagePage)) + '<div class="staff-message-layout staff-message-single">' +
        '<section class="staff-message-mailbox" aria-label="Mailbox"' + (messagePage === 'New Message' ? ' hidden' : '') + '><div class="staff-message-toolbar">' +

        action('refresh','Refresh') +
        '</div><div id="staff-message-list"></div>' +
        action('older','Load older messages','hidden') + '</section>' +
        '<section class="staff-message-compose" aria-labelledby="message-compose-heading"' + (messagePage === 'New Message' ? '' : ' hidden') + '><h3 id="message-compose-heading">New message</h3>' +
        (people.length ? form('staff-message',
          '<fieldset><legend>Who can see this message?</legend>' +
          '<p id="recipient-count" role="status">No recipients selected</p><ul class="staff-message-selected" aria-label="Selected recipients" hidden></ul>' +
          input('Find coworkers','find_recipient','type="search" placeholder="Search by name or role" autocomplete="off"') +
          '<div class="staff-message-recipients">' +
          people.map((person) => '<label class="check"><input type="checkbox" name="recipient" value="' +
            text(person.id) + '"><span><strong>' + text(person.name) + '</strong> <small>' +
            text(jobWorkspaces[person.role]?.label || person.role) + '</small></span></label>').join('') +
          '</div><p id="recipient-empty" hidden>No matching coworkers.</p></fieldset>' +
          input('Subject','subject','maxlength="120" required') +
          '<label>Message<textarea name="body" rows="5" maxlength="4000" required></textarea></label>',
          'Send message') : '<p>There are no other active staff accounts to message.</p>') +
        '</section></div></div>';
      const mailbox = select('#staff-message-list');
      const mailboxSearch = createRecordSearch(mailbox,'Search loaded messages','Sender, recipient, subject or message');
      const composer = select('#staff-message');
      const recipientChoices = [...(composer?.querySelectorAll('[name="recipient"]') ?? [])];
      const selectedRecipients = composer?.querySelector('.staff-message-selected');
      const olderButton = panel.querySelector('[data-action="older"]');

      function renderMessages(batch, append = false) {
        const visible = batch.slice(0,pageSize);
        messages = append ? messages.concat(visible) : visible;
        for (const tab of ['inbox','sent']) {
          panel.querySelector('[data-action="' + tab + '"]')?.setAttribute('aria-pressed',String(sent === (tab === 'sent')));
        }
        olderButton.hidden = batch.length <= pageSize;
        filterMailbox(!append);
      }
      const updateMailbox = paginate(mailbox,'Messages',(visible) => {
        mailbox.innerHTML = visible.length ? visible.map((message) =>
          '<article class="staff-message-card"><div class="staff-message-meta"><span>' +
          (sent ? 'To ' + text(message.recipients.join(', ')) : 'From ' + text(message.sender_name)) +
          '</span><time datetime="' + text(message.sent_at) + '">' + moment.format(new Date(message.sent_at)) +
          '</time></div><h3>' + text(message.subject) + (message.unread ? ' <small>Unread</small>' : '') +
          '</h3><p class="staff-message-body">' + text(message.body) + '</p><div class="staff-message-actions">' +
          (message.unread ? action('read','Mark as read',record(message.id)) : '') +
          (!sent && peopleById.has(message.sender_id) ? action('reply','Reply to sender',record(message.id)) : '') +
          '</div></article>').join('') :
          '<p class="staff-message-empty">' + (mailboxSearch.field.value.trim() ? 'No loaded messages match your search.' : sent ? 'You haven’t sent any messages yet.' : 'Your inbox is empty.') + '</p>';
      });
      function filterMailbox(reset = true) {
        const matches = messages.filter(message => matchesSearch([message.sender_name,...(message.recipients || []),
          message.subject,message.body].filter(Boolean).join(' '),mailboxSearch.field.value));
        updateMailbox(matches,{reset});
        mailboxSearch.showCount(matches.length);
      }
      mailboxSearch.field.addEventListener('input',() => filterMailbox());

      async function loadMessages(nextSent, older = false) {
        if (loading) return;
        loading = true;
        mailbox.setAttribute('aria-busy','true');
        try {
          const batch = await rpc('list_staff_messages',{
            sent:nextSent, before_id:older ? messages.at(-1).id : null
          });
          if (request !== generation || !session) return;
          sent = nextSent;
          renderMessages(batch,older);
        } finally {
          loading = false;
          mailbox.removeAttribute('aria-busy');
        }
      }

      function filterRecipients() {
        const query = composer.elements.find_recipient.value;
        let matches = 0;
        const selected = [];
        for (const choice of recipientChoices) {
          const label = choice.closest('label');
          label.hidden = !matchesSearch(label.textContent,query);
          if (!label.hidden) matches++;
          if (choice.checked) selected.push(peopleById.get(choice.value));
        }
        select('#recipient-count').textContent = selected.length ?
          selected.length + (selected.length === 1 ? ' recipient selected' : ' recipients selected') : 'No recipients selected';
        selectedRecipients.hidden = !selected.length;
        selectedRecipients.innerHTML = selected.map(({ id,name }) => '<li><button type="button" data-remove-recipient="' +
          text(id) + '" aria-label="Remove ' + text(name) + '">' + text(name) + ' <span aria-hidden="true">×</span></button></li>').join('');
        select('#recipient-empty').hidden = matches > 0;
      }

      if (composer) {
        composer.elements.find_recipient.addEventListener('input',filterRecipients);
        composer.addEventListener('change',filterRecipients);
        selectedRecipients.addEventListener('click',(event) => {
          const button = event.target.closest('[data-remove-recipient]');
          if (!button) return;
          const choice = recipientChoices.find(({ value }) => value === button.dataset.removeRecipient);
          choice.checked = false;
          filterRecipients();
          composer.elements.find_recipient.focus();
        });
        submit(composer,status,async ({ subject,body }) => {
          const recipients = recipientChoices.filter((choice) => choice.checked).map((choice) => choice.value);
          if (!recipients.length) {
            composer.elements.find_recipient.focus();
            throw new Error('Select at least one recipient.');
          }
          if (!subject.trim() || !body.trim()) throw new Error('Enter a subject and a message.');
          await rpc('send_staff_message',{ recipient_ids:recipients, message_subject:subject.trim(), message_body:body.trim() });
          if (request !== generation || !session) return;
          composer.reset();
          filterRecipients();
          status.textContent = 'Message sent.';
          try { await navigate('Sent Messages'); status.textContent = 'Message sent.'; }
          catch { status.textContent = 'Message sent. Refresh the mailbox to see it in Sent.'; }
        });
      }
      renderMessages(inbox);
      onActions(async ({ action: command,id }) => {
        if (command === 'inbox' || command === 'sent') return navigate(command === 'sent' ? 'Sent Messages' : 'Messages');
        if (command === 'refresh') return loadMessages(sent);
        if (command === 'compose') return navigate('New Message');
        if (command === 'older') return loadMessages(sent,true);
        const message = messages.find((entry) => String(entry.id) === id);
        if (!message) return;
        if (command === 'read') {
          await rpc('mark_staff_message_read',{ target:message.id });
          if (request !== generation || !session) return;
          message.unread = false;
          const card = mailbox.querySelector('[data-action="read"][data-id="' + id + '"]')?.closest('article');
          card?.querySelector('h3 small')?.remove();
          card?.querySelector('[data-action="read"]')?.remove();
          status.textContent = 'Marked as read.';
        }
        if (command === 'reply') {
          await navigate('New Message');
          const reply = select('#staff-message');
          if (current !== 'New Message' || !reply) return;
          const choices = [...reply.querySelectorAll('[name="recipient"]')];
          for (const choice of choices) choice.checked = choice.value === message.sender_id;
          reply.elements.subject.value = (/^re:/i.test(message.subject) ? message.subject : 'Re: ' + message.subject).slice(0,120);
          reply.dispatchEvent(new Event('change',{bubbles:true}));
          reply.elements.body.focus();
          return;
        }

      });
    },
    'Add Menu Item': () => views['Menu Management'](),
    'Menu Categories': () => views['Menu Management'](),
    async 'Game House'() {
      const request = generation;
      const data = await rpc('game_desk',{});
      if (request !== generation || !session) return;
      const activeSessions = data.sessions.filter(entry => !entry.ended_at);
      const isCurrent = entry => !entry.ended_at && (!entry.ends_at || Date.parse(entry.ends_at) > Date.now());
      const stationSession = station => activeSessions.find(entry => entry.station_id === station.id && isCurrent(entry));
      const rateForms = admin() ? '<section class="game-house-section"><h3>Game prices</h3><div class="game-house-rates">' +
        data.prices.map(rate => '<article class="game-house-card"><h4>' + text(rate.name) + '</h4>' +
          form('game-rate-' + rate.kind,input('Price (₦)','price','type="number" min="0" step="0.01" required value="' + text(rate.price) + '"') +
            '<label class="check"><input name="enabled" type="checkbox"' + (rate.available ? ' checked' : '') + '> Publish and allow sales</label>','Save price') + '</article>').join('') + '</div>' +
        '<details><summary>Add another gaming station</summary>' + form('add-game-station',nameField() +
          dropdown('Game','kind',[option('snooker','Snooker'),option('ps5','PlayStation 5')]),'Add station') + '</details></section>' : '';
      panel.innerHTML = '<div class="table-orders-heading"><div><h2>Game House</h2><p>Use paid snooker coins and PS5 tickets to start or extend sessions.</p></div>' +
        action('refresh-game-house','Refresh') + '</div>' + workspaceLinks(['Sales','Game Sales','Work Log']) +
        '<section class="game-house-section"><h3>Gaming stations</h3><div class="game-house-rates">' + data.stations.filter(station => station.active).map(station => {
          const running = stationSession(station);
          return '<article class="game-house-card"><h4>' + text(station.name) + '</h4><span class="sales-state"' +
            (running?.ends_at ? ' data-game-end="' + text(running.ends_at) + '"' : '') + '>' + (running ? running.ends_at ? 'Playing' : 'In use' : 'Available') + '</span>' +
            (running ? action('finish-game-session','End session',record(running.id)) : '') + '</article>';
        }).join('') + '</div></section>' +
        '<section class="game-house-section"><h3>Paid tickets available</h3><div id="game-ticket-list">' +
        (data.tickets.length ? '<ul class="sales-list">' + data.tickets.map(ticket => {
          const kind = ticket.game_kind === 'snooker' ? 'snooker' : 'ps5';
          const availableStations = data.stations.filter(station => station.active && station.kind === kind && !stationSession(station));
          const options = availableStations.map(station => option('start:' + station.id,station.name + ' · Start'));
          if (kind === 'ps5') activeSessions.filter(entry => entry.kind === 'ps5' && isCurrent(entry)).forEach(entry =>
            options.push(option('extend:' + entry.id + ':' + entry.station_id,entry.station_name + ' · Extend')));
          const key = ticket.sale_id + '-' + ticket.menu_item_id;
          return '<li class="sales-record"><div class="sales-record-top"><strong>' + text(ticket.item_name) + '</strong><span class="sales-state">' + text(ticket.remaining) + ' unused</span></div><p>' +
            text(saleReference(ticket.sale_number) || ticket.sale_id) + ' · ' + text(moment.format(new Date(ticket.created_at))) + '</p>' +
            (options.length ? form('game-ticket-' + key,dropdown('Station / session','target',options,'game-target-' + key) + input('Units to use','units','type="number" min="1" max="' + text(ticket.remaining) + '" value="1" required'),'Use paid ticket') : '<p>No compatible station is free.</p>') + '</li>';
        }).join('') + '</ul>' : '<p>No unused paid game tickets. Record payment in Sales first.</p>') + '</div></section>' +
        '<section class="game-house-section"><h3>Session history</h3><div id="game-session-history">' +
        (data.sessions.length ? '<ul class="sales-list">' + data.sessions.map(entry => '<li class="sales-record"><div class="sales-record-top"><strong>' + text(entry.station_name) + '</strong><span class="sales-state"' +
          (!entry.ended_at && entry.ends_at ? ' data-game-end="' + text(entry.ends_at) + '"' : '') + '>' + (entry.ended_at ? 'Ended' : entry.ends_at ? 'Playing' : 'In use') + '</span></div><p>Started ' + text(moment.format(new Date(entry.starts_at))) +
          (entry.ends_at ? ' · Ends ' + text(moment.format(new Date(entry.ends_at))) : '') + '</p>' +
          (!entry.ended_at ? action('finish-game-session','End session',record(entry.id)) : '') + '</li>').join('') + '</ul>' : '<p>No sessions recorded yet.</p>') + '</div></section>' + rateForms;
      for (const id of ['game-ticket-list','game-session-history']) {
        const list = select('#' + id)?.querySelector('ul');
        if (list) addListSearch(list,list.children,id === 'game-ticket-list' ? 'Search paid tickets' : 'Search game sessions');
      }
      for (const ticket of data.tickets) {
        const id = 'game-ticket-' + ticket.sale_id + '-' + ticket.menu_item_id;
        if (!select('#' + id)) continue;
        const requestKey = crypto.randomUUID();
        register(id,({target,units}) => {
          const [operation,first,station] = target.split(':');
          return rpc('redeem_game_ticket',{request_key:requestKey,sale_key:ticket.sale_id,item_key:ticket.menu_item_id,
            station_key:operation === 'extend' ? station : first,units_to_use:Number(units),extend_session:operation === 'extend' ? first : null});
        },'Paid game ticket used.');
      }
      if (admin()) {
        for (const rate of data.prices) register('game-rate-' + rate.kind,({price,enabled}) => rpc('save_game_rate',{game_type:rate.kind,new_price:Number(price),enabled:enabled === 'on'}),'Game price updated.');
        register('add-game-station',({name,kind}) => rpc('add_game_station',{station_name:name,station_kind:kind}),'Gaming station added.');
      }
      onActions(async ({action:operation,id}) => {
        if (operation === 'refresh-game-house') return show('Game House');
        if (operation === 'finish-game-session') {
          if (!await confirmAction('End this session?','The station will become available.','End session')) return;
          await rpc('end_game_session',{session_key:id});
          if (request === generation && session) await show('Game House','Session ended.');
        }
      });
      const expired = new Set();
      let lastRefresh = Date.now();
      function tick() {
        if (request !== generation || !session) return;
        for (const badge of panel.querySelectorAll('[data-game-end]')) {
          const seconds = Math.max(0,Math.ceil((Date.parse(badge.dataset.gameEnd)-Date.now())/1000));
          badge.textContent = seconds ? Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0') + ' remaining' : 'Time expired';
          badge.classList.toggle('game-time-expired',seconds === 0);
          if (seconds === 0 && !expired.has(badge.dataset.gameEnd)) {
            expired.add(badge.dataset.gameEnd);
            status.textContent = 'PS5 playing time has expired. End the session or record another paid ticket to play again.';
          }
        }
        // Refresh only when the staff member is not editing a payment or rate form.
        if (Date.now()-lastRefresh>15000 && !panel.contains(document.activeElement) && !confirmation.open &&
          !Array.from(panel.querySelectorAll('input[type="search"]')).some(field => field.value.trim()) &&
          !panel.querySelector('[data-page-number][aria-current="page"]:not([data-page-number="1"])')) {
          lastRefresh = Date.now();
          void show('Game House');
          return;
        }
        orderQueueTimer = setTimeout(tick,1000);
      }
      tick();
    },
    'Combined Menu PDF': () => views['Drinks Price List'](),
    'Food Price List': () => views['Drinks Price List'](),
    'Shisha Price List': () => views['Drinks Price List'](),
    async 'Drinks Price List'() {
      if (!administrator()) throw new Error('Administrator access is required.');
      const request = generation;
      const priceLists = {
        'Food Price List': {group:'food',title:'Food Menu',file:'food',items:'food items'},
        'Drinks Price List': {group:'drinks',title:'Drinks Menu',file:'drinks',items:'drinks'},
        'Shisha Price List': {group:'shisha-vape-cigars',title:'Shisha & Tobacco Menu',file:'shisha',items:'shisha & tobacco items'},
        'Combined Menu PDF': {group:null,title:'Food, Drinks & Shisha',file:'combined',items:'menu items'}
      };
      const list = priceLists[current];
      panel.innerHTML = '<div class="staff-menu-heading"><div><h2>' + text(current) + '</h2>' +
        '<p>' + (list.group ? 'Download or print the current published menu with BiLORB branding.' : 'Download or print the food, drinks and shisha & tobacco menus together in one PDF.') + '</p></div></div>' +
        workspaceLinks(['Menu Management','Menu Categories',...Object.keys(priceLists)].filter(view => view !== current)) +
        '<div class="drinks-menu-controls">' + action('download-drinks-menu','Download PDF') +
        action('print-drinks-menu','Print menu') + action('refresh-drinks-menu','Refresh prices') + '</div>' +
        '<p class="drinks-menu-status" role="status"></p><div class="drinks-menu-preview" aria-label="' + text(list.title) + ' preview"></div>';
      const preview = panel.querySelector('.drinks-menu-preview');
      const info = panel.querySelector('.drinks-menu-status');
      const controls = panel.querySelectorAll('.drinks-menu-controls button');
      const {renderPriceList,priceListPdf} = await import('/drinks-price-list.js?v=combined-menu-a4');
      async function loadMenu() {
        const [categories,items] = await Promise.all([
          rows('menu_categories','select=id,name,menu_group,merged_into&order=name,id',{cache:'no-store'}),
          rows('menu_items','select=id,name,price,category_id,selling_unit&available=eq.true&game_kind=is.null&order=name,id',{cache:'no-store'})
        ]);
        if (request !== generation || !session || !administrator()) return [];
        const groupOrder = ['food','drinks','shisha-vape-cigars'];
        const groups = categories.filter(category => !category.merged_into && (list.group ?
          menuGroup(category) === list.group : groupOrder.includes(menuGroup(category))))
          .sort((a,b) => groupOrder.indexOf(menuGroup(a)) - groupOrder.indexOf(menuGroup(b)))
          .map(category => ({name:list.group ? category.name : menuGroups[menuGroup(category)] + ' · ' + category.name,
            items:items.filter(item => item.category_id === category.id).map(item => ({
            name:item.name + (item.selling_unit && item.selling_unit !== 'each' ? ' (per ' + item.selling_unit + ')' : ''),price:item.price
          }))})).filter(group => group.items.length);
        const count = groups.reduce((total,group) => total+group.items.length,0);
        if (!count) { preview.replaceChildren(); info.textContent = 'No published ' + list.items + ' are available.'; return []; }
        const pages = await renderPriceList(groups,list);
        if (request !== generation || !session || !administrator()) return [];
        preview.replaceChildren(...pages.map((page,index) => {
          const image = document.createElement('img');
          image.src = page.toDataURL('image/png');
          image.alt = 'BiLORB ' + list.title + ', page ' + (index+1) + ' of ' + pages.length;
          return image;
        }));
        info.textContent = count + ' ' + list.items + ' · ' + groups.length + ' categories · ' + pages.length + ' A4 page' + (pages.length === 1 ? '' : 's');
        return pages;
      }
      async function perform(operation) {
        controls.forEach(control => { control.disabled = true; });
        info.textContent = 'Refreshing current menu prices…';
        try {
          const pages = await loadMenu();
          if (!pages.length || request !== generation || !session || !administrator()) return;
          if (operation === 'download-drinks-menu') {
            const url = URL.createObjectURL(priceListPdf(pages));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'BiLORB-' + list.file + '-menu-' + localDay() + '.pdf';
            document.body.append(link);link.click();link.remove();
            setTimeout(() => URL.revokeObjectURL(url),60000);
          } else if (operation === 'print-drinks-menu') {
            document.querySelector('.print-drinks-menu')?.remove();
            const print = document.createElement('div');
            print.className = 'print-drinks-menu';
            const images = Array.from(preview.querySelectorAll('img'),image => image.cloneNode());
            print.append(...images);document.body.append(print);
            try { await Promise.all(images.map(image => image.decode())); }
            catch { print.remove(); throw new Error('Unable to prepare the printed menu. Try again.'); }
            if (request !== generation || !session || !administrator()) { print.remove();return; }
            window.addEventListener('afterprint',() => print.remove(),{once:true});
            window.print();
          }
        } finally { controls.forEach(control => { control.disabled = false; }); }
      }
      onActions(({action:operation}) => perform(operation));
      await perform('refresh-drinks-menu');
    },
    async 'Menu Management'() {
      const request = generation;
      const menuPage = current;
      const canEditStockCost = managerCan('inventory_purchases');
      const [categories, items, orderingStates, stockOptions] = await Promise.all([
        rows('menu_categories','order=id'),rows('menu_items','game_kind=is.null&order=name'),
        rpc('menu_order_states',{}).catch(() => []),rpc('menu_stock_options',{})
      ]);
      if (request !== generation || !session) return;
      const soldOut = new Set(orderingStates.filter(item => item.sold_out).map(item => String(item.id)));
      const categoryNames = new Map(categories.map(({ id, name }) => [id, name]));
      const categoryOptions = Object.entries(menuGroups).map(([group,label]) => {
        const entries = categories.filter(category => !category.merged_into && menuGroup(category) === group && group !== 'games');
        return entries.length ? '<optgroup label="' + text(label) + '">' +
          entries.map(({ id,name }) => option(id,name)).join('') + '</optgroup>' : '';
      });
      panel.innerHTML = '<div class="staff-menu-heading"><div><h2>' + text(menuPage) + '</h2>' +
        '<p>' + text(menuPage === 'Menu Categories' ? 'Create and review menu subcategories.' :
          menuPage === 'Add Menu Item' ? 'Enter item details, prices and stock links.' :
          'Review prices and guest menu availability.') + '</p></div><div class="staff-menu-links">' +
        '<a class="button" href="/menu/" target="_blank" rel="noopener">View guest menu <span aria-hidden="true">↗</span></a>' +
        '<a class="button" href="/menu-qr.svg" download="bilorb-menu-qr.svg">Download menu QR</a></div></div>' +
        workspaceLinks(['Menu Management','Add Menu Item','Menu Categories','Food Price List','Drinks Price List','Shisha Price List','Combined Menu PDF'].filter(view => view !== menuPage)) +
        '<details class="staff-menu-section staff-menu-category"' + (menuPage === 'Menu Categories' ? ' open' : ' hidden') + '><summary>Add a subcategory</summary>' +
        form('category','<div class="staff-menu-fields">' +
          dropdown('Menu group','menu_group',Object.entries(menuGroups).filter(([group]) => group !== 'games').map(([group,label]) => option(group,label))) +
          input('Subcategory name','name','maxlength="100" required') + '</div>','Add subcategory') +
        '<h3>Current subcategories</h3>' + table(['Menu group','Subcategory'],categories.filter(category => !category.merged_into)
          .map(category => [text(menuGroups[menuGroup(category)]),text(category.name)])) + '</details>' +
        '<section class="staff-menu-section" aria-labelledby="menu-heading"' + (menuPage === 'Add Menu Item' ? '' : ' hidden') + '><h3 id="menu-heading">Add a menu item</h3>' + form('item',
          '<fieldset class="staff-menu-form-group"><legend>Item details</legend><div class="staff-menu-fields">' +
          nameField() + dropdown('Subcategory','category_id',categoryOptions) +
          dropdown('Selling unit','selling_unit',['each','plate','bottle','can','serving','platter'].map(unit =>
            option(unit,unit[0].toUpperCase() + unit.slice(1)))) +
          '<p>Give each serving size or extra its own name, price and recipe, such as Jollof rice – large plate or Extra chicken.</p>' +
          '<label class="check"><input type="checkbox" name="is_extra"> Offer as an extra or side in table orders</label>' +
          input('Selling price (₦)','price','type="number" inputmode="decimal" min="0" max="9999999999.99" step="0.01" required') + '</div>' +
          '<label>Description (optional)<textarea name="description" maxlength="500" rows="3"></textarea></label>' +
          input('Item photo (optional)','photo','type="file" accept="image/jpeg,image/png,image/webp" aria-describedby="menu-photo-formats"') +
          '<small id="menu-photo-formats">JPEG, PNG or WebP, up to 20 MB. Photos are resized for the menu.</small>' +
          '<p id="menu-photo-note" hidden></p><label id="menu-photo-remove" class="check" hidden><input name="remove_photo" type="checkbox"> Remove current photo</label></fieldset>' +
          '<fieldset class="staff-menu-form-group"><legend>Stock &amp; ordering</legend>' +
          dropdown('Link existing stock','stock_id',[option('auto','Use automatic linking'),
            ...stockOptions.filter(item => !item.archived).map(item => option(item.id,item.name + ' (' + item.unit + ')'))]) +
          '<fieldset id="menu-linked-deduction" hidden disabled>' +
          input('Stock used per serving','deduction','type="number" min="0.001" max="999999999.999" step="0.001" value="1" required') +
          '</fieldset><p id="menu-stock-choice"></p>' +
          '<div id="menu-recipe-preview" aria-live="polite"></div>' +
          (managerCan('stock') ? '<label class="check"><input type="checkbox" name="apply_threshold"> Set low-stock bell threshold</label>' +
            input('Alert at or below (blank for zero)','threshold','type="number" min="0.001" max="999999999.999" step="0.001"') : '') +
          '<fieldset id="menu-opening-stock" class="staff-menu-fields" aria-label="Opening stock">' +
          dropdown('Stock unit','stock_unit',['Units','Bottles','Cans','Packs','Pieces','Portions','Plates','Crates','Cartons','Cases'].map((unit) => option(unit,unit))) +
          input('Quantity on hand','opening_quantity','type="number" inputmode="decimal" min="0" max="999999999.999" step="0.001" value="0" required') +
          (canEditStockCost ? stockCostField() : '') +
          '<p>Each sale deducts one stock unit. If matching stock already exists, enter zero to keep its current balance and unit.' +
          (canEditStockCost ? ' The cost price is saved to that stock item for future sales.' : '') + '</p></fieldset>' +
          '<label class="check"><input name="ordering_paused" type="checkbox"> Pause table ordering for this item</label></fieldset>' +
          '<fieldset class="staff-menu-form-group"><legend>Guest menu</legend><div class="staff-menu-fields">' +
          '<label>Spice level<select name="spice_level">' + option('','Unspecified') +
          ['Mild','Medium','Hot','Extra hot'].map((level) => option(level,level)).join('') + '</select></label>' +
          input('Verified allergen information (optional)','allergen_notes','maxlength="240"') + '</div>' +
          '<label class="check"><input name="available" type="checkbox" checked> Show on guest menu</label></fieldset>', 'Save menu item') +
        action('cancel','Cancel edit','id="menu-cancel" hidden') + '</section>' +
        '<section class="staff-menu-section" aria-labelledby="staff-menu-library-title"' + (menuPage === 'Menu Management' ? '' : ' hidden') + '><h3 id="staff-menu-library-title">Menu items</h3>' +
        (items.length ? '<ul class="menu-management-list staff-menu-items">' + items.map((item) => {
          const category = categoryNames.get(item.category_id) || '';
          const photo = publishedImage('menu-media',item.photo_path) || menuArtwork(category);
          const state = !item.available ? 'Hidden' : item.ordering_paused ? 'Ordering paused' :
            soldOut.has(String(item.id)) ? 'Sold out' : 'Visible';
          return '<li data-search-text="' + text([item.name,category,item.description,money.format(item.price),state].join(' ')) +
          '"><div class="staff-menu-item"><div class="staff-menu-item-info">' +
          '<img src="' + text(photo) + '" width="56" height="56" alt="" loading="lazy" decoding="async">' +
          '<div><strong>' + text(item.name) + '</strong><p>' + text(category) + '</p></div></div>' +
          '<strong class="staff-menu-price">' + text(money.format(item.price)) + '</strong>' +
          '<span class="menu-item-visibility' + (item.available ? ' is-visible' : '') + '">' +
          state + '</span></div><div class="menu-item-actions">' + (admin() ?
          action('edit','Edit',record(item.id)) +
          action('visibility',item.available ? 'Hide' : 'Show',record(item.id)) +
          action('delete','Delete',record(item.id)) : '') +
          action('menu-ordering',item.ordering_paused ? 'Resume ordering' : 'Pause ordering',record(item.id)) + '</div></li>';
        }).join('') + '</ul>' : '<p>No menu items yet.</p>') + '</section>';
      const categoryTable = panel.querySelector('.staff-menu-category > .table-wrap');
      if (categoryTable) addTableSearch(categoryTable,'Search menu subcategories');
      register('category',({ name,menu_group }) => insert('menu_categories',{ name:name.trim(),menu_group }),'Subcategory added.');
      let selected;
      let upload;
      const editor = select('#item');
      const linkedPicker = editor.elements.stock_id;
      linkedPicker.options[0].remove();
      editor.elements.selling_unit.options[0].remove();
      const stockFields = select('#menu-opening-stock');
      const deductionFields = select('#menu-linked-deduction');
      const quantity = new Intl.NumberFormat('en-NG',{ maximumFractionDigits:3 });
      addPickerSearch(linkedPicker,'Search existing stock');
      function previewMenuStock() {
        const selectedCategory = categories.find(category => String(category.id) === editor.elements.category_id.value);
        const preparedFood = selectedCategory && menuGroup(selectedCategory) === 'food';
        const linked = stockOptions.find(item => String(item.id) === linkedPicker.value);
        stockFields.hidden = stockFields.disabled = Boolean(preparedFood || selected || linked);
        if (editor.elements.apply_threshold) {
          editor.elements.apply_threshold.disabled = Boolean(preparedFood && !linked);
          if (editor.elements.apply_threshold.disabled) editor.elements.apply_threshold.checked = false;
          editor.elements.threshold.disabled = editor.elements.apply_threshold.disabled;
        }
        deductionFields.hidden = deductionFields.disabled = !linked;
        select('#menu-stock-choice').textContent = linked ? quantity.format(linked.quantity) + ' ' + linked.unit + ' on hand' +
          (canEditStockCost ? ' · ' + (linked.unit_cost == null ? 'Cost missing' : money.format(linked.unit_cost) + ' per stock unit') : '') : '';
        const recipe = stockOptions.flatMap(item => {
          const units = item === linked ? editor.elements.deduction.valueAsNumber : selected ? item.recipes[String(selected.id)] : null;
          return units ? [{ item,units:Number(units) }] : [];
        });
        if (!preparedFood && !selected && !linked) {
          const unit = editor.elements.stock_unit.value;
          const itemName = editor.elements.name.value.trim();
          const matching = stockOptions.filter(item => !item.archived && matchesSearch(item.name,itemName) &&
            item.name.localeCompare(itemName,'en',{sensitivity:'accent'}) === 0);
          if (unit && matching.length === 0) recipe.push({item:{name:itemName || 'Opening stock',unit,
            unit_cost:editor.elements.cost_price?.valueAsNumber},units:1});
          if (matching.length === 1) recipe.push({item:matching[0],units:1});
        }
        let preview = recipe.length ? '<h4>' + (preparedFood ? 'Optional batch ingredients per ' : 'Stock deducted per ') + text(editor.elements.selling_unit.value || 'sale') + '</h4><ul>' +
          recipe.map(({item,units}) => '<li>' + text(quantity.format(units) + ' ' + item.unit + ' · ' + item.name +
            (item.archived ? ' (archived)' : '')) + '</li>').join('') + '</ul>' : '';
        if (preparedFood) preview = '<p>Prepared food is unlimited. Stock quantities and recipes are optional for kitchen batches; sales do not deduct ingredients automatically.</p>' + preview;
        if (!preparedFood && canEditStockCost && recipe.length) {
          const price = editor.elements.price.valueAsNumber;
          const complete = recipe.every(({item}) => item.unit_cost != null && Number.isFinite(Number(item.unit_cost)));
          if (!complete) preview += '<p>Gross profit unavailable. Add the missing stock costs.</p>';
          else if (Number.isFinite(price)) {
            const cost = recipe.reduce((total,{item,units}) => total + Number(item.unit_cost) * units,0);
            const profit = price - cost;
            preview += '<p>Selling price ' + text(money.format(price)) + ' · Cost ' + text(money.format(cost)) +
              ' · Gross profit ' + text(money.format(profit)) +
              (price > 0 ? ' · Margin ' + text(quantity.format(100 * profit / price)) + '%' : '') + '</p>';
          }
        }
        select('#menu-recipe-preview').innerHTML = preview;
      }
      linkedPicker.addEventListener('change',() => {
        const stock = stockOptions.find(item => String(item.id) === linkedPicker.value);
        editor.elements.deduction.value = stock?.recipes[String(selected?.id)] ?? 1;
        if (editor.elements.threshold) editor.elements.threshold.value = stock?.reorder_level ?? '';
        previewMenuStock();
      });
      editor.addEventListener('input',previewMenuStock);
      editor.elements.category_id.addEventListener('change',previewMenuStock);
      previewMenuStock();
      register('item',async ({ photo,remove_photo,stock_unit,opening_quantity,cost_price,
        stock_id,deduction,apply_threshold,threshold,...data }) => {
        const item = { ...data, name:data.name.trim(), available:data.available === 'on',
          ordering_paused:data.ordering_paused === 'on', is_extra:data.is_extra === 'on', allergen_notes:data.allergen_notes.trim() };
        if (photo?.size) {
          if (!upload || photo.name !== upload.file.name || photo.size !== upload.file.size ||
              photo.lastModified !== upload.file.lastModified) {
            upload = { file:photo, name:await uploadDisplayImage('menu-media',await compressUploadPhoto(photo,true)) };
          }
          item.photo_path = upload.name;
        } else if (remove_photo === 'on' && selected?.photo_path) {
          item.photo_path = null;
        }
        await rpc('save_menu_serving',{
          menu_id:selected?.id ?? null,details:item,stock_id:stock_id === 'auto' ? null : stock_id,deduction:deduction || null,
          stock_unit:stock_unit || null,opening_quantity:opening_quantity || null,
          cost_price:canEditStockCost && cost_price ? cost_price : null,
          apply_threshold:apply_threshold === 'on',threshold:threshold || null
        });
      },'Menu item saved.');
      onActions(async ({ action: change, id }) => {
        if (change === 'menu-ordering') {
          const item = items.find((row) => String(row.id) === id);
          if (!item) return;
          await rpc('set_menu_ordering_pause',{ menu_id:Number(id),paused:!item.ordering_paused });
          if (request === generation && session) await show('Menu Management',item.ordering_paused ? 'Ordering resumed.' : 'Ordering paused.');
          return;
        }
        if (!admin()) return;
        if (change === 'cancel') {
          selected = upload = undefined;
          editor.reset();
          previewMenuStock();
          select('#menu-photo-note').hidden = true;
          select('#menu-photo-remove').hidden = true;
          select('#menu-cancel').hidden = true;
          select('#menu-heading').textContent = 'Add a menu item';
          editor.elements.name.focus();
          return;
        }
        const item = items.find((row) => String(row.id) === id);
        if (!item) return;
        if (change === 'delete') {
          if (!await confirmAction('Delete “' + item.name + '”?',
            'This permanently removes the item from the menu.','Delete menu item')) return;
          await api('/rest/v1/menu_items?id=eq.' + encodeURIComponent(id), { method:'DELETE' });
          if (request === generation && session) await show('Menu Management','Menu item deleted.');
          return;
        }
        if (change === 'visibility') {
          await update('menu_items',id,{ available:!item.available });
          if (request === generation && session) await show('Menu Management',item.available ? 'Item hidden from the guest menu.' : 'Item shown on the guest menu.');
          return;
        }
        if (menuPage !== 'Add Menu Item') {
          editingMenuItemId = item.id;
          try { await navigate('Add Menu Item'); }
          finally { editingMenuItemId = undefined; }
          return;
        }
        openMenuEditor(item);
      });
      function openMenuEditor(item) {
        selected = item;
        linkedPicker.value = 'auto';
        if (editor.elements.apply_threshold) editor.elements.apply_threshold.checked = false;
        upload = undefined;
        for (const key of ['category_id','name','description','price','spice_level','allergen_notes','selling_unit']) {
          editor.elements[key].value = item[key] ?? '';
        }
        editor.elements.available.checked = item.available;
        editor.elements.ordering_paused.checked = item.ordering_paused;
        editor.elements.is_extra.checked = item.is_extra;
        editor.elements.photo.value = '';
        editor.elements.remove_photo.checked = false;
        select('#menu-photo-note').textContent = item.photo_path ? 'A photo is attached. Choose a new file to replace it.' : '';
        select('#menu-photo-note').hidden = !item.photo_path;
        select('#menu-photo-remove').hidden = !item.photo_path;
        select('#menu-cancel').hidden = false;
        select('#menu-heading').textContent = 'Edit ' + item.name;
        previewMenuStock();
        editor.elements.name.focus();
      }
      if (menuPage === 'Add Menu Item' && editingMenuItemId) {
        const item = items.find(row => String(row.id) === String(editingMenuItemId));
        editingMenuItemId = undefined;
        if (item && admin()) openMenuEditor(item);
      }
    },
    'Add Gallery Photo': () => views.Gallery(),
    async Gallery() {
      const galleryPage = current;
      const request = generation;
      const photos = await rows('gallery_photos',galleryQuery);
      if (request !== generation || !session) return;
      panel.innerHTML = '<div class="staff-gallery-heading"><div><h2>' + text(galleryPage) + '</h2>' +
        '<p>Manage the photos guests see on the public gallery.</p></div><div class="staff-gallery-actions">' +
        '<a class="button" href="/gallery/" target="_blank" rel="noopener">View public gallery <span aria-hidden="true">↗</span></a></div></div>' +
        workspaceLinks(['Gallery','Add Gallery Photo'].filter(view => view !== galleryPage)) +
        '<section class="staff-gallery-upload" aria-labelledby="staff-gallery-upload-title"' + (galleryPage === 'Add Gallery Photo' ? '' : ' hidden') + '>' +
        '<div class="staff-gallery-capacity"><div><h3 id="staff-gallery-upload-title">Add a photo</h3>' +
        '<p>' + photos.length + ' of ' + galleryLimit + ' photo spaces used</p></div><meter min="0" max="' + galleryLimit +
        '" value="' + photos.length + '" aria-label="Gallery spaces used"></meter></div>' +
        (photos.length < galleryLimit ? '<p>JPEG, PNG and WebP photos are resized and compressed before upload.</p>' +
          form('gallery-upload',input('Photo','photo','type="file" accept="image/jpeg,image/png,image/webp" required') +
            input('Photo caption','description','maxlength="160" required'),'Upload photo') :
          '<p>Remove a photo to free space for a new one.</p>') + '</section>' +
        '<section class="staff-gallery-library" aria-labelledby="staff-gallery-library-title"' + (galleryPage === 'Gallery' ? '' : ' hidden') + '><h3 id="staff-gallery-library-title">Published photos</h3>' +
        (photos.length ? '<ul class="gallery-admin-grid">' + photos.map((photo) =>
          '<li data-search-text="' + text(photo.description) + '"><img src="' +
          text(publishedImage(galleryBucket,photo.image_path)) + '" alt="" loading="lazy" decoding="async">' +
          '<div class="staff-gallery-card-body"><p>' + text(photo.description) + '</p>' +
          action('remove-gallery-photo','Remove photo',record(photo.slot) + ' aria-label="Remove photo: ' + text(photo.description) + '"') +
          '</div></li>').join('') + '</ul>' : '<p>No photos have been published yet.</p>') + '</section>';
      const editor = select('#gallery-upload');
      if (editor) {
        let uploaded;
        register(editor.id,async ({ description }) => {
          description = description.trim();
          if (!description) throw new Error('Add a caption before uploading.');
          const file = editor.elements.photo.files[0];
          if (!uploaded || uploaded.file !== file) {
            const compressed = await compressUploadPhoto(file);
            uploaded = { file, path:await uploadDisplayImage(galleryBucket,compressed) };
          }
          await rpc('add_gallery_photo',{ photo_path:uploaded.path, photo_description:description });
        },'Photo added to the public gallery.');
      }
      onActions(async ({ action:operation,id }) => {
        if (operation !== 'remove-gallery-photo') return;
        const photo = photos.find(({ slot }) => String(slot) === id);
        if (!photo || !await confirmAction('Remove this gallery photo?',
          'Visitors will no longer see this photo in the public gallery.','Remove photo')) return;
        await api('/rest/v1/gallery_photos?slot=eq.' + encodeURIComponent(id) +
          '&image_path=eq.' + encodeURIComponent(photo.image_path),{ method:'DELETE' });
        let message = 'Photo removed from the public gallery.';
        try {
          await api(featureMedia + '/' + galleryBucket,{ method:'DELETE',body:{ prefixes:[photo.image_path] } });
        } catch {
          message += ' The stored file could not be cleaned up.';
        }
        if (session && current === 'Gallery') await show('Gallery',message);
      });
    },
    async 'Homepage Slideshow'() {
      const request = generation;
      const slides = await rows('homepage_hero_slides','order=sort_order,id');
      if (request !== generation || !session) return;
      const photoField = (label, required = '') => input(label,'picture',
        'type="file" accept="image/jpeg,image/png,image/webp" ' + required);
      const orderField = (value) => input('Display order','sort_order',
        'type="number" inputmode="numeric" min="1" max="9999" step="1" required value="' + text(value) + '"');
      const visibility = (published) => '<label class="check"><input name="published" type="checkbox"' +
        (published ? ' checked' : '') + '> Show on homepage</label>';
      const nextOrder = Math.min(9999, (slides.at(-1)?.sort_order ?? 0) + 10);
      const visibleCount = slides.filter((slide) => slide.published).length;
      panel.innerHTML = '<div class="homepage-editor-heading"><div><h2>Homepage slideshow</h2>' +
        '<p>Manage the rotating photos at the top of the public homepage.</p></div>' +
        '<a class="button" href="/" target="_blank" rel="noopener">View public homepage <span aria-hidden="true">↗</span></a></div>' +
        '<section class="display-editor slideshow-upload" aria-labelledby="slideshow-upload-title"><h3 id="slideshow-upload-title">Add a photo</h3>' +
        '<p>Upload a JPEG, PNG or WebP up to 3 MB. Photos with lower display numbers appear first.</p>' +
        form('hero-add', photoField('New photo','required') + orderField(nextOrder) + visibility(true), 'Add photo') +
        '</section><section aria-labelledby="slideshow-photos-title"><div class="slideshow-library-heading"><h3 id="slideshow-photos-title">Slideshow photos</h3>' +
        '<p>' + visibleCount + ' visible · ' + (slides.length - visibleCount) + ' hidden</p></div>' +
        (slides.length ? '<ul id="hero-slide-list" class="slideshow-library">' + slides.map((slide,index) =>
          '<li class="slideshow-card"><img src="' + text(heroPhotoUrl(slide.image_path)) +
          '" alt="Slideshow photo ' + (index + 1) + '" loading="lazy" decoding="async">' +
          '<div class="slideshow-card-body"><div class="slideshow-card-heading"><strong>Display order ' + text(slide.sort_order) +
          '</strong><span data-visible="' + Boolean(slide.published) + '">' + (slide.published ? 'Visible' : 'Hidden') +
          '</span></div><details><summary>Edit photo</summary>' +
          form('hero-slide-' + slide.id, photoField('Replace photo (optional)') + orderField(slide.sort_order) +
            visibility(slide.published), 'Save photo') + '</details></div></li>').join('') + '</ul>' :
          '<p>No slideshow photos have been added yet.</p>') + '</section>';
      const slideList = select('#hero-slide-list');
      if (slides.length) addListSearch(slideList,slideList.children,'Search slideshow photos');
      const saveSlide = (id) => {
        let upload;
        return async ({ picture,sort_order,published }) => {
          const slide = { sort_order:Number(sort_order), published:published === 'on' };
          if (picture?.size) {
            if (!upload || picture.name !== upload.file.name || picture.size !== upload.file.size ||
                picture.lastModified !== upload.file.lastModified) {
              upload = { file:picture, name:await uploadDisplayImage('homepage-media',picture) };
            }
            slide.image_path = upload.name;
          }
          if (id) await update('homepage_hero_slides',id,slide);
          else {
            if (!slide.image_path) throw new Error('Choose a photo to upload.');
            await insert('homepage_hero_slides',slide);
          }
        };
      };
      register('hero-add',saveSlide(),'Hero photo added.');
      slides.forEach(({ id }) => register('hero-slide-' + id,saveSlide(id),'Hero photo saved.'));
    },
    async 'Menu Welcome'() {
      const request = generation;
      const [settings] = await rows('menu_welcome','id=eq.1');
      if (request !== generation || !session) return;
      if (!settings) throw new Error('Menu welcome settings are unavailable.');
      const toggle = (name,label) => '<label class="check"><input type="checkbox" name="' + name + '"' +
        (settings[name] ? ' checked' : '') + '> ' + label + '</label>';
      panel.innerHTML = '<div class="homepage-editor-heading"><div><h2>Menu welcome</h2>' +
        '<p>Set the greeting guests can hear when they open the menu.</p></div></div>' +
        '<section class="display-editor staff-welcome-editor" aria-label="Greeting settings">' +
        form('menu-welcome-editor',toggle('enabled','Show the welcome on the menu') +
          toggle('autoplay','Play the greeting on the guest’s first tap') +
          '<label>Greeting text<textarea name="message" maxlength="350" rows="4" required>' + text(settings.message) +
          '</textarea></label><label>Voice language<select name="language">' +
          Object.entries(welcomeLanguages).map(([value,label]) => '<option value="' + value + '"' +
            (value === settings.language ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>' +
          '<div class="display-choices">' + input('Speaking speed','rate','type="number" min="0.7" max="1.3" step="0.01" required value="' + text(settings.rate) + '"') +
          input('Volume','volume','type="number" min="0.1" max="1" step="0.01" required value="' + text(settings.volume) + '"') +
          '</div><div><button type="button" class="button" id="menu-welcome-preview">Preview greeting</button>' +
          '<p id="welcome-preview-status" role="status"></p></div>', 'Save greeting') + '</section>';
      const editor = select('#menu-welcome-editor');
      welcomePreview = setupWelcomeSpeech(select('#menu-welcome-preview'),select('#welcome-preview-status'),
        () => editor.reportValidity() ? Object.fromEntries(new FormData(editor)) : null,'Preview greeting');
      register(editor.id,({ message,language,rate,volume,enabled,autoplay }) => {
        welcomePreview?.stop();
        return update('menu_welcome',1,{ message:message.trim(),language,rate:Number(rate),volume:Number(volume),
          enabled:enabled === 'on',autoplay:autoplay === 'on' });
      },'Menu greeting saved.');
    },
    async 'Homepage Editor'() {
      const request = generation;
      const [display] = await rows('homepage_display', 'id=eq.1');
      if (request !== generation || !session) return;
      if (!display) throw new Error('Homepage display setup is missing.');
      const choices = (values, current) => Object.entries(values).map(([value,label]) =>
        '<option value="' + text(value) + '"' + (value === current ? ' selected' : '') + '>' + text(label) + '</option>').join('');
      const toggle = (name, label, enabled) => '<label class="check"><input type="checkbox" name="' + name +
        '"' + (enabled ? ' checked' : '') + '> ' + label + '</label>';
      const field = (name, label, values) => '<label>' + label + '<select name="' + name + '">' +
        choices(values, display[name]) + '</select></label>';
      const image = publishedImage('homepage-media',display.feature_image);
      panel.innerHTML = '<div class="homepage-editor-heading"><div><h2>Homepage editor</h2>' +
        '<p>Update the announcements and featured content guests see on the homepage.</p></div>' +
        '<a class="button" href="/" target="_blank" rel="noopener">View public homepage <span aria-hidden="true">↗</span></a></div>' +
        form('home-display',
        '<div class="homepage-editor-grid"><section class="display-editor" aria-labelledby="homepage-announcements-title">' +
        '<div class="homepage-editor-section-heading"><h3 id="homepage-announcements-title">Announcements</h3><span id="ticker-state"></span></div>' +
        toggle('ticker_enabled','Show announcements on the homepage',display.ticker_enabled) +
        '<label>Messages <span>One sentence per line, up to 10. Maximum 140 characters per line.</span>' +
        '<textarea name="announcements" rows="5" maxlength="1410">' + text(display.announcements.join('\n')) + '</textarea></label>' +
        '<p id="homepage-message-count"></p>' +
        field('ticker_direction','Direction',{left:'Right to left',right:'Left to right'}) +
        '</section><section class="display-editor" aria-labelledby="homepage-feature-title">' +
        '<div class="homepage-editor-section-heading"><h3 id="homepage-feature-title">Featured content</h3><span id="feature-state"></span></div>' +
        toggle('feature_enabled','Show featured display',display.feature_enabled) +
        input('Heading','feature_title','maxlength="90" value="' + text(display.feature_title) + '"') +
        '<label>Display text<textarea name="feature_text" rows="4" maxlength="500">' + text(display.feature_text) + '</textarea></label>' +
        '<div class="display-choices">' + field('feature_theme','Color',featureThemes) +
        field('feature_layout','Picture placement',featureLayouts) + '</div>' +
        field('feature_link','Button link',featureLinks) +
        (image ? '<figure class="homepage-editor-photo"><img src="' + text(image) + '" alt="' +
          text(display.feature_alt) + '" loading="lazy"><figcaption>Current picture</figcaption></figure>' : '') +
        input('Picture (JPEG, PNG or WebP, up to 3 MB)','picture','type="file" accept="image/jpeg,image/png,image/webp"') +
        (display.feature_image ? toggle('remove_picture','Remove current picture',false) : '') +
        input('Picture description','feature_alt','maxlength="160" value="' + text(display.feature_alt) + '"') +
        '</section></div>','Save homepage changes');

      const editor = select('#home-display');
      function updateEditorStatus() {
        for (const name of ['ticker','feature']) {
          const enabled = editor.elements[name + '_enabled'].checked;
          const indicator = editor.querySelector('#' + name + '-state');
          indicator.textContent = enabled ? 'Enabled' : 'Hidden';
          indicator.dataset.enabled = String(enabled);
        }
        const count = editor.elements.announcements.value.split(/\r?\n/).filter((line) => line.trim()).length;
        editor.querySelector('#homepage-message-count').textContent = count + ' of 10 messages';
      }
      editor.addEventListener('input',updateEditorStatus);
      updateEditorStatus();
      let uploadedFile, uploadedName;
      submit(editor, status, async (data) => {
        const { picture, remove_picture, announcements, ...settings } = data;
        const messages = announcements.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        if (messages.length > 10 || messages.some((line) => line.length > 140)) {
          throw new Error('Use up to 10 messages, with no more than 140 characters on each line.');
        }
        const edited = {
          ...settings,
          ticker_enabled: settings.ticker_enabled === 'on',
          feature_enabled: settings.feature_enabled === 'on',
          announcements: messages,
          feature_title: settings.feature_title.trim(),
          feature_image: remove_picture ? null : display.feature_image
        };
        if (edited.ticker_enabled && !messages.length) throw new Error('Enter an announcement or turn off the announcement strip.');
        if (edited.feature_enabled && !edited.feature_title) throw new Error('Add a heading for the featured display.');
        if (picture?.size) {
          if (picture.name !== uploadedFile?.name || picture.size !== uploadedFile?.size ||
              picture.lastModified !== uploadedFile?.lastModified) {
            uploadedName = await uploadDisplayImage('homepage-media',picture);
            uploadedFile = picture;
          }
          edited.feature_image = uploadedName;
        }
        await update('homepage_display', 1, edited);
        if (request === generation && session) await show('Homepage Editor','Homepage changes saved.');
      });
    },
    'Archived Staff': () => views['Staff Accounts'](),
    'Create Staff Account': () => views['Staff Accounts'](),
    'Staff Roles': () => views['Staff Accounts'](),
    'Manager Permissions': () => views['Staff Accounts'](),
    'Deputy Access': () => views['Staff Accounts'](),
    async 'Staff Accounts'() {
      const request = generation;
      const accountPage = current;
      const rosterPage = accountPage === 'Staff Accounts';
      const archivePage = accountPage === 'Archived Staff';
      const rolesPage = accountPage === 'Staff Roles';
      const managerPage = accountPage === 'Manager Permissions';
      const [profiles,emailDirectory] = await Promise.all([
        rows('staff_profiles','order=name'),rpc('staff_account_email_directory',{}).catch(() => null)
      ]);
      if (request !== generation || !session) return;
      const emailsById = new Map((emailDirectory || []).map(entry => [entry.id,entry.email]));
      const people = profiles.filter(person => !person.permanently_deleted_at).map(person =>
        ({ ...person,email:emailsById.get(person.id) || '' }));
      const deputy = people.find(person => person.deputy_administrator);
      const hasManagerRole = person => [person.role,person.secondary_role,person.deputy_workspace_role].includes('manager');
      const canManage = (person) => person.id !== profile.id && !person.deputy_administrator &&
        (administrator() || (person.role !== 'admin' && (admin() || !hasManagerRole(person))));
      const canResetPassword = person => admin() && person.id !== profile.id && person.status === 'active' &&
        Boolean(person.email) && !person.permanent_removal &&
        (administrator() || (person.role !== 'admin' && !person.deputy_administrator));
      const canAssignExtra = person => person.status !== 'archived' &&
        (administrator() ? person.id !== profile.id : admin() && person.role !== 'admin');
      const canManageManager = person => admin() && hasManagerRole(person) && person.status !== 'archived' &&
        (administrator() || canManage(person));
      const others = people.filter((person) => canManage(person) && person.status !== 'archived');
      const visiblePeople = rosterPage ? people.filter(person => person.status !== 'archived') :
        archivePage ? people.filter(person => person.status === 'archived') : rolesPage ? people.filter(canAssignExtra) :
        managerPage ? people.filter(canManageManager) : [];
      const roleOptions = Object.entries(jobWorkspaces).filter(([key]) =>
        administrator() || (key !== 'admin' && (admin() || key !== 'manager')))
        .map(([key,work]) => option(key,work.label));
      const deputyCandidates = people.filter(person => person.role !== 'admin' && person.status === 'active' &&
        person.id !== deputy?.id);
      const rosterRole = person => workspaceLabel(person.deputy_administrator ? 'deputy_administrator' : person.role);
      const secondRole = person => person.deputy_administrator ? person.deputy_workspace_role || person.role : person.secondary_role;
      const statusLabels = { active:'Active', suspended:'Suspended', archived:'Archived' };
      const statusActions = { suspend:'Suspend', archive:'Archive', reinstate:'Reinstate' };
      const staffFields = (roleId) => input('Work email','work_email','type="email" maxlength="254" required') +
          input('Name','display_name','maxlength="100" required') +
          dropdown('Job role','access_role',roleOptions,roleId);
      panel.innerHTML = '<div class="staff-access-heading"><div><h2>' + text(accountPage) + '</h2>' +
        '<p>' + text(rosterPage ? 'Review current staff accounts and manage access status.' :
          archivePage ? 'Review archived staff, restore access, resolve unfinished work or permanently delete the account.' :
          rolesPage ? 'Edit staff details and assign second roles.' :
          managerPage ? 'Grant or revoke individual manager permissions.' :
          accountPage === 'Deputy Access' ? 'Manage the Deputy Administrator seat.' :
          'Create or link a staff sign-in account.') + '</p></div></div>' +
        workspaceLinks(['Staff Accounts','Archived Staff','Create Staff Account','Staff Roles','Manager Permissions','Deputy Access']
          .filter(view => view !== accountPage)) +
        (emailDirectory === null && (rosterPage || archivePage || rolesPage || managerPage) ? '<p>Staff sign-in emails could not be loaded. Refresh the page to retry.</p>' : '') +
        (administrator() ? '<section class="staff-access-card staff-deputy-seat" aria-labelledby="deputy-access-heading"' +
          (accountPage === 'Deputy Access' ? '' : ' hidden') + '>' +
          '<div class="staff-roster-heading"><h3 id="deputy-access-heading">Deputy Administrator</h3><span>' +
          (deputy ? 'Seat filled' : 'Seat available') + '</span></div>' +
          '<p>' + (deputy ? '<strong>' + text(deputy.name) + '</strong> currently holds the seat.' :
            'Choose one active staff account to give Administrator tools.') + '</p>' +
          (deputyCandidates.length ? form('assign-deputy',
            dropdown('Staff member','deputy_target',
              deputyCandidates.map(person => option(person.id,person.name + ' · ' + rosterRole(person)))),
            deputy ? 'Transfer deputy access' : 'Grant deputy access') : '') +
          (deputy ? '<div class="staff-account-actions">' + action('revoke-deputy','Revoke deputy access',record(deputy.id)) + '</div>' : '') +
          '</section>' : '') +
        '<dl class="staff-account-summary" aria-label="Account status summary"' + (rosterPage ? '' : ' hidden') + '>' +
        Object.entries(statusLabels).map(([status,label]) => '<div><dt>' + label + '</dt><dd>' +
          people.filter((person) => person.status === status).length + '</dd></div>').join('') + '</dl>' +
        '<section class="staff-access-card staff-roster" aria-labelledby="team-roster-heading"' +
        (rosterPage || archivePage || rolesPage || managerPage ? '' : ' hidden') + '><div class="staff-roster-heading">' +
        '<h3 id="team-roster-heading">' + (rolesPage ? 'Second roles' : managerPage ? 'Manager access' : archivePage ? 'Archived accounts' : 'Team roster') +
        '</h3><span>' + visiblePeople.length + (visiblePeople.length === 1 ? ' account' : ' accounts') + '</span></div>' +
        (visiblePeople.length ? '<div class="staff-account-filters">' +
          input('Search team roster','staff_account_search','type="search" placeholder="Search by name, email or role" autocomplete="off"') +
          '<label>Account status<select id="staff-account-filter">' + option('','All statuses') +
          Object.entries(statusLabels).filter(([value]) => archivePage ? value === 'archived' : value !== 'archived').map(([value,label]) => option(value,label)).join('') + '</select></label></div>' +
          '<p class="staff-account-results" role="status"></p><ul class="staff-account-list">' + visiblePeople.map((person) =>
          '<li data-status="' + text(person.status) + '" data-search-text="' +
          text([person.name,person.email,rosterRole(person),workspaceLabel(secondRole(person)),person.status].join(' ')) +
          '"><div class="staff-account-identity"><strong>' + text(person.name) + '</strong>' +
          (person.id === profile.id ? ' <span class="staff-roster-self">(you)</span>' : '') +
          '<p class="staff-account-email">' + text(person.email || 'No sign-in email available') + '</p>' +
          '<div class="staff-account-tags"><span class="staff-role-tag">' + text(rosterRole(person)) + '</span>' +
          (secondRole(person) ? '<span class="staff-role-tag">' + text(workspaceLabel(secondRole(person))) + '</span>' : '') +
          '<span class="staff-account-status" data-status="' + text(person.status) + '">' +
          text(statusLabels[person.status] || person.status) + '</span>' +
          (hasManagerRole(person) ? '<span class="staff-role-tag">' +
            (person.manager_access_enabled === false ? 'Manager access paused' : 'Manager access granted') + '</span>' : '') +
          '</div></div>' +
          ((rosterPage || archivePage) && (canManage(person) || canResetPassword(person)) ? '<div class="staff-account-actions">' +
            (canManage(person) ? (person.permanent_removal ? (administrator() ? action('permanent-remove-staff','Retry permanent deletion',record(person.id)) : '<span>Permanent deletion pending</span>') :
              (person.status === 'archived' ? '' : action('edit-staff','Edit',record(person.id))) +
              (person.status === 'active' ? action('suspend','Suspend',record(person.id)) : action('reinstate','Reinstate',record(person.id))) +
              (administrator() ? action('remove-staff',person.status === 'archived' ? 'Resolve open work' : 'Delete staff account',record(person.id)) :
                person.status === 'archived' ? '' : action('archive','Archive',record(person.id))) +
              (archivePage && administrator() ? action('permanent-remove-staff','Permanently delete',record(person.id)) : '')) : '') +
            (rosterPage && canResetPassword(person) ? action('reset-staff-password','Reset password',record(person.id)) : '') + '</div>' : '') +
          (rolesPage && canAssignExtra(person) ? '<details class="manager-permission-editor"><summary>Second role</summary>' +
            '<form data-second-role="' + text(person.id) + '"><label>Additional workspace<select name="additional_role">' +
            option('',person.deputy_administrator ? 'Use primary job role' : 'No second role') +
            Object.entries(jobWorkspaces).filter(([key]) => key !== 'admin' && key !== person.role)
              .map(([key,work]) => option(key,work.label)).join('') +
            '</select></label>' + button('Save second role','type="submit"') + '</form></details>' : '') +
          (managerPage && canManageManager(person) ?
            '<details class="manager-permission-editor"><summary>Individual permissions</summary>' +
            '<form data-manager-permissions="' + text(person.id) + '">' +
            '<p>' + (person.manager_access_enabled === false ? 'All manager access is paused. These choices take effect when access is granted again.' :
              'Select the areas this manager can use.') + '</p>' +
            '<fieldset><legend>Manager permissions</legend><div class="manager-permission-choices">' +
            Object.entries(managerPermissions).map(([key,label]) => '<label class="check"><input type="checkbox" name="permission" value="' +
              key + '"' + (person.manager_access_revoked?.includes(key) ? '' : ' checked') + '> ' + text(label) + '</label>').join('') +
            '</div></fieldset>' + button('Save permissions','type="submit"') + '</form>' +
            action('manager-access',person.manager_access_enabled === false ? 'Grant manager access' : 'Revoke manager access',record(person.id)) +
            '</details>' : '') +
          '</li>').join('') + '</ul>' : '<p>' + (archivePage ? 'No archived staff accounts.' : 'No staff accounts found.') + '</p>') + '</section>' +
        '<div class="staff-access-tools"' + (rolesPage || accountPage === 'Create Staff Account' ? '' : ' hidden') + '>' +
        (admin() ? '<section class="staff-access-card" aria-labelledby="staff-create-heading"' +
          (accountPage === 'Create Staff Account' ? '' : ' hidden') + '>' +
        '<h3 id="staff-create-heading">Create a staff account</h3><p>Set an initial password of at least 6 characters and share it privately with the staff member.</p>' +
        form('create-staff',staffFields('staff-create-role') +
          input('Initial password','password','type="password" autocomplete="new-password" minlength="6" maxlength="72" required'),
        'Create staff account') +
        '<details><summary>Link an existing account</summary><p>Use this for a confirmed sign-in that already exists in Supabase.</p>' +
        form('staff-profile',staffFields('staff-link-role'),'Link staff account') + '</details></section>' : '') +
        (others.length ? '<section class="staff-access-card" aria-labelledby="staff-role-heading"' + (rolesPage ? '' : ' hidden') + '>' +
          '<h3 id="staff-role-heading">Edit staff details</h3><p>Update a staff member’s display name or job role.</p>' +
          form('assign-job-role',
          dropdown('Staff member','person_id',others.map((person) => option(person.id,person.name))) +
          input('Display name','display_name','maxlength="100" required') +
          dropdown('Job role','new_role',roleOptions),'Save changes') + '</section>' : '') + '</div>';
      const roster = panel.querySelector('.staff-account-list');
      if (rolesPage) {
        const tools = panel.querySelector('.staff-access-tools');
        panel.querySelector('.staff-roster').before(tools);
      }
      for (const editor of panel.querySelectorAll('[data-second-role]')) {
        const person = people.find(entry => entry.id === editor.dataset.secondRole);
        editor.elements.additional_role.value = (person.deputy_administrator ? person.deputy_workspace_role : person.secondary_role) || '';
        submit(editor,status,async ({ additional_role }) => {
          await rpc('set_staff_secondary_role',{ target:person.id,additional_role:additional_role || null });
          if (request !== generation || !session) return;
          if (person.id === profile.id) {
            const [updated] = await rows('staff_profiles','id=eq.' + encodeURIComponent(profile.id));
            if (request !== generation || !session) return;
            if (updated) profile = { ...updated,signInEmail:profile.signInEmail };
          }
          await show(accountPage,'Second role saved.');
        });
      }
      const deputyAssignment = panel.querySelector('#assign-deputy');
      if (deputyAssignment) submit(deputyAssignment,status,async data => {
        const target = deputyCandidates.find(person => person.id === data.deputy_target);
        if (!target) throw new Error('Choose a staff member.');
        const label = deputy ? 'Transfer deputy access' : 'Grant deputy access';
        const detail = deputy ? target.name + ' will receive Administrator tools. ' + deputy.name +
          ' will return to their previous job permissions.' : target.name + ' will receive Administrator tools.';
        if (!await confirmAction('Are you sure?',detail,label,Boolean(deputy))) return;
        await rpc('set_deputy_administrator',{ target:target.id,expected_holder:deputy?.id ?? null });
        if (request === generation && session) await show(accountPage,deputy ?
          'Deputy access transferred.' : 'Deputy access granted.');
      });
      for (const editor of panel.querySelectorAll('[data-manager-permissions]')) {
        submit(editor,status,async () => {
          await rpc('set_manager_permissions',{
            target:editor.dataset.managerPermissions, permissions:new FormData(editor).getAll('permission')
          });
          if (request === generation && session) {
            const target = editor.dataset.managerPermissions;
            await show(accountPage,'Individual manager permissions saved.');
            const refreshed = panel.querySelector('[data-manager-permissions="' + CSS.escape(target) + '"]');
            if (refreshed) refreshed.closest('details').open = true;
          }
        });
      }
      if (roster) {
        const cards = Array.from(roster.children);
        const search = panel.querySelector('[name="staff_account_search"]');
        const filter = panel.querySelector('#staff-account-filter');
        const results = panel.querySelector('.staff-account-results');
        const updatePage = paginateElements(roster,cards,'Staff accounts');
        function filterRoster() {
          const matches = cards.filter((card) => (!filter.value || card.dataset.status === filter.value) &&
            matchesSearch(card.dataset.searchText,search.value));
          updatePage(matches);
          results.textContent = matches.length ? matches.length + (matches.length === 1 ? ' matching account' : ' matching accounts') :
            'No accounts match your filters.';
        }
        search.addEventListener('input',filterRoster);
        filter.addEventListener('change',filterRoster);
        filterRoster();
      }
      if (admin()) register('create-staff', async (data) => {
        const roleHeaders = workspaceHeader();
        const auth = await getStaffSession();
        const response = await fetch('/api/staff-accounts', {
          method:'POST',
          headers:{ Authorization:'Bearer ' + auth.access_token, 'Content-Type':'application/json',...roleHeaders },
          body:JSON.stringify(data)
        });
        const result = await response.json().catch(() => ({}));
        if (response.status !== 201) {
          throw new Error(result.message || 'Staff account creation is unavailable on this deployment.');
        }
        return result.message;
      }, 'Staff account created. They can sign in with their work email and initial password.');
      if (admin()) register('staff-profile', (data) => rpc('register_staff',data), 'Staff account linked.');
      const assignment = select('#assign-job-role');
      if (others.length) {
        const staffPicker = assignment.elements.person_id;
        staffPicker.addEventListener('change', () => {
          const person = others.find(({ id }) => id === staffPicker.value);
          assignment.elements.display_name.value = person?.name || '';
          assignment.elements.new_role.value = person?.role || '';
        });
        register('assign-job-role', ({ person_id,display_name,new_role }) => rpc('manage_staff_account',{
          target:person_id, operation:'edit', display_name, job_role:new_role
        }), 'Staff details updated.');
      }
      if (rolesPage && editingStaffId && assignment) {
        assignment.elements.person_id.value = editingStaffId;
        assignment.elements.person_id.dispatchEvent(new Event('change'));
        editingStaffId = undefined;
      }
      onActions(async ({ action: operation,id }) => {
        const person = people.find((entry) => entry.id === id);
        if (operation === 'revoke-deputy' && administrator() && deputy?.id === id) {
          if (!await confirmAction('Are you sure?',deputy.name + ' will return to their previous job permissions.',
            'Revoke deputy access')) return;
          await rpc('set_deputy_administrator',{ target:null,expected_holder:id });
          if (session && current === accountPage) await show(accountPage,'Deputy access revoked.');
          return;
        }
        if (operation === 'manager-access' && person && canManageManager(person)) {
          const enabled = person.manager_access_enabled === false;
          await rpc('set_manager_access',{ target:id,enabled });
          if (session && current === accountPage) {
            await show(accountPage,enabled ? 'Manager access granted.' : 'Manager access revoked.');
          }
          return;
        }
        if (operation === 'reset-staff-password' && person && canResetPassword(person)) {
          if (!await confirmAction('Reset password for ' + person.name + '?',
            'Send a private password reset link to ' + person.email + '. The staff member will choose their own new password.',
            'Send reset email',false)) return;
          const auth = await getStaffSession();
          const response = await fetch('/api/staff-password-reset',{ method:'POST',
            headers:{ Authorization:'Bearer ' + auth.access_token,'Content-Type':'application/json',...workspaceHeader() },
            body:JSON.stringify({ target:person.id }) });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.message || 'The password reset could not be requested.');
          if (request === generation && session) status.textContent = result.message || 'Reset email queued.';
          return;
        }
        if (!person || !canManage(person)) return;
        if (['remove-staff','permanent-remove-staff'].includes(operation) && administrator()) {
          const permanent = operation === 'permanent-remove-staff';
          if (permanent && !archivePage) return;
          const preview = await rpc(permanent ? 'preview_permanent_staff_removal' : 'preview_staff_removal',{ target:id });
          if (!session || current !== accountPage || request !== generation) return;
          populateStaffRemoval(person,people,preview,permanent);
          removal.showModal();
          return;
        }
        if (operation === 'edit-staff' && assignment) {
          editingStaffId = id;
          try { await navigate('Staff Roles','assign-job-role'); }
          finally { editingStaffId = undefined; }
          return;
        }
        const label = statusActions[operation];
        if (!label) return;
        const message = operation === 'reinstate' ? 'They will regain access to the Team Portal.' :
          'They will lose access to the Team Portal and any open shift will close. Their records will be kept.';
        if (!await confirmAction(label + ' ' + person.name + '?',message,label + ' account',operation !== 'reinstate')) return;
        await rpc('manage_staff_account',{ target:id,operation });
        if (session && current === accountPage && request === generation) await show(accountPage,'Account ' + { suspend:'suspended', archive:'archived', reinstate:'reinstated' }[operation] + '.');
      });
    },
    async 'Shift Access'() {
      const roles = shiftAccess?.required_roles;
      if (!Array.isArray(roles)) throw new Error('Administrator access is required.');
      const roleNames = [
        ...Object.entries(jobWorkspaces),
        ['deputy_administrator',{ label:'Deputy Administrator' }]
      ];
      panel.innerHTML = '<section class="staff-access-card"><h2>Shift access</h2>' +
        '<p>Selected roles must check in before using their workspace. Staff can always open Attendance to check in or out.</p>' +
        form('shift-access-settings','<fieldset><legend>Require check-in for</legend><div class="manager-permission-choices">' +
          roleNames.map(([role,details]) => '<label class="check"><input name="role" type="checkbox" value="' +
            text(role) + '"' + (roles.includes(role) ? ' checked' : '') + '> ' +
            text(role === 'admin' ? 'Administrator' : details.label) + '</label>').join('') +
          '</div></fieldset>','Save shift access') + '</section>';
      register('shift-access-settings',() => rpc('set_staff_shift_roles',{
        roles:new FormData(select('#shift-access-settings')).getAll('role')
      }),'Shift access settings saved.');
    },
    async 'POS & VAT'() {
      const request = generation;
      const [settings,menu,machines] = await Promise.all([
        rpc('get_checkout_settings',{}),rows('menu_items','select=id,name&order=name,id'),rpc('list_pos_machines',{})
      ]);
      if (request !== generation || !session) return;
      const exempt = new Set(settings.exempt_items.map(String));
      panel.innerHTML = '<div class="sale-heading"><div><h2>POS &amp; VAT</h2><p>Manage payment machines and checkout tax settings.</p></div></div>' +
        '<section class="staff-access-card"><h3>POS machines</h3><p>Active machines appear at cashier checkout. Deactivated machines remain in their historical receipts and reports.</p>' +
        form('add-pos-machine',input('Machine name','name','maxlength="80" required placeholder="e.g. Wema POS 3"'),'Add POS machine') +
        '<div id="pos-machine-list"><ul class="sales-list">' + machines.map(machine =>
          '<li class="sales-record"><div class="sales-record-top"><strong>' + text(machine.name) + '</strong><span class="sales-state">' +
          (machine.active?'Active':'Inactive') + '</span></div>' +
          (machine.active?'<div class="sales-record-bottom">' + action('edit-pos-machine','Edit name',record(machine.id)) +
            action('deactivate-pos-machine','Deactivate',record(machine.id)) + '</div>':
            '<p>Deactivated ' + text(machine.retired_on||'') + '</p>') + '</li>').join('') + '</ul></div></section>' +
        '<section class="staff-access-card"><h3>VAT settings</h3>' +
        form('vat-settings',
          dropdown('VAT treatment','vat_mode',[option('off','VAT off'),option('inclusive','Menu prices already include VAT'),
            option('exclusive','Add VAT at checkout')]) +
          input('VAT rate (%)','vat_rate','type="number" min="0" max="100" step="0.01" required') +
          '<details><summary>VAT exemptions by menu item</summary><div class="manager-permission-choices" id="vat-menu-items">' +
          menu.map(item => '<label class="check"><input type="checkbox" name="exempt" value="' + text(item.id) +
            '"' + (exempt.has(String(item.id)) ? ' checked' : '') + '> ' + text(item.name) + '</label>').join('') +
          '</div></details>','Save VAT settings') + '</section>';
      const machineList=panel.querySelector('#pos-machine-list');
      addListSearch(machineList,machineList.querySelectorAll('.sales-record'),'Search POS machines');
      register('add-pos-machine',data=>rpc('manage_pos_machine',{operation:'add',terminal_key:null,terminal_name:data.name,expected_name:null}),'POS machine added.');
      onActions(async({action:operation,id})=>{
        if(!['edit-pos-machine','deactivate-pos-machine'].includes(operation)) return;
        const machine=machines.find(item=>String(item.id)===id);
        if(!machine?.active) return;
        if(operation==='edit-pos-machine') {
          const values=await saleWorkflowDialog('Edit POS machine','Update the machine name shown at checkout and in reports.',
            input('Machine name','name','maxlength="80" required value="' + text(machine.name) + '"'),'Save name');
          if(!values) return;
          await rpc('manage_pos_machine',{operation:'edit',terminal_key:machine.id,terminal_name:values.name,expected_name:machine.name});
          await show(current,'POS machine updated.');
        } else {
          if(!await confirmAction('Deactivate ' + machine.name + '?','Cashiers will no longer be able to use this machine for new payments. Existing transactions and receipts remain available.','Deactivate machine')) return;
          await rpc('manage_pos_machine',{operation:'deactivate',terminal_key:machine.id,terminal_name:null,expected_name:machine.name});
          await show(current,'POS machine deactivated.');
        }
      });
      const editor = select('#vat-settings');
      editor.elements.vat_mode.value = settings.mode;
      editor.elements.vat_rate.value = settings.rate;
      const syncRate = () => {
        const enabled = editor.elements.vat_mode.value !== 'off';
        editor.elements.vat_rate.disabled = !enabled;
        editor.elements.vat_rate.min = enabled ? '0.01' : '0';
      };
      editor.elements.vat_mode.addEventListener('change',syncRate);
      syncRate();
      const list = select('#vat-menu-items');
      addListSearch(list,list.children,'Find a menu item to exempt');
      register('vat-settings',data => rpc('set_checkout_vat',{ vat_mode:data.vat_mode,
        vat_rate:Number(data.vat_rate || 0),exempt_menu_items:new FormData(editor).getAll('exempt') }),
      'VAT settings saved.');
    },
    async 'Change password'() {
      const passwordField = (label,name,attributes) => '<div class="password-field"><label for="change-' + name + '">' +
        label + '</label><div class="password-input"><input id="change-' + name + '" name="' + name +
        '" type="password" required ' + attributes + '><button type="button" aria-controls="change-' + name +
        '" aria-label="Show ' + label.toLowerCase() + '" data-password-label="' + label.toLowerCase() + '">Show</button></div></div>';
      panel.innerHTML = '<div class="password-settings-heading"><h2>Change password</h2>' +
        '<p>Update the password you use to sign in to the Team Portal.</p></div>' +
        '<section class="password-settings-card" aria-labelledby="password-settings-title"><h3 id="password-settings-title">Update your password</h3>' +
        form('change-password',
          passwordField('Current password','current_password','autocomplete="current-password"') +
          passwordField('New password','password','autocomplete="new-password" minlength="6" maxlength="72" aria-describedby="new-password-hint"') +
          '<p class="password-settings-hint" id="new-password-hint">Use at least 6 characters.</p>' +
          passwordField('Confirm new password','confirm_password','autocomplete="new-password" minlength="6" maxlength="72"'),
        'Update password') + '</section>';
      const editor = select('#change-password');
      for (const toggle of editor.querySelectorAll('[data-password-label]')) {
        const field = editor.querySelector('#' + toggle.getAttribute('aria-controls'));
        toggle.addEventListener('click',() => {
          const show = field.type === 'password';
          field.type = show ? 'text' : 'password';
          toggle.textContent = show ? 'Hide' : 'Show';
          toggle.setAttribute('aria-label',(show ? 'Hide ' : 'Show ') + toggle.dataset.passwordLabel);
        });
      }
      register('change-password', async ({ current_password,password,confirm_password }) => {
        if (password !== confirm_password) throw new Error('The new passwords do not match.');
        if (new TextEncoder().encode(password).length > 72) throw new Error('Use a password of at most 72 bytes.');
        await api('/auth/v1/user',{ method:'PUT',body:{ current_password,password } });
      },'Password updated.');
    }
  };
  async function show(view, message = '') {
    openStockCostEditor = undefined;
    clearTimeout(orderQueueTimer);
    clearTimeout(pendingSalesTimer);
    if (confirmation.open) confirmation.close('cancel');
    welcomePreview?.stop();
    welcomePreview = undefined;
    const request = ++generation;
    current = view;
    currentSection.innerHTML = text(sectionLabel(view)) + pendingBadge(view);
    renderPendingCounts();
    menuToggle.disabled = true;
    for (const tab of tabs.querySelectorAll('[data-view]')) {
      const active = tab.dataset.view === view;
      tab.setAttribute('aria-pressed',String(active));
      if (active) {
        const group = tab.closest('details');
        if (group) group.open = true;
        tab.setAttribute('aria-current','page');
      } else tab.removeAttribute('aria-current');
    }
    for (const group of tabs.querySelectorAll('.team-nav-group')) {
      group.classList.toggle('has-active-page',Boolean(group.querySelector('[aria-current="page"]')));
    }
    tabs.inert = true;
    panel.onclick = null;
    panel.onchange = null;
    delete status.dataset.tone;
    status.textContent = message;
    panel.textContent = 'Loading...';
    try {
      let access;
      try { access=await syncShiftAccess(request); }
      catch(error) {
        if(!connectionLost(error) || !savedOfflineSnapshot()) throw error;
        offlineMode=true;
        if(view!=='Offline Orders') { await show('Offline Orders','Connection unavailable. Orders remain saved on this device.'); return; }
        access={allowed:true};
      }
      if (!access || request !== generation || !session) return;
      void refreshPendingCounts();
      if (!access.allowed && !['Attendance','Attendance History'].includes(view)) {
        panel.innerHTML = '<section class="staff-attendance"><h2>Check in to start your shift</h2>' +
          '<p>Your ' + text(job().label) + ' workspace is available during an open shift.</p>' +
          dutyCard(null) + '</section>';
        onActions(handleShift);
        return;
      }
      await views[view]();
      if (request === generation && session) {
        renderPendingCounts();
        if (recordSearchLabels[view]) {
          addTableSearch(panel.querySelector(':scope > .table-wrap'),recordSearchLabels[view]);
        }
        const pickerSearch = {
          Sales:['#sale select[name="waitress_id"]','Find waitstaff'],
          Payroll:['select[name="payroll-staff"]','Find a staff member'],
          'Staff Accounts':['#assign-job-role select[name="person_id"]','Find a staff member']
        }[view];
        if (pickerSearch) addPickerSearch(panel.querySelector(pickerSearch[0]),pickerSearch[1]);
        if (view === 'Sales' && message === 'Sale saved.') panel.querySelector('.sale-receipt-ready button')?.focus();
        if (view === 'Menu Management' || view === 'Gallery') {
          const list = panel.querySelector('.menu-management-list, .gallery-admin-grid');
          addListSearch(list,list?.children,view === 'Menu Management' ? 'Search menu items' : 'Search photo captions');
        }
      }
    }
    catch (error) {
      if (request === generation) {
        if(connectionLost(error) && view!=='Offline Orders' && savedOfflineSnapshot()) {
          offlineMode=true;
          await show('Offline Orders','Connection unavailable. Orders remain saved on this device.');
          return;
        }
        panel.textContent = '';
        status.dataset.tone = 'error';
        status.textContent = error.message;
      }
    }
    finally {
      if (request === generation) {
        tabs.inert = false;
        menuToggle.disabled = false;
      }
    }
  }

  const canOpenSection = (view) => Array.from(tabs.querySelectorAll('[data-view]'))
    .some((tab) => tab.dataset.view === view);
  const savedSection = (state) => {
    if (state?.staffAccount === session?.user.id && state.staffWorkspace === staffWorkspace) {
      if (canOpenSection(state.staffSection)) return state.staffSection;
      if (state.staffSection === 'Sales' && canOpenSection('Sales History')) return 'Sales History';
    }
    return 'Dashboard';
  };
  const sectionState = (view) => ({ ...history.state, staffAccount:session.user.id, staffWorkspace, staffSection:view });

  async function navigate(view, formId, restoring = false) {
    const navigation = ++navigationRequest;
    menuToggle.setAttribute('aria-expanded','false');
    if (await refreshStaffAccess()) return;
    if (!session || navigation !== navigationRequest || !canOpenSection(view)) return;
    if (restoring) {
      history.replaceState(sectionState(view),'');
    } else if (history.state?.staffSection !== view) {
      history.pushState(sectionState(view),'');
    }
    if (restoring && current === view) return;
    const request = generation + 1;
    await show(view);
    if (!session || request !== generation || navigation !== navigationRequest) return;
    const candidate = formId && panel.querySelector('#' + formId);
    const target = candidate && !candidate.closest('[hidden]') ? candidate : null;
    if (target) {
      for (let disclosure = target.closest('details'); disclosure; disclosure = disclosure.parentElement.closest('details')) {
        disclosure.open = true;
      }
      const focus = target.querySelector('[name="name"]') ||
        (target.matches('form') && target.querySelector('input:not([type="hidden"]):enabled,select:enabled,textarea:enabled')) ||
        target;
      if (focus === target && target.tabIndex < 0) target.tabIndex = -1;
      focus.focus({ preventScroll:true });
      target.scrollIntoView({ block:'center' });
    } else {
      panel.focus({ preventScroll:true });
      if (window.matchMedia('(max-width: 800px)').matches) {
        panel.scrollIntoView({ block:'start' });
      }
    }
  }

  window.addEventListener('popstate',(event) => {
    if (session && !dashboard.hidden) void navigate(savedSection(event.state),undefined,true);
  });

  panel.addEventListener('click',(event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const shortcut = event.target.closest('[data-workspace-link]');
    if (shortcut) {
      void navigate(shortcut.dataset.workspaceLink);
      return;
    }
    const anchor = event.target.closest('a[href^="#"]');
    const target = anchor && document.getElementById(anchor.hash.slice(1));
    if (!target || !panel.contains(target)) return;
    event.preventDefault();
    if (target.tabIndex < 0) target.tabIndex = -1;
    target.focus({ preventScroll:true });
    target.scrollIntoView({ block:'start' });
  });

  shortcuts.addEventListener('click', (event) => {
    const control = event.target.closest('button[data-shortcut]');
    if (!control || shortcuts.hidden) return;
    const key = control.dataset.shortcut;
    if (!workspaceQuickActions(staffWorkspace,canOpenSection).includes(key)) return;
    const [,view,target] = quickActionDestinations[key];
    void navigate(view,target);
  });

  async function openDashboard(account) {
    collapsedDashboardGroups.clear();
    resetPendingCounts();
    stopOrderAlerts();
    profile = account;
    restoreOrderVoice(account.id);
    payrollStaff = undefined;
    payrollMonth = undefined;
    lastSaleId = undefined;
    recipeMenuId = undefined;
    inventoryFilter = 'all';
    orderQueueFilter = '';
    login.reset();
    login.hidden = true;
    chooser.hidden = true;
    switchRole.hidden = assignedWorkspaces(account).length < 2;
    logout.hidden = false;
    dashboard.hidden = false;
    menuToggle.setAttribute('aria-expanded','false');
    const initials = profile.name.trim().split(/\s+/u).slice(0,2)
      .map((word) => Array.from(word)[0] ?? '').join('').toLocaleUpperCase();
    identity.querySelector('.staff-identity-initials').textContent = initials;
    identity.querySelector('.staff-identity-name').textContent = profile.name;
    identity.querySelector('.staff-identity-role').textContent = job().label;
    const email = identity.querySelector('.staff-identity-email');
    email.textContent = profile.signInEmail || '';
    email.hidden = !profile.signInEmail;
    identity.hidden = false;
    const chefFooter = select('#chef-footer-menu');
    chefFooter.hidden = staffWorkspace !== 'chef';
    chefFooter.onclick = () => void navigate('Food Menu');
    const hasAny = (...permissions) => permissions.some(managerCan);
    const groups = staffWorkspace === 'chef' ? [
      ['Overview',[['Dashboard',true]]],
      ['Kitchen',[['Kitchen Orders',true],['Kitchen Order History',true],['Food Transactions',true],['Kitchen Stock',true],['Kitchen Stock History',true],['Food Menu',true]]],
      ['Shift',[['Attendance',true],['Attendance History',true]]],
      ['Messages',[['Messages',true],['Sent Messages',true],['New Message',true]]],
      ['My account',[['Payroll',true],['Payroll History',true],['Payment Details',true],['Change password',true]]]
    ] : [
      ['Overview',[['Dashboard',true]]],
      ['Sales & service',[
        ['Sales',['cashier','server'].includes(staffWorkspace)],
        ['Service Orders',['server','cashier'].includes(staffWorkspace)],
        ['My Table Orders',staffWorkspace === 'server'],
        ['Pending Bookings',staffWorkspace === 'server'],
        ['Pending Sales',staffWorkspace === 'cashier'],
        ['Sales History',handlesSales()], ['Offline Orders',salesOfflineRoles.includes(staffWorkspace)], ['Shift Handover',managerCan('sales') || staffWorkspace==='cashier'], ['Discount Approvals',managerCan('sales')], ['Refund Requests',managerCan('sales') || staffWorkspace==='cashier'], ['My Transactions',staffWorkspace === 'server']
      ]],
      ['Game House',[['Game House',managerCan('sales') || ['cashier','snooker_attendant'].includes(staffWorkspace)],
        ['Game Sales',managerCan('sales') || staffWorkspace === 'cashier']]],
      ['Table orders',[
        ['Table Orders',handlesOrders()], ['Bill Requests',handlesOrders()], ['Table Order History',handlesOrders()],
        ['Table Setup',managerCan('orders')], ['Add Dining Table',managerCan('orders')]
      ]],
      ['Reservations',[['Reservations',handlesReservations()], ['Confirmed Reservations',handlesReservations()], ['Reservation History',handlesReservations()]]],
      ['Attendance',[
        ['Attendance',true], ['Attendance History',true], ['Team Attendance',managerCan('attendance')]
      ]],
      ['Team',[
        ['Messages',true], ['Sent Messages',true], ['New Message',true], ['Work Log',Boolean(job().entries)], ['Work History',Boolean(job().entries)],
        ['Team Updates',managerCan('team')], ['Waitstaff Roster',managerCan('roster')]
      ]],
      ['Payroll',[
        ['Payroll',true], ['Salary Payments',managerCan('payroll_payments')], ['Pay Adjustments',admin()],
        ['Payroll Shortfalls',managerCan('shortfalls')], ['Shortfall History',managerCan('shortfalls')], ['Payroll History',true], ['Payment Details',true]
      ]],
      ['Inventory',[
        ['Stock Management',managerCan('stock')], ['Stock Items',managerCan('stock')],
        ['Stock Adjustments',managerCan('stock')], ['Stock Alerts',managerCan('stock')],
        ['Stock Recipes & Batches',managerCan('stock')], ['Stock Movements',managerCan('stock')],
        ['Stock Counts',managerCan('stock_counts')], ['Stock Costs',managerCan('inventory_purchases')],
        ['Cost Price History',managerCan('cost_history')]
      ]],
      ['Suppliers',[
        ['Purchases & Suppliers',hasAny('inventory_purchases','supplier_balances','purchase_corrections')],
        ['Inventory Purchases',managerCan('inventory_purchases')], ['Supplier Balances',managerCan('supplier_balances')],
        ['Purchase Corrections',managerCan('purchase_corrections')]
      ]],
      ['Finance',[
        ['Day Close',managerCan('day_close')], ['Shift Summary',managerCan('reports')],
        ['Cash Reconciliation',managerCan('cash_reconciliation')], ['Operating Expenses',managerCan('operating_expenses')],
        ['POS & VAT',administrator()]
      ]],
      ['Reports',[
        ['Business Reports',hasAny('reports','daily_profit','stock_losses')],
        ['Daily Profit',managerCan('daily_profit')], ['Stock Loss Reports',managerCan('stock_losses')],
        ['Menu Transactions',staffWorkspace !== 'server' && (canOpenSales() || managerCan('reports'))]
      ]],
      ['Menu',[
        ['Menu Management',managerCan('menu')], ['Add Menu Item',managerCan('menu')], ['Menu Categories',managerCan('menu')], ['Food Price List',administrator()], ['Drinks Price List',administrator()], ['Shisha Price List',administrator()], ['Combined Menu PDF',administrator()], ['Menu Welcome',admin()]
      ]],
      ['Website',[
        ['Weekly Programme',managerCan('programme')],
        ['Gallery',managerCan('gallery')], ['Add Gallery Photo',managerCan('gallery')], ['Homepage Editor',admin()], ['Homepage Slideshow',admin()]
      ]],
      ['Administration',[
        ['Staff Accounts',managerCan('accounts')], ['Archived Staff',managerCan('accounts')], ['Create Staff Account',managerCan('accounts') && admin()],
        ['Staff Roles',managerCan('accounts')], ['Manager Permissions',managerCan('accounts') && admin()],
        ['Deputy Access',administrator()], ['Shift Access',administrator()],
        ['Audit Trail',managerCan('audit')], ['Email Delivery',admin()], ['Daily Management Summary',admin()], ['Test Email',admin()]
      ]],
      ['My account',[['Change password',true]]]
    ];
    const groupIcons = {'Overview':'dashboard','Kitchen':'kitchen','Shift':'attendance','Messages':'messages',
      'Sales & service':'sale','Game House':'snooker','Table orders':'orders','Reservations':'reservations',
      'Attendance':'attendance','Team':'accounts','Payroll':'pay','Inventory':'kitchenStock','Suppliers':'purchases',
      'Finance':'salaryPayments','Reports':'reports','Menu':'foodMenu','Website':'addMenu','Administration':'accounts','My account':'password'};
    const viewIcons = {'Dashboard':'dashboard','Sales':staffWorkspace === 'server' ? 'book' : 'sale',
      'Service Orders':staffWorkspace === 'cashier' ? 'tableBills' : 'serviceOrders','Change password':'password',
      'Sent Messages':'messages','Stock Management':'kitchenStock','Stock Items':'addStock',
      'Confirmed Reservations':'reservations','Reservation History':'attendanceHistory','Table Order History':'saleHistory',
      'Table Setup':'myTableOrders','Add Dining Table':'addMenu','Menu Transactions':'myTransactions','Archived Staff':'workHistory',
      'Create Staff Account':'addMenu','Stock Movements':'myTransactions','Stock Adjustments':'counts','Pay Adjustments':'pay'};
    tabs.innerHTML = groups.map(([label,entries]) => {
      const links = entries.filter(([,allowed]) => allowed);
      if (!links.length) return '';
      const icon = groupIcons[label] || 'work';
      // Single-link categories remain directly accessible.
      const rows = links.map(([view]) => {
        const key = viewIcons[view] || Object.keys(quickActionDestinations)
          .find(name => quickActionDestinations[name][1] === view) || icon;
        return '<button type="button" data-view="' + text(view) + '">' + quickActionIcon(key) +
          '<span class="team-nav-label">' + text(sectionLabel(view)) + '</span>' + pendingBadge(view) + '</button>';
      }).join('');
      if (links.length === 1) return '<div class="team-nav-group team-nav-single" data-category="' + text(label) + '">' + rows + '</div>';
      return '<details class="team-nav-group" data-category="' + text(label) + '"><summary>' + quickActionIcon(icon) +
        '<span class="team-nav-category">' + text(label) + '</span><span class="workspace-pending-count team-nav-group-count" hidden></span>' +
        '<span class="team-nav-chevron" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span></summary><div class="team-nav-rows">' + rows + '</div></details>';
    }).join('');
    const quickActions = workspaceQuickActions(staffWorkspace,canOpenSection);
    shortcuts.querySelector('.staff-shortcut-buttons').innerHTML = quickActions.map(key =>
      '<button type="button" class="button" data-shortcut="' + key + '">' +
      '<span class="quick-action-icon-box">' + quickActionIcon(key) + '</span><span class="quick-action-label">' +
      text(quickActionDestinations[key][0]) + '</span>' + pendingBadge(quickActionDestinations[key][1]) + '</button>').join('');
    shortcuts.hidden = !quickActions.length;
    tabs.onclick = (event) => {
      const button = event.target.closest('[data-view]');
      if (button) {
        sectionSearch.value = '';
        filterSections();
        void navigate(button.dataset.view);
      }
    };
    const tasks = {
      'Kitchen Orders':'food order queue prepare ready serve',
      'Food Transactions':'food sales receipts dates voids cashier',
      'My Transactions':'finalized customer orders paid sales receipt history food drinks date subcategory item',
      'Menu Transactions':'sales food drinks receipts date subcategory item',
      'Service Orders':'take customer table order kitchen',
      'My Table Orders':'live table order kitchen ready served full bill cashier',
      'Pending Bookings':'awaiting payment edit booking cancel print',
      'Pending Sales':'awaiting payment resume sale checkout customer bill receipt',
      'Sales History':'recorded finalized transaction receipt print void cashier date',
      'Offline Orders':'offline booking recovery unfinished order connection sync local pending saved device',
      'Shift Handover':'transfer pending sales incoming cashier shift outgoing bookings',
      'Discount Approvals':'approve discount requests unpaid booking price',
      'Refund Requests':'refund request approve reject sales stock payment',
      'Stock Movements':'stock movement history inventory additions removals losses',
      'Kitchen Stock History':'food stock history kitchen waste ingredients dates',
      'Work History':'my previous work log activity handovers',
      'Kitchen Stock':'ingredients inventory batches plates waste stock counts',
      'Food Menu':'dishes prices plates extras meals recipes',
      Dashboard:'overview home quick actions', Attendance:'shift clock in clock out check in check out',
      'Attendance History':'my attendance history check in out time shift', 'Team Attendance':'staff attendance shift history on duty',
      'Create Staff Account':'add create link register staff login', 'Staff Roles':'edit staff name job role second role',
      'Manager Permissions':'grant revoke manager permissions individual access', 'Deputy Access':'grant revoke deputy administrator seat',
      'Salary Payments':'staff salary pay bank account mark paid', 'Pay Adjustments':'base salary bonus debt repayment',
      'Payroll Shortfalls':'record missing stock payroll charge', 'Shortfall History':'missing stock payroll charge records history', 'Payroll History':'payroll entries salary payment acknowledgment',
      Messages:'inbox received read reply private team communication',
      'Sent Messages':'outgoing sent message communication history', 'New Message':'compose send write message coworker',
      'Bill Requests':'guest requested bill payment table QR', 'Table Order History':'closed served cancelled table orders',
      'Confirmed Reservations':'confirmed upcoming visit today bookings', 'Reservation History':'past declined cancelled bookings',
      'Add Dining Table':'create register new restaurant table QR', 'Add Gallery Photo':'upload add photo caption',
      'Test Email':'send test email resend delivery', 'Kitchen Order History':'completed served cancelled food orders date',
      Sales:'record payment till pending sales book receipt park checkout cashier waitstaff', Reservations:'booking table guest', 'Work Log':'handover shift notes',
      'Table Orders':'guest orders waitstaff service bills mark ready serve',
      'Table Setup':'dining tables QR code scan print download enable disable',
      'Weekly Programme':'events schedule', Gallery:'photos captions', 'Team Updates':'staff handovers activity work logs',
      'Waitstaff Roster':'register server waiter waitress table service', 'Stock Management':'inventory stock goods quantities adjust threshold recipes missing stock',
      'Purchases & Suppliers':'receive goods inventory buying invoices due date supplier balances payments purchase corrections reverse invoice',
      'Stock Counts':'physical inventory quantity discrepancy count review approve',
      'Stock Costs':'missing cost unit cost history inventory costing',
      'Stock Items':'add edit stock inventory cost unit',
      'Stock Adjustments':'stock in out missing loss waste adjust',
      'Stock Alerts':'low stock threshold notification',
      'Stock Recipes & Batches':'recipe ingredients kitchen production portions',
      'Add Menu Item':'add edit price item photo selling unit',
      'Game House':'snooker coin PS5 PlayStation game session timer station paid ticket rates','Game Sales':'snooker PS5 game revenue transactions', 'Menu Categories':'food drinks menu subcategory', 'Drinks Price List':'download pdf print drinks beverages prices bar price list', 'Food Price List':'download pdf print food kitchen prices menu price list', 'Shisha Price List':'download pdf print shisha tobacco vape cigars price list', 'Combined Menu PDF':'download pdf print complete all food drinks shisha tobacco menu price list',
      'Day Close':'end of day close reopen sign off shift summary daily cash reconciliation till drawer variance pos',
      'POS & VAT':'payment terminal card transfer machine tax rate exempt inclusive exclusive receipt',
      'Shift Access':'require role check in on duty attendance permissions',
      'Operating Expenses':'record void cost fuel rent utilities payments operating costs',
      'Business Reports':'revenue staff performance csv sales activity attendance',
      'Daily Profit':'gross profit margin revenue costs',
      'Stock Loss Reports':'stock losses missing stock waste cost',
      'Inventory Purchases':'invoices supplier stock purchase history',
      'Supplier Balances':'supplier due dates payments balances',
      'Purchase Corrections':'reverse incorrect invoice purchase',
      'Cash Reconciliation':'cash drawer daily count variance',
      'Shift Summary':'pos terminals card transfer payment totals open orders',
      'Cost Price History':'inventory unit cost change history',
      'Audit Trail':'changes history audit log', 'Menu Management':'food drinks prices items categories qr',
      'Menu Welcome':'audio spoken greeting voice qr', 'Homepage Editor':'public display featured content announcements',
      'Homepage Slideshow':'hero header slideshow pictures', 'Staff Accounts':'access team roster job roles permissions active suspended', 'Archived Staff':'deleted removed archived former staff accounts restore reinstate',
      Payroll:'my pay salary wages bonus debt payment acknowledge daily accrual', 'Change password':'account security',
      'Payment Details':'bank account number account holder salary payment details',
      'Email Delivery':'staff notifications outbox resend test mail queue retries failures', 'Daily Management Summary':'daily financial email revenue profit expenses outstanding payments'
    };
    let openBeforeSearch = null;
    function filterSections() {
      const query = sectionSearch.value.trim();
      if (query && !openBeforeSearch) openBeforeSearch = new Set(tabs.querySelectorAll('details[open]'));
      if (!query && openBeforeSearch) {
        for (const group of tabs.querySelectorAll('details')) group.open = openBeforeSearch.has(group) || group.classList.contains('has-active-page');
        openBeforeSearch = null;
      }
      let count = 0;
      for (const group of tabs.querySelectorAll('.team-nav-group')) {
        let groupCount = 0;
        for (const tab of group.querySelectorAll('[data-view]')) {
          const view = tab.dataset.view;
          tab.hidden = !matchesSearch([tab.textContent,view,tasks[view] || '',group.dataset.category].join(' '),query);
          if (!tab.hidden) groupCount++;
        }
        group.hidden = groupCount === 0;
        if (query && group.matches('details')) group.open = Boolean(groupCount);
        count += groupCount;
      }
      sectionSearchStatus.textContent = query ? (count ? count + (count === 1 ? ' section found' : ' sections found') : 'No matching sections.') : '';
    }
    sectionSearch.value = '';
    sectionSearch.oninput = filterSections;
    sectionSearch.onkeydown = (event) => {
      if (event.key !== 'Enter' || tabs.inert || !sectionSearch.value.trim()) return;
      const matches = tabs.querySelectorAll('button:not([hidden])');
      if (matches.length === 1) matches[0].click();
      else matches[0]?.focus();
    };
    filterSections();
    notificationBell.start(account.id);
    void restorePushAlerts();
    if (orderAlertRoles.includes(staffWorkspace)) void checkOrderAlerts(orderAlertRun);
    const view = savedSection(history.state);
    history.replaceState(sectionState(view),'');
    await show(view);
    if(offlineStore() && !offlineMode) { void prepareOfflineSales(); void syncOfflineBookings(); }
    monitorShiftAccess();
  }

  function enterWorkspace(account, selected = null) {
    const roles = assignedWorkspaces(account);
    if (roles.includes(selected) || roles.length === 1) {
      staffWorkspace = roles.includes(selected) ? selected : roles[0];
      return openDashboard(account);
    }
    navigationRequest++;
    generation++;
    staffWorkspace = null;
    resetShiftAccess();
    select('#chef-footer-menu').hidden = true;
    current = undefined;
    profile = account;
    stopOrderAlerts();
    notificationBell.stop();
    clearTimeout(orderQueueTimer);
    clearTimeout(pendingSalesTimer);
    if (confirmation.open) confirmation.close('cancel');
    login.reset();
    login.hidden = true;
    logout.hidden = false;
    identity.hidden = shortcuts.hidden = dashboard.hidden = switchRole.hidden = true;
    panel.replaceChildren();
    status.textContent = '';
    chooser.querySelector('.staff-role-choices').innerHTML = roles.map(role =>
      '<button type="button" class="staff-role-choice" data-role-choice="' + text(role) + '"><strong>' +
      text(workspaceLabel(role)) + '</strong><span>' + text(role === 'deputy_administrator'
        ? 'Administration tools' : jobWorkspaces[role]?.title || 'Team workspace') +
      '</span></button>').join('');
    chooser.hidden = false;
    chooser.querySelector('h2').focus();
  }

  chooser.addEventListener('click',event => {
    const choice = event.target.closest('[data-role-choice]');
    if (choice && session && profile && !chooser.hidden) void enterWorkspace(profile,choice.dataset.roleChoice);
  });
  switchRole.addEventListener('click',async () => {
    if (!session || !profile) return;
    if (!await refreshStaffAccess() && session && profile) {
      await disconnectPushAlerts().catch(() => {});
      void enterWorkspace(profile);
    }
  });

  async function refreshStaffAccess() {
    if (!session || !profile) return false;
    const account = profile;
    try {
      const [updated] = await rows('staff_profiles','id=eq.' + encodeURIComponent(account.id));
      if (!session || profile !== account) return true;
      if (!updated || updated.status !== 'active') {
        try { offlineStore()?.invalidateSnapshot(); } catch {}
        await withSessionLock(()=>saveSession(null));
        await showSignIn('Your staff access is unavailable.');
        return true;
      }
      if(offlineProfileRestored && assignedWorkspaces(updated).includes(staffWorkspace)) {
        offlineProfileRestored=false;
        profile={...updated,signInEmail:account.signInEmail};
        switchRole.hidden=assignedWorkspaces(profile).length<2;
        return false;
      }
      if (updated.role !== account.role || updated.deputy_administrator !== account.deputy_administrator ||
        updated.secondary_role !== account.secondary_role || updated.deputy_workspace_role !== account.deputy_workspace_role ||
        updated.manager_access_enabled !== account.manager_access_enabled ||
        String(updated.manager_access_revoked) !== String(account.manager_access_revoked)) {
        if(!assignedWorkspaces(updated).includes(staffWorkspace)) { try { offlineStore()?.invalidateSnapshot(); } catch {} }
        await enterWorkspace({ ...updated,signInEmail:account.signInEmail },staffWorkspace);
        status.textContent = 'Your staff permissions have changed.';
        return true;
      }
    } catch (error) {
      console.warn('Could not refresh staff access.',error.message);
    }
    return false;
  }
  document.addEventListener('visibilitychange',() => {
    if (!document.hidden) void refreshStaffAccess();
  });

  async function getAccount(auth) {
    const [account] = await rows('staff_profiles','id=eq.' + encodeURIComponent(auth.user.id),{ token:auth.access_token });
    if (!account) throw new Error('This account needs a staff profile. Contact your administrator.');
    if (account.status === 'suspended' || account.status === 'archived') {
      const error = new Error('Your staff access is inactive. Contact your administrator or manager.');
      error.inactiveStaff = true;
      throw error;
    }
    let signInEmail = auth.user.email;
    if (!signInEmail) {
      try {
        const user = await api('/auth/v1/user',{ token:auth.access_token });
        if (user?.id === auth.user.id) signInEmail = user.email;
      } catch (error) {
        console.warn('Could not load the signed-in email.',error.message);
      }
    }
    return { ...account, signInEmail };
  }

  submit(login,status,async ({ email,password }) => {
    const auth = await api('/auth/v1/token?grant_type=password',{ method:'POST',body:{ email,password },token:null });
    const account = await getAccount(auth);
    await withSessionLock(() => saveSession(auth));
    await enterWorkspace(account);
  });
  logout.addEventListener('click',async () => {
    if (logout.disabled) return;
    logout.disabled = true;
    try {
      const unsynced=offlineStore()?.listBookings().length||0;
      if(unsynced && !await confirmAction('Bookings still on this device',unsynced+
        ' bookings have not been sent. They will remain on this device and synchronize when you return to Waitstaff with an internet connection.',
        'Continue signing out',false)) return;
      let state;
      try { state=staffWorkspace ? await syncShiftAccess(generation) : profile ? {shift:await getOpenShift()} : null; }
      catch(error) {
        if(!connectionLost(error)) throw error;
        if(!await confirmAction('Sign out of this device offline?','Your saved orders remain available after you sign in again. Your server shift cannot be checked out until you reconnect.','Sign out locally',false)) return;
        offlineStore()?.invalidateSnapshot();
        await withSessionLock(()=>saveSession(null));
        showSignIn('Signed out on this device. Connect to check shift status at your next sign-in.');
        return;
      }
      if (!await confirmAction(state?.shift ? 'Check out and sign out?' : 'Sign out?',
        state?.shift ? 'Your open shift will end before you sign out.' :
          'You will need to sign in again to use the Team Portal.',
        state?.shift ? 'Check out and sign out' : 'Sign out',false)) return;
      if (state?.shift) await rpc('clock_out',{});
      try { offlineStore()?.invalidateSnapshot(); } catch {}
      await disconnectPushAlerts().catch(() => {});
      const token = await withSessionLock(async () => {
        let auth;
        try { auth = await refreshSession(); }
        finally {
          saveSession(null);
          showSignIn('Signed out.');
        }
        return auth?.access_token;
      });
      if (token) await api('/auth/v1/logout?scope=local',{ method:'POST',token });
    }
    catch (error) { status.dataset.tone = 'error'; status.textContent = error.message; }
    finally { logout.disabled = false; }
  });

  const recoveryFragment = new URLSearchParams(window.location.hash.slice(1));
  if (recoveryFragment.has('password-reset')) {
    let recoveryHash = recoveryFragment.get('password-reset');
    history.replaceState(null,'',window.location.pathname + window.location.search);
    const recoveryForm = select('#staff-password-recovery');
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(recoveryHash || '')) {
      status.dataset.tone = 'error';
      status.textContent = 'This password reset link is invalid. Ask your administrator for a new link.';
      return;
    }
    let recoveryAuth;
    login.hidden = true;
    recoveryForm.hidden = false;
    recoveryForm.elements.new_password.focus();
    select('#cancel-password-recovery').addEventListener('click',async () => {
      if (recoveryForm.querySelector('button[type=submit]').disabled) return;
      if (recoveryAuth) await api('/auth/v1/logout?scope=local',{ method:'POST',token:recoveryAuth.access_token }).catch(() => {});
      recoveryAuth = null;
      recoveryHash = null;
      recoveryForm.reset();
      recoveryForm.hidden = true;
      login.hidden = false;
      status.textContent = 'Sign in to continue.';
    });
    submit(recoveryForm,status,async ({ new_password,confirm_password }) => {
      if (new_password !== confirm_password) throw new Error('The new passwords do not match.');
      if (new TextEncoder().encode(new_password).length > 72) throw new Error('Use a password of at most 72 bytes.');
      if (!recoveryAuth) {
        try {
          recoveryAuth = await api('/auth/v1/verify',{ method:'POST',token:null,
            body:{ type:'recovery',token_hash:recoveryHash } });
        } catch {
          throw new Error('This reset link has expired or is invalid. Ask your administrator for a new one.');
        }
        recoveryHash = null;
      }
      if (!recoveryAuth?.access_token || !recoveryAuth.user?.id) throw new Error('The reset session could not be verified.');
      await getAccount(recoveryAuth);
      await api('/auth/v1/user',{ method:'PUT',token:recoveryAuth.access_token,body:{ password:new_password } });
      const resetToken = recoveryAuth.access_token;
      recoveryAuth = null;
      recoveryForm.reset();
      recoveryForm.hidden = true;
      await api('/auth/v1/logout?scope=global',{ method:'POST',token:resetToken }).catch(() => {});
      await withSessionLock(() => saveSession(null));
      showSignIn('Password changed. Sign in with your new password.');
    });
    return;
  }
  const saved = readSession();
  if (saved?.refresh_token && saved.user?.id) {
    session = saved;
    login.hidden = true;
    status.textContent = 'Restoring your session…';
    try {
      const auth = await getStaffSession();
      const account = await getAccount(auth);
      if (session) await enterWorkspace(account);
    } catch (error) {
      if (error.inactiveStaff) {
        const workspace=lastOfflineWorkspace(localStorage,config.url,saved.user.id);
        try { if(workspace) offlineStore(saved.user.id,workspace)?.invalidateSnapshot(); } catch {}
        await withSessionLock(() => saveSession(null));
        showSignIn(error.message);
      } else if(session && connectionLost(error)) {
        const workspace=lastOfflineWorkspace(localStorage,config.url,saved.user.id);
        const snapshot=workspace?offlineStore(saved.user.id,workspace)?.readSnapshot():null;
        if(usableOfflineSnapshot(snapshot)) {
          offlineMode=true;
          offlineProfileRestored=true;
          history.replaceState({...history.state,staffAccount:saved.user.id,staffWorkspace:workspace,staffSection:'Offline Orders'},'');
          await enterWorkspace(snapshot.account,workspace);
        } else showSignIn('Connect to the internet to restore your session and prepare offline orders.');
      } else if (session) showSignIn('Could not restore your session. Refresh to try again, or sign in.');
    }
  }
}

if (page === 'menu') {
  const tableToken = new URLSearchParams(location.hash.slice(1)).get('table');
  window.addEventListener('hashchange',() => {
    if (new URLSearchParams(location.hash.slice(1)).get('table') !== tableToken) location.reload();
  });
  if (tableToken) document.addEventListener('click',event => {
    const link = event.target.closest('a[href="#top"],a[href="#main"]');
    if (!link || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target) return;
    event.preventDefault();
    if (link.hash === '#main') {
      target.tabIndex = -1;
      target.focus({ preventScroll:true });
    }
    target.scrollIntoView({ block:'start' });
  });
  void loadGuestMenu();
  void loadMenuWelcome();
}
if (page === 'games') {
  void rpc('game_price_list',{}, {token:null,cache:'no-store'}).then(prices => {
    for (const kind of ['snooker','ps5']) {
      const output = document.querySelector('[data-game-prices="' + kind + '"]');
      if (!output) continue;
      const matching = prices.filter(rate => kind === 'snooker' ? rate.kind === 'snooker' : rate.kind.startsWith('ps5_'));
      output.innerHTML = matching.length ? matching.map(rate => '<p><strong>' + text(rate.name) + '</strong> · ' + text(money.format(rate.price)) + '</p>').join('') : '<p>Ask the Game House attendant for current rates.</p>';
    }
  }).catch(() => {});
}
if (page === 'gallery') {
  setupGuestGalleryViewer();
  void loadGuestGallery();
}
if (page === 'receipt') {
  window.addEventListener('hashchange',() => location.reload());
  void loadCustomerReceipt();
}
if (page === 'staff') void staffDashboard();
