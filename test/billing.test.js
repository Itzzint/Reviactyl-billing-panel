import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import * as billing from '../src/billing.js';
import * as coupons from '../src/coupons.js';

const DAY = 24 * 60 * 60 * 1000;
const ADMIN = { id: 1, isAdmin: true };
const CUSTOMER = { id: 2, isAdmin: false };

/**
 * Adds a top-up code's credit to a customer's balance (as the customer would redeem it) and
 * returns the redemption result, which includes the subscription events it caused.
 */
let topUpCount = 0;
function topUp(db, cents, now, userId = CUSTOMER.id) {
  const code = `TOPUP${++topUpCount}`;
  coupons.createCoupon(db, ADMIN, { code, name: 'Top-up', kind: 'fixed', amount: cents, target: 'balance' }, now);
  return billing.redeemBalanceCoupon(db, { id: userId }, code, now);
}

/** Pays an invoice the only way invoices can be paid: a top-up for exactly its amount. Returns the first event. */
function payInvoice(db, number, now) {
  const invoice = db.prepare('SELECT amount_cents, user_id FROM invoices WHERE number = ?').get(number);
  return topUp(db, invoice.amount_cents, now, invoice.user_id).events[0] ?? { event: 'none' };
}

const planInput = (overrides = {}) => ({
  id: 'pro',
  name: 'Pro',
  status: 'active',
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
  features: 'Daily backups\nPriority support',
  ...overrides,
});

/** A database with an admin, a customer and the given plans. */
function fixture(plans = [planInput()]) {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 10, 1);
  db.prepare("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (1, 'a@x.io', 'Admin', 'x', 1, ?)").run(now);
  db.prepare("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (2, 'c@x.io', 'Customer', 'x', 0, ?)").run(now);
  for (const p of plans) billing.createPlan(db, ADMIN, p);
  return { db, now };
}

describe('date math', () => {
  test('adding a month clamps to the last day of a shorter month', () => {
    assert.equal(new Date(billing.addMonths(Date.UTC(2027, 0, 31), 1)).toISOString(), '2027-02-28T00:00:00.000Z');
  });

  test('adding a year keeps the date and handles leap days', () => {
    assert.equal(new Date(billing.addCycle(Date.UTC(2028, 1, 29), 'yearly')).toISOString(), '2029-02-28T00:00:00.000Z');
  });
});

describe('plan changes', () => {
  const start = Date.UTC(2026, 10, 1);
  const end = start + 30 * DAY;
  const midway = start + 15 * DAY;
  const pro = { id: 'pro', monthly_cents: 1200, yearly_cents: 11520 };
  const starter = { id: 'starter', monthly_cents: 400, yearly_cents: 3840 };
  const enterprise = { id: 'enterprise', monthly_cents: 3900, yearly_cents: 37440 };
  const monthly = { plan: pro, cycle: 'monthly' };

  test('choosing the current plan and cycle is a no-op', () => {
    assert.equal(billing.planChange({ current: monthly, target: pro, cycle: 'monthly', periodStart: start, periodEnd: end, now: midway }).type, 'noop');
  });

  test('a lower monthly rate is scheduled for the end of the period', () => {
    const change = billing.planChange({ current: monthly, target: starter, cycle: 'monthly', periodStart: start, periodEnd: end, now: midway });
    assert.deepEqual(change, { type: 'scheduled', effectiveAt: end });
  });

  test('an upgrade within the same cycle charges the prorated difference', () => {
    const change = billing.planChange({ current: monthly, target: enterprise, cycle: 'monthly', periodStart: start, periodEnd: end, now: midway });
    assert.equal(change.type, 'immediate');
    assert.equal(change.amountCents, Math.round((3900 - 1200) * 0.5));
    assert.equal(change.periodEnd, end);
  });

  test('monthly to yearly is immediate, with the unused credit deducted', () => {
    const change = billing.planChange({ current: monthly, target: pro, cycle: 'yearly', periodStart: start, periodEnd: end, now: midway });
    assert.equal(change.type, 'immediate');
    assert.equal(change.amountCents, 11520 - Math.round(1200 * 0.5));
    assert.equal(change.periodStart, midway);
    assert.equal(change.periodEnd, billing.addCycle(midway, 'yearly'));
  });

  test('leaving yearly for monthly is scheduled, even at a higher monthly rate', () => {
    const yearly = { plan: pro, cycle: 'yearly' };
    assert.equal(billing.planChange({ current: yearly, target: pro, cycle: 'monthly', periodStart: start, periodEnd: end, now: midway }).type, 'scheduled');
  });

  test('the unused part of the period stays between 0 and 1', () => {
    assert.equal(billing.remainingFraction(start, end, end + DAY), 0);
    assert.equal(billing.remainingFraction(start, end, start - DAY), 1);
  });
});

describe('plan administration', () => {
  test('only admins can create, edit or delete plans', () => {
    const { db } = fixture();
    assert.throws(() => billing.createPlan(db, CUSTOMER, planInput({ id: 'x-plan' })), { status: 403 });
    assert.throws(() => billing.updatePlan(db, CUSTOMER, 'pro', planInput()), { status: 403 });
    assert.throws(() => billing.deletePlan(db, CUSTOMER, 'pro'), { status: 403 });
  });

  test('plans carry Pterodactyl settings and features are split into a list', () => {
    const { db } = fixture();
    const plan = billing.getPlan(db, 'pro', { admin: true });
    assert.deepEqual(plan.features, ['Daily backups', 'Priority support']);
    assert.equal(plan.ptero.eggId, 5);
    assert.equal(billing.getPlan(db, 'pro').ptero, undefined, 'customers do not see panel settings');
  });

  test('duplicate IDs and invalid values are rejected', () => {
    const { db } = fixture();
    assert.throws(() => billing.createPlan(db, ADMIN, planInput()), { status: 409 });
    assert.throws(() => billing.createPlan(db, ADMIN, planInput({ id: 'Bad ID!' })), { status: 400 });
    assert.throws(() => billing.createPlan(db, ADMIN, planInput({ id: 'ok-plan', monthlyCents: -1 })), { status: 400 });
    assert.throws(() => billing.createPlan(db, ADMIN, planInput({ id: 'ok-plan', status: 'maybe' })), { status: 400 });
    assert.throws(() => billing.createPlan(db, ADMIN, planInput({ id: 'ok-plan', pteroDockerImage: '' })), { status: 400 });
    assert.throws(() => billing.createPlan(db, ADMIN, planInput({ id: 'ok-plan', features: Array(13).fill('x') })), { status: 400 });
  });

  test('admins can edit a plan, change its status and keep its ID', () => {
    const { db } = fixture();
    const plan = billing.updatePlan(db, ADMIN, 'pro', planInput({ id: 'other', name: 'Pro Plus', status: 'sold_out', monthlyCents: 1500 }));
    assert.equal(plan.id, 'pro');
    assert.equal(plan.name, 'Pro Plus');
    assert.equal(plan.status, 'sold_out');
    assert.equal(plan.monthlyCents, 1500);
  });

  test('an unused plan can be deleted', () => {
    const { db } = fixture([planInput(), planInput({ id: 'spare', name: 'Spare' })]);
    billing.deletePlan(db, ADMIN, 'spare');
    assert.equal(billing.listPlans(db).length, 1);
  });

  test('a plan a customer has used cannot be deleted, only put on hold', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    assert.throws(() => billing.deletePlan(db, ADMIN, 'pro'), { status: 409 });
  });

  test('plans that are not active cannot be purchased', () => {
    for (const status of ['frozen', 'sold_out', 'unavailable']) {
      const { db, now } = fixture();
      billing.updatePlan(db, ADMIN, 'pro', planInput({ status }));
      assert.throws(() => billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now), { status: 409 }, status);
    }
  });
});

describe('purchases and payments', () => {
  test('a purchase waits for payment before the subscription is active', () => {
    const { db, now } = fixture();
    const result = billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    assert.equal(result.activated, false);
    const sub = billing.getSubscription(db, CUSTOMER.id);
    assert.equal(sub.status, 'pending_payment');
    assert.equal(sub.openInvoice.amountCents, 1200);
  });

  test('paying the invoice activates the subscription for one period', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    const invoice = billing.listInvoices(db, CUSTOMER.id)[0];
    const event = payInvoice(db, invoice.number, now + DAY);
    assert.equal(event.event, 'activated');
    const sub = billing.getSubscription(db, CUSTOMER.id);
    assert.equal(sub.status, 'active');
    assert.equal(sub.periodStart, now + DAY);
    assert.equal(sub.openInvoice, null);
  });

  test('a paid invoice stays paid: a later top-up with nothing due activates nothing', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    const { number } = billing.listInvoices(db, CUSTOMER.id)[0];
    payInvoice(db, number, now);
    const again = topUp(db, 500, now);
    assert.deepEqual(again.events, []);
    assert.equal(billing.balanceOf(db, CUSTOMER.id), 500);
    assert.equal(billing.listInvoices(db, CUSTOMER.id)[0].status, 'paid');
  });

  test('a top-up pays open invoices oldest first and leaves any remainder as balance', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    const result = topUp(db, 1500, now);
    assert.equal(result.invoicesPaid, 1);
    assert.equal(result.events[0].event, 'activated');
    assert.equal(billing.balanceOf(db, CUSTOMER.id), 300);
  });

  test('a top-up that does not cover the invoice leaves it open and keeps the credit', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    const result = topUp(db, 500, now);
    assert.equal(result.events.length, 0);
    assert.equal(billing.balanceOf(db, CUSTOMER.id), 0, 'the credit went into the invoice');
    const invoice = billing.listInvoices(db, CUSTOMER.id)[0];
    assert.equal(invoice.status, 'open');
    assert.equal(billing.getSubscription(db, CUSTOMER.id).openInvoice.amountCents, 700);
  });

  test('a fixed-node plan always uses its node; a customer-choice plan needs the customer to pick one', () => {
    const fixed = fixture();
    assert.throws(() => billing.purchase(fixed.db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 9 }, fixed.now), { status: 400 });
    assert.equal(billing.purchase(fixed.db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, fixed.now).nodeId, 1);

    const open = fixture([planInput({ nodeId: null })]);
    assert.throws(() => billing.purchase(open.db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, open.now), { status: 400 });
    assert.equal(billing.purchase(open.db, CUSTOMER, { planId: 'pro', cycle: 'monthly', nodeId: 4 }, open.now).nodeId, 4);
  });

  test('a free plan activates immediately', () => {
    const { db, now } = fixture([planInput({ id: 'free', monthlyCents: 0, yearlyCents: 0 })]);
    const result = billing.purchase(db, CUSTOMER, { planId: 'free', cycle: 'monthly' }, now);
    assert.equal(result.activated, true);
    assert.equal(billing.getSubscription(db, CUSTOMER.id).status, 'active');
  });

  test('an upgrade applies only once its invoice is paid', () => {
    const { db, now } = fixture([planInput(), planInput({ id: 'max', name: 'Max', monthlyCents: 3900, yearlyCents: 37440, memoryMb: 32768, diskMb: 512000, cpuPct: 1200 })]);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    payInvoice(db, billing.listInvoices(db, CUSTOMER.id)[0].number, now);

    const change = billing.changePlan(db, CUSTOMER.id, { planId: 'max', cycle: 'monthly' }, now + 5 * DAY);
    assert.equal(change.type, 'invoice');
    assert.equal(billing.getSubscription(db, CUSTOMER.id).plan.id, 'pro', 'still on Pro until paid');

    const upgradeInvoice = billing.listInvoices(db, CUSTOMER.id).find((i) => i.status === 'open');
    assert.equal(upgradeInvoice.id, change.invoiceId);
    const event = payInvoice(db, upgradeInvoice.number, now + 5 * DAY);
    assert.equal(event.event, 'upgraded');
    assert.equal(billing.getSubscription(db, CUSTOMER.id).plan.id, 'max');
  });

  test('a scheduled downgrade is applied at renewal', () => {
    const { db, now } = fixture([planInput(), planInput({ id: 'starter', name: 'Starter', monthlyCents: 400, yearlyCents: 3840 })]);
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    payInvoice(db, billing.listInvoices(db, CUSTOMER.id)[0].number, now);

    const change = billing.changePlan(db, CUSTOMER.id, { planId: 'starter', cycle: 'monthly' }, now + DAY);
    assert.equal(change.type, 'scheduled');
    assert.equal(billing.getSubscription(db, CUSTOMER.id).plan.id, 'pro');

    const { actions } = billing.processRenewals(db, now + 40 * DAY);
    assert.ok(actions.some((a) => a.type === 'apply-plan' && a.planId === 'starter'));
    assert.equal(billing.getSubscription(db, CUSTOMER.id).plan.id, 'starter');
  });
});

describe('renewals', () => {
  test('a renewal issues the next invoice; an unpaid one past its due date suspends the plan', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    payInvoice(db, billing.listInvoices(db, CUSTOMER.id)[0].number, now);

    const periodEnd = billing.getSubscription(db, CUSTOMER.id).periodEnd;
    const first = billing.processRenewals(db, periodEnd + DAY);
    assert.equal(first.summary.renewed, 1);
    assert.equal(billing.getSubscription(db, CUSTOMER.id).status, 'active', 'active until the new invoice falls due');

    const overdue = billing.processRenewals(db, periodEnd + DAY + 20 * DAY);
    assert.equal(overdue.summary.overdue, 1);
    assert.equal(billing.getSubscription(db, CUSTOMER.id).status, 'past_due');
    assert.ok(overdue.actions.some((a) => a.type === 'suspend'));
  });

  test('paying an overdue invoice reactivates the plan', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    payInvoice(db, billing.listInvoices(db, CUSTOMER.id)[0].number, now);
    const periodEnd = billing.getSubscription(db, CUSTOMER.id).periodEnd;
    billing.processRenewals(db, periodEnd + DAY);
    billing.processRenewals(db, periodEnd + DAY + 20 * DAY);

    const open = billing.listInvoices(db, CUSTOMER.id).find((i) => i.status === 'open');
    assert.equal(payInvoice(db, open.number, periodEnd + 30 * DAY).event, 'reactivated');
    assert.equal(billing.getSubscription(db, CUSTOMER.id).status, 'active');
  });

  test('cancelling at period end ends the plan at renewal and asks for its server to be suspended', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    payInvoice(db, billing.listInvoices(db, CUSTOMER.id)[0].number, now);
    billing.cancelSubscription(db, CUSTOMER.id, now);
    const periodEnd = billing.getSubscription(db, CUSTOMER.id).periodEnd;
    const { actions } = billing.processRenewals(db, periodEnd + DAY);
    assert.equal(billing.getSubscription(db, CUSTOMER.id).status, 'cancelled');
    assert.ok(actions.some((a) => a.type === 'suspend'));
  });

  test('cancelling a pending purchase voids its invoice', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    assert.equal(billing.cancelSubscription(db, CUSTOMER.id, now).type, 'cancelled');
    assert.equal(billing.listInvoices(db, CUSTOMER.id)[0].status, 'void');
  });

  test('an unpaid pending purchase is cancelled after its due date', () => {
    const { db, now } = fixture();
    billing.purchase(db, CUSTOMER, { planId: 'pro', cycle: 'monthly' }, now);
    const { summary } = billing.processRenewals(db, now + 30 * DAY);
    assert.equal(summary.cancelledPurchases, 1);
  });
});
