import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import * as auth from './auth.js';
import { AuthError } from './auth.js';
import * as billing from './billing.js';
import { BillingError } from './billing.js';
import * as coupons from './coupons.js';
import * as service from './service.js';
import * as staff from './staff.js';
import { audit, listAudit } from './audit.js';
import { REQUIRE_2FA_STAFF, getSetting, requiresTwoFactorForStaff, setSetting, twoFactorRequired } from './settings.js';
import { LAST_BACKUP, backupDue, defaultBackupDir, listBackups, runBackup } from './backup.js';
import * as totp from './totp.js';
import { mailerFromEnv } from './mailer.js';
import { renderInvoice } from './invoice-view.js';
import { makeNotifier, invoiceIssuedText, paymentReceivedText } from './notify.js';
import { PterodactylClient, PterodactylError } from './pterodactyl.js';
import {
  HOUR,
  MINUTE,
  DbRateLimiter,
  clearedSessionCookie,
  clientAddress,
  isSameOrigin,
  sessionCookie,
  sessionFromCookie,
} from './security.js';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
// Pages served without the .html extension: /account is account.html.
const CLEAN_PAGES = new Set(['index', 'plans', 'login', 'account', 'admin']);

/** Remembers the result of a slow load for `ttlMs`. Callers that arrive while it loads share that one load. */
function cachedLoader(load, ttlMs) {
  let value;
  let loadedAt = 0;
  let pending = null;
  return () => {
    if (value !== undefined && Date.now() - loadedAt < ttlMs) return Promise.resolve(value);
    if (!pending) {
      pending = load()
        .then((result) => {
          value = result;
          loadedAt = Date.now();
          return result;
        })
        .finally(() => {
          pending = null;
        });
    }
    return pending;
  };
}
const MAX_BODY_BYTES = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
/** Headers sent with every response. Scripts may only come from this site, so injected inline code does not run. */
function securityHeaders({ secure }) {
  const headers = {
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  // Only send HSTS when cookies are Secure, i.e. when the site is meant to be HTTPS-only.
  if (secure) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return headers;
}

/** Sign-in attempts that fail, per address and per email. Successful sign-ins do not count. */
const LOGIN_WINDOW = { windowMs: 15 * MINUTE };
const LOGIN_LIMIT_PER_ADDRESS = { max: 30, ...LOGIN_WINDOW };
const LOGIN_LIMIT_PER_EMAIL = { max: 10, ...LOGIN_WINDOW };

class ValidationError extends BillingError {
  constructor(message) {
    super(400, message);
  }
}

/** A 429 that tells the client how long to wait (sent as Retry-After). */
function tooManyRequests(seconds) {
  const error = new BillingError(429, `Too many attempts. Try again in ${Math.ceil(seconds / 60)} minute(s).`);
  error.retryAfter = seconds;
  return error;
}

/** Stand-in used when the panel is not configured, so billing still works and errors are recorded clearly. */
export function unconfiguredPanel() {
  const fail = async () => {
    throw new PterodactylError(503, 'Pterodactyl is not configured: set PTERODACTYL_URL and PTERODACTYL_API_KEY');
  };
  return {
    findUserIdByEmail: fail,
    createUser: fail,
    createServer: fail,
    applyLimits: fail,
    suspend: fail,
    unsuspend: fail,
    listNodes: fail,
    listLocations: fail,
    listFreeAllocations: fail,
  };
}

/** Builds a panel client from environment variables, or the unconfigured stand-in. */
export function panelFromEnv(env = process.env) {
  if (!env.PTERODACTYL_URL || !env.PTERODACTYL_API_KEY) return unconfiguredPanel();
  return new PterodactylClient({
    baseUrl: env.PTERODACTYL_URL,
    apiKey: env.PTERODACTYL_API_KEY,
  });
}

function compile(pattern) {
  const keys = [];
  const source = pattern.replace(/:(\w+)/g, (_, key) => {
    keys.push(key);
    return '([^/]+)';
  });
  return { re: new RegExp(`^${source}$`), keys };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BillingError(413, 'Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonObject(text) {
  if (text === '') return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError('Malformed JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('Body must be a JSON object');
  }
  return parsed;
}

function send(res, status, payload, headers = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** An ID from the URL: a positive whole number, or a 400. */
function idParam(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new BillingError(400, 'Invalid ID');
  return n;
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new ValidationError(`${field} is required`);
  return value.trim();
}

export function createApp({
  db,
  ptero = unconfiguredPanel(),
  secureCookies = process.env.COOKIE_SECURE !== 'false',
  trustProxy = process.env.TRUST_PROXY === 'true',
  limiter = new DbRateLimiter(db),
  mailer = mailerFromEnv(),
  panelUrl = (process.env.PTERODACTYL_URL ?? '').replace(/\/+$/, '') || null,
  backupDir = defaultBackupDir(process.env.DB_PATH || 'data/billing.db'),
  backupKeep = Number(process.env.BACKUP_KEEP) || 14,
  backupsEnabled = process.env.BACKUPS_ENABLED !== 'false',
}) {
  const notify = makeNotifier(db, mailer);
  const routes = [];
  // staffRead: support staff may call this route, but only with GET.
  const add = (method, pattern, handler, { auth: needsAuth = true, admin = false, staffRead = false } = {}) => {
    routes.push({ method, ...compile(pattern), handler, needsAuth, admin, staffRead });
  };
  const cookieOptions = { secure: secureCookies };

  /** Refuses the request when `key` has used up its allowance; otherwise counts this attempt. */
  const takeOrRefuse = (key, options) => {
    const wait = limiter.take(key, options);
    if (wait) throw tooManyRequests(wait);
  };

  // --- Setup and accounts ----------------------------------------------
  add('GET', '/api/setup', async () => ({ body: { needsSetup: auth.needsSetup(db) } }), { auth: false });

  add('POST', '/api/setup', async ({ body, ip }) => {
    takeOrRefuse(`setup:${ip}`, { max: 10, windowMs: 15 * MINUTE });
    const created = auth.setupAdmin(db, {
      email: body.email,
      name: body.name,
      password: body.password,
    });
    return { status: 201, body: { user: created.user }, session: created.token };
  }, { auth: false });

  add('POST', '/api/auth/register', async ({ body, ip }) => {
    takeOrRefuse(`register:${ip}`, { max: 20, windowMs: HOUR });
    const result = auth.register(db, { email: body.email, name: body.name, password: body.password });
    return { status: 201, body: { user: result.user }, session: result.token };
  }, { auth: false });

  add('POST', '/api/auth/login', async ({ body, ip }) => {
    const email = String(body.email ?? '').trim().toLowerCase();
    const addressKey = `login-ip:${ip}`;
    const emailKey = `login-email:${email}`;
    for (const [key, options] of [
      [addressKey, LOGIN_LIMIT_PER_ADDRESS],
      [emailKey, LOGIN_LIMIT_PER_EMAIL],
    ]) {
      const wait = limiter.blocked(key, options);
      if (wait) throw tooManyRequests(wait);
    }
    const session = auth.login(db, body.email, body.password);
    if (!session) {
      limiter.record(addressKey, LOGIN_LIMIT_PER_ADDRESS);
      limiter.record(emailKey, LOGIN_LIMIT_PER_EMAIL);
      throw new BillingError(401, 'Invalid email or password');
    }
    limiter.clear(emailKey);
    // Two-factor sign-in on: no session yet, the app asks for the code next.
    if (session.challenge) return { body: { needsCode: true, challenge: session.challenge } };
    return { body: { user: session.user }, session: session.token };
  }, { auth: false });

  add('POST', '/api/auth/login/verify', async ({ body, ip }) => {
    takeOrRefuse(`login-code-ip:${ip}`, { max: 30, windowMs: 15 * MINUTE });
    const session = auth.completeLogin(db, String(body.challenge ?? ''), String(body.code ?? ''));
    if (!session) throw new BillingError(401, 'That code is not right, or the sign-in expired. Sign in again.');
    return { body: { user: session.user }, session: session.token };
  }, { auth: false });

  // --- Two-factor sign-in for every account ----------------------------
  add('POST', '/api/account/2fa/start', async ({ user }) => {
    const secret = auth.startTwoFactorSetup(db, user.id);
    return { body: { secret, uri: totp.otpauthUri(secret, user.email) } };
  });
  add('POST', '/api/account/2fa/enable', async ({ user, body }) => {
    takeOrRefuse(`2fa-user:${user.id}`, { max: 10, windowMs: 15 * MINUTE });
    return { body: { recoveryCodes: auth.enableTwoFactor(db, user.id, String(body.code ?? '')) } };
  });
  add('POST', '/api/account/2fa/disable', async ({ user, body }) => {
    takeOrRefuse(`2fa-user:${user.id}`, { max: 10, windowMs: 15 * MINUTE });
    auth.disableTwoFactor(db, user.id, body.password, String(body.code ?? ''));
    return { body: { ok: true } };
  });
  add('POST', '/api/account/2fa/recovery-codes', async ({ user, body }) => {
    takeOrRefuse(`2fa-user:${user.id}`, { max: 10, windowMs: 15 * MINUTE });
    return { body: { recoveryCodes: auth.regenerateRecoveryCodes(db, user.id, body.password, String(body.code ?? '')) } };
  });
  // An administrator clears it for someone who lost their phone and recovery codes.
  add('POST', '/api/admin/users/:id/reset-2fa', async ({ user, params }) => {
    billing.requireAdmin(user);
    const id = idParam(params.id);
    const row = billing.userRowById(db, id);
    if (!row) throw new BillingError(404, 'No such account');
    auth.clearTwoFactor(db, id);
    audit(db, user, 'user.2fa_reset', row.email);
    return { body: { ok: true } };
  }, { admin: true });

  add('POST', '/api/auth/logout', async ({ token }) => {
    auth.logout(db, token);
    return { status: 204, clearSession: true };
  });

  add('GET', '/api/me', async ({ user }) => ({
    body: {
      user: { ...user, balanceCents: billing.balanceOf(db, user.id), twoFactorRequired: twoFactorRequired(db, user) },
    },
  }));

  add('GET', '/api/health', async () => ({ body: { ok: true } }), { auth: false });

  // --- Plans -----------------------------------------------------------
  // Public, so the front page can show prices. Panel settings are only included for admins.
  add('GET', '/api/plans', async ({ token }) => {
    const viewer = auth.userFromToken(db, token);
    return { body: { plans: billing.listPlans(db, { admin: Boolean(viewer?.isAdmin) }) } };
  }, { auth: false });

  // --- Nodes (where servers can be placed) -----------------------------
  // Listing locations reads every allocation on the panel, which is slow. Pages share one copy for a minute.
  // Purchases do not use this copy: they check the chosen node on the panel at the time of purchase.
  const NODES_TTL_MS = 60 * 1000;
  let nodesCache = null;
  let nodesCachedAt = 0;
  let nodesLoading = null;
  const cachedNodes = () => {
    if (nodesCache && Date.now() - nodesCachedAt < NODES_TTL_MS) return Promise.resolve(nodesCache);
    if (!nodesLoading) {
      nodesLoading = service
        .listNodes(ptero)
        .then((nodes) => {
          nodesCache = nodes;
          nodesCachedAt = Date.now();
          return nodes;
        })
        .finally(() => {
          nodesLoading = null;
        });
    }
    return nodesLoading;
  };
  add('GET', '/api/nodes', async () => ({ body: { nodes: await cachedNodes() } }));

  // --- Subscription ----------------------------------------------------
  add('GET', '/api/subscription', async ({ user }) => {
    const subscription = billing.getSubscription(db, user.id);
    if (subscription?.server?.identifier && panelUrl) {
      subscription.server.panelUrl = `${panelUrl}/server/${subscription.server.identifier}`;
    }
    return { body: { subscription } };
  });

  add('POST', '/api/subscription/purchase', async ({ user, body }) => {
    const result = await service.purchase(db, ptero, user, {
      planId: requireString(body.planId, 'planId'),
      cycle: requireString(body.cycle, 'cycle'),
      nodeId: body.nodeId,
      eggId: body.eggId,
      couponCode: body.couponCode,
    });
    const issued = !result.activated && result.invoiceId != null ? invoiceIssuedText(db, result.invoiceId) : null;
    if (issued) notify(user.id, issued.subject, issued.text);
    return { status: 201, body: { result, subscription: billing.getSubscription(db, user.id) } };
  });

  add('POST', '/api/subscription/egg', async ({ user, body }) => {
    takeOrRefuse(`server-action:${user.id}`, { max: 30, windowMs: 15 * MINUTE });
    await service.switchEgg(db, ptero, user.id, Number(body.eggId));
    return { body: { subscription: billing.getSubscription(db, user.id) } };
  });

  add('POST', '/api/subscription/startup/reset', async ({ user }) => {
    takeOrRefuse(`server-action:${user.id}`, { max: 30, windowMs: 15 * MINUTE });
    await service.resetStartup(db, ptero, user.id);
    return { body: { subscription: billing.getSubscription(db, user.id) } };
  });

  add('POST', '/api/subscription/change', async ({ user, body }) => {
    const result = await service.changePlan(db, ptero, user.id, {
      planId: requireString(body.planId, 'planId'),
      cycle: requireString(body.cycle, 'cycle'),
    });
    return { body: { result, subscription: billing.getSubscription(db, user.id) } };
  });

  add('POST', '/api/subscription/cancel', async ({ user }) => {
    const result = await service.cancel(db, ptero, user.id);
    return { body: { result, subscription: billing.getSubscription(db, user.id) } };
  });

  add('POST', '/api/subscription/resume', async ({ user }) => {
    billing.resumeSubscription(db, user.id);
    return { body: { subscription: billing.getSubscription(db, user.id) } };
  });

  // --- Invoices ----------------------------------------------------------
  add('GET', '/api/invoices', async ({ user }) => ({ body: { invoices: billing.listInvoices(db, user.id) } }));
  add('GET', '/api/invoices/:number/print', async ({ user, params }) => ({
    html: renderInvoice(billing.invoiceForViewer(db, user, params.number)),
  }));

  // --- Coupons (customers) -----------------------------------------------
  // Shows what a plan coupon would take off, before the customer buys.
  // Codes are guessable only slowly: every check and redemption counts against the customer and the address.
  const COUPON_LIMIT = { max: 30, windowMs: 15 * MINUTE };
  const couponAttempt = ({ user, ip }) => {
    takeOrRefuse(`coupon-user:${user.id}`, COUPON_LIMIT);
    takeOrRefuse(`coupon-ip:${ip}`, { max: 120, windowMs: 15 * MINUTE });
  };

  add('POST', '/api/coupons/preview', async ({ user, body, ip }) => {
    couponAttempt({ user, ip });
    return {
      body: {
        preview: billing.previewCoupon(db, user, {
          code: body.code,
          planId: requireString(body.planId, 'planId'),
          cycle: requireString(body.cycle, 'cycle'),
        }),
      },
    };
  });

  // Adds a top-up code's credit to the customer's balance. The balance then pays open invoices.
  add('POST', '/api/coupons/redeem', async ({ user, body, ip }) => {
    couponAttempt({ user, ip });
    const result = await service.redeemCredit(db, ptero, user, requireString(body.code, 'code'));
    if (result.addedCents > 0) notify(user.id, ...Object.values(paymentReceivedText(result)));
    return { body: result };
  });

  // --- Coupons (admins) --------------------------------------------------
  add('GET', '/api/admin/coupons', async ({ user }) => ({
    body: { coupons: coupons.listCoupons(db, user) },
  }), { admin: true, staffRead: true });

  add('POST', '/api/admin/coupons', async ({ user, body }) => ({
    status: 201,
    body: { coupon: coupons.createCoupon(db, user, body) },
  }), { admin: true });

  add('PUT', '/api/admin/coupons/:id', async ({ user, params, body }) => ({
    body: { coupon: coupons.updateCoupon(db, user, params.id, body) },
  }), { admin: true });

  add('DELETE', '/api/admin/coupons/:id', async ({ user, params }) => {
    coupons.deleteCoupon(db, user, params.id);
    return { status: 204 };
  }, { admin: true });

  // --- Plan administration (admins only) -------------------------------
  add('POST', '/api/admin/plans', async ({ user, body }) => ({
    status: 201,
    body: { plan: billing.createPlan(db, user, body) },
  }), { admin: true });

  add('PUT', '/api/admin/plans/:id', async ({ user, params, body }) => ({
    body: { plan: billing.updatePlan(db, user, params.id, body) },
  }), { admin: true });

  add('DELETE', '/api/admin/plans/:id', async ({ user, params }) => {
    billing.deletePlan(db, user, params.id);
    return { status: 204 };
  }, { admin: true });

  // --- Open invoices (paid from balance only) ----------------------------
  add('GET', '/api/admin/invoices', async () => ({
    body: { invoices: billing.listOpenInvoices(db) },
  }), { admin: true, staffRead: true });

  // Panel eggs, so the plan form can offer a choice instead of asking for numbers and image names.
  const eggsCached = cachedLoader(() => service.listEggs(ptero), 5 * 60 * 1000);
  add('GET', '/api/admin/eggs', async () => ({ body: { eggs: await eggsCached() } }), { admin: true, staffRead: true });

  // --- Overview, staff and audit trail ---------------------------------
  add('GET', '/api/admin/report', async ({ user }) => ({ body: { report: billing.adminReport(db, user) } }), {
    admin: true,
    staffRead: true,
  });
  add('GET', '/api/admin/audit', async ({ user }) => {
    billing.requireStaff(user);
    return { body: { entries: listAudit(db) } };
  }, { admin: true, staffRead: true });
  add('GET', '/api/admin/staff', async ({ user }) => ({ body: { staff: staff.listStaff(db, user) } }), {
    admin: true,
    staffRead: true,
  });
  add('POST', '/api/admin/staff', async ({ user, body }) => ({
    status: 201,
    body: {
      staff: staff.createStaff(db, user, {
        email: requireString(body.email, 'email'),
        name: requireString(body.name, 'name'),
        password: requireString(body.password, 'password'),
        role: requireString(body.role, 'role'),
      }),
    },
  }), { admin: true });
  // --- Settings and backups ------------------------------------------------
  const backupStatus = () => {
    const files = listBackups(backupDir);
    return {
      enabled: backupsEnabled,
      lastAt: Number(getSetting(db, LAST_BACKUP, '0')) || null,
      count: files.length,
      latest: files[0]?.name ?? null,
      keep: backupKeep,
      everyHours: Number(process.env.BACKUP_EVERY_HOURS) || 24,
    };
  };

  add('GET', '/api/admin/settings', async () => ({
    body: { settings: { require2faForStaff: requiresTwoFactorForStaff(db) }, backups: backupStatus() },
  }), { admin: true, staffRead: true });

  add('PUT', '/api/admin/settings', async ({ user, body }) => {
    billing.requireAdmin(user);
    if (typeof body.require2faForStaff !== 'boolean') throw new BillingError(400, 'require2faForStaff must be true or false');
    setSetting(db, REQUIRE_2FA_STAFF, body.require2faForStaff ? '1' : '0');
    audit(db, user, 'settings.update', REQUIRE_2FA_STAFF, { value: body.require2faForStaff });
    return { body: { settings: { require2faForStaff: body.require2faForStaff } } };
  }, { admin: true });

  add('POST', '/api/admin/backups', async ({ user }) => {
    billing.requireAdmin(user);
    if (!backupsEnabled) throw new BillingError(400, 'Backups are turned off (BACKUPS_ENABLED=false).');
    const file = runBackup(db, backupDir, backupKeep);
    audit(db, user, 'backup.create', basename(file));
    return { body: { backups: backupStatus() } };
  }, { admin: true });

  add('PUT', '/api/admin/staff/:id', async ({ user, params, body }) => ({
    body: { staff: staff.setStaffRole(db, user, idParam(params.id), requireString(body.role, 'role')) },
  }), { admin: true });
  add('POST', '/api/admin/subscriptions/:id/retry', async ({ user, params }) => ({
    body: { result: await service.retryProvisioning(db, ptero, user, idParam(params.id)) },
  }), { admin: true });

  // --- Customers and passwords (admins only) -----------------------------
  add('GET', '/api/admin/customers', async ({ user }) => ({
    body: { customers: billing.listCustomers(db, user) },
  }), { admin: true, staffRead: true });

  // Sets a new random password for a customer and returns it once. There is no self-service reset.
  add('POST', '/api/admin/customers/:id/reset-password', async ({ user, params }) => {
    takeOrRefuse(`reset:${user.id}`, { max: 30, windowMs: 15 * MINUTE });
    return { body: service.resetCustomerPassword(db, user, Number(params.id)) };
  }, { admin: true });

  // --- Routing ----------------------------------------------------------
  async function handleApi(req, res, url) {
    const candidates = routes.filter((r) => r.re.test(url.pathname));
    if (candidates.length === 0) throw new BillingError(404, 'Not found');
    const route = candidates.find((r) => r.method === req.method);
    if (!route) throw new BillingError(405, 'Method not allowed');

    const match = url.pathname.match(route.re);
    const params = Object.fromEntries(route.keys.map((k, i) => [k, match[i + 1]]));

    const changes = req.method !== 'GET' && req.method !== 'HEAD';
    // Cross-site form posts and scripts from other sites cannot make a change: the request must come
    // from this site and carry JSON. Browsers cannot send JSON cross-site without a permission check.
    if (changes) {
      if (!isSameOrigin(req, { trustProxy })) throw new BillingError(403, 'Cross-site requests are not allowed');
      const type = String(req.headers['content-type'] ?? '');
      if (!type.startsWith('application/json')) throw new BillingError(415, 'Send changes as JSON');
    }

    const token = sessionFromCookie(req.headers.cookie);
    let user = null;
    if (route.needsAuth) {
      user = auth.userFromToken(db, token);
      if (!user) throw new BillingError(401, 'Not signed in');
      if (route.admin && twoFactorRequired(db, user)) {
        throw new BillingError(403, 'Turn on two-factor sign-in on your account page to use the admin area.');
      }
      if (route.admin) {
        const supportCanRead = route.staffRead && user.isSupport && route.method === 'GET';
        if (!user.isAdmin && !supportCanRead) throw new BillingError(403, 'Admin access required');
      }
    }

    const body = changes ? parseJsonObject(await readBody(req)) : {};
    const ip = clientAddress(req, { trustProxy });
    const result = await route.handler({ user, token, params, body, ip });

    const headers = { ...securityHeaders({ secure: secureCookies }) };
    if (result.session) headers['Set-Cookie'] = sessionCookie(result.session, cookieOptions);
    if (result.clearSession) headers['Set-Cookie'] = clearedSessionCookie(cookieOptions);
    if (result.html !== undefined) {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(result.html);
      return;
    }
    send(res, result.status ?? 200, result.body, headers);
  }

  async function serveStatic(pathname, res, search = '') {
    // The old addresses (/account.html) move to the clean ones (/account), keeping any query string.
    if (pathname.endsWith('.html') && CLEAN_PAGES.has(pathname.slice(1, -5))) {
      const bare = pathname.slice(1, -5);
      res.writeHead(301, { ...securityHeaders({ secure: secureCookies }), Location: (bare === 'index' ? '/' : `/${bare}`) + search });
      res.end();
      return;
    }
    let relative;
    try {
      relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    } catch {
      throw new BillingError(404, 'Not found');
    }
    if (relative.includes('\0')) throw new BillingError(404, 'Not found');
    if (CLEAN_PAGES.has(relative)) relative += '.html';
    // Account sub-pages are the same page; the app picks the section from the address.
    if (/^account\/(plans|invoices)$/.test(relative)) relative = 'account.html';
    const file = resolve(PUBLIC_DIR, relative);
    if (!file.startsWith(PUBLIC_DIR + sep)) throw new BillingError(404, 'Not found');
    try {
      const data = await readFile(file);
      res.writeHead(200, {
        ...securityHeaders({ secure: secureCookies }),
        'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    } catch {
      throw new BillingError(404, 'Not found');
    }
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const headers = securityHeaders({ secure: secureCookies });
    try {
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else await serveStatic(url.pathname, res, url.search);
    } catch (err) {
      if (err instanceof PterodactylError) {
        // The panel's own wording stays in the server log; customers get a plain message.
        if (err.status !== 503) console.error('[panel]', err.status, err.message, JSON.stringify(err.detail ?? null));
        send(res, err.status === 503 ? 503 : 502, { error: err.status === 503 ? err.message : 'The game server panel did not respond as expected. Try again shortly.' }, headers);
      } else if (err instanceof BillingError || err instanceof AuthError) {
        if (err.retryAfter) headers['Retry-After'] = String(err.retryAfter);
        send(res, err.status, { error: err.message }, headers);
      } else {
        console.error('[server]', err);
        send(res, 500, { error: 'Internal server error' }, headers);
      }
    }
  };
}

/**
 * Creates the administrator from ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_NAME when there are no users yet.
 * Used by Docker deployments so the password is set at deploy time. Returns true when it created the account.
 */
export function bootstrapAdmin(db, env = process.env) {
  if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) return false;
  if (!auth.needsSetup(db)) return false;
  auth.setupAdmin(db, {
    email: env.ADMIN_EMAIL,
    name: env.ADMIN_NAME || 'Administrator',
    password: env.ADMIN_PASSWORD,
  });
  return true;
}

/**
 * Runs the renewal job on a timer, so renewals, overdue suspensions and retries happen without cron.
 * Runs are never overlapped: if one is still going when the next is due, that tick is skipped.
 * Returns a function that stops the timer.
 */
export function startRenewalScheduler(
  db,
  ptero,
  { intervalMs = 60 * 60 * 1000, log = console, notify, renewals = true, backups = null } = {}
) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (renewals) {
        const summary = await service.runRenewals(db, ptero, Date.now(), notify);
        log.log('[renewals]', JSON.stringify(summary));
      }
    } catch (err) {
      log.error('[renewals] failed:', err.message);
    }
    try {
      if (backups && backupDue(db, Date.now(), backups.everyMs)) {
        log.log('[backup]', basename(runBackup(db, backups.dir, backups.keep)));
      }
    } catch (err) {
      log.error('[backup] failed:', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  // Run once shortly after start-up so a restart never waits a full hour.
  const first = setTimeout(tick, 10_000);
  return () => {
    clearInterval(timer);
    clearTimeout(first);
  };
}

// Run directly: `npm start`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = openDb();
  try {
    if (bootstrapAdmin(db)) console.log(`Administrator ${process.env.ADMIN_EMAIL} created from ADMIN_EMAIL / ADMIN_PASSWORD.`);
  } catch (err) {
    console.error(`Could not create the administrator: ${err.message}`);
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  const ptero = panelFromEnv();
  const server = createServer(createApp({ db, ptero }));
  const backupsOn = process.env.BACKUPS_ENABLED !== 'false';
  startRenewalScheduler(db, ptero, {
    notify: makeNotifier(db, mailerFromEnv()),
    renewals: process.env.RENEWALS_ENABLED !== 'false',
    backups: backupsOn
      ? {
          dir: defaultBackupDir(process.env.DB_PATH || 'data/billing.db'),
          keep: Number(process.env.BACKUP_KEEP) || 14,
          everyMs: (Number(process.env.BACKUP_EVERY_HOURS) || 24) * 60 * 60 * 1000,
        }
      : null,
  });
  server.listen(port, () => {
    console.log(`Reviactyl billing running at http://localhost:${port}`);
    if (auth.needsSetup(db)) console.log('First run: open the page in a browser to create the administrator account.');
  });
}
