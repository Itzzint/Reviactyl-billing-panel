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
  tempPassword: null,
  nodes: [],
  nodesError: null,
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
  if (res.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/register') {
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
  return `login.html?next=${encodeURIComponent(PAGE === 'admin' ? 'admin.html' : 'account.html')}`;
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
    if (PAGE === 'admin' && !me.user.isAdmin) return goTo('account.html');
    if (PAGE === 'account' && me.user.isAdmin) return goTo('admin.html');
    Object.assign(state, {
      view: 'dashboard',
      signedIn: true,
      user: me.user,
      plans: plans.plans,
      subscription: sub.subscription,
      invoices: invoices.invoices,
    });
    try {
      state.nodes = (await api('GET', '/api/nodes')).nodes;
      state.nodesError = null;
      const usable = state.nodes.some((n) => n.id === state.selectedNodeId && n.available);
      if (!usable && state.selectedNodeId !== 'random') state.selectedNodeId = 'random';
    } catch (err) {
      state.nodes = [];
      state.nodesError = err.message;
    }
    if (state.user.isAdmin) {
      state.adminInvoices = (await api('GET', '/api/admin/invoices')).invoices;
      state.adminCoupons = (await api('GET', '/api/admin/coupons')).coupons;
      state.customers = (await api('GET', '/api/admin/customers')).customers;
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
  const safe = next && /^[a-z-]+\.html$/.test(next) ? next : null;
  goTo(safe ?? (user.isAdmin ? 'admin.html' : 'account.html'));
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
  if (PAGE === 'account' || PAGE === 'admin') return goTo('index.html');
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
  else if (state.view === 'register') app.innerHTML = registerView();
  else app.innerHTML = dashboardView();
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
    ? '<a class="btn small ghost" href="account.html">My billing</a>'
    : '<a class="btn small primary" href="login.html">Sign in</a>';
  return `
    <nav class="site-nav">
      <div class="site-nav-inner">
        <a class="logo" href="index.html"><span class="logo-mark">R</span>Reviactyl</a>
        <div class="site-links">
          <a href="plans.html" class="${active === 'plans' ? 'active' : ''}">Plans</a>
          <a href="index.html#how" class="hide-mobile ${active === 'home' ? 'active' : ''}">How it works</a>
          ${account}
        </div>
      </div>
    </nav>`;
}

const SITE_FOOTER = '<footer class="site-footer">Reviactyl billing · Game server hosting</footer>';

/** Front page: what the service is, how it works, and where to start. */
function infoView() {
  const start = state.signedIn
    ? '<a class="btn primary large" href="account.html">Go to my billing</a>'
    : '<a class="btn primary large" href="login.html?next=account.html">Create an account</a>';
  return `
    ${siteNav('home')}
    <header class="hero">
      <span class="eyebrow">Game server hosting · billed simply</span>
      <h1>Your game server,<br><span class="accent">billed without the fuss</span></h1>
      <p class="hero-lead">Pick a plan and pay. Your server is created on the panel automatically with the plan's memory, disk and CPU, and renews on its own.</p>
      <div class="hero-actions">${start}<a class="btn large" href="plans.html">See plans</a></div>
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
        ? `<a class="btn primary block" href="account.html">Buy in my account</a>`
        : `<a class="btn primary block" href="login.html?next=account.html">Sign in to buy</a>`;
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

function dashboardView() {
  const admin = state.user.isAdmin;
  return `
    <header class="topbar">
      <div>
        <div class="crumbs">Reviactyl / Billing</div>
        <h1>${admin ? 'Plan administration' : 'Billing'}</h1>
      </div>
      <div class="topbar-right">
        <span class="muted">${esc(state.user.email)}${admin ? ' · admin' : ''}</span>
        <a class="btn ghost" href="plans.html">Plans</a>
        <button class="btn ghost" data-action="signout">Sign out</button>
      </div>
    </header>
    <main class="grid">
      ${admin ? adminView() : customerView()}
    </main>`;
}

function customerView() {
  return `
    ${subscriptionCardView()}
    ${invoiceBannerView()}
    ${walletView()}
    ${plansView()}
    <section class="card span-2">${invoicesView()}</section>`;
}

function subscriptionCardView() {
  const sub = state.subscription;
  if (!sub || sub.status === 'cancelled') {
    return `<section class="card span-2"><h2>No active plan</h2><p class="muted">Choose a plan below. Your server is created on the panel as soon as your first payment is received.</p></section>`;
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
    ? `<div class="notice warn">The panel reported a problem: ${esc(sub.server.error)}. It will be retried automatically.</div>`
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
        <div class="small" style="margin-top:8px">${serverLine}</div>
        ${errorLine}${pending}${ending}
      </div>
      <div class="actions">${action}</div>
    </section>`;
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
          </tr>`
        )
        .join('')
    : `<tr><td colspan="5" class="muted center">No invoices yet.</td></tr>`;

  return `
    <div class="section-head"><h2>Invoices</h2></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Number</th><th>Description</th><th>Issued</th><th>Amount</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function adminView() {
  return `
    ${tempPasswordView()}
    <section class="card span-2">
      <div class="section-head">
        <div>
          <h2>Plan catalogue</h2>
          <p class="muted small">Plans marked Frozen, Sold out or Not available stay visible to customers but cannot be bought. Existing customers are not affected. Plans in use can't be deleted; change their status instead.</p>
        </div>
      </div>
      ${adminInvoicesView()}
      ${planTableView()}
      ${planFormView()}
    </section>
    <section class="card span-2">
      ${couponsAdminView()}
      ${couponFormView()}
    </section>
    <section class="card span-2">
      ${customersView()}
    </section>`;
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
            <td><strong>${esc(c.email)}</strong><div class="muted small">${esc(c.name)}</div></td>
            <td>${money(c.balanceCents)}</td>
            <td>${shortDate(c.createdAt)}</td>
            <td class="right"><button class="btn small" data-action="reset-password" data-id="${c.id}" data-email="${esc(c.email)}">Reset password</button></td>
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
        <td class="small muted">egg ${p.ptero.eggId} · ${placementText(p)}</td>
        <td class="right actions">
          <button class="btn small" data-action="edit-plan" data-id="${esc(p.id)}">Edit</button>
          <button class="btn small danger-ghost" data-action="delete-plan" data-id="${esc(p.id)}">Delete</button>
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

  return `
    <form class="plan-form" data-form="plan" data-mode="${plan ? 'edit' : 'create'}" data-plan-id="${plan ? esc(plan.id) : ''}">
      <div class="section-head">
        <h3>${plan ? `Edit ${esc(plan.name)}` : 'New plan'}</h3>
        ${plan ? `<button class="btn small" type="button" data-action="cancel-edit">Cancel editing</button>` : ''}
      </div>
      <div class="form-grid">
        <label>Plan ID<input name="id" value="${v(plan?.id)}" placeholder="e.g. team" ${plan ? 'disabled' : 'required'} pattern="[a-z0-9][a-z0-9-]{1,31}" title="Lowercase letters, digits and dashes"></label>
        <label>Name<input name="name" value="${v(plan?.name)}" maxlength="40" required></label>
        <label>Status<select name="status">${statusOptions}</select></label>
        <label>Weekly price (USD, empty = not offered weekly)<input name="weeklyPrice" type="number" min="0" step="0.01" value="${dollars(plan?.weeklyCents)}"></label>
        <label>Monthly price (USD)<input name="monthlyPrice" type="number" min="0" step="0.01" value="${dollars(plan?.monthlyCents)}" required></label>
        <label>Yearly price (USD)<input name="yearlyPrice" type="number" min="0" step="0.01" value="${dollars(plan?.yearlyCents)}" required></label>
        <label>Memory (MB)<input name="memoryMb" type="number" min="128" step="1" value="${v(plan?.memoryMb)}" required></label>
        <label>Disk (MB)<input name="diskMb" type="number" min="512" step="1" value="${v(plan?.diskMb)}" required></label>
        <label>CPU (%)<input name="cpuPct" type="number" min="10" step="1" value="${v(plan?.cpuPct)}" required></label>
        <label>Egg ID<input name="pteroEggId" type="number" min="1" step="1" value="${v(plan?.ptero.eggId)}" required></label>
        <label>Placement<select name="placement">${placementOptions(plan)}</select></label>
        <label>Display order<input name="sortOrder" type="number" min="-1000" max="1000" step="1" value="${v(plan?.sortOrder, '0')}"></label>
      </div>
      <div class="form-grid">
        <label>Docker image<input name="pteroDockerImage" value="${v(plan?.ptero.dockerImage)}" maxlength="200" required></label>
        <label>Startup command<input name="pteroStartup" value="${v(plan?.ptero.startup)}" maxlength="2000" required></label>
      </div>
      <label>Features (one per line)<textarea name="features" rows="4" maxlength="2000">${features}</textarea></label>
      <div class="actions">
        <button class="btn primary" type="submit">${plan ? 'Save changes' : 'Create plan'}</button>
      </div>
    </form>`;
}

/** The node value sent with a purchase: only customer-choice plans take the customer's pick. */
function nodeChoiceFor(planId) {
  const plan = state.plans.find((p) => p.id === planId);
  return plan?.placement === 'customer' ? state.selectedNodeId : undefined;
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
    <section class="card span-2" style="display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap;align-items:flex-end">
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
              <button class="btn small" data-action="edit-coupon" data-id="${c.id}">Edit</button>
              <button class="btn small" data-action="toggle-coupon" data-id="${c.id}">${c.active ? 'Turn off' : 'Turn on'}</button>
              ${c.uses === 0 ? `<button class="btn small danger-ghost" data-action="delete-coupon" data-id="${c.id}">Delete</button>` : ''}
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
      return run(() => api('POST', '/api/subscription/purchase', { planId: plan, cycle, nodeId: nodeChoiceFor(plan), couponCode: state.coupon || undefined }).then(({ result }) => {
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
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form).entries());

  switch (form.dataset.form) {
    case 'login':
      return authenticate(
        () => api('POST', '/api/auth/login', { email: data.email, password: data.password }),
        'Signed in.'
      );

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

    case 'plan': {
      const payload = {
        id: data.id,
        name: data.name,
        status: data.status,
        weeklyCents: data.weeklyPrice ? Math.round(Number(data.weeklyPrice) * 100) : null,
        monthlyCents: Math.round(Number(data.monthlyPrice) * 100),
        yearlyCents: Math.round(Number(data.yearlyPrice) * 100),
        memoryMb: Number(data.memoryMb),
        diskMb: Number(data.diskMb),
        cpuPct: Number(data.cpuPct),
        pteroEggId: Number(data.pteroEggId),
        pteroDockerImage: data.pteroDockerImage,
        pteroStartup: data.pteroStartup,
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
