import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.js';
import * as billing from '../src/billing.js';
import * as coupons from '../src/coupons.js';
import { createApp, unconfiguredPanel } from '../src/server.js';

const DAY = 24 * 60 * 60 * 1000;
const ADMIN = { id: 1, isAdmin: true };
const CUSTOMER = { id: 2, isAdmin: false };
const OTHER = { id: 3, isAdmin: false };

const planInput = (overrides = {}) => ({
  id: 'pro',
  name: 'Pro',
  status: 'active',
  weeklyCents: 400,
  monthlyCents: 1200,
  yearlyCents: 11520,
  memoryMb: 8192,
  diskMb: 61440,
  cpuPct: 300,
  pteroEggId: 5,
  pteroDockerImage: 'ghcr.io/pterodactyl/yolks:java_17',
  pteroStartup: 'java -jar server.jar',
  nodeId: 1,
  sortOrder: 1,
  ...overrides,
});

const couponInput = (overrides = {}) => ({
  code: 'SAVE10',
  name: 'Save 10%',
  kind: 'percent',
  amount: 10,
  target: 'product',
  planIds: null,
  duration: 'permanent',
  maxUsesTotal: null,
  maxUsesPerUser: 1,
  startsAt: null,
  expiresAt: null,
  active: true,
  ...overrides,
});

/** A database with an admin, two customers and the given plans. */
function fixture(plans = [planInput()]) {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 10, 1);
  db.prepare("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (1, 'a@x.io', 'Admin', 'x', 1, ?)").run(now);
  db.prepare("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (2, 'c@x.io', 'Customer', 'x', 0, ?)").run(now);
  db.prepare("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (3, 'o@x.io', 'Other', 'x', 0, ?)").run(now);
  for (const p of plans) billing.createPlan(db, ADMIN, p);
  return { db, now };
}

let topUps = 0;
/**
 * Pays the customer's open invoice the only way invoices can be paid: a top-up for exactly its
 * amount. Returns the subscription event it caused.
 */
function payOpen(db, userId, now) {
  const open = billing.getSubscription(db, userId).openInvoice;
  const code = `FUND${++topUps}`;
  coupons.createCoupon(db, ADMIN, { code, name: 'Top-up', kind: 'fixed', amount: open.amountCents, target: 'balance' }, now);
  return billing.redeemBalanceCoupon(db, { id: userId }, code, now).events[0] ?? { event: 'none' };
}

/** Runs the renewal at the end of the current period, pays it, and returns the amount that was due. */
function renew(db, userId) {
  const sub = billing.getSubscription(db, userId);
  billing.processRenewals(db, sub.periodEnd);
  const due = billing.getSubscription(db, userId).openInvoice.amountCents;
  payOpen(db, userId, sub.periodEnd);
  return due;
}

describe('weekly billing', () => {
  test('a weekly purchase bills seven-day periods at the weekly price', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'weekly', nodeId: 1 }, now);
    assert.equal(billing.getSubscription(db, 2).priceCents, 400);
    payOpen(db, 2, now);
    const sub = billing.getSubscription(db, 2);
    assert.equal(sub.status, 'active');
    assert.equal(sub.periodEnd - sub.periodStart, 7 * DAY);
  });

  test('a plan without a weekly price cannot be bought weekly', () => {
    const { db, now } = fixture([planInput({ weeklyCents: null })]);
    assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'weekly' }, now), { status: 409 });
  });

  test('moving to a longer cycle takes effect now; moving to a shorter one waits for the period end', () => {
    const start = Date.UTC(2026, 10, 1);
    const pro = { id: 'pro', weekly_cents: 400, monthly_cents: 1200, yearly_cents: 11520 };
    const up = billing.planChange({
      current: { plan: pro, cycle: 'weekly' },
      target: pro,
      cycle: 'monthly',
      periodStart: start,
      periodEnd: start + 7 * DAY,
      now: start + 3 * DAY,
    });
    assert.equal(up.type, 'immediate');

    const down = billing.planChange({
      current: { plan: pro, cycle: 'monthly' },
      target: pro,
      cycle: 'weekly',
      periodStart: start,
      periodEnd: start + 30 * DAY,
      now: start + 3 * DAY,
    });
    assert.deepEqual(down, { type: 'scheduled', effectiveAt: start + 30 * DAY });
  });

  test('a weekly price cannot be removed while weekly subscriptions use the plan', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'weekly', nodeId: 1 }, now);
    assert.throws(() => billing.updatePlan(db, ADMIN, 'pro', planInput({ weeklyCents: null })), { status: 409 });
  });
});

describe('coupons on plans', () => {
  test('a percentage coupon takes its share off the first invoice (codes ignore case)', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput(), now);
    const result = billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'save10' }, now);
    assert.equal(result.grossCents, 1200);
    assert.equal(result.discountCents, 120);
    assert.equal(result.amountCents, 1080);
  });

  test('a fixed coupon larger than the price makes the first invoice free and activates the plan', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'FREE', kind: 'fixed', amount: 5000 }), now);
    const result = billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'FREE' }, now);
    assert.equal(result.discountCents, 1200);
    assert.equal(result.amountCents, 0);
    assert.equal(result.activated, true);
    assert.equal(billing.getSubscription(db, 2).status, 'active');
  });

  test('a coupon limited to other plans is refused', () => {
    const { db, now } = fixture([planInput(), planInput({ id: 'starter', name: 'Starter', weeklyCents: 100, monthlyCents: 400, yearlyCents: 3840 })]);
    coupons.createCoupon(db, ADMIN, couponInput({ planIds: ['starter'] }), now);
    assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SAVE10' }, now), { status: 409 });
  });

  test('a balance coupon cannot be used when buying a plan', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'CREDIT5', kind: 'fixed', amount: 500, target: 'balance' }), now);
    assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'CREDIT5' }, now), { status: 400 });
  });
});

describe('how long a coupon lasts', () => {
  test('once: only the first invoice is discounted', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'ONCE', duration: 'once' }), now);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'ONCE' }, now);
    payOpen(db, 2, now);
    assert.equal(renew(db, 2), 1200);
  });

  test('temporary: the set number of periods are discounted, then full price', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'TWO', duration: 'temporary', durationPeriods: 2 }), now);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'TWO' }, now);
    payOpen(db, 2, now);
    assert.equal(renew(db, 2), 1080);
    assert.equal(renew(db, 2), 1200);
  });

  test('permanent: every period is discounted', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'ALWAYS', duration: 'permanent' }), now);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'ALWAYS' }, now);
    payOpen(db, 2, now);
    assert.equal(renew(db, 2), 1080);
    assert.equal(renew(db, 2), 1080);
  });
});

describe('coupon limits', () => {
  test('a coupon used up in total is refused for everyone', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ maxUsesTotal: 1 }), now);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SAVE10' }, now);
    assert.throws(() => billing.purchase(db, OTHER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SAVE10' }, now), /fully used/);
  });

  test('a balance coupon can be redeemed once per customer by default', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'CREDIT5', kind: 'fixed', amount: 500, target: 'balance' }), now);
    billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT5', now);
    assert.throws(() => billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT5', now), /already used/);
    assert.equal(billing.balanceOf(db, 2), 500);
  });

  test('a coupon is refused before it starts, after it expires, and when switched off', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'SOON', startsAt: now + DAY }), now);
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'OLD', expiresAt: now - 1 }), now);
    coupons.createCoupon(db, ADMIN, couponInput({ code: 'OFF', active: false }), now);
    assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SOON' }, now), /not active yet/);
    assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'OLD' }, now), /expired/);
    assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'OFF' }, now), /no longer active/);
  });

  test('cancelling an unpaid purchase frees its use of the coupon', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, couponInput({ maxUsesTotal: 1 }), now);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SAVE10' }, now);
    billing.cancelSubscription(db, 2, now);
    assert.doesNotThrow(() => billing.purchase(db, OTHER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SAVE10' }, now));
  });
});

describe('account balance', () => {
  const credit = (amount) => couponInput({ code: 'CREDIT', kind: 'fixed', amount, target: 'balance' });

  test('a balance coupon adds its amount to the account', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, credit(1500), now);
    const result = billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT', now);
    assert.equal(result.addedCents, 1500);
    assert.equal(result.balanceCents, 1500);
    assert.equal(result.invoicesPaid, 0);
  });

  test('a percentage coupon cannot add balance', () => {
    const { db, now } = fixture();
    assert.throws(() => coupons.createCoupon(db, ADMIN, couponInput({ target: 'balance' }), now), { status: 400 });
  });

  test('the balance pays for the first invoice when it covers it', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, credit(1500), now);
    billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT', now);
    const result = billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1 }, now);
    assert.equal(result.amountCents, 0);
    assert.equal(result.activated, true);
    assert.equal(billing.balanceOf(db, 2), 300);
  });

  test('a partly covering balance leaves the rest due', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, credit(500), now);
    billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT', now);
    const result = billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1 }, now);
    assert.equal(result.amountCents, 700);
    assert.equal(billing.balanceOf(db, 2), 0);
  });

  test('cancelling an unpaid purchase gives its balance back', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, credit(500), now);
    billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT', now);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1 }, now);
    billing.cancelSubscription(db, 2, now);
    assert.equal(billing.balanceOf(db, 2), 500);
  });

  test('a product coupon and the balance combine', () => {
    const { db, now } = fixture();
    coupons.createCoupon(db, ADMIN, credit(1000), now);
    coupons.createCoupon(db, ADMIN, couponInput(), now);
    billing.redeemBalanceCoupon(db, CUSTOMER, 'CREDIT', now);
    const result = billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 1, couponCode: 'SAVE10' }, now);
    assert.equal(result.discountCents, 120);
    assert.equal(result.amountCents, 80);
    assert.equal(billing.balanceOf(db, 2), 0);
  });
});

describe('upgrading an existing database', () => {
  test('a database from before weekly billing, coupons and balance keeps its data and gains the new features', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rv-migrate-'));
    const file = join(dir, 'old.db');
    try {
      const old = new DatabaseSync(file);
      old.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
          name TEXT NOT NULL, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0,
          pterodactyl_user_id INTEGER, created_at INTEGER NOT NULL);
        CREATE TABLE plans (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
          monthly_cents INTEGER NOT NULL, yearly_cents INTEGER NOT NULL, memory_mb INTEGER NOT NULL,
          disk_mb INTEGER NOT NULL, cpu_pct INTEGER NOT NULL, ptero_egg_id INTEGER NOT NULL,
          ptero_docker_image TEXT NOT NULL, ptero_startup TEXT NOT NULL, node_id INTEGER,
          features TEXT NOT NULL DEFAULT '[]', sort_order INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
          plan_id TEXT NOT NULL REFERENCES plans(id), cycle TEXT NOT NULL CHECK (cycle IN ('monthly','yearly')),
          status TEXT NOT NULL CHECK (status IN ('pending_payment','active','past_due','cancelled')),
          period_start INTEGER, period_end INTEGER, cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
          pending_plan_id TEXT, pending_cycle TEXT, pending_kind TEXT, pending_invoice_id INTEGER,
          ptero_server_id INTEGER, ptero_identifier TEXT, node_id INTEGER,
          suspended INTEGER NOT NULL DEFAULT 0, provision_error TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT NOT NULL UNIQUE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
          description TEXT NOT NULL, amount_cents INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'USD',
          status TEXT NOT NULL, issued_at INTEGER NOT NULL, due_at INTEGER NOT NULL, paid_at INTEGER);
        INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (1, 'a@x.io', 'A', 'x', 1, 0);
        INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (2, 'c@x.io', 'C', 'x', 0, 0);
        INSERT INTO plans (id, name, monthly_cents, yearly_cents, memory_mb, disk_mb, cpu_pct, ptero_egg_id,
          ptero_docker_image, ptero_startup, node_id) VALUES ('pro', 'Pro', 1200, 11520, 8192, 61440, 300, 5, 'img', 'run', 1);
        INSERT INTO subscriptions (user_id, plan_id, cycle, status, period_start, period_end, created_at)
          VALUES (2, 'pro', 'monthly', 'active', 1000, 2000, 1000);
      `);
      old.close();

      const db = openDb(file);
      const existing = billing.getSubscription(db, 2);
      assert.equal(existing.status, 'active');
      assert.equal(existing.cycle, 'monthly');
      assert.equal(existing.coupon, null);

      // New features work on the upgraded database.
      billing.updatePlan(db, ADMIN, 'pro', planInput({ weeklyCents: 400 }));
      billing.purchase(db, { id: 1, isAdmin: true }, { planId: 'pro', cycle: 'weekly', nodeId: 1 }, 5000);
      assert.equal(billing.getSubscription(db, 1).cycle, 'weekly');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('coupon and balance endpoints', () => {
  async function start() {
    const db = openDb(':memory:');
    const server = createServer(createApp({ db, ptero: unconfiguredPanel() }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { token, body } = {}) => {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Cookie = `rb_session=${token}`;
      const res = await fetch(base + path, {
        method,
        headers,
        body: method === 'POST' || method === 'PUT' ? JSON.stringify(body ?? {}) : undefined,
      });
      const text = await res.text();
      const session = (res.headers.get('set-cookie') ?? '').match(/rb_session=([a-f0-9]{64})/);
      return { status: res.status, body: text ? JSON.parse(text) : null, token: session ? session[1] : undefined };
    };
    return { db, call, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  test('admins manage coupons; customers preview and redeem them', async () => {
    const { call, close } = await start();
    try {
      const admin = (await call('POST', '/api/setup', { body: { email: 'boss@example.com', name: 'Boss', password: 'boss-password-1' } })).token;
      const customer = (await call('POST', '/api/auth/register', { body: { name: 'Cy', email: 'cy@example.com', password: 'cy-password-1' } })).token;

      assert.equal((await call('POST', '/api/admin/plans', { token: admin, body: planInput({ nodeId: 1 }) })).status, 201);
      assert.equal((await call('POST', '/api/admin/coupons', { token: admin, body: couponInput() })).status, 201);
      const credit = await call('POST', '/api/admin/coupons', {
        token: admin,
        body: couponInput({ code: 'CREDIT5', kind: 'fixed', amount: 500, target: 'balance' }),
      });
      assert.equal(credit.status, 201);
      assert.equal((await call('POST', '/api/admin/coupons', { token: admin, body: couponInput({ code: 'BAD', kind: 'percent', amount: 5, target: 'balance' }) })).status, 400);
      assert.equal((await call('POST', '/api/admin/coupons', { token: customer, body: couponInput({ code: 'MINE' }) })).status, 403);

      const listed = await call('GET', '/api/admin/coupons', { token: admin });
      assert.deepEqual(listed.body.coupons.map((c) => c.code).sort(), ['CREDIT5', 'SAVE10']);

      const preview = await call('POST', '/api/coupons/preview', { token: customer, body: { code: 'save10', planId: 'pro', cycle: 'monthly' } });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.preview.discountCents, 120);
      assert.equal(preview.body.preview.netCents, 1080);

      assert.equal((await call('POST', '/api/coupons/redeem', { token: customer, body: { code: 'CREDIT5' } })).body.balanceCents, 500);
      assert.equal((await call('POST', '/api/coupons/redeem', { token: customer, body: { code: 'CREDIT5' } })).status, 409);
      assert.equal((await call('GET', '/api/me', { token: customer })).body.user.balanceCents, 500);

      // A used coupon is switched off rather than deleted; an unused one can be deleted.
      assert.equal((await call('DELETE', `/api/admin/coupons/${credit.body.coupon.id}`, { token: admin })).status, 409);
      assert.equal((await call('DELETE', `/api/admin/coupons/${listed.body.coupons.find((c) => c.code === 'SAVE10').id}`, { token: admin })).status, 204);
    } finally {
      await close();
    }
  });
});
