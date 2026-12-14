// Reviactyl billing panel: a dependency-free single-page client for the /api endpoints.
// Sessions are HttpOnly cookies, so this script cannot read them. Remove the token that older
// versions kept in localStorage, where any script on the page could have read it.
try {
  localStorage.removeItem('reviactyl.token');
} catch {
  /* storage unavailable: nothing to clean up */
}

const state = {
  view: 'loading', // 'loading' | 'setup' | 'login' | 'register' | 'dashboard'
  signedIn: false,
  user: null,
  plans: [],
  subscription: null,
  invoices: [],
  cycle: 'monthly',
  editingPlanId: null,
  adminInvoices: [],
  customers: [],
  eggs: [],
  eggsError: null,
  eggChoice: {}, // plan ID -> the egg the customer picked on the account page
  report: null, // admin overview numbers
  audit: [], // recent admin changes
  staffList: [], // staff accounts
  adminSection: 'overview',
  tempPassword: null,
  nodes: [],
  nodesError: null,
  nodesLoading: false,
  accountSection: 'overview', // 'overview' | 'plans' | 'invoices'
  selectedNodeId: null,
  coupon: '', // the code the customer is checking or buying with
  couponPreviews: {}, // 'planId:cycle' -> preview or { error }
  adminCoupons: [],
  editingCouponId: null,
  busy: false,
};

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
// Which page this is: 'index' (plans), 'login', 'account' (customer billing) or 'admin' (billing administration).
const PAGE = document.body.dataset.page || 'index';

// --- helpers -----------------------------------------------------------------

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const money = (cents) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);

const shortDate = (ts) =>
  new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

const STATUS_BADGE = {
  active: 'ok',
  frozen: 'muted',
  sold_out: 'warn',
  unavailable: 'muted',
};

function toast(message, kind = 'info') {
  toastEl.textContent = message;
  toastEl.className = `toast show ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (toastEl.className = 'toast'), 3800);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  // 401 from these means a wrong password or code, not an expired session.
  const credentialCheck = ['/api/auth/login', '/api/auth/register', '/api/auth/login/verify', '/api/account/2fa/disable', '/api/account/2fa/recovery-codes'];
  if (res.status === 401 && !credentialCheck.includes(path)) {
    signOut(false);
    throw new Error('Your session has expired. Please sign in again.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function run(action, successMessage) {
  if (state.busy) return;
  state.busy = true;
  try {
    await action();
    if (successMessage) toast(successMessage, 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.busy = false;
    await load();
  }
}

// --- loading --------------------------------------------------------------------

async function load() {
  if (PAGE === 'index') return render();
  if (PAGE === 'plans') return loadIndex();
  if (PAGE === 'login') return loadLogin();
  return loadPanel();
}

/** The sign-in page that returns to this page afterwards. */
function loginUrl() {
  return `login?next=${encodeURIComponent(PAGE === 'admin' ? 'admin' : 'account')}`;
}

/** Account and admin pages: they need a signed-in account of the right kind. */
async function loadPanel() {
  try {
    const [me, plans, sub, invoices] = await Promise.all([
      api('GET', '/api/me'),
      api('GET', '/api/plans'),
      api('GET', '/api/subscription'),
      api('GET', '/api/invoices'),
    ]);
    if (PAGE === 'admin' && !isStaff(me.user)) return goTo('account');
    Object.assign(state, {
      view: 'dashboard',
      accountSection: ['plans', 'invoices'].includes(location.pathname.split('/')[2]) ? location.pathname.split('/')[2] : 'overview',
      signedIn: true,
      user: me.user,
      plans: plans.plans,
      subscription: sub.subscription,
      invoices: invoices.invoices,
    });
    // A large panel can take a while to list its locations, so the page does not wait for them.
    state.nodesLoading = true;
    loadNodes();
    // Admin data is requested together, so the admin page fills in one round trip instead of eight.
    if (PAGE === 'admin' && isStaff(state.user) && !state.user.twoFactorRequired) {
      const fromHash = location.hash.slice(1);
      if (ADMIN_SECTIONS.some(([key]) => key === fromHash)) state.adminSection = fromHash;
      const [report, audit, staff, adminInvoices, coupons, customers, settings, eggs] = await Promise.all([
        api('GET', '/api/admin/report'),
        api('GET', '/api/admin/audit'),
        api('GET', '/api/admin/staff'),
        api('GET', '/api/admin/invoices'),
        api('GET', '/api/admin/coupons'),
        api('GET', '/api/admin/customers'),
        api('GET', '/api/admin/settings'),
        api('GET', '/api/admin/eggs').then(
          (r) => ({ eggs: r.eggs, error: null }),
          (err) => ({ eggs: [], error: err.message })
        ),
      ]);
      state.report = report.report;
      state.audit = audit.entries;
      state.staffList = staff.staff;
      state.adminInvoices = adminInvoices.invoices;
      state.adminCoupons = coupons.coupons;
      state.customers = customers.customers;
      state.settings = settings;
      state.eggs = eggs.eggs;
      state.eggsError = eggs.error;
    }
    if (state.subscription) state.cycle = state.subscription.cycle;
  } catch (err) {
    toast(err.message, 'error');
    return goTo(loginUrl());
  }
  render();
}

function goTo(url) {
  location.href = url;
  return undefined;
}

/** Plans page: anyone can read the plans; buying needs an account. */
async function loadIndex() {
  state.signedIn = await checkSignedIn();
  try {
    state.plans = (await api('GET', '/api/plans')).plans;
  } catch (err) {
    toast(err.message, 'error');
  }
  render();
}

/** Sign-in page: first run creates the administrator; otherwise sign in or create an account. */
async function loadLogin() {
  try {
    const setup = await api('GET', '/api/setup');
    if (setup.needsSetup) {
      state.view = 'setup';
      return render();
    }
  } catch {
    /* server unreachable: fall through to sign-in, which will show the error */
  }
  state.view = state.view === 'register' ? 'register' : 'login';
  render();
}

/** Stores the session, then sends the user to the page they asked for (or the right home page). */
async function enterPanel() {
  const { user } = await api('GET', '/api/me');
  const next = new URLSearchParams(location.search).get('next');
  const target = next ? next.replace(/\.html$/, '') : null;
  const safe = target && ['account', 'admin', 'plans'].includes(target) ? target : null;
  goTo(safe ?? (isStaff(user) ? 'admin' : 'account'));
}

/** First sign-in step: the password. Moves to the code step when two-factor sign-in is on. */
async function signIn(data) {
  if (state.busy) return;
  state.busy = true;
  try {
    const result = await api('POST', '/api/auth/login', { email: data.email, password: data.password });
    if (result.needsCode) {
      state.busy = false;
      state.challenge = result.challenge;
      state.view = 'login-code';
      return render();
    }
    toast('Signed in.', 'success');
    return await enterPanel();
  } catch (err) {
    toast(err.message, 'error');
    state.busy = false;
  }
  return undefined;
}

async function authenticate(request, message) {
  if (state.busy) return;
  state.busy = true;
  try {
    await request();
    toast(message, 'success');
    await enterPanel();
  } catch (err) {
    toast(err.message, 'error');
    state.busy = false;
  }
}

/** Whether this browser holds a valid session. Only the server can say: the cookie is HttpOnly. */
async function checkSignedIn() {
  try {
    return (await fetch('/api/me', { credentials: 'same-origin' })).ok;
  } catch {
    return false;
  }
}

function signOut(callServer = true) {
  if (callServer) api('POST', '/api/auth/logout').catch(() => {});
  state.signedIn = false;
  if (PAGE === 'account' || PAGE === 'admin') return goTo('/');
  Object.assign(state, { user: null, subscription: null, invoices: [], plans: [], editingPlanId: null, view: 'login' });
  render();
}

// --- views ---------------------------------------------------------------------

function render() {
  if (PAGE === 'index') app.innerHTML = infoView();
  else if (PAGE === 'plans') app.innerHTML = plansPageView();
  else if (state.view === 'loading') app.innerHTML = '<main class="login"><p class="muted">Loading…</p></main>';
  else if (state.view === 'setup') app.innerHTML = setupView();
  else if (state.view === 'login') app.innerHTML = loginView();
  else if (state.view === 'login-code') app.innerHTML = loginCodeView();
  else if (state.view === 'register') app.innerHTML = registerView();
  else app.innerHTML = dashboardView();
  if (PAGE === 'account' && location.hash.length > 1) {
    try {
      document.querySelector(location.hash)?.scrollIntoView();
    } catch {
      // A hash that is not a plain id is ignored.
    }
  }
}

function setupView() {
  return `
    <main class="login">
      <form class="card login-card" data-form="setup">
        <div class="brand">Reviactyl</div>
        <h1>Create the administrator</h1>
        <p class="muted small">This account manages plans. It is the only account created during setup; customers register themselves afterwards.</p>
        <label>Name<input name="name" autocomplete="name" required maxlength="80"></label>
        <label>Email<input name="email" type="email" autocomplete="username" required></label>
        <label>Password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
        <label>Confirm password<input name="confirm" type="password" autocomplete="new-password" minlength="8" required></label>
        <button class="btn primary block" type="submit">Create administrator</button>
      </form>
    </main>`;
}

function loginView() {
  return `
    <main class="login">
      <form class="card login-card" data-form="login">
        <div class="brand">Reviactyl</div>
        <h1>Sign in to billing</h1>
        <label>Email<input name="email" type="email" autocomplete="username" required></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
        <button class="btn primary block" type="submit">Sign in</button>
        <p class="muted small center">New customer? <a href="#" data-action="show-register">Create an account</a></p>
      </form>
    </main>`;
}

function loginCodeView() {
  return `
    <main class="login">
      <form class="card login-card" data-form="login-code">
        <div class="brand">Reviactyl</div>
        <h1>Enter your code</h1>
        <p class="muted small">Enter the 6-digit code from your authenticator app. You can also use one of your recovery codes.</p>
        <label>Code<input name="code" inputmode="text" autocomplete="one-time-code" required maxlength="20"></label>
        <button class="btn primary block" type="submit">Continue</button>
        <p class="muted small center"><a href="#" data-action="show-login">Start over</a></p>
      </form>
    </main>`;
}

function registerView() {
  return `
    <main class="login">
      <form class="card login-card" data-form="register">
        <div class="brand">Reviactyl</div>
        <h1>Create your account</h1>
        <label>Name<input name="name" autocomplete="name" required maxlength="80"></label>
        <label>Email<input name="email" type="email" autocomplete="username" required></label>
        <label>Password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
        <button class="btn primary block" type="submit">Create account</button>
        <p class="muted small center">Already registered? <a href="#" data-action="show-login">Sign in</a></p>
      </form>
    </main>`;
}

/** Top navigation for the public pages. */
function siteNav(active) {
  const account = state.signedIn
    ? '<a class="btn small ghost" href="account">My billing</a>'
    : '<a class="btn small primary" href="login">Sign in</a>';
  return `
    <nav class="site-nav">
      <div class="site-nav-inner">
        <a class="logo" href="/"><span class="logo-mark">R</span>Reviactyl</a>
        <div class="site-links">
          <a href="plans" class="${active === 'plans' ? 'active' : ''}">Plans</a>
          <a href="/#how" class="hide-mobile ${active === 'home' ? 'active' : ''}">How it works</a>
          ${account}
        </div>
      </div>
    </nav>`;
}

const SITE_FOOTER = '<footer class="site-footer">Reviactyl billing · Game server hosting</footer>';

/** Front page: what the service is, how it works, and where to start. */
function infoView() {
  const start = state.signedIn
    ? '<a class="btn primary large" href="account">Go to my billing</a>'
    : '<a class="btn primary large" href="login?next=account">Create an account</a>';
  return `
    ${siteNav('home')}
    <header class="hero">
      <span class="eyebrow">Game server hosting · billed simply</span>
      <h1>Your game server,<br><span class="accent">billed without the fuss</span></h1>
      <p class="hero-lead">Pick a plan and pay. Your server is created on the panel automatically with the plan's memory, disk and CPU, and renews on its own.</p>
      <div class="hero-actions">${start}<a class="btn large" href="plans">See plans</a></div>
      <div class="hero-points">
        <span>Weekly, monthly or yearly billing</span>
        <span>Automatic renewals</span>
        <span>Discount and top-up codes</span>
        <span>Pick a location, or let us choose</span>
      </div>
    </header>

    <section class="section" id="how">
      <div class="section-eyebrow">How it works</div>
      <h2 class="section-title">From sign-up to a running server</h2>
      <p class="section-lead">Four steps, and nothing to set up on your side.</p>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h3>Choose a plan</h3>
          <p>Pick a plan and a billing cycle: weekly, monthly or yearly. Longer cycles are usually cheaper per month.</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h3>Pick a location</h3>
          <p>Choose a location with room for your plan, or let us pick one for you. Add a coupon code if you have one.</p>
        </div>
        <div class="step">
          <div class="step-num">3</div>
          <h3>Pay the invoice</h3>
          <p>Invoices are paid from your account balance. Top it up with a credit code, and your server is created straight away.</p>
        </div>
        <div class="step">
          <div class="step-num">4</div>
          <h3>Play</h3>
          <p>Your plan renews automatically. A renewal that is not paid in time suspends the server until it is.</p>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-eyebrow">Good to know</div>
      <h2 class="section-title">Clear rules, no surprises</h2>
      <div class="steps">
        <div class="step">
          <h3>Changing plans</h3>
          <p>Upgrades are prorated and apply once paid. Downgrades take effect at the end of the period you have paid for.</p>
        </div>
        <div class="step">
          <h3>Credit</h3>
          <p>Credit from top-up codes is applied to your invoices automatically, including invoices that are already waiting.</p>
        </div>
        <div class="step">
          <h3>Cancelling</h3>
          <p>Cancelling keeps your plan running until the end of the period you have paid for. Your files stay on the server.</p>
        </div>
      </div>
    </section>

    <section class="section" style="padding-top:0">
      <div class="cta-band">
        <div>
          <h2>Ready to start?</h2>
          <p class="muted">Create an account in a minute and buy your first plan.</p>
        </div>
        ${start}
      </div>
    </section>
    ${SITE_FOOTER}`;
}

/** Plans page: prices by billing cycle, features, and how to buy. */
function plansPageView() {
  const signedIn = state.signedIn;
  const cycle = state.cycle;
  const cards = state.plans
    .map((plan) => {
      const price = plan[PRICE_KEY[cycle]];
      const badge = plan.statusText
        ? `<span class="badge ${STATUS_BADGE[plan.status] ?? 'muted'}">${esc(plan.statusText)}</span>`
        : '';
      const buy = signedIn
        ? `<a class="btn primary block" href="account">Buy in my account</a>`
        : `<a class="btn primary block" href="login?next=account">Sign in to buy</a>`;
      return `
        <article class="plan ${plan.purchasable ? '' : 'on-hold'}">
          <div class="plan-head"><h3>${esc(plan.name)}</h3>${badge}</div>
          <div class="price">${price == null ? '<span class="muted">Not offered</span>' : `${money(price)}<span class="muted"> / ${CYCLE_SHORT[cycle]}</span>`}</div>
          <p class="plan-spec">${(plan.memoryMb / 1024).toFixed(1)} GB memory · ${(plan.diskMb / 1024).toFixed(1)} GB disk · ${plan.cpuPct}% CPU</p>
          <ul>${plan.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
          ${price == null || !plan.purchasable ? '' : buy}
        </article>`;
    })
    .join('');
  const labels = { weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly · save 20%' };
  const toggle = ['weekly', 'monthly', 'yearly']
    .map((c) => `<button class="seg ${cycle === c ? 'on' : ''}" data-action="cycle" data-cycle="${c}">${labels[c]}</button>`)
    .join('');

  return `
    ${siteNav('plans')}
    <header class="hero" style="padding-bottom:20px">
      <span class="eyebrow">Plans</span>
      <h1 style="margin-top:18px">Pick the server that fits</h1>
      <p class="hero-lead">Prices are per billing period. Your server is created on the panel as soon as payment is received.</p>
      <div class="seg-group" style="margin-top:28px">${toggle}</div>
    </header>
    <section class="section" style="padding-top:12px">
      <div class="plans">${cards || '<p class="muted center">No plans are offered yet.</p>'}</div>
    </section>
    ${SITE_FOOTER}`;
}

/** Shown to admin and support accounts that must turn on two-factor sign-in before the admin area opens. */
function twoFactorGateView() {
  const enabledNow = Boolean(state.newRecoveryCodes);
  return `
    <section class="card span-2">
      <h2>${enabledNow ? 'Two-factor sign-in is on' : 'Two-factor sign-in is required'}</h2>
      <p class="muted small">${enabledNow ? 'Save the recovery codes below, then the admin area opens.' : 'Your administrator requires two-factor sign-in for admin and support accounts. Turn it on below to open the admin area.'}</p>
    </section>
    <section class="card span-2">${securityView()}</section>`;
}

const ICONS = {
  wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="13" rx="2"/><path d="M16 12.5h2"/><path d="M3 9.5h18"/></svg>',
  server: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  invoice: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l3 3v15H6z"/><path d="M9 11h6M9 15h6"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/></svg>',
};

/** Sidebar links for the admin area. Used inside the shell; the body is rendered by adminView(). */
function adminNavItems() {
  const section = state.adminSection;
  const badges = {
    overview: state.report?.provisioningFailures.length ?? 0,
    invoices: state.adminInvoices.length,
  };
  return ADMIN_SECTIONS.map(([key, label]) => {
    const count = badges[key] ?? 0;
    return `<button type="button" data-action="admin-section" data-section="${key}" ${key === section ? 'aria-current="page"' : ''}>
        <span>${esc(label)}</span>${count ? `<span class="count">${count}</span>` : ''}
      </button>`;
  }).join('');
}

function dashboardView() {
  const admin = PAGE === 'admin' && isStaff(state.user);
  const gated = admin && (state.user.twoFactorRequired || state.newRecoveryCodes);
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const name = esc(state.user.name || state.user.email);

  const nav = admin
    ? gated
      ? ''
      : `<div class="side-title">Administration</div><nav class="side-nav" aria-label="Admin sections">${adminNavItems()}</nav>`
    : `<div class="side-title">My billing</div>
       <nav class="side-nav" aria-label="Account">
         <a href="/account" ${state.accountSection === 'overview' ? 'aria-current="page"' : ''}>Overview</a>
         <a href="/account/plans" ${state.accountSection === 'plans' ? 'aria-current="page"' : ''}>Plans</a>
         <a href="/account/invoices" ${state.accountSection === 'invoices' ? 'aria-current="page"' : ''}>Invoices</a>
         <a href="/account#security">Security</a>
         ${isStaff(state.user) ? '<a href="admin">Administration</a>' : ''}
       </nav>`;

  return `
    <div class="shell">
      <aside class="sidebar">
        <a class="brand" href="${admin ? 'admin' : 'account'}">Reviactyl</a>
        ${nav}
        <div class="side-foot">
          <span class="who">${esc(state.user.email)}${admin ? (state.user.isAdmin ? ' · admin' : ' · support') : ''}</span>
          <button class="btn ghost small" data-action="signout">Sign out</button>
        </div>
      </aside>
      <div class="content">
        <header class="content-head">
          <div>
            <div class="crumbs">${admin ? 'Reviactyl' : 'Billing'}</div>
            <h1>${admin ? 'Administration' : `${greeting}, ${name}`}</h1>
          </div>
          <div class="topbar-right">
            ${admin ? '<a class="btn ghost" href="plans">Public plans</a>' : '<a class="btn primary" href="plans">Order new product</a>'}
          </div>
        </header>
        <main class="content-body">
          ${admin ? (gated ? twoFactorGateView() : adminView()) : customerView()}
        </main>
      </div>
    </div>`;
}

/** Four tiles on the customer overview: balance, service, unpaid invoices and two-factor. */
function statsRowView() {
  const sub = state.subscription;
  const serviceText =
    !sub || sub.status === 'cancelled'
      ? 'No service'
      : ({ pending_payment: 'Awaiting payment', active: 'Active', past_due: 'Payment overdue' }[sub.status] ?? sub.status);
  const unpaid = state.invoices.filter((i) => i.status === 'open');
  const unpaidTotal = unpaid.reduce((sum, i) => sum + (i.amountCents ?? 0), 0);
  const tile = (icon, label, value, link) => `
    <div class="card stat-tile">
      <span class="stat-icon">${ICONS[icon]}</span>
      <div>
        <div class="label">${label}</div>
        <div class="value">${value}</div>
        ${link ? `<a class="small" href="${link[0]}">${link[1]}</a>` : ''}
      </div>
    </div>`;
  return `
    <div id="top" class="stats span-2">
      ${tile('wallet', 'Balance', money(state.user.balanceCents ?? 0), ['#wallet', 'Top up or redeem a code'])}
      ${tile('server', 'Service', esc(serviceText), ['#top', 'Show service'])}
      ${tile('invoice', 'Unpaid invoices', `${unpaid.length} · ${money(unpaidTotal)}`, ['/account/invoices', 'Show invoices'])}
      ${tile('shield', 'Two-factor sign-in', state.user.totpEnabled ? 'On' : 'Off', ['#security', 'Manage'])}
    </div>`;
}

/** The latest invoices, as a compact activity table. */
function activityView() {
  const rows = state.invoices
    .slice(0, 6)
    .map(
      (i) => `
      <tr>
        <td>${shortDate(i.issuedAt)}</td>
        <td>${esc(i.number)}</td>
        <td>${esc(i.description)}</td>
        <td>${money(i.amountCents)}</td>
        <td><span class="badge ${{ paid: 'ok', open: 'warn', void: 'muted' }[i.status]}">${esc(i.status)}</span></td>
      </tr>`
    )
    .join('');
  return `
    <section class="card span-2">
      <div class="section-head">
        <h2>Latest activity</h2>
        <a class="small" href="/account/invoices">Show all invoices</a>
      </div>
      ${
        rows
          ? `<div style="overflow-x:auto"><table class="activity-table">
              <thead><tr><th>Date</th><th>Invoice</th><th>Description</th><th>Amount</th><th>Status</th></tr></thead>
              <tbody>${rows}</tbody>
            </table></div>`
          : '<p class="muted">No activity yet.</p>'
      }
    </section>`;
}

function customerView() {
  if (state.accountSection === 'plans') return customerPlansView();
  if (state.accountSection === 'invoices') return customerInvoicesView();
  return customerOverviewView();
}

/** Overview: balance, service, unpaid invoices, latest activity and two-factor. */
function customerOverviewView() {
  return `
    ${statsRowView()}
    ${subscriptionCardView()}
    ${invoiceBannerView()}
    ${walletView()}
    ${activityView()}
    <section class="card span-2" id="security">${securityView()}</section>`;
}

/** Plans, with buying on the same page. */
function customerPlansView() {
  return plansView();
}

/** Every invoice, with print links. */
function customerInvoicesView() {
  return `
    ${invoiceBannerView()}
    <section class="card span-2" id="invoices">${invoicesView()}</section>`;
}

/** Two-factor sign-in: turn on with an authenticator app, recovery codes, turn off. */
function securityView() {
  const on = Boolean(state.user.totpEnabled);
  const codes = state.newRecoveryCodes;
  const setup = state.twoFactorSetup;

  if (codes) {
    return `
      <h2>Save your recovery codes</h2>
      <p class="muted small">Each code signs you in once if you lose your phone. They are shown only now. Store them somewhere safe.</p>
      <ul class="recovery-codes">${codes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      <button class="btn primary" type="button" data-action="codes-saved">I saved them</button>`;
  }

  if (on) {
    return `
      <div class="section-head"><div><h2>Two-factor sign-in</h2><p class="muted small">On. Signing in asks for a code from your authenticator app.</p></div><span class="badge ok">On</span></div>
      <div class="twofactor-forms">
        <form class="stack-form" data-form="twofactor-codes">
          <h3>New recovery codes</h3>
          <p class="muted small">This replaces your old recovery codes.</p>
          <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
          <label>Current code<input name="code" inputmode="text" autocomplete="one-time-code" required maxlength="20"></label>
          <button class="btn" type="submit">Create new codes</button>
        </form>
        <form class="stack-form" data-form="twofactor-disable">
          <h3>Turn off</h3>
          <p class="muted small">Signing in will then need only your password.</p>
          <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
          <label>Current code<input name="code" inputmode="text" autocomplete="one-time-code" required maxlength="20"></label>
          <button class="btn danger-ghost" type="submit">Turn off two-factor sign-in</button>
        </form>
      </div>`;
  }

  if (setup) {
    return `
      <div class="section-head"><div><h2>Set up two-factor sign-in</h2><p class="muted small">Add this account to an authenticator app (Google Authenticator, Aegis, 1Password and similar). Enter the secret, or open the link on your phone.</p></div></div>
      <p>Secret: <code class="secret">${esc(setup.secret)}</code></p>
      <p><a class="btn small" href="${esc(setup.uri)}">Open in authenticator app</a></p>
      <form class="stack-form" data-form="twofactor-enable">
        <label>Code from the app<input name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9]{6}" maxlength="6"></label>
        <button class="btn primary" type="submit">Turn on two-factor sign-in</button>
      </form>`;
  }

  return `
    <div class="section-head"><div><h2>Two-factor sign-in</h2><p class="muted small">Protect your billing account with a code from an authenticator app. It is optional.</p></div><span class="badge muted">Off</span></div>
    <button class="btn" type="button" data-action="twofactor-start">Set up two-factor sign-in</button>`;
}

function subscriptionCardView() {
  const sub = state.subscription;
  if (!sub || sub.status === 'cancelled') {
    return `<section class="card span-2"><h2>No active plan</h2><p class="muted">Choose a plan on the Plans page. Your server is created on the panel as soon as your first payment is received.</p></section>`;
  }

  const statusText = {
    pending_payment: 'Awaiting payment',
    active: 'Active',
    past_due: 'Payment overdue',
  }[sub.status];
  const badge = { pending_payment: 'warn', active: 'ok', past_due: 'danger' }[sub.status];

  const serverLine = !sub.server.provisioned
    ? sub.status === 'active'
      ? `<span class="muted">Server is being set up.</span>`
      : `<span class="muted">Server will be created after payment.</span>`
    : sub.server.suspended
      ? `<span class="muted">Server suspended${sub.status === 'past_due' ? ' until payment is received' : ''}.</span>`
      : `<span class="muted">Server ready${sub.server.identifier ? ` · ID ${esc(sub.server.identifier)}` : ''}.</span>`;

  const errorLine = sub.server.error
    ? `<div class="notice warn">${esc(sub.server.error)}</div>`
    : '';
  const suspendedLine =
    sub.server.suspended && sub.server.deleteAt
      ? `<div class="notice warn">Your server is suspended. Its data is kept until ${shortDate(sub.server.deleteAt)}; after that the server is deleted. Pay the invoice before then to restore it with its data.</div>`
      : '';
  const pending = sub.pending
    ? `<div class="notice">${sub.pending.kind === 'upgrade'
        ? `Upgrade to <strong>${esc(sub.pending.plan.name)}</strong> applies once its invoice is paid.`
        : `Switching to <strong>${esc(sub.pending.plan.name)}</strong> (${esc(sub.pending.cycle)}) on ${shortDate(sub.pending.effectiveAt)}.`}</div>`
    : '';
  const ending = sub.cancelAtPeriodEnd
    ? `<div class="notice warn">Your plan ends on ${shortDate(sub.periodEnd)}.</div>`
    : '';
  const period = sub.periodEnd
    ? `${sub.cancelAtPeriodEnd ? 'Ends' : 'Renews'} ${shortDate(sub.periodEnd)}`
    : 'Starts when the first payment is received';

  let action = '';
  if (sub.status === 'pending_payment') {
    action = `<button class="btn danger-ghost" data-action="cancel">Cancel purchase</button>`;
  } else if (sub.cancelAtPeriodEnd) {
    action = `<button class="btn primary" data-action="resume">Keep my plan</button>`;
  } else if (sub.status === 'active') {
    action = `<button class="btn danger-ghost" data-action="cancel">Cancel plan</button>`;
  }

  return `
    <section class="card span-2 plan-card">
      <div>
        <div class="label">Your plan</div>
        <div class="plan-title">
          <span class="plan-name">${esc(sub.plan.name)}</span>
          <span class="badge ${badge}">${statusText}</span>
        </div>
        <div class="muted">${money(sub.priceCents)} ${cycleUnit(sub.cycle)} · ${period}</div>
        ${sub.coupon ? `<div class="small muted">Coupon ${esc(sub.coupon.code)}: ${couponTerms(sub.coupon)}</div>` : ''}
        <div class="small" style="margin-top:8px">${serverLine}${
          sub.server.panelUrl ? ` · <a href="${esc(sub.server.panelUrl)}" target="_blank" rel="noopener">Open in the panel</a>` : ''
        }</div>
        ${sub.egg ? `<div class="small muted">Egg: ${esc(sub.egg.eggName || `Egg ${sub.egg.eggId}`)}</div>` : ''}
        ${errorLine}${suspendedLine}${pending}${ending}
        ${sub.status === 'active' && sub.plan.eggChoices?.length ? eggSwitchView(sub) : ''}
      </div>
      <div class="actions">${action}</div>
    </section>`;
}

/** Lets the customer switch to another egg offered on the plan, and reset the startup command. */
function eggSwitchView(sub) {
  const current = sub.egg?.eggId;
  const options = sub.plan.eggChoices
    .map((c) => `<option value="${c.eggId}" ${c.eggId === current ? 'selected' : ''}>${esc(c.eggName || `Egg ${c.eggId}`)}</option>`)
    .join('');
  return `
    <form class="inline-form" data-form="switch-egg" style="margin-top:10px">
      <label>Change egg<select name="eggId">${options}</select></label>
      <button class="btn small" type="submit">Switch egg</button>
      ${sub.server.provisioned ? `<button class="btn small" type="button" data-action="reset-startup">Reset startup command</button>` : ''}
    </form>`;
}

function invoiceBannerView() {
  const sub = state.subscription;
  if (!sub?.openInvoice) return '';
  return `
    <section class="card span-2 banner">
      <div>
        <strong>Invoice ${esc(sub.openInvoice.number)} is awaiting payment</strong>
        <div class="muted">${money(sub.openInvoice.amountCents)} still due by ${shortDate(sub.openInvoice.dueAt)}. Invoices are paid from your account balance: add credit with a top-up code below and this invoice is paid automatically. ${
          sub.status === 'pending_payment'
            ? 'Your server is created once it is paid.'
            : 'Your server is suspended if it is not paid by the due date.'
        }</div>
      </div>
    </section>`;
}

function plansView() {
  const sub = state.subscription;
  const cycle = state.cycle;
  const canPurchase = !sub || sub.status === 'cancelled';
  const canChange = sub && sub.status === 'active' && !sub.cancelAtPeriodEnd && !sub.openInvoice;

  const cycleLabel = { weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly · save 20%' };
  const toggle = ['weekly', 'monthly', 'yearly']
    .map(
      (c) =>
        `<button class="seg ${cycle === c ? 'on' : ''}" data-action="cycle" data-cycle="${c}">${cycleLabel[c]}</button>`
    )
    .join('');

  const cards = state.plans
    .map((plan) => {
      const price = plan[PRICE_KEY[cycle]];
      const isCurrent = sub && sub.plan.id === plan.id && sub.cycle === cycle && sub.status !== 'cancelled';
      let button;
      if (isCurrent) {
        button = `<button class="btn" disabled>Current plan</button>`;
      } else if (price == null) {
        button = `<button class="btn" disabled>Not offered ${cycle}</button>`;
      } else if (!plan.purchasable) {
        button = `<button class="btn" disabled>${esc(cap(plan.statusText))}</button>`;
      } else if (canPurchase) {
        const problem = placementProblem(plan);
        button = problem
          ? `<button class="btn" disabled>${esc(problem)}</button>`
          : `<button class="btn primary" data-action="purchase" data-plan="${esc(plan.id)}" data-cycle="${cycle}">Buy ${esc(plan.name)}</button>`;
      } else if (canChange) {
        button = `<button class="btn primary" data-action="change" data-plan="${esc(plan.id)}" data-cycle="${cycle}">Switch to ${esc(plan.name)}</button>`;
      } else {
        button = `<button class="btn" disabled>Unavailable right now</button>`;
      }
      return `
        <div class="plan ${isCurrent ? 'current' : ''} ${plan.purchasable ? '' : 'on-hold'}">
          <div class="plan-head">
            <div class="plan-name">${esc(plan.name)}</div>
            ${plan.statusText ? `<span class="badge ${STATUS_BADGE[plan.status]}">${esc(cap(plan.statusText))}</span>` : ''}
          </div>
          <div class="price">${price == null ? '<span class="muted">Not offered</span>' : `${money(price)}<span class="muted"> / ${CYCLE_SHORT[cycle]}</span>`}</div>
          ${eggPickerView(plan)}
          <ul>
            <li>${(plan.memoryMb / 1024).toFixed(plan.memoryMb % 1024 ? 1 : 0)} GB memory</li>
            <li>${(plan.diskMb / 1024).toFixed(plan.diskMb % 1024 ? 1 : 0)} GB disk</li>
            <li>${(plan.cpuPct / 100).toFixed(plan.cpuPct % 100 ? 1 : 0)} vCPU</li>
            ${plan.features.map((f) => `<li>${esc(f)}</li>`).join('')}
          </ul>
          ${couponPreviewLine(plan, cycle)}
          ${button}
        </div>`;
    })
    .join('');

  return `
    <section class="card span-2">
      <div class="section-head">
        <div>
          <h2>${sub && sub.status !== 'cancelled' ? 'Change plan' : 'Plans'}</h2>
          <p class="muted small">${
            canPurchase
              ? 'Your server is created on the panel as soon as your payment is received.'
              : 'Upgrades apply once their invoice is paid. Downgrades take effect at the end of the current period.'
          }</p>
        </div>
        <div class="seg-group">${toggle}</div>
      </div>
      ${canPurchase ? couponCheckView() : ''}
      ${canPurchase && state.plans.some((p) => p.placement === 'customer') ? locationPickerView() : ''}
      <div class="plans">${cards || '<p class="muted">No plans are offered yet.</p>'}</div>
    </section>`;
}

function invoicesView() {
  const rows = state.invoices.length
    ? state.invoices
        .map(
          (i) => `
          <tr>
            <td>${esc(i.number)}</td>
            <td>${esc(i.description)}</td>
            <td>${shortDate(i.issuedAt)}</td>
            <td>${money(i.amountCents)}${
              i.discountCents || i.balanceCents
                ? `<div class="muted small">${i.discountCents ? `coupon −${money(i.discountCents)}` : ''}${i.discountCents && i.balanceCents ? ' · ' : ''}${i.balanceCents ? `balance −${money(i.balanceCents)}` : ''}</div>`
                : ''
            }</td>
            <td><span class="badge ${{ paid: 'ok', open: 'warn', void: 'muted' }[i.status]}">${esc(i.status)}</span></td>
            <td class="right"><a class="small" href="/api/invoices/${esc(i.number)}/print" target="_blank" rel="noopener">Print</a></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="6" class="muted center">No invoices yet.</td></tr>`;

  return `
    <div class="section-head"><h2>Invoices</h2></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Number</th><th>Description</th><th>Issued</th><th>Amount</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/** The admin area is split into sections, each with its own address (admin#plans and so on). */
const ADMIN_SECTIONS = [
  ['overview', 'Overview'],
  ['plans', 'Plans & pricing'],
  ['invoices', 'Unpaid invoices'],
  ['coupons', 'Coupons'],
  ['customers', 'Customers'],
  ['staff', 'Staff'],
  ['audit', 'Audit trail'],
  ['settings', 'Settings'],
];

function adminView() {
  const readOnly = !canEdit();
  const section = state.adminSection;

  const body = {
    overview: () => overviewView(),
    plans: () => `
      <section class="card">
        <div class="section-head">
          <div>
            <h2>Plans &amp; pricing</h2>
            <p class="muted small">Plans marked Frozen, Sold out or Not available stay visible to customers but cannot be bought. Existing customers are not affected. Plans in use can't be deleted; change their status instead.</p>
          </div>
        </div>
        ${planTableView()}
        ${readOnly ? '' : planFormView()}
      </section>`,
    invoices: () => `<section class="card">${adminInvoicesView()}</section>`,
    coupons: () => `
      <section class="card">
        ${couponsAdminView()}
        ${readOnly ? '' : couponFormView()}
      </section>`,
    customers: () => `${tempPasswordView()}<section class="card">${customersView()}</section>`,
    staff: () => `<section class="card">${staffView()}</section>`,
    audit: () => `<section class="card">${auditView()}</section>`,
    settings: () => settingsView(),
  }[section]();

  return `${readOnly ? readOnlyBannerView() : ''}<div class="admin-main span-2">${body}</div>`;
}

function readOnlyBannerView() {
  return `
    <section class="card span-2 banner">
      <div>
        <strong>Read-only access</strong>
        <div class="muted small">You have support access. You can see customers, plans, invoices and the audit trail, but cannot change them. Ask an administrator for changes.</div>
      </div>
    </section>`;
}

/** Numbers for the last 30 days and the current state, with a retry for servers that failed on the panel. */
function overviewView() {
  const r = state.report;
  if (!r) return '';
  const active = r.activeByPlan.length
    ? r.activeByPlan.map((a) => `${esc(a.planId)} · ${esc(a.cycle)}: <strong>${a.count}</strong>`).join('<br>')
    : '<span class="muted">None yet.</span>';
  const failures = r.provisioningFailures.length
    ? r.provisioningFailures
        .map(
          (f) => `
          <tr>
            <td>${esc(f.email)}</td>
            <td>${esc(f.planId)}</td>
            <td class="small">${esc(f.error)}</td>
            <td class="right">${canEdit() ? `<button class="btn small" data-action="retry-provision" data-id="${f.subscriptionId}">Try again</button>` : ''}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="4" class="muted center">No servers with panel problems.</td></tr>`;

  return `
    <section class="card">
      <div class="section-head"><div><h2>Overview</h2><p class="muted small">Money received in the last 30 days, and the current state.</p></div></div>
      <div class="stat-grid">
        <div class="stat">
          <div class="label">Received, last 30 days</div>
          <div class="stat-value">${money(r.receivedLast30Days.cents)}</div>
          <div class="muted small">${r.receivedLast30Days.payments} payment${r.receivedLast30Days.payments === 1 ? '' : 's'}</div>
        </div>
        <div class="stat">
          <div class="label">Overdue invoices</div>
          <div class="stat-value">${r.overdueInvoices.count}</div>
          <div class="muted small">${money(r.overdueInvoices.cents)} unpaid</div>
        </div>
        <div class="stat">
          <div class="label">Active plans</div>
          <div class="small" style="margin-top:6px">${active}</div>
        </div>
        <div class="stat">
          <div class="label">Panel problems</div>
          <div class="stat-value">${r.provisioningFailures.length}</div>
        </div>
      </div>
      <h3 style="margin-top:22px">Servers with panel problems</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Customer</th><th>Plan</th><th>Error</th><th></th></tr></thead>
          <tbody>${failures}</tbody>
        </table>
      </div>
    </section>`;
}

/** Staff accounts. Admins can add them and change their roles; support staff only see the list. */
function staffView() {
  const rows = state.staffList.length
    ? state.staffList
        .map(
          (s) => `
          <tr>
            <td><strong>${esc(s.email)}</strong><div class="muted small">${esc(s.name)}</div></td>
            <td><span class="badge ${s.role === 'admin' ? 'ok' : 'muted'}">${esc(s.role)}</span></td>
            <td class="right actions">${canEdit() && s.totpEnabled && s.id !== state.user.id ? `<button class="btn small" data-action="reset-2fa" data-id="${s.id}" data-email="${esc(s.email)}">Reset 2FA</button>` : ''}${canEdit() && s.id !== state.user.id ? roleButtons(s) : ''}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="3" class="muted center">No staff accounts yet.</td></tr>`;
  const form = canEdit()
    ? `
    <form class="plan-form" data-form="staff">
      <h3>Add a staff account</h3>
      <div class="form-grid">
        <label>Name<input name="name" maxlength="80" required></label>
        <label>Email<input name="email" type="email" required></label>
        <label>Temporary password (at least 10 characters)<input name="password" type="password" minlength="10" maxlength="200" required></label>
        <label>Role<select name="role"><option value="support">Support (read only)</option><option value="admin">Admin (full access)</option></select></label>
      </div>
      <div class="actions"><button class="btn primary" type="submit">Add staff account</button></div>
    </form>`
    : '';
  return `
    <div class="section-head">
      <div>
        <h2>Staff</h2>
        <p class="muted small">Support staff can see the admin area but change nothing. Admins can do everything, including adding staff. Give new staff a temporary password and ask them to keep it private.</p>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Account</th><th>Role</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${form}`;
}

function roleButtons(s) {
  return s.role === 'support'
    ? `<button class="btn small" data-action="staff-role" data-id="${s.id}" data-role="admin">Make admin</button>
       <button class="btn small danger-ghost" data-action="staff-role" data-id="${s.id}" data-role="customer">Remove access</button>`
    : `<button class="btn small" data-action="staff-role" data-id="${s.id}" data-role="support">Make support</button>`;
}

/** The most recent administrator changes. Passwords are never recorded. */
function settingsView() {
  const { settings, backups: b } = state.settings;
  const readOnly = !canEdit();
  const last = b.lastAt ? new Date(b.lastAt).toLocaleString() : 'never';
  return `
    <section class="card">
      <div class="section-head">
        <div>
          <h2>Security</h2>
          <p class="muted small">Applies to every admin and support account.</p>
        </div>
      </div>
      <form class="stack-form" data-form="settings">
        <label class="check"><input type="checkbox" name="require2faForStaff" ${settings.require2faForStaff ? 'checked' : ''} ${readOnly ? 'disabled' : ''}> Require two-factor sign-in for admin and support accounts</label>
        <p class="muted small">An account without it can still sign in, but the admin area stays locked until it turns two-factor sign-in on from its account page.</p>
        ${readOnly ? '' : '<div class="actions"><button class="btn primary" type="submit">Save</button></div>'}
      </form>
    </section>
    <section class="card">
      <div class="section-head">
        <div>
          <h2>Backups</h2>
          <p class="muted small">A copy of the database is made every ${b.everyHours} hours and the newest ${b.keep} are kept, in the data folder on the server. Copy them somewhere else as well.</p>
        </div>
      </div>
      <p>Last backup: <strong>${esc(last)}</strong> · ${b.count} kept</p>
      ${b.enabled ? '' : '<p class="muted small">Backups are turned off on this server (BACKUPS_ENABLED=false).</p>'}
      ${readOnly || !b.enabled ? '' : '<div class="actions"><button class="btn" type="button" data-action="backup-now">Back up now</button></div>'}
    </section>`;
}

function auditView() {
  const rows = state.audit.length
    ? state.audit
        .map(
          (e) => `
          <tr>
            <td class="small muted">${shortDate(e.created_at)}</td>
            <td class="small">${esc(e.actor_email)}</td>
            <td>${esc(e.action)}</td>
            <td class="small">${esc(e.target ?? '')}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="4" class="muted center">No changes recorded yet.</td></tr>`;
  return `
    <div class="section-head"><div><h2>Audit trail</h2><p class="muted small">Who changed what, most recent first.</p></div></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/** Shown once after a password reset, so the administrator can pass the password on. */
function tempPasswordView() {
  const t = state.tempPassword;
  if (!t) return '';
  return `
    <section class="card span-2 banner">
      <div>
        <strong>New password for ${esc(t.email)}: <code>${esc(t.temporaryPassword)}</code></strong>
        <div class="muted small">This is their billing password only; their panel password is unchanged. It is shown only now. Pass it on, and ask them to change it after signing in.</div>
      </div>
      <button class="btn small ghost" data-action="dismiss-temp">Dismiss</button>
    </section>`;
}

function customersView() {
  const rows = state.customers.length
    ? state.customers
        .map(
          (c) => `
          <tr>
            <td><strong>${esc(c.email)}</strong><div class="muted small">${esc(c.name)}${c.totpEnabled ? ' · 2FA on' : ''}</div></td>
            <td>${money(c.balanceCents)}</td>
            <td>${shortDate(c.createdAt)}</td>
            <td class="right">${canEdit() ? `${c.totpEnabled ? `<button class="btn small" data-action="reset-2fa" data-id="${c.id}" data-email="${esc(c.email)}">Reset 2FA</button> ` : ''}<button class="btn small" data-action="reset-password" data-id="${c.id}" data-email="${esc(c.email)}">Reset password</button>` : ''}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="4" class="muted center">No customers yet.</td></tr>`;

  return `
    <div class="section-head">
      <div>
        <h2>Customers</h2>
        <p class="muted small">Customers cannot reset their own password. Use Reset password when someone asks: it sets a new random billing password, shown once here. Their panel password is not changed.</p>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Customer</th><th>Balance</th><th>Joined</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function adminInvoicesView() {
  const rows = state.adminInvoices.length
    ? state.adminInvoices
        .map(
          (i) => `
          <tr>
            <td>${esc(i.number)}</td>
            <td>${esc(i.customerEmail)}</td>
            <td>${esc(i.description)}</td>
            <td>${money(i.amountCents)}</td>
            <td>${shortDate(i.dueAt)}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="5" class="muted center">No unpaid invoices.</td></tr>`;

  return `
    <div class="section-head">
      <div>
        <h2>Unpaid invoices</h2>
        <p class="muted small">Invoices are paid only from the customer's account balance. Customers top up with a code, and that pays their open invoices automatically. Nothing here is marked paid by hand.</p>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Number</th><th>Customer</th><th>Description</th><th>Amount</th><th>Due</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function planTableView() {
  const rows = state.plans
    .map(
      (p) => `
      <tr>
        <td><strong>${esc(p.name)}</strong> <span class="muted small">${esc(p.id)}</span></td>
        <td><span class="badge ${STATUS_BADGE[p.status]}">${esc(cap(p.statusText ?? 'Active'))}</span></td>
        <td>${p.weeklyCents == null ? 'weekly: not offered' : `${money(p.weeklyCents)} / wk`} · ${money(p.monthlyCents)} / mo · ${money(p.yearlyCents)} / yr</td>
        <td>${p.memoryMb} MB · ${p.diskMb} MB · ${p.cpuPct}% CPU</td>
        <td class="small muted wrap-cell">${esc(p.eggChoices.map((e) => e.eggName || `egg ${e.eggId}`).join(', '))} · ${placementText(p)}</td>
        <td class="right actions">
          ${canEdit() ? `<button class="btn small" data-action="edit-plan" data-id="${esc(p.id)}">Edit</button>
          <button class="btn small danger-ghost" data-action="delete-plan" data-id="${esc(p.id)}">Delete</button>` : ''}
        </td>
      </tr>`
    )
    .join('');

  return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Plan</th><th>Status</th><th>Prices</th><th>Limits</th><th>Panel</th><th></th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6" class="muted center">No plans yet. Create the first one below.</td></tr>`}</tbody>
      </table>
    </div>`;
}

/** Docker images an egg can run, as options. The current value stays selected when it is still offered. */
function imageOptions(egg, current) {
  if (!egg) return '<option value="">Choose an egg first</option>';
  const entries = Object.entries(egg.dockerImages ?? {});
  if (entries.length === 0 && egg.defaultImage) entries.push(['Default', egg.defaultImage]);
  if (entries.length === 0) return '<option value="">This egg has no Docker image</option>';
  const selected = entries.some(([, image]) => image === current) ? current : entries[0][1];
  return entries
    .map(([label, image]) => `<option value="${esc(image)}" ${image === selected ? 'selected' : ''}>${esc(label)} · ${esc(image)}</option>`)
    .join('');
}

/** Full admins and support staff both use the admin area; only full admins can change things there. */
const isStaff = (user) => Boolean(user?.isAdmin || user?.isSupport);
const canEdit = () => state.user?.isAdmin === true;

/** Egg choices from the panel. An egg a plan already uses but the panel no longer lists is kept, so it is not lost on save. */
function eggOptions(selectedId) {
  if (state.eggs.length === 0) {
    const reason = state.eggsError ? 'Panel unavailable' : 'No eggs on the panel';
    return `<option value="">${esc(reason)}</option>`;
  }
  const listed = state.eggs.some((e) => String(e.id) === String(selectedId));
  const unlisted =
    selectedId != null && !listed ? `<option value="${esc(selectedId)}" selected>Egg ${esc(selectedId)} (not listed by the panel)</option>` : '';
  return (
    unlisted +
    state.eggs
      .map((egg) => `<option value="${egg.id}" ${String(egg.id) === String(selectedId) ? 'selected' : ''}>${esc(egg.nest)} · ${esc(egg.name)}</option>`)
      .join('')
  );
}

/** One egg a customer can choose on the plan: the egg, its Docker image and startup command. */
function eggRowHtml(option) {
  const eggId = option ? option.eggId : state.eggs[0]?.id;
  const egg = state.eggs.find((e) => String(e.id) === String(eggId)) ?? null;
  const image = option ? option.dockerImage : egg?.defaultImage ?? null;
  const startup = option ? option.startup : egg?.startup ?? '';
  return `
    <div class="egg-row" data-egg-row>
      <label>Egg<select name="eggId" data-role="egg" ${state.eggs.length ? '' : 'disabled'}>${eggOptions(eggId)}</select></label>
      <label>Docker image<select name="eggImage" ${egg ? '' : 'disabled'}>${imageOptions(egg, image)}</select></label>
      <label class="egg-row-wide">Startup command<input name="eggStartup" value="${esc(startup)}" maxlength="2000" required></label>
      <button class="btn small danger-ghost" type="button" data-action="remove-egg-row">Remove</button>
    </div>`;
}

function planFormView() {
  const plan = state.plans.find((p) => p.id === state.editingPlanId) ?? null;
  const v = (value, fallback = '') => (value === undefined || value === null ? fallback : esc(value));
  const dollars = (cents) => (cents == null ? '' : (cents / 100).toFixed(2));
  const features = plan ? plan.features.map(esc).join('\n') : '';
  const statusOptions = [
    ['active', 'Active (on sale)'],
    ['frozen', 'Frozen'],
    ['sold_out', 'Sold out'],
    ['unavailable', 'Not available'],
  ]
    .map(([val, label]) => `<option value="${val}" ${plan?.status === val || (!plan && val === 'active') ? 'selected' : ''}>${label}</option>`)
    .join('');

  // Editing shows the plan's egg list; a new plan starts with one row for the first egg.
  const eggRows = (plan ? plan.eggOptions ?? [] : [null]).map(eggRowHtml).join('');

  return `
    <form class="plan-form" data-form="plan" data-mode="${plan ? 'edit' : 'create'}" data-plan-id="${plan ? esc(plan.id) : ''}">
      <div class="section-head">
        <div>
          <h3>${plan ? `Edit ${esc(plan.name)}` : 'New plan'}</h3>
          <p class="muted small">${plan ? `Plan ID ${esc(plan.id)}` : 'The plan ID is made from the name.'}</p>
        </div>
        ${plan ? `<button class="btn small" type="button" data-action="cancel-edit">Cancel editing</button>` : ''}
      </div>
      <div class="form-grid">
        <label>Name<input name="name" value="${v(plan?.name)}" maxlength="40" required></label>
        <label>Status<select name="status">${statusOptions}</select></label>
        <label>Weekly price (USD, empty = not offered weekly)<input name="weeklyPrice" type="number" min="0" step="0.01" value="${dollars(plan?.weeklyCents)}"></label>
        <label>Monthly price (USD)<input name="monthlyPrice" type="number" min="0" step="0.01" value="${dollars(plan?.monthlyCents)}" required></label>
        <label>Yearly price (USD)<input name="yearlyPrice" type="number" min="0" step="0.01" value="${dollars(plan?.yearlyCents)}" required></label>
        <label>Memory (MB)<input name="memoryMb" type="number" min="128" step="1" value="${v(plan?.memoryMb)}" required></label>
        <label>Disk (MB)<input name="diskMb" type="number" min="512" step="1" value="${v(plan?.diskMb)}" required></label>
        <label>CPU (%)<input name="cpuPct" type="number" min="10" step="1" value="${v(plan?.cpuPct)}" required></label>
        <label>Placement<select name="placement">${placementOptions(plan)}</select></label>
        <label>Display order<input name="sortOrder" type="number" min="-1000" max="1000" step="1" value="${v(plan?.sortOrder, '0')}"></label>
      </div>
      ${
        state.eggsError
          ? `<div class="notice warn">The eggs could not be loaded from the panel: ${esc(state.eggsError)}. Check the panel settings and the API key's Nests read permission.</div>`
          : ''
      }
      <div class="egg-block">
        <div class="egg-block-head"><strong>Eggs customers can choose from</strong></div>
        <div class="egg-list" data-egg-list>${eggRows}</div>
        <button class="btn small" type="button" data-action="add-egg-row" ${state.eggs.length ? '' : 'disabled'}>Add another egg</button>
        <p class="muted small">The customer picks one of these when they buy. Each egg has its own Docker image; the startup command is filled in from the egg and can be changed for this plan.</p>
      </div>
      <label>Features (one per line)<textarea name="features" rows="4" maxlength="2000">${features}</textarea></label>
      <div class="actions">
        <button class="btn primary" type="submit" ${state.eggs.length ? '' : 'disabled'}>${plan ? 'Save changes' : 'Create plan'}</button>
      </div>
    </form>`;
}

/** The egg a customer has picked for a plan, or the plan's first egg. Undefined for plans with no egg choice. */
function eggChoiceFor(planId) {
  const plan = state.plans.find((p) => p.id === planId);
  if (!plan?.eggChoices?.length) return undefined;
  return state.eggChoice[planId] ?? plan.eggChoices[0].eggId;
}

/** Egg picker on a plan card. A plan with one egg just names it. */
function eggPickerView(plan) {
  const choices = plan.eggChoices ?? [];
  if (choices.length === 0) return '';
  if (choices.length === 1) return `<p class="egg-line muted small">Egg: <strong>${esc(choices[0].eggName || `Egg ${choices[0].eggId}`)}</strong></p>`;
  const selected = String(eggChoiceFor(plan.id));
  const options = choices
    .map((c) => `<option value="${c.eggId}" ${String(c.eggId) === selected ? 'selected' : ''}>${esc(c.eggName || `Egg ${c.eggId}`)}</option>`)
    .join('');
  return `<label class="egg-pick">Egg<select data-role="egg-choice" data-plan="${esc(plan.id)}">${options}</select></label>`;
}

/** The node value sent with a purchase: only customer-choice plans take the customer's pick. */
function nodeChoiceFor(planId) {
  const plan = state.plans.find((p) => p.id === planId);
  return plan?.placement === 'customer' ? state.selectedNodeId : undefined;
}

/** Fetches the location list and then refreshes only the location dropdown, so typed input is kept. */
async function loadNodes() {
  try {
    state.nodes = (await api('GET', '/api/nodes')).nodes;
    state.nodesError = null;
    const usable = state.nodes.some((n) => n.id === state.selectedNodeId && n.available);
    if (!usable && state.selectedNodeId !== 'random') state.selectedNodeId = 'random';
  } catch (err) {
    state.nodes = [];
    state.nodesError = err.message;
  } finally {
    state.nodesLoading = false;
    refreshLocationPicker();
  }
}

function refreshLocationPicker() {
  const select = document.querySelector('select[data-role=location]');
  if (!select) return;
  const keep = select.value;
  const fresh = document.createElement('template');
  fresh.innerHTML = locationPickerView();
  const next = fresh.content.querySelector('select');
  if (next) {
    select.innerHTML = next.innerHTML;
    if ([...select.options].some((o) => o.value === keep)) select.value = keep;
  } else {
    select.closest('label.location-pick').replaceWith(fresh.content);
  }
}

/** Location dropdown for customers. Random is the default; unavailable nodes are shown but cannot be picked. */
function locationPickerView() {
  if (state.nodesError) {
    return `<p class="notice warn">Locations are unavailable right now: ${esc(state.nodesError)}</p>`;
  }
  const options = [`<option value="random" ${state.selectedNodeId === 'random' ? 'selected' : ''}>Random (any location with room)</option>`];
  for (const n of state.nodes) {
    const label = `${n.locationName} · ${n.name}`;
    const disabled = !n.available;
    const note = disabled ? ` (unavailable: ${esc(n.unavailableReason.toLowerCase())})` : '';
    options.push(
      `<option value="${n.id}" ${disabled ? 'disabled' : ''} ${n.id === state.selectedNodeId ? 'selected' : ''}>${esc(label)}${note}</option>`
    );
  }
  if (state.nodes.length === 0) options.push('<option disabled>No locations on the panel</option>');
  return `<label class="location-pick">Server location <select name="location" data-role="location">${options.join('')}</select></label>`;
}

/** Which resource a node is short of for a plan, or null when it has room. */
function shortageFor(node, plan) {
  if (node.freeMemoryMb !== null && node.freeMemoryMb < plan.memoryMb) return 'Not enough memory';
  if (node.freeDiskMb !== null && node.freeDiskMb < plan.diskMb) return 'Not enough disk';
  return null;
}

/** Why a plan cannot be bought with the current location choice, or null when it can. */
function placementProblem(plan) {
  if (plan.placement === 'fixed') {
    const node = state.nodes.find((n) => n.id === plan.nodeId);
    if (!node || !node.available) return 'Location unavailable';
    return shortageFor(node, plan) ?? null;
  }
  if (plan.placement === 'customer' && state.selectedNodeId !== 'random') {
    const node = state.nodes.find((n) => n.id === state.selectedNodeId);
    if (!node || !node.available) return 'Location unavailable';
    return shortageFor(node, plan);
  }
  // Random: needs at least one node that is available and has room.
  const fits = state.nodes.some((n) => n.available && shortageFor(n, plan) === null);
  return fits ? null : 'No location has room';
}

/** Admin plan form values: 'customer', 'random', or a node ID for a fixed placement. */
function placementOptions(plan) {
  const current = plan?.placement === 'fixed' ? String(plan.nodeId) : plan?.placement ?? 'customer';
  const options = [
    `<option value="customer" ${current === 'customer' ? 'selected' : ''}>Customer can select</option>`,
    `<option value="random" ${current === 'random' ? 'selected' : ''}>Random</option>`,
  ];
  if (state.nodesLoading) options.push('<option disabled>Loading locations…</option>');
  for (const n of state.nodes) {
    const disabled = !n.available && String(n.id) !== current;
    const note = n.available ? '' : ` (unavailable: ${esc(n.unavailableReason.toLowerCase())})`;
    options.push(
      `<option value="${n.id}" ${disabled ? 'disabled' : ''} ${String(n.id) === current ? 'selected' : ''}>Fixed: ${esc(n.locationName)} · ${esc(n.name)}${note}</option>`
    );
  }
  if (current !== 'customer' && current !== 'random' && !state.nodes.some((n) => String(n.id) === current)) {
    options.push(`<option value="${esc(current)}" selected>Fixed: node ${esc(current)} (not listed by the panel)</option>`);
  }
  if (state.nodesError) options.push(`<option disabled>Locations unavailable: ${esc(state.nodesError)}</option>`);
  return options.join('');
}

/** Turns the admin form's placement value into the API fields. */
function placementFromChoice(choice) {
  if (choice === 'customer' || choice === 'random') return { placement: choice, nodeId: null };
  return { placement: 'fixed', nodeId: Number(choice) };
}

/** Label for a plan's placement in the admin table. */
function placementText(plan) {
  if (plan.placement === 'random') return 'random location';
  if (plan.placement === 'fixed') return `fixed to node ${plan.nodeId}`;
  return 'customer can select';
}

// --- coupons, balance and pricing ---------------------------------------------

const PRICE_KEY = { weekly: 'weeklyCents', monthly: 'monthlyCents', yearly: 'yearlyCents' };
const CYCLE_SHORT = { weekly: 'wk', monthly: 'mo', yearly: 'yr' };
const CYCLE_UNIT = { weekly: 'per week', monthly: 'per month', yearly: 'per year' };
const cycleUnit = (cycle) => CYCLE_UNIT[cycle] ?? '';
const toMs = (value) => (value ? new Date(value).getTime() : null);
const toLocalInput = (ms) =>
  ms == null ? '' : new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const amountText = (c) => (c.kind === 'percent' ? `${c.amount}%` : money(c.amount));

/** What a coupon does on a subscription, in words. */
function couponTerms(c) {
  const when =
    c.duration === 'once'
      ? 'first period only'
      : c.duration === 'temporary'
        ? `${c.periodsLeft ?? 0} more period${c.periodsLeft === 1 ? '' : 's'}`
        : 'every period';
  return `${amountText(c)} off, ${when}`;
}

/** How a coupon is set to apply, in words, for the admin table. */
function couponDurationText(c) {
  if (c.target === 'balance') return 'Adds credit';
  if (c.duration === 'once') return 'First period';
  if (c.duration === 'temporary') return `${c.durationPeriods} period${c.durationPeriods === 1 ? '' : 's'}`;
  return 'Every period';
}

function couponStatus(c) {
  const now = Date.now();
  if (!c.active) return { text: 'Off', kind: 'muted' };
  if (c.startsAt && c.startsAt > now) return { text: 'Not started', kind: 'warn' };
  if (c.expiresAt && c.expiresAt <= now) return { text: 'Expired', kind: 'muted' };
  if (c.maxUsesTotal && c.uses >= c.maxUsesTotal) return { text: 'Used up', kind: 'muted' };
  return { text: 'Active', kind: 'ok' };
}

/** Account balance and the box for adding credit with a balance code. */
function walletView() {
  const balance = state.user.balanceCents ?? 0;
  return `
    <section id="wallet" class="card span-2" style="display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap;align-items:flex-end">
      <div>
        <div class="label">Account balance</div>
        <div class="plan-title"><span class="plan-name">${money(balance)}</span></div>
        <p class="muted small">Your balance pays your invoices. Top it up with a code to pay anything that is due.</p>
      </div>
      <form data-form="redeem" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
        <label>Top-up code<input name="code" maxlength="32" autocomplete="off" required></label>
        <button class="btn" type="submit">Add credit</button>
      </form>
    </section>`;
}

/** Coupon code box above the plans. Checking it previews the discount on every plan for the selected cycle. */
function couponCheckView() {
  return `
    <form data-form="coupon-check" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap;margin:0 0 16px">
      <label>Coupon code<input name="code" value="${esc(state.coupon)}" maxlength="32" autocomplete="off"></label>
      <button class="btn" type="submit">Check code</button>
      ${state.coupon ? `<button class="btn ghost" type="button" data-action="clear-coupon">Remove code</button>` : ''}
    </form>`;
}

/** Discount line on a plan card, once a code has been checked. */
function couponPreviewLine(plan, cycle) {
  if (!state.coupon) return '';
  const result = state.couponPreviews[`${plan.id}:${cycle}`];
  if (!result) return '';
  if (result.error) return `<div class="small warn">${esc(result.error)}</div>`;
  const first = result.duration === 'once' ? ' on the first period' : '';
  return `<div class="small">${esc(result.code)}: ${money(result.netCents)} instead of ${money(result.grossCents)}${first}</div>`;
}

/** Checks a code against every purchasable plan for the selected cycle. */
async function checkCoupon(code) {
  state.coupon = code;
  state.couponPreviews = {};
  if (code) {
    const cycle = state.cycle;
    const jobs = state.plans
      .filter((p) => p.purchasable && p[PRICE_KEY[cycle]] != null)
      .map((p) =>
        api('POST', '/api/coupons/preview', { code, planId: p.id, cycle }).then(
          ({ preview }) => {
            state.couponPreviews[`${p.id}:${cycle}`] = preview;
          },
          (err) => {
            state.couponPreviews[`${p.id}:${cycle}`] = { error: err.message };
          }
        )
      );
    await Promise.all(jobs);
  }
  render();
}

function couponsAdminView() {
  const rows = state.adminCoupons.length
    ? state.adminCoupons
        .map((c) => {
          const status = couponStatus(c);
          const applies = c.target === 'balance' ? 'Account balance' : c.planIds ? c.planIds.map(esc).join(', ') : 'All plans';
          const start = c.startsAt ? shortDate(c.startsAt) : 'now';
          const end = c.expiresAt ? shortDate(c.expiresAt) : 'never';
          const type = c.target === 'balance' ? 'Top-up' : 'Plan discount';
          const amount = c.target === 'balance' ? `${money(c.amount)} credit` : `${amountText(c)} off`;
          return `
          <tr>
            <td><strong>${esc(c.code)}</strong><div class="muted small">${esc(c.name)}</div></td>
            <td><span class="badge">${type}</span></td>
            <td>${amount}</td>
            <td>${applies}</td>
            <td>${couponDurationText(c)}</td>
            <td class="small">${c.maxUsesTotal ?? '∞'} total · ${c.maxUsesPerUser ?? '∞'} per customer</td>
            <td class="small">${start} → ${end}</td>
            <td>${c.uses}</td>
            <td><span class="badge ${status.kind}">${status.text}</span></td>
            <td class="right actions">
              ${canEdit() ? `<button class="btn small" data-action="edit-coupon" data-id="${c.id}">Edit</button>` : ''}
              <button class="btn small" data-action="toggle-coupon" data-id="${c.id}">${c.active ? 'Turn off' : 'Turn on'}</button>
              ${canEdit() && c.uses === 0 ? `<button class="btn small danger-ghost" data-action="delete-coupon" data-id="${c.id}">Delete</button>` : ''}
            </td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="9" class="muted center">No coupons yet.</td></tr>`;

  return `
    <div class="section-head">
      <div>
        <h2>Coupons</h2>
        <p class="muted small">There are two kinds of code. A <strong>plan discount</strong> takes a percentage or fixed amount off a plan purchase, for the first period, a set number of periods, or permanently. A <strong>top-up</strong> adds a fixed credit to a customer's balance, which then pays their invoices; it is not a discount. A code that has been used can be turned off but not deleted.</p>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Code</th><th>Type</th><th>Amount</th><th>Applies to</th><th>Duration</th><th>Uses</th><th>Valid</th><th>Used</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function couponFormView() {
  const c = state.adminCoupons.find((x) => x.id === state.editingCouponId) ?? null;
  const v = (value, fallback = '') => (value === undefined || value === null ? fallback : esc(value));
  const selected = new Set(c?.planIds ?? []);
  const planChecks = state.plans.length
    ? state.plans
        .map(
          (p) =>
            `<label class="check"><input type="checkbox" name="planIds" value="${esc(p.id)}" ${selected.has(p.id) ? 'checked' : ''}> ${esc(p.name)}</label>`
        )
        .join('')
    : '<span class="muted small">Create a plan first.</span>';
  const target = c?.target ?? 'product';
  const kind = c?.kind ?? 'percent';
  const duration = c?.duration ?? 'once';
  const amountValue = c ? (c.kind === 'fixed' ? (c.amount / 100).toFixed(2) : c.amount) : '';
  const option = (current, val, label) => `<option value="${val}" ${current === val ? 'selected' : ''}>${label}</option>`;

  return `
    <form class="plan-form" data-form="coupon-admin" data-mode="${c ? 'edit' : 'create'}" data-coupon-id="${c ? c.id : ''}">
      <div class="section-head">
        <h3>${c ? `Edit coupon ${esc(c.code)}` : 'New coupon'}</h3>
        ${c ? `<button class="btn small" type="button" data-action="cancel-coupon-edit">Cancel editing</button>` : ''}
      </div>
      <div class="form-grid">
        <label>Code<input name="code" value="${v(c?.code)}" required maxlength="32" pattern="[A-Za-z0-9_-]{3,32}" title="Letters, digits, dashes and underscores"></label>
        <label>Name<input name="name" value="${v(c?.name)}" required maxlength="60"></label>
        <label>Type<select name="target">${option(target, 'product', 'Plan discount (on a plan purchase)')}${option(target, 'balance', 'Top-up (adds credit to the balance)')}</select></label>
        <label>Discount type (plan discounts)<select name="kind">${option(kind, 'percent', 'Percentage off')}${option(kind, 'fixed', 'Fixed amount (USD)')}</select></label>
        <label>Amount (% for discounts, USD for discounts and top-ups)<input name="amount" type="number" min="0" step="0.01" value="${amountValue}" required></label>
        <label>Duration (plan discounts)<select name="duration">${option(duration, 'once', 'First period only')}${option(duration, 'temporary', 'A number of periods')}${option(duration, 'permanent', 'Every period')}</select></label>
        <label>Number of periods (temporary)<input name="durationPeriods" type="number" min="1" max="120" step="1" value="${v(c?.durationPeriods)}"></label>
        <label>Total uses (empty = unlimited)<input name="maxUsesTotal" type="number" min="1" step="1" value="${v(c?.maxUsesTotal)}"></label>
        <label>Uses per customer (empty = unlimited)<input name="maxUsesPerUser" type="number" min="1" step="1" value="${c ? v(c.maxUsesPerUser) : '1'}"></label>
        <label>Starts (empty = now)<input name="startsAt" type="datetime-local" value="${toLocalInput(c?.startsAt)}"></label>
        <label>Expires (empty = never)<input name="expiresAt" type="datetime-local" value="${toLocalInput(c?.expiresAt)}"></label>
      </div>
      <fieldset class="plan-picks">
        <legend class="small muted">Plans it applies to (none ticked = all plans)</legend>
        ${planChecks}
      </fieldset>
      <label class="check"><input type="checkbox" name="active" ${c?.active === false ? '' : 'checked'}> Active</label>
      <div class="actions">
        <button class="btn primary" type="submit">${c ? 'Save changes' : 'Create coupon'}</button>
      </div>
    </form>`;
}

function cap(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

// --- event handling -----------------------------------------------------------

document.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action]');
  if (!el || el.disabled) return;
  if (el.tagName === 'A') event.preventDefault();
  const { action, id, plan, cycle } = el.dataset;

  switch (action) {
    case 'signout':
      return signOut();
    case 'show-register':
      state.view = 'register';
      return render();
    case 'show-login':
      state.view = 'login';
      return render();
    case 'cycle':
      state.cycle = cycle;
      if (state.coupon) return checkCoupon(state.coupon);
      return render();
    case 'clear-coupon':
      return checkCoupon('');
    case 'edit-coupon':
      state.editingCouponId = Number(id);
      render();
      document.querySelector('[data-form="coupon-admin"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return undefined;
    case 'cancel-coupon-edit':
      state.editingCouponId = null;
      return render();
    case 'toggle-coupon': {
      const c = state.adminCoupons.find((x) => x.id === Number(id));
      if (!c) return undefined;
      return run(
        () => api('PUT', `/api/admin/coupons/${c.id}`, { ...c, active: !c.active }),
        c.active ? 'Coupon turned off.' : 'Coupon turned on.'
      );
    }
    case 'delete-coupon': {
      const c = state.adminCoupons.find((x) => x.id === Number(id));
      if (!confirm(`Delete coupon ${c?.code ?? id}? Coupons that have been used cannot be deleted.`)) return undefined;
      return run(async () => {
        await api('DELETE', `/api/admin/coupons/${id}`);
        if (state.editingCouponId === Number(id)) state.editingCouponId = null;
      }, 'Coupon deleted.');
    }
    case 'purchase':
      return run(() => api('POST', '/api/subscription/purchase', { planId: plan, cycle, nodeId: nodeChoiceFor(plan), eggId: eggChoiceFor(plan), couponCode: state.coupon || undefined }).then(({ result }) => {
        if (result.activated) toast('Plan activated. Your server is being created.', 'success');
      }), 'Invoice issued. Your server will be created once payment is received.');
    case 'change':
      return run(() => api('POST', '/api/subscription/change', { planId: plan, cycle }), 'Plan change requested.');
    case 'cancel': {
      const sub = state.subscription;
      const question = sub?.status === 'pending_payment'
        ? 'Cancel this purchase? Its invoice will be voided.'
        : 'Cancel your plan at the end of this billing period?';
      if (!confirm(question)) return undefined;
      return run(() => api('POST', '/api/subscription/cancel'), 'Cancellation recorded.');
    }
    case 'resume':
      return run(() => api('POST', '/api/subscription/resume'), 'Plan kept.');
    case 'twofactor-start':
      return run(async () => {
        state.twoFactorSetup = await api('POST', '/api/account/2fa/start');
      }, '');
    case 'codes-saved':
      state.newRecoveryCodes = null;
      return render();
    case 'reset-2fa': {
      const email = el.dataset.email;
      if (!confirm(`Turn off two-factor sign-in for ${email}? They will sign in with their password alone until they turn it on again.`)) {
        return undefined;
      }
      return run(() => api('POST', `/api/admin/users/${encodeURIComponent(el.dataset.id)}/reset-2fa`), `Two-factor sign-in turned off for ${email}.`);
    }
    case 'reset-password': {
      const email = el.dataset.email;
      if (!confirm(`Reset the password for ${email}? Their current password stops working and they are signed out everywhere.`)) {
        return undefined;
      }
      return run(async () => {
        state.tempPassword = await api('POST', `/api/admin/customers/${encodeURIComponent(el.dataset.id)}/reset-password`);
      }, `New password created for ${email}.`);
    }
    case 'dismiss-temp':
      state.tempPassword = null;
      return render();
    case 'edit-plan':
      state.editingPlanId = id;
      render();
      document.querySelector('.plan-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return undefined;
    case 'cancel-edit':
      state.editingPlanId = null;
      return render();
    case 'admin-section':
      state.adminSection = el.dataset.section;
      history.replaceState(null, '', `#${state.adminSection}`);
      return render();
    case 'retry-provision':
      return run(async () => {
        const { result } = await api('POST', `/api/admin/subscriptions/${id}/retry`);
        if (!result.ok) throw new Error(`Still failing: ${result.error}`);
      }, 'Server created or restored.');
    case 'backup-now':
      return run(() => api('POST', '/api/admin/backups'), 'Backup made.');
    case 'staff-role':
      return run(() => api('PUT', `/api/admin/staff/${id}`, { role: el.dataset.role }), 'Role updated.');
    case 'reset-startup':
      return run(() => api('POST', '/api/subscription/startup/reset'), 'Startup command reset to the egg default.');
    case 'add-egg-row':
      el.closest('form').querySelector('[data-egg-list]').insertAdjacentHTML('beforeend', eggRowHtml(null));
      return undefined;
    case 'remove-egg-row':
      el.closest('[data-egg-row]').remove();
      return undefined;
    case 'delete-plan': {
      const p = state.plans.find((x) => x.id === id);
      if (!confirm(`Delete ${p?.name ?? id}? This cannot be undone. Plans that customers have used cannot be deleted.`)) return undefined;
      return run(async () => {
        await api('DELETE', `/api/admin/plans/${encodeURIComponent(id)}`);
        if (state.editingPlanId === id) state.editingPlanId = null;
      }, 'Plan deleted.');
    }
    default:
      return undefined;
  }
});

document.addEventListener('change', (event) => {
  if (event.target.dataset.role === 'location') {
    state.selectedNodeId = Number(event.target.value);
    render();
  }
  // Choosing an egg in a plan's list updates that row's Docker images and startup command.
  if (event.target.dataset.role === 'egg') {
    const row = event.target.closest('[data-egg-row]');
    const egg = state.eggs.find((e) => String(e.id) === event.target.value) ?? null;
    const image = row.querySelector('[name="eggImage"]');
    image.innerHTML = imageOptions(egg, null);
    image.disabled = !egg;
    row.querySelector('[name="eggStartup"]').value = egg?.startup ?? '';
  }
  // The customer's egg choice on a plan card, used when they buy.
  if (event.target.dataset.role === 'egg-choice') {
    state.eggChoice[event.target.dataset.plan] = Number(event.target.value);
  }
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form).entries());

  switch (form.dataset.form) {
    case 'login':
      return signIn(data);

    case 'login-code':
      return authenticate(
        () => api('POST', '/api/auth/login/verify', { challenge: state.challenge, code: data.code }),
        'Signed in.'
      );

    case 'twofactor-enable':
      return run(async () => {
        const result = await api('POST', '/api/account/2fa/enable', { code: data.code });
        state.newRecoveryCodes = result.recoveryCodes;
        state.twoFactorSetup = null;
      }, 'Two-factor sign-in is on.');

    case 'twofactor-disable':
      return run(async () => {
        await api('POST', '/api/account/2fa/disable', { password: data.password, code: data.code });
        state.newRecoveryCodes = null;
      }, 'Two-factor sign-in is off.');

    case 'twofactor-codes':
      return run(async () => {
        const result = await api('POST', '/api/account/2fa/recovery-codes', { password: data.password, code: data.code });
        state.newRecoveryCodes = result.recoveryCodes;
      }, 'New recovery codes created. The old ones no longer work.');

    case 'register':
      return authenticate(
        () => api('POST', '/api/auth/register', { name: data.name, email: data.email, password: data.password }),
        'Account created.'
      );

    case 'setup':
      if (data.password !== data.confirm) {
        toast('The passwords do not match.', 'error');
        return undefined;
      }
      return authenticate(
        () => api('POST', '/api/setup', { name: data.name, email: data.email, password: data.password }),
        'Administrator created.'
      );

    case 'coupon-check':
      return checkCoupon(data.code.trim());

    case 'redeem':
      return run(async () => {
        await api('POST', '/api/coupons/redeem', { code: data.code.trim() });
      }, 'Credit added to your balance.');

    case 'coupon-admin': {
      const editing = form.dataset.mode === 'edit';
      // A top-up always adds a fixed amount, whatever the discount-type box says.
      const fixed = data.kind === 'fixed' || data.target === 'balance';
      const payload = {
        code: data.code.trim(),
        name: data.name,
        kind: fixed ? 'fixed' : 'percent',
        target: data.target,
        amount: fixed ? Math.round(Number(data.amount) * 100) : Number(data.amount),
        planIds: data.target === 'product' ? new FormData(form).getAll('planIds') : null,
        duration: data.duration,
        durationPeriods: data.durationPeriods ? Number(data.durationPeriods) : null,
        maxUsesTotal: data.maxUsesTotal ? Number(data.maxUsesTotal) : null,
        maxUsesPerUser: data.maxUsesPerUser ? Number(data.maxUsesPerUser) : null,
        startsAt: toMs(data.startsAt),
        expiresAt: toMs(data.expiresAt),
        active: data.active === 'on',
      };
      return run(async () => {
        if (editing) await api('PUT', `/api/admin/coupons/${form.dataset.couponId}`, payload);
        else await api('POST', '/api/admin/coupons', payload);
        state.editingCouponId = null;
      }, editing ? 'Coupon saved.' : 'Coupon created.');
    }

    case 'settings':
      return run(
        () => api('PUT', '/api/admin/settings', { require2faForStaff: form.elements.require2faForStaff.checked }),
        'Settings saved.'
      );
    case 'staff':
      return run(
        () => api('POST', '/api/admin/staff', { name: data.name, email: data.email, password: data.password, role: data.role }),
        'Staff account added.'
      ).then(() => form.reset());
    case 'switch-egg':
      return run(() => api('POST', '/api/subscription/egg', { eggId: Number(data.eggId) }), 'Egg switched. Your server is updated.');

    case 'plan': {
      const payload = {
        name: data.name,
        status: data.status,
        weeklyCents: data.weeklyPrice ? Math.round(Number(data.weeklyPrice) * 100) : null,
        monthlyCents: Math.round(Number(data.monthlyPrice) * 100),
        yearlyCents: Math.round(Number(data.yearlyPrice) * 100),
        memoryMb: Number(data.memoryMb),
        diskMb: Number(data.diskMb),
        cpuPct: Number(data.cpuPct),
        eggOptions: [...form.querySelectorAll('[data-egg-row]')].map((row) => {
          const eggId = Number(row.querySelector('[name="eggId"]').value);
          const egg = state.eggs.find((e) => e.id === eggId);
          return {
            eggId,
            eggName: egg ? `${egg.nest} · ${egg.name}` : '',
            dockerImage: row.querySelector('[name="eggImage"]').value,
            startup: row.querySelector('[name="eggStartup"]').value,
          };
        }),
        sortOrder: Number(data.sortOrder || 0),
        ...placementFromChoice(data.placement),
        features: data.features,
      };
      const editing = form.dataset.mode === 'edit';
      return run(async () => {
        if (editing) await api('PUT', `/api/admin/plans/${encodeURIComponent(form.dataset.planId)}`, payload);
        else await api('POST', '/api/admin/plans', payload);
        state.editingPlanId = null;
      }, editing ? 'Plan saved.' : 'Plan created.');
    }

    default:
      return undefined;
  }
});

load();
