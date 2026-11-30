import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../src/db.js';
import { createApp, unconfiguredPanel, bootstrapAdmin } from '../src/server.js';
import * as auth from '../src/auth.js';
import * as service from '../src/service.js';

const DAY = 24 * 60 * 60 * 1000;

/** Records every call made to the Pterodactyl panel so tests can assert on what would have happened. */
function fakePanel() {
  const calls = [];
  let nextServerId = 100;
  return {
    calls,
    async findUserIdByEmail(email) {
      calls.push(['findUser', email]);
      return null;
    },
    async createUser({ email }) {
      calls.push(['createUser', email]);
      return 7;
    },
    async createServer({ ownerId, plan, allocationId }) {
      calls.push(['createServer', ownerId, plan.id, allocationId]);
      const id = nextServerId++;
      return { id, identifier: `srv${id}` };
    },
    // Node 2 is nearly full (1 GB free), so no 8 GB plan fits there.
    async listNodes() {
      return [
        { id: 1, name: 'Node A', location_id: 1, memory: 16384, memory_overallocate: 0, disk: 200000, disk_overallocate: 0, allocated_resources: { memory: 0, disk: 0 }, maintenance_mode: false },
        { id: 2, name: 'Node B', location_id: 1, memory: 9216, memory_overallocate: 0, disk: 200000, disk_overallocate: 0, allocated_resources: { memory: 8192, disk: 0 }, maintenance_mode: false },
        { id: 3, name: 'Node C', location_id: 1, memory: 16384, memory_overallocate: 0, disk: 200000, disk_overallocate: 0, allocated_resources: { memory: 0, disk: 0 }, maintenance_mode: true },
      ];
    },
    async listLocations() {
      return new Map([[1, 'Europe']]);
    },
    async listFreeAllocations(nodeId) {
      return [{ id: nodeId * 10 }];
    },
    async applyLimits(serverId, plan) {
      calls.push(['applyLimits', serverId, plan.id]);
    },
    async suspend(serverId) {
      calls.push(['suspend', serverId]);
    },
    async unsuspend(serverId) {
      calls.push(['unsuspend', serverId]);
    },
  };
}

describe('administrator set from the environment', () => {
  const env = { ADMIN_EMAIL: 'boss@example.com', ADMIN_PASSWORD: 'deploy-time-pass', ADMIN_NAME: 'Boss' };

  test('the administrator is created on a fresh database, and can log in', () => {
    const db = openDb(':memory:');
    assert.equal(bootstrapAdmin(db, env), true);
    assert.equal(auth.needsSetup(db), false);
    assert.ok(auth.login(db, 'boss@example.com', 'deploy-time-pass'));
    db.close();
  });

  test('nothing happens when the variables are missing or users already exist', () => {
    const db = openDb(':memory:');
    assert.equal(bootstrapAdmin(db, {}), false);
    assert.equal(auth.needsSetup(db), true);
    bootstrapAdmin(db, env);
    assert.equal(bootstrapAdmin(db, { ...env, ADMIN_PASSWORD: 'another-password' }), false);
    assert.ok(auth.login(db, 'boss@example.com', 'deploy-time-pass'), 'the original password still applies');
    db.close();
  });

  test('a password that is too short is refused', () => {
    const db = openDb(':memory:');
    assert.throws(() => bootstrapAdmin(db, { ...env, ADMIN_PASSWORD: 'short' }), { status: 400 });
    db.close();
  });
});

describe('API', () => {
  let db;
  let server;
  let base;
  let panel;

  before(async () => {
    db = openDb(':memory:');
    panel = fakePanel();
    server = createServer(createApp({ db, ptero: panel }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  /** Sends a request as the browser would: the session cookie, and JSON for changes. Returns the session token when one is set. */
  async function call(method, path, { token, body } = {}) {
    const headers = {};
    if (token) headers.Cookie = `rb_session=${token}`;
    let payload;
    if (method !== 'GET') {
      payload = method === 'POST' || method === 'PUT' ? JSON.stringify(body ?? {}) : undefined;
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(base + path, { method, headers, body: payload });
    const text = await res.text();
    const cookie = res.headers.get('set-cookie') ?? '';
    const session = cookie.match(/rb_session=([a-f0-9]{64})/);
    return { status: res.status, body: text ? JSON.parse(text) : null, token: session ? session[1] : undefined, headers: res.headers };
  }

  let topUps = 0;
  /**
   * Pays an invoice the only way invoices can be paid: the admin issues a top-up for exactly its
   * amount and the customer redeems it, so the balance pays the invoice.
   */
  async function payInvoice(number, token) {
    const invoice = (await call('GET', '/api/invoices', { token })).body.invoices.find((i) => i.number === number);
    const code = `TOPUP${++topUps}`;
    const created = await call('POST', '/api/admin/coupons', {
      token: adminToken,
      body: { code, name: 'Top-up', kind: 'fixed', amount: invoice.amountCents, target: 'balance' },
    });
    assert.equal(created.status, 201);
    return call('POST', '/api/coupons/redeem', { token, body: { code } });
  }

  const ADMIN = { name: 'Owner', email: 'owner@example.com', password: 'a-long-password' };
  const CUSTOMER = { name: 'Alex', email: 'alex@example.com', password: 'another-password' };
  const CUSTOMER_2 = { name: 'Sam', email: 'sam@example.com', password: 'yet-another-pass' };

  const planBody = (overrides = {}) => ({
    name: 'Pro',
    monthlyCents: 1200,
    yearlyCents: 11520,
    memoryMb: 8192,
    diskMb: 61440,
    cpuPct: 300,
    pteroEggId: 5,
    pteroDockerImage: 'ghcr.io/pterodactyl/yolks:java_17',
    pteroStartup: 'java -jar server.jar',
    nodeId: 1,
    features: 'Daily backups',
    ...overrides,
  });

  let adminToken;
  let customerToken;
  let customer2Token;

  test('a fresh installation needs setup', async () => {
    assert.equal((await call('GET', '/api/setup')).body.needsSetup, true);
  });

  test('the first administrator is created through setup, and setup then closes', async () => {
    const res = await call('POST', '/api/setup', { body: ADMIN });
    assert.equal(res.status, 201);
    assert.equal(res.body.user.isAdmin, true);
    adminToken = res.token;

    const again = await call('POST', '/api/setup', { body: { ...ADMIN, email: 'mallory@example.com' } });
    assert.equal(again.status, 409);
    assert.equal((await call('GET', '/api/setup')).body.needsSetup, false);
  });

  test('there are no demo accounts: an unknown login is refused', async () => {
    const res = await call('POST', '/api/auth/login', { body: { email: 'demo@reviactyl.test', password: 'demo-password' } });
    assert.equal(res.status, 401);
  });

  test('the admin creates plans, including one free plan', async () => {
    const pro = await call('POST', '/api/admin/plans', { token: adminToken, body: planBody({ id: 'pro' }) });
    assert.equal(pro.status, 201);
    assert.equal(pro.body.plan.ptero.eggId, 5);

    const free = await call('POST', '/api/admin/plans', {
      token: adminToken,
      body: planBody({ id: 'free', name: 'Free', monthlyCents: 0, yearlyCents: 0, memoryMb: 1024, diskMb: 2048, cpuPct: 50 }),
    });
    assert.equal(free.status, 201);
  });

  test('customers register themselves', async () => {
    const res = await call('POST', '/api/auth/register', { body: CUSTOMER });
    assert.equal(res.status, 201);
    assert.equal(res.body.user.isAdmin, false);
    customerToken = res.token;

    assert.equal((await call('POST', '/api/auth/register', { body: CUSTOMER })).status, 409);
    assert.equal((await call('POST', '/api/auth/register', { body: { ...CUSTOMER, email: 'x@example.com', password: 'short' } })).status, 400);
    customer2Token = (await call('POST', '/api/auth/register', { body: CUSTOMER_2 })).token;
  });

  test('customers cannot reach the admin endpoints', async () => {
    assert.equal((await call('POST', '/api/admin/plans', { token: customerToken, body: planBody({ id: 'sneaky' }) })).status, 403);
    assert.equal((await call('GET', '/api/admin/invoices', { token: customerToken })).status, 403);
    assert.equal((await call('GET', '/api/admin/customers', { token: customerToken })).status, 403);
    assert.equal((await call('POST', '/api/admin/customers/1/reset-password', { token: customerToken })).status, 403);
  });

  test('customers see plans without panel settings', async () => {
    const res = await call('GET', '/api/plans', { token: customerToken });
    assert.ok(res.body.plans.length >= 2);
    assert.equal(res.body.plans[0].ptero, undefined);
  });

  test('purchasing issues an invoice; the server is created only after payment', async () => {
    const res = await call('POST', '/api/subscription/purchase', { token: customerToken, body: { planId: 'pro', cycle: 'monthly' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.result.activated, false);
    assert.equal(panel.calls.filter((c) => c[0] === 'createServer').length, 0);
    assert.equal(res.body.subscription.status, 'pending_payment');
    assert.equal(res.body.subscription.server.provisioned, false);
  });

  test('the open invoice appears in the admin list with the customer email', async () => {
    const res = await call('GET', '/api/admin/invoices', { token: adminToken });
    assert.equal(res.body.invoices.length, 1);
    assert.equal(res.body.invoices[0].customerEmail, CUSTOMER.email);
  });

  test('a top-up that pays the invoice creates the Pterodactyl user and server with the plan limits', async () => {
    const number = (await call('GET', '/api/invoices', { token: customerToken })).body.invoices[0].number;
    const res = await payInvoice(number, customerToken);
    assert.equal(res.status, 200);
    assert.equal(res.body.events[0].event, 'activated');
    assert.equal(res.body.events[0].provisioning.ok, true);

    assert.deepEqual(panel.calls.map((c) => c[0]), ['findUser', 'createUser', 'createServer']);
    const sub = await call('GET', '/api/subscription', { token: customerToken });
    assert.equal(sub.body.subscription.status, 'active');
    assert.equal(sub.body.subscription.server.provisioned, true);
    assert.equal(sub.body.subscription.server.identifier, 'srv100');
  });

  test('a paid invoice is never paid again: a further top-up provisions nothing new', async () => {
    const code = 'EXTRA';
    await call('POST', '/api/admin/coupons', { token: adminToken, body: { code, name: 'Extra', kind: 'fixed', amount: 100, target: 'balance' } });
    const res = await call('POST', '/api/coupons/redeem', { token: customerToken, body: { code } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.events, []);
    assert.equal(panel.calls.filter((c) => c[0] === 'createServer').length, 1);
    assert.equal((await call('GET', '/api/admin/invoices', { token: adminToken })).body.invoices.length, 0);
  });

  test('a downgrade is scheduled; an upgrade to yearly is invoiced and applied once paid', async () => {
    const down = await call('POST', '/api/subscription/change', { token: customerToken, body: { planId: 'free', cycle: 'monthly' } });
    assert.equal(down.body.result.type, 'scheduled');
    assert.equal((await call('GET', '/api/subscription', { token: customerToken })).body.subscription.plan.id, 'pro');

    const up = await call('POST', '/api/subscription/change', { token: customerToken, body: { planId: 'pro', cycle: 'yearly' } });
    assert.equal(up.body.result.type, 'invoice');
    assert.equal(up.body.subscription.cycle, 'monthly', 'nothing changes until the invoice is paid');

    const paid = await payInvoice(up.body.subscription.openInvoice.number, customerToken);
    assert.equal(paid.body.events[0].event, 'upgraded');
    assert.equal((await call('GET', '/api/subscription', { token: customerToken })).body.subscription.cycle, 'yearly');
    assert.ok(panel.calls.some((c) => c[0] === 'applyLimits'));
  });

  test('a frozen plan cannot be bought, and existing customers keep theirs', async () => {
    const put = await call('PUT', '/api/admin/plans/pro', { token: adminToken, body: planBody({ id: 'pro', status: 'frozen' }) });
    assert.equal(put.status, 200);
    assert.equal(put.body.plan.status, 'frozen');

    const res = await call('POST', '/api/subscription/purchase', { token: customer2Token, body: { planId: 'pro', cycle: 'monthly' } });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /frozen/);

    const still = await call('GET', '/api/subscription', { token: customerToken });
    assert.equal(still.body.subscription.plan.id, 'pro');
    assert.equal(still.body.subscription.status, 'active');
  });

  test('a plan in use cannot be deleted; an unused plan can', async () => {
    assert.equal((await call('DELETE', '/api/admin/plans/pro', { token: adminToken })).status, 409);

    assert.equal((await call('POST', '/api/admin/plans', { token: adminToken, body: planBody({ id: 'spare', name: 'Spare' }) })).status, 201);
    assert.equal((await call('DELETE', '/api/admin/plans/spare', { token: adminToken })).status, 204);
    assert.equal((await call('DELETE', '/api/admin/plans/spare', { token: adminToken })).status, 404);
  });

  test('a free plan is activated and its server created at once', async () => {
    const res = await call('POST', '/api/subscription/purchase', { token: customer2Token, body: { planId: 'free', cycle: 'monthly' } });
    assert.equal(res.body.result.activated, true);
    assert.equal(res.body.subscription.status, 'active');
    assert.equal(res.body.subscription.server.provisioned, true);
  });

  test('an overdue renewal suspends the server; paying it from a top-up restores it', async () => {
    const sub = (await call('GET', '/api/subscription', { token: customerToken })).body.subscription;
    await service.runRenewals(db, panel, sub.periodEnd + DAY);

    const open = (await call('GET', '/api/invoices', { token: customerToken })).body.invoices.find((i) => i.status === 'open');
    assert.ok(open, 'a renewal invoice is open');

    await service.runRenewals(db, panel, open.dueAt + DAY);
    assert.ok(panel.calls.some((c) => c[0] === 'suspend'));
    const past = (await call('GET', '/api/subscription', { token: customerToken })).body.subscription;
    assert.equal(past.status, 'past_due');
    assert.equal(past.server.suspended, true);

    const res = await payInvoice(open.number, customerToken);
    assert.equal(res.body.events[0].event, 'reactivated');
    assert.ok(panel.calls.some((c) => c[0] === 'unsuspend'));
  });

  test('an admin resets a customer password: the old one and old sessions stop working, the new one works', async () => {
    const customers = (await call('GET', '/api/admin/customers', { token: adminToken })).body.customers;
    const id = customers.find((c) => c.email === CUSTOMER_2.email).id;

    const panelCallsBefore = panel.calls.length;
    const reset = await call('POST', `/api/admin/customers/${id}/reset-password`, { token: adminToken });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.email, CUSTOMER_2.email);
    assert.ok(reset.body.temporaryPassword.length >= 8);
    assert.equal(panel.calls.length, panelCallsBefore, 'the Reviactyl panel is not called');

    assert.equal((await call('POST', '/api/auth/login', { body: { email: CUSTOMER_2.email, password: CUSTOMER_2.password } })).status, 401);
    assert.equal((await call('GET', '/api/me', { token: customer2Token })).status, 401);
    const login = await call('POST', '/api/auth/login', { body: { email: CUSTOMER_2.email, password: reset.body.temporaryPassword } });
    assert.equal(login.status, 200);
  });

  test('customers have no password reset of their own', async () => {
    const res = await call('POST', '/api/auth/forgot-password', { body: { email: CUSTOMER.email } });
    assert.equal(res.status, 404);
  });

  test('admins can put a plan on hold', async () => {
    const hold = await call('PUT', '/api/admin/plans/free', {
      token: adminToken,
      body: planBody({ id: 'free', name: 'Free', status: 'unavailable', monthlyCents: 0, yearlyCents: 0, memoryMb: 1024, diskMb: 2048, cpuPct: 50 }),
    });
    assert.equal(hold.body.plan.statusText, 'not available');
  });

  test('the admin plan list includes panel settings', async () => {
    const res = await call('GET', '/api/plans', { token: adminToken });
    assert.ok(res.body.plans.every((p) => p.ptero && p.ptero.eggId));
  });

  test('customers see every node, with its location, room and whether it is available', async () => {
    const res = await call('GET', '/api/nodes', { token: customerToken });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.nodes.map((n) => n.id), [1, 2, 3]);
    assert.equal(res.body.nodes[0].locationName, 'Europe');
    assert.equal(res.body.nodes[0].freePorts, 1);
    assert.equal(res.body.nodes[0].available, true);
    assert.equal(res.body.nodes[1].freeMemoryMb, 1024);
    assert.equal(res.body.nodes[2].available, false);
    assert.equal(res.body.nodes[2].unavailableReason, 'Under maintenance');
  });

  test('a customer-choice plan needs a usable node: missing, unknown and full nodes are refused', async () => {
    assert.equal((await call('POST', '/api/admin/plans', { token: adminToken, body: planBody({ id: 'open', name: 'Open', nodeId: null }) })).status, 201);
    const kim = (await call('POST', '/api/auth/register', { body: { name: 'Kim', email: 'kim@example.com', password: 'kim-password-1' } })).token;
    const purchase = (body) => call('POST', '/api/subscription/purchase', { token: kim, body: { planId: 'open', cycle: 'monthly', ...body } });

    assert.equal((await purchase({})).status, 400, 'no location chosen');
    assert.equal((await purchase({ nodeId: 99 })).status, 400, 'unknown location');
    const maintenance = await purchase({ nodeId: 3 });
    assert.equal(maintenance.status, 409, 'node in maintenance cannot be chosen');
    assert.match(maintenance.body.error, /unavailable.*maintenance/);
    const full = await purchase({ nodeId: 2 });
    assert.equal(full.status, 409, 'node without enough memory');
    assert.match(full.body.error, /memory/);

    const ok = await purchase({ nodeId: 1 });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.subscription.nodeId, 1);
    assert.equal((await call('GET', '/api/subscription', { token: kim })).body.subscription.nodeId, 1);
  });

  test('Random places a server on a node that is available and has room', async () => {
    // 8 GB only fits node 1: node 2 is short of memory and node 3 is in maintenance.
    const pick = (await call('POST', '/api/admin/plans', { token: adminToken, body: planBody({ id: 'lottery', name: 'Lottery', placement: 'random', nodeId: null }) })).body.plan;
    assert.equal(pick.placement, 'random');
    assert.equal(pick.nodeId, null);

    const lee = (await call('POST', '/api/auth/register', { body: { name: 'Lee', email: 'lee@example.com', password: 'lee-password-1' } })).token;
    const bought = await call('POST', '/api/subscription/purchase', { token: lee, body: { planId: 'lottery', cycle: 'monthly' } });
    assert.equal(bought.status, 201);
    assert.equal(bought.body.subscription.nodeId, 1);
  });

  test('Random refuses when no available node has room for the plan', async () => {
    await call('POST', '/api/admin/plans', { token: adminToken, body: planBody({ id: 'huge', name: 'Huge', placement: 'random', nodeId: null, memoryMb: 65536 }) });
    const token = (await call('POST', '/api/auth/register', { body: { name: 'Max', email: 'max@example.com', password: 'max-password-1' } })).token;
    const res = await call('POST', '/api/subscription/purchase', { token, body: { planId: 'huge', cycle: 'monthly' } });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /No location has room/);
  });

  test('a customer can ask for Random on a customer-choice plan', async () => {
    const token = (await call('POST', '/api/auth/register', { body: { name: 'Ole', email: 'ole@example.com', password: 'ole-password-1' } })).token;
    const res = await call('POST', '/api/subscription/purchase', { token, body: { planId: 'open', cycle: 'monthly', nodeId: 'random' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.subscription.nodeId, 1);
  });

  test('the server is created on the chosen node, on its first free allocation', async () => {
    const kim = (await call('POST', '/api/auth/login', { body: { email: 'kim@example.com', password: 'kim-password-1' } })).token;
    const sub = (await call('GET', '/api/subscription', { token: kim })).body.subscription;
    const number = sub.openInvoice.number;
    await payInvoice(number, kim);
    const created = panel.calls.filter((c) => c[0] === 'createServer').at(-1);
    assert.equal(created[3], 10, 'allocation 10 belongs to node 1');
  });

  test('the static panel is served with security headers and no path traversal', async () => {
    const res = await fetch(base + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal((await fetch(base + '/..%2fpackage.json')).status, 404);
  });

  test('the webhook endpoint no longer exists', async () => {
    assert.equal((await call('POST', '/api/webhooks/payment', { body: {} })).status, 404);
  });
});

describe('without a configured panel', () => {
  test('without a panel, a purchase on a fixed node is refused before an invoice is issued', async () => {
    const db = openDb(':memory:');
    const server = createServer(createApp({ db, ptero: unconfiguredPanel() }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = (method, path, token, body) =>
      fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Cookie: `rb_session=${token}` } : {}) },
        body: method === 'POST' || method === 'PUT' ? JSON.stringify(body ?? {}) : undefined,
      }).then(async (r) => {
        const session = (r.headers.get('set-cookie') ?? '').match(/rb_session=([a-f0-9]{64})/);
        return { status: r.status, body: await r.json(), token: session ? session[1] : undefined };
      });
    try {
      const admin = (await send('POST', '/api/setup', undefined, { name: 'Owner', email: 'o@example.com', password: 'a-long-password' })).token;
      await send('POST', '/api/admin/plans', admin, {
        id: 'free', name: 'Free', monthlyCents: 0, yearlyCents: 0, memoryMb: 1024, diskMb: 1024, cpuPct: 50,
        pteroEggId: 1, pteroDockerImage: 'img', pteroStartup: 'run', nodeId: 1,
      });
      const customer = (await send('POST', '/api/auth/register', undefined, { name: 'C', email: 'c@example.com', password: 'a-long-password' })).token;
      // The node has to be checked on the panel before anything is invoiced.
      const purchase = await send('POST', '/api/subscription/purchase', customer, { planId: 'free', cycle: 'monthly' });

      assert.equal(purchase.status, 503);
      assert.match(purchase.body.error, /not configured/);
      assert.ok(!(await send('GET', '/api/subscription', customer)).body.subscription, 'nothing was purchased');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
  });
});
