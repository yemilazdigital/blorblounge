import config from './config.js';

const page = document.body.dataset.page;
const select = (selector) => document.querySelector(selector);
const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' });
const moment = new Intl.DateTimeFormat('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' });
const localDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const text = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const notConfigured = 'Online services are being set up.';
let session = null;

async function api(path, { method = 'GET', body, token = session?.access_token, signal } = {}) {
  if (!config.url || !config.key) throw new Error(notConfigured);
  const headers = { apikey: config.key };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(config.url + path, { method, headers, body: JSON.stringify(body), signal });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new Error(problem.msg || problem.message || problem.error_description || 'The request could not be completed.');
  }
  if (response.status !== 204) return response.json();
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
    status.textContent = '';
    try {
      await action(Object.fromEntries(new FormData(form)));
    } catch (error) {
      console.error(error);
      status.textContent = error instanceof TypeError ? 'Connection interrupted. Please try again.' : error.message;
    } finally {
      button.disabled = false;
    }
  });
}

if (page === 'home') {
  const form = select('#reservation');
  const status = form.querySelector('.status');
  form.elements.visit_date.min = localDay();
  submit(form, status, async (data) => {
    status.textContent = 'Sending request...';
    await rpc('request_table', {
      guest: data.guest_name, contact: data.phone, day: data.visit_date,
      slot: data.visit_time, guests: Number(data.party_size), message: data.notes
    }, { token: null });
    form.reset();
    status.textContent = 'Request received. Our team will call to confirm your table.';
  });
}

if (page === 'menu') {
  const menu = select('#menu');
  const guestPrice = new Intl.NumberFormat('en-NG', {
    style: 'currency', currency: 'NGN', trailingZeroDisplay: 'stripIfInteger'
  });
  try {
    const [categories, items] = await Promise.all([
      rows('menu_categories', 'order=id'), rows('menu_items', 'available=eq.true&order=name')
    ]);
    menu.innerHTML = '<div class="menu-controls">' +
      '<div class="menu-search-field"><label for="menu-search">Search food and drinks</label>' +
      '<input id="menu-search" type="search" placeholder="Search food and drinks" autocomplete="off"></div>' +
      '<nav class="menu-links" aria-label="Filter by category">' +
      [{ id: 'all', name: 'All items' }, ...categories].map((category) =>
        '<button type="button" data-category="' + text(category.id) + '" aria-pressed="' +
        (category.id === 'all') + '">' + text(category.name) + '</button>'
      ).join('') + '</nav></div><p class="menu-summary" role="status"></p><div class="menu-results"></div>';

    const search = select('#menu-search');
    const results = select('.menu-results');
    const summary = select('.menu-summary');
    const filters = select('.menu-links');
    let active = 'all';

    function renderMenu() {
      const query = search.value.trim().toLocaleLowerCase();
      const groups = categories
        .filter((category) => active === 'all' || String(category.id) === active)
        .map((category) => ({
          name: category.name,
          items: items.filter((item) => item.category_id === category.id &&
            [item.name, item.description, category.name].join(' ').toLocaleLowerCase().includes(query))
        }))
        .filter((group) => group.items.length);

      const count = groups.reduce((total, group) => total + group.items.length, 0);
      summary.textContent = query && count ? count + (count === 1 ? ' item found' : ' items found') : '';
      summary.hidden = !summary.textContent;
      if (!count) {
        const title = query ? 'No items match your search.' : 'Menu items coming soon.';
        const details = query ? 'Try a different search or select another category.' :
          'Please ask a member of staff for the available items and prices.';
        results.innerHTML = '<div class="menu-empty" role="status"><h2>' + title +
          '</h2><p>' + details + '</p></div>';
        return;
      }
      results.innerHTML = groups.map((group) =>
        '<section class="menu-category"><h2>' + text(group.name) + '</h2><ul class="menu-items">' +
        group.items.map((item) => '<li class="menu-item"><div><h3>' + text(item.name) + '</h3>' +
          (item.description ? '<p>' + text(item.description) + '</p>' : '') +
          '</div><strong class="menu-price">' + guestPrice.format(item.price) + '</strong></li>').join('') +
        '</ul></section>'
      ).join('');
    }

    filters.addEventListener('click', (event) => {
      const category = event.target.closest('button[data-category]');
      if (!category) return;
      active = category.dataset.category;
      for (const control of filters.children) control.setAttribute('aria-pressed', String(control === category));
      category.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      renderMenu();
    });
    search.addEventListener('input', renderMenu);
    renderMenu();
  } catch (error) {
    console.error(error);
    menu.innerHTML = '<div class="menu-empty" role="status"><h2>The online menu is temporarily unavailable.</h2>' +
      '<p>Ask a member of staff or call <a href="tel:+2347025479682">0702 547 9682</a> for today’s menu.</p></div>';
  } finally {
    menu.setAttribute('aria-busy', 'false');
  }
}
const button = (label, extra = '') => '<button class="button" ' + extra + '>' + text(label) + '</button>';
const input = (label, name, attributes = '') => '<label>' + text(label) + '<input name="' + name + '" ' + attributes + '></label>';
const option = (value, label) => '<option value="' + text(value) + '">' + text(label) + '</option>';
const dropdown = (label, name, options) => '<div class="field"><label for="field-' + name + '">' + text(label) + '</label><select id="field-' + name + '" name="' + name + '" required><option value="">Select</option>' + options.join('') + '</select></div>';
const table = (columns, entries) => entries.length ? '<div class="table-wrap"><table><thead><tr>' +
  columns.map((name) => '<th scope="col">' + text(name) + '</th>').join('') +
  '</tr></thead><tbody>' + entries.map((entry) => '<tr>' + entry.map((cell) => '<td>' + cell + '</td>').join('') + '</tr>').join('') +
  '</tbody></table></div>' : '<p>No records to show.</p>';
const dateField = (label, name) => input(label, name, 'type="date" required value="' + localDay() + '"');
const nameField = () => input('Name', 'name', 'maxlength="100" required');
const notesField = () => '<label>Notes <span>(optional)</span><textarea name="notes" maxlength="500" rows="2"></textarea></label>';

async function staffDashboard() {
  const login = select('#login');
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
  const panel = select('#panel');
  const tabs = select('#tabs');
  const logout = select('#logout');
  const dashboard = select('#dashboard');
  let profile, current, generation = 0;
  const manager = () => profile.role === 'manager' || profile.role === 'admin';
  const admin = () => profile.role === 'admin';
  const form = (id, fields, label) => '<form id="' + id + '">' + fields + button(label, 'type="submit"') + '</form>';
  const action = (id, label, data = '') => button(label, 'type="button" data-action="' + id + '" ' + data);
  const record = (id) => 'data-id="' + text(id) + '"';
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
      status.textContent = '';
      try { await handler(control.dataset); }
      catch (error) { status.textContent = error.message; }
      finally { control.disabled = false; }
    };
  };
  const recent = (order = 'id.desc') => 'order=' + order + '&limit=100';
  const getOpenShift = async () => {
    const [shift] = await rows('shifts', 'staff_id=eq.' + profile.id + '&clock_out=is.null&limit=1');
    return shift;
  };
  const dutyCard = (shift) => '<div class="duty-card"><div><span class="duty-badge">' +
    (shift ? 'On duty' : 'Off duty') + '</span><h3>Current shift</h3><p>' +
    (shift ? 'Checked in at ' + moment.format(new Date(shift.clock_in)) : 'Your shift starts when you check in.') +
    '</p></div>' + action(shift ? 'clock_out' : 'clock_in', shift ? 'Check out' : 'Check in') + '</div>';
  const handleShift = async ({ action: name }) => {
    const view = current;
    await rpc(name, {});
    if (current === view && session) await show(view, name === 'clock_in' ? 'You are checked in.' : 'You are checked out.');
  };
  const views = {
    async Overview() {
      const shift = await getOpenShift();
      const shortcuts = [
        ['Sales','Record a sale','Enter a payment under the registered waitress.'],
        ['Attendance','View shifts','Review your check-in and check-out history.']
      ];
      if (manager()) shortcuts.push(['Inventory','Manage stock','Check quantities and record stock movements.']);
      if (admin()) shortcuts.push(['Menu','Update the menu','Add items, change prices, or hide sold-out dishes.']);
      panel.innerHTML = '<h2>Overview</h2>' + dutyCard(shift) + '<div class="team-shortcuts">' +
        shortcuts.map(([view,title,description]) => '<div class="team-shortcut"><h3>' + text(title) + '</h3><p>' +
          text(description) + '</p>' + action('open', title, 'data-view="' + view + '"') + '</div>').join('') + '</div>';
      onActions((data) => data.action === 'open' ? show(data.view) : handleShift(data));
    },
    async Sales() {
      const [waitresses, sales] = await Promise.all([
        rows('waitresses', 'active=eq.true&order=name'),
        rows('sales', 'select=*,waitresses(name)&' + recent('created_at.desc'))
      ]);
      panel.innerHTML = '<h2>Record a sale</h2>' + (waitresses.length ? form('sale',
        dropdown('Waitress', 'waitress_id', waitresses.map((w) => option(w.id, w.name))) +
        '<div class="form-row">' + input('Amount (NGN)', 'amount', 'type="number" inputmode="decimal" min="0.01" max="9999999999.99" step="0.01" required') +
        dropdown('Payment method', 'payment', ['Cash','Transfer','POS','Other'].map((p) => option(p,p))) +
        dateField('Sale date', 'sale_date') + '</div>' + notesField(), 'Save sale') :
        '<p>A manager or admin must register a waitress before staff can save sales.</p>') +
        '<h3>Recent sales</h3>' + table(['Date','Waitress','Amount','Payment','Status'], sales.map((s) => [
          text(s.sale_date), text(s.waitresses?.name), money.format(s.amount), text(s.payment),
          s.voided ? 'Voided' : manager() ? action('void', 'Void sale', record(s.id)) : 'Recorded'
        ]));
      if (waitresses.length) {
        const saleId = crypto.randomUUID();
        register('sale', async (data) => {
          try { await insert('sales', { ...data, id: saleId }); }
          catch (error) {
            const [saved] = await rows('sales', 'select=waitress_id,amount,payment,sale_date,notes&id=eq.' + saleId);
            if (!saved) throw error;
            if (String(saved.waitress_id) !== data.waitress_id || Number(saved.amount) !== Number(data.amount) ||
                saved.payment !== data.payment || saved.sale_date !== data.sale_date || saved.notes !== data.notes) {
              return 'The original sale was already saved. Check recent sales before recording another.';
            }
          }
        }, 'Sale saved.');
      }
      onActions(async ({ id }) => {
        if (!window.confirm('Void this sale? It will be excluded from revenue.')) return;
        await update('sales', id, { voided: true });
        await show(current, 'Sale voided.');
      });
    },
    async Attendance() {
      const [shift, shifts] = await Promise.all([
        getOpenShift(),
        rows('shifts', 'select=*,staff_profiles(name)&' + recent('clock_in.desc'))
      ]);
      panel.innerHTML = '<h2>Staff attendance</h2>' + dutyCard(shift) +
        '<h3>Recent shifts</h3>' + table(['Staff member','Checked in','Checked out'], shifts.map((entry) => [
          text(entry.staff_profiles?.name || profile.name), moment.format(new Date(entry.clock_in)),
          entry.clock_out ? moment.format(new Date(entry.clock_out)) : 'On duty'
        ]));
      onActions(handleShift);
    },
    async Reservations() {
      const list = await rows('reservations', 'order=visit_date.asc,visit_time.asc&or=(status.eq.pending,visit_date.gte.' + localDay() + ')&limit=100');
      panel.innerHTML = '<h2>Table reservations</h2>' + table(['Visit','Guest','Phone','Guests','Notes','Status'], list.map((r) => [
        text(r.visit_date + ' ' + r.visit_time.slice(0,5)), text(r.guest_name),
        '<a href="tel:' + text(r.phone.replace(/[^+0-9]/g,'')) + '">' + text(r.phone) + '</a>',
        text(r.party_size), text(r.notes), text(r.status) + ' ' +
          (r.status === 'pending' ? action('confirmed','Confirm',record(r.id)) + action('declined','Decline',record(r.id)) :
            r.status === 'confirmed' ? action('cancelled','Cancel booking',record(r.id)) : '')
      ]));
      onActions(async ({ action: next, id }) => {
        await update('reservations', id, { status: next });
        await show(current, 'Reservation updated. Call the guest with the decision.');
      });
    },
    async Waitresses() {
      const list = await rows('waitresses', 'order=name');
      panel.innerHTML = '<h2>Waitress register</h2>' + form('waitress', nameField(), 'Register waitress') +
        table(['Name','Status','Actions'], list.map((w) => [
          text(w.name), w.active ? 'Active' : 'Inactive', action('rename','Rename',record(w.id)) + ' ' +
            action(w.active ? 'deactivate' : 'activate', w.active ? 'Deactivate' : 'Activate', record(w.id))
        ]));
      register('waitress', ({ name }) => insert('waitresses', { name: name.trim() }), 'Waitress registered.');
      onActions(async ({ action: change, id }) => {
        if (change === 'rename') {
          const name = window.prompt('Waitress name', list.find((w) => String(w.id) === id)?.name);
          if (!name?.trim()) return;
          await update('waitresses', id, { name: name.trim() });
        } else await update('waitresses', id, { active: change === 'activate' });
        await show(current, 'Waitress updated.');
      });
    },
    async Inventory() {
      const [stock, movements] = await Promise.all([
        rows('inventory', 'order=name'), rows('stock_movements', 'select=*,inventory(name)&' + recent())
      ]);
      panel.innerHTML = '<h2>Inventory</h2><div class="stock-summary">' +
        '<h3>Stock on hand</h3><label for="stock-search">Find a stock item</label>' +
        '<input id="stock-search" type="search" placeholder="Search by item or unit" autocomplete="off">' +
        '<div id="stock-results"></div></div><div class="stock-tools">' +
        (stock.length ? '<section><h3>Adjust stock</h3>' + form('adjust-stock',
          dropdown('Item','item',stock.map((item) => option(item.id,item.name + ' (' + item.unit + ')'))) +
          dropdown('Movement','direction',[option('in','Stock in'),option('out','Stock out')]) +
          input('Quantity','change','type="number" inputmode="decimal" min="0.001" max="999999999.999" step="0.001" required') +
          input('Reason','note','maxlength="200" required'), 'Save adjustment') + '</section>' : '') +
        '<section><h3>Add a stock item</h3>' + form('add-stock', nameField() +
          input('Unit', 'unit', 'placeholder="bottles, kg, packs" maxlength="30" required'), 'Add stock item') + '</section></div>' +
        '<h3>Recent stock movements</h3>' + table(['Time','Item','Change','Balance','Reason'], movements.map((m) => [
          moment.format(new Date(m.created_at)),text(m.inventory?.name),text(m.delta),text(m.balance),text(m.reason)
        ]));
      const search = select('#stock-search');
      const results = select('#stock-results');
      function renderStock() {
        const query = search.value.trim().toLocaleLowerCase();
        const matches = stock.filter((item) => (item.name + ' ' + item.unit).toLocaleLowerCase().includes(query));
        results.innerHTML = table(['Item','On hand','Unit',''], matches.map((item) => [
          text(item.name),'<strong>' + text(item.quantity) + '</strong>',text(item.unit),action('adjust','Adjust',record(item.id))
        ]));
      }
      search.addEventListener('input', renderStock);
      renderStock();
      onActions(({ id }) => {
        const editor = select('#adjust-stock');
        editor.elements.namedItem('item').value = id;
        editor.elements.direction.focus();
      });
      register('add-stock', ({ name,unit }) => insert('inventory',{ name:name.trim(),unit:unit.trim() }), 'Stock item created.');
      if (stock.length) register('adjust-stock', ({ item,change,direction,note }) =>
        rpc('adjust_stock',{ item:Number(item),change:Number(change) * (direction === 'out' ? -1 : 1),note }), 'Stock adjusted.');
    },
    async Reports() {
      panel.innerHTML = '<h2>Daily business report</h2>' + form('report',dateField('Business date (Ibadan)','day'),'Run report') + '<div id="report-results" aria-live="polite"></div>';
      const run = async ({ day }) => {
        const report = await rpc('daily_report',{ day });
        const metrics = [['Revenue',money.format(report.revenue)],['Sales',report.sales],['Voided sales',report.voids],
          ['Confirmed reservations',report.reservations],['Staff shifts started', report.shifts]];
        select('#report-results').innerHTML = '<h3>' + text(day) + '</h3><div class="cards">' +
          metrics.map(([label,value]) => '<div class="card">' + text(label) + '<strong>' + text(value) + '</strong></div>').join('') +
          '</div><h3>Sales by waitress</h3>' + table(['Waitress','Sales','Revenue'],report.waitresses.map((w) => [
            text(w.name),text(w.sales),money.format(w.revenue)
          ]));
      };
      submit(select('#report'), status, run);
    },
    async Audit() {
      const [entries, people] = await Promise.all([rows('audit_log',recent()), rows('staff_profiles','select=id,name')]);
      const names = new Map(people.map((person) => [person.id,person.name]));
      panel.innerHTML = '<h2>Audit trail</h2>' + table(['Time','Changed by','Record','Action','Details'], entries.map((entry) => [
        moment.format(new Date(entry.created_at)), text(names.get(entry.actor) || (entry.actor ? 'Account' : 'Public or setup')),
        text(entry.entity.replaceAll('_',' ') + ' #' + entry.record_id), text(entry.action),
        '<details><summary>View changes</summary><pre>' + text(JSON.stringify({ before:entry.before_record, after:entry.after_record },null,2)) + '</pre></details>'
      ]));
    },
    async Menu() {
      const [categories, items] = await Promise.all([rows('menu_categories','order=id'),rows('menu_items','order=name')]);
      panel.innerHTML = '<h2>Manage menu</h2><p><a href="/menu-qr.svg" download="bilorb-menu-qr.svg">Download table menu QR code</a></p>' + form('category',nameField(),'Add category') +
        '<h3 id="menu-heading">Add a menu item</h3>' + form('item',
          dropdown('Category','category_id',categories.map((category) => option(category.id,category.name))) +
          nameField() + input('Description','description','maxlength="500"') +
          input('Price (NGN)','price','type="number" min="0" max="9999999999.99" step="0.01" required') +
          '<label class="check"><input name="available" type="checkbox" checked> Show on guest menu</label>', 'Save menu item') +
        table(['Item','Price','Visibility',''],items.map((item) => [
          text(item.name),money.format(item.price),item.available ? 'Visible' : 'Hidden',action('edit','Edit',record(item.id))
        ]));
      register('category',({ name }) => insert('menu_categories',{ name:name.trim() }),'Category added.');
      let selected;
      register('item',async (data) => {
        const item = { ...data, name:data.name.trim(), available:data.available === 'on' };
        if (selected) await update('menu_items',selected,item);
        else await insert('menu_items',item);
      },'Menu item saved.');
      onActions(({ id }) => {
        const item = items.find((row) => String(row.id) === id);
        selected = item.id;
        const editor = select('#item');
        for (const key of ['category_id','name','description','price']) editor.elements[key].value = item[key];
        editor.elements.available.checked = item.available;
        select('#menu-heading').textContent = 'Edit ' + item.name;
        editor.elements.name.focus();
      });
    },
    async Access() {
      const people = await rows('staff_profiles', 'order=name');
      panel.innerHTML = '<h2>Staff accounts</h2><p>Create and confirm the sign-in account in Supabase first.</p>' +
        form('staff-profile', input('Work email','work_email','type="email" required') +
          input('Name','display_name','maxlength="100" required') +
          dropdown('Role','access_role',['staff','manager','admin'].map((r) => option(r,r))), 'Register staff account') +
        table(['Name','Role',''],people.map((p) => [
          text(p.name),text(p.role),p.id === profile.id ? 'Your account' : action('role','Change role',record(p.id))
        ]));
      register('staff-profile', (data) => rpc('register_staff',data), 'Staff account registered.');
      onActions(async ({ id }) => {
        const person = people.find((p) => p.id === id);
        const role = window.prompt('Choose staff, manager, or admin',person.role)?.trim().toLowerCase();
        if (!role) return;
        if (!['staff','manager','admin'].includes(role)) throw new Error('Choose staff, manager, or admin.');
        await update('staff_profiles',id,{ role });
        await show(current,'Role updated.');
      });
    }
  };
  async function show(view, message = '') {
    const request = ++generation;
    current = view;
    for (const tab of tabs.querySelectorAll('[data-view]')) tab.setAttribute('aria-pressed',String(tab.dataset.view === view));
    tabs.inert = true;
    panel.onclick = null;
    status.textContent = message;
    panel.textContent = 'Loading...';
    try { await views[view](); }
    catch (error) { panel.textContent = ''; status.textContent = error.message; }
    finally { if (request === generation) tabs.inert = false; }
  }

  submit(login,status,async ({ email,password }) => {
    const auth = await api('/auth/v1/token?grant_type=password',{ method:'POST',body:{ email,password },token:null });
    const [account] = await rows('staff_profiles','id=eq.' + auth.user.id,{ token:auth.access_token });
    if (!account) throw new Error('This account needs a staff profile. Contact your administrator.');
    profile = account;
    session = auth;
    login.reset();
    login.hidden = true;
    logout.hidden = false;
    dashboard.hidden = false;
    select('#identity').textContent = profile.name + ' · ' + profile.role;
    const groups = [['Daily work',['Overview','Sales','Attendance','Reservations']]];
    if (manager()) groups.push(['Management',['Waitresses','Inventory','Reports','Audit']]);
    if (admin()) groups.push(['Administration',['Menu','Access']]);
    tabs.innerHTML = groups.map(([label,views]) => '<div class="team-nav-group"><p>' + label + '</p>' +
      views.map((view) => '<button type="button" data-view="' + view + '">' + view + '</button>').join('') + '</div>').join('');
    tabs.onclick = (event) => { if (event.target.dataset.view) void show(event.target.dataset.view); };
    await show('Overview');
  });
  logout.addEventListener('click',async () => {
    logout.disabled = true;
    const token = session?.access_token;
    session = null;
    login.hidden = false;
    dashboard.hidden = true;
    logout.hidden = true;
    select('#identity').textContent = '';
    status.textContent = 'Signed out.';
    try { await api('/auth/v1/logout',{ method:'POST',token }); }
    catch (error) { console.error(error); }
    finally { logout.disabled = false; }
  });
}

if (page === 'staff') void staffDashboard();
