import { transaction } from './db.js';
import { audit } from './audit.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CYCLES = ['weekly', 'monthly', 'yearly'];
const MONTHS_PER_CYCLE = { weekly: 12 / 52, monthly: 1, yearly: 12 };
const CYCLE_RANK = { weekly: 0, monthly: 1, yearly: 2 };
export const CURRENCY = 'USD';
export const INVOICE_DUE_DAYS = 14;
export const PLAN_STATUSES = ['active', 'frozen', 'sold_out', 'unavailable'];
const STATUS_TEXT = { frozen: 'frozen', sold_out: 'sold out', unavailable: 'not available' };
const DAY_MS = 24 * 60 * 60 * 1000;

export class BillingError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Pure pricing and period math (no database access, unit-tested directly)
// ---------------------------------------------------------------------------

/** Price of a plan row for a cycle, in cents. Null when the plan is not offered on that cycle. */
export function priceFor(plan, cycle) {
  if (cycle === 'weekly') return plan.weekly_cents;
  if (cycle === 'yearly') return plan.yearly_cents;
  return plan.monthly_cents;
}

/** Price per month, in cents (fractional), so plans on different cycles compare fairly. */
export function monthlyRate(plan, cycle) {
  return priceFor(plan, cycle) / MONTHS_PER_CYCLE[cycle];
}

/**
 * Adds calendar months to a timestamp (UTC), clamping the day to the target month's length
 * so that Jan 31 + 1 month is Feb 28, not March 3.
 */
export function addMonths(ts, months) {
  const d = new Date(ts);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime();
}

/** The end of a billing period that starts at `ts`. */
export function addCycle(ts, cycle) {
  if (cycle === 'weekly') return ts + 7 * DAY_MS;
  return addMonths(ts, MONTHS_PER_CYCLE[cycle]);
}

/** Share of the current period that is still unused, between 0 and 1. */
export function remainingFraction(periodStart, periodEnd, now) {
  const total = periodEnd - periodStart;
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, (periodEnd - now) / total));
}

/**
 * Decides how a requested plan change is applied.
 *
 * - No change                       -> { type: 'noop' }
 * - Moving to a shorter cycle (yearly to monthly, monthly to weekly), or to a lower rate on the
 *   same cycle                      -> { type: 'scheduled', effectiveAt }:
 *     takes effect at the period end; nothing is charged now and nothing paid is refunded.
 * - Moving to a longer cycle, or to the same or a higher rate
 *                                   -> { type: 'immediate', amountCents, periodStart, periodEnd }:
 *     same cycle: the price difference is prorated over the unused part of the period;
 *     cycle change: a new period starts now, charged in full minus the unused credit of the old plan.
 */
export function planChange({ current, target, cycle, periodStart, periodEnd, now }) {
  if (target.id === current.plan.id && cycle === current.cycle) return { type: 'noop' };

  const newRate = monthlyRate(target, cycle);
  const curRate = monthlyRate(current.plan, current.cycle);
  const rankChange = CYCLE_RANK[cycle] - CYCLE_RANK[current.cycle];
  if (rankChange < 0 || (rankChange === 0 && newRate < curRate)) {
    return { type: 'scheduled', effectiveAt: periodEnd };
  }

  const oldPrice = priceFor(current.plan, current.cycle);
  const newPrice = priceFor(target, cycle);
  const fraction = remainingFraction(periodStart, periodEnd, now);

  if (cycle === current.cycle) {
    const amountCents = Math.max(0, Math.round((newPrice - oldPrice) * fraction));
    return { type: 'immediate', amountCents, periodStart, periodEnd };
  }

  const unusedCredit = Math.round(oldPrice * fraction);
  return {
    type: 'immediate',
    amountCents: Math.max(0, newPrice - unusedCredit),
    periodStart: now,
    periodEnd: addCycle(now, cycle),
  };
}

// ---------------------------------------------------------------------------
// Plan administration (admins only)
// ---------------------------------------------------------------------------

export function requireAdmin(user) {
  if (!user?.isAdmin) throw new BillingError(403, 'Admin access required');
}

/** Read access for the admin area: full admins and support staff. */
export function requireStaff(user) {
  if (!user?.isAdmin && !user?.isSupport) throw new BillingError(403, 'Admin access required');
}

const PLAN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const NUMERIC_RULES = {
  monthlyCents: { min: 0, max: 1_000_000, label: 'Monthly price (in cents)' },
  yearlyCents: { min: 0, max: 10_000_000, label: 'Yearly price (in cents)' },
  memoryMb: { min: 128, max: 1_048_576, label: 'Memory (MB)' },
  diskMb: { min: 512, max: 10_485_760, label: 'Disk (MB)' },
  cpuPct: { min: 10, max: 10_000, label: 'CPU (%)' },
  sortOrder: { min: -1000, max: 1000, label: 'Display order' },
};

const EGG_OPTION_LIMIT = 10;

/**
 * The eggs a customer can choose from on a plan. Each option is an egg, the Docker image it runs with
 * and its startup command. Input from older callers (pteroEggId, pteroDockerImage, pteroStartup) still
 * works: it becomes the plan's only egg.
 */
function eggOptionsFrom(input, errors) {
  let raw = input.eggOptions;
  if (raw === undefined || raw === null) {
    raw = [{ eggId: input.pteroEggId, eggName: '', dockerImage: input.pteroDockerImage, startup: input.pteroStartup }];
  }
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > EGG_OPTION_LIMIT) {
    errors.push(`A plan needs 1-${EGG_OPTION_LIMIT} eggs for customers to choose from`);
    return [];
  }
  const seen = new Set();
  return raw.map((o) => {
    const eggId = Number(o?.eggId);
    const dockerImage = String(o?.dockerImage ?? '').trim();
    const startup = String(o?.startup ?? '').trim();
    const eggName = String(o?.eggName ?? '').trim().slice(0, 120);
    if (!Number.isInteger(eggId) || eggId < 1 || eggId > 10_000_000) errors.push('Each egg must be a valid Pterodactyl egg ID');
    else if (seen.has(eggId)) errors.push('Each egg can be listed only once');
    seen.add(eggId);
    if (dockerImage.length < 1 || dockerImage.length > 200) errors.push('Docker image is required for every egg');
    if (startup.length < 1 || startup.length > 2000) errors.push('Startup command is required for every egg');
    return { eggId, eggName, dockerImage, startup };
  });
}

/**
 * Validates plan input from the admin panel and returns column values.
 * The ID is only checked when creating; it cannot change on an existing plan.
 */
export function validatePlanInput(input, { creating }) {
  const errors = [];
  const id = String(input.id ?? '').trim().toLowerCase();
  if (creating && !PLAN_ID_PATTERN.test(id)) {
    errors.push('Plan ID must be 2-32 characters: lowercase letters, digits and dashes');
  }

  const name = String(input.name ?? '').trim();
  if (name.length < 1 || name.length > 40) errors.push('Name must be 1-40 characters');

  const status = input.status ?? 'active';
  if (!PLAN_STATUSES.includes(status)) errors.push('Status must be active, frozen, sold out or unavailable');

  const numbers = {};
  for (const [key, rule] of Object.entries(NUMERIC_RULES)) {
    const value = Number(input[key] ?? (key === 'sortOrder' ? 0 : NaN));
    if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
      errors.push(`${rule.label} must be a whole number between ${rule.min} and ${rule.max}`);
    }
    numbers[key] = value;
  }

  // Weekly is optional: leaving it empty means the plan is not offered weekly.
  const rawWeekly = input.weeklyCents;
  const weekly = rawWeekly === undefined || rawWeekly === null || rawWeekly === '' ? null : Number(rawWeekly);
  if (weekly !== null && (!Number.isInteger(weekly) || weekly < 0 || weekly > 1_000_000)) {
    errors.push('Weekly price (in cents) must be a whole number between 0 and 1000000, or left empty');
  }

  // Placement: 'customer' (the customer picks a node, or Random), 'random' (the system picks),
  // or 'fixed' (every server goes to nodeId). Older callers that send only nodeId still work.
  const rawNode = input.nodeId;
  const nodeId = rawNode === undefined || rawNode === null || rawNode === '' ? null : Number(rawNode);
  if (nodeId !== null && (!Number.isInteger(nodeId) || nodeId < 1 || nodeId > 10_000_000)) {
    errors.push('Node must be a valid node ID');
  }
  const placement = input.placement ?? (nodeId !== null ? 'fixed' : 'customer');
  if (!['customer', 'random', 'fixed'].includes(placement)) {
    errors.push('Placement must be customer chooses, random or a fixed node');
  }
  if (placement === 'fixed' && nodeId === null) errors.push('Choose the node for a fixed placement');

  const eggOptions = eggOptionsFrom(input, errors);
  const firstEgg = eggOptions[0] ?? { eggId: 0, dockerImage: '', startup: '' };

  let features = input.features ?? [];
  if (typeof features === 'string') features = features.split('\n');
  if (!Array.isArray(features)) {
    errors.push('Features must be a list');
    features = [];
  }
  features = features.map((f) => String(f).trim()).filter(Boolean);
  if (features.length > 12) errors.push('A plan can list at most 12 features');
  if (features.some((f) => f.length > 80)) errors.push('Each feature must be 80 characters or fewer');

  if (errors.length) throw new BillingError(400, errors.join('. '));

  return {
    id,
    name,
    status,
    weekly_cents: weekly,
    monthly_cents: numbers.monthlyCents,
    yearly_cents: numbers.yearlyCents,
    memory_mb: numbers.memoryMb,
    disk_mb: numbers.diskMb,
    cpu_pct: numbers.cpuPct,
    // The first egg mirrors the plan's default; each purchase stores the egg the customer chose.
    ptero_egg_id: firstEgg.eggId,
    ptero_docker_image: firstEgg.dockerImage,
    ptero_startup: firstEgg.startup,
    egg_options: JSON.stringify(eggOptions),
    placement,
    node_id: placement === 'fixed' ? nodeId : null,
    features: JSON.stringify(features),
    sort_order: numbers.sortOrder,
  };
}

/** A plan ID made from its name: lowercase, dashes, unique, within the ID rules. */
export function planIdFor(db, name) {
  const words = String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = (words.length >= 2 ? words : `${words}plan`).slice(0, 32).replace(/-+$/, '') || 'plan';
  let candidate = base;
  for (let n = 2; db.prepare('SELECT 1 FROM plans WHERE id = ?').get(candidate); n++) {
    const suffix = `-${n}`;
    candidate = `${base.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`;
  }
  return candidate;
}

export function createPlan(db, actor, input) {
  requireAdmin(actor);
  const id = input.id ? input.id : planIdFor(db, input.name);
  const row = validatePlanInput({ ...input, id }, { creating: true });
  if (db.prepare('SELECT 1 FROM plans WHERE id = ?').get(row.id)) {
    throw new BillingError(409, `A plan with ID "${row.id}" already exists`);
  }
  db.prepare(
    `INSERT INTO plans (id, name, status, weekly_cents, monthly_cents, yearly_cents, memory_mb, disk_mb, cpu_pct,
                        ptero_egg_id, ptero_docker_image, ptero_startup, egg_options, placement, node_id, features, sort_order)
     VALUES (@id, @name, @status, @weekly_cents, @monthly_cents, @yearly_cents, @memory_mb, @disk_mb, @cpu_pct,
             @ptero_egg_id, @ptero_docker_image, @ptero_startup, @egg_options, @placement, @node_id, @features, @sort_order)`
  ).run(row);
  audit(db, actor, 'plan.create', row.id, { name: row.name, status: row.status });
  return getPlan(db, row.id, { admin: true });
}

export function updatePlan(db, actor, planId, input) {
  requireAdmin(actor);
  getPlanRow(db, planId);
  const row = validatePlanInput({ ...input, id: planId }, { creating: false });
  if (row.weekly_cents === null) {
    const { n } = db
      .prepare(
        `SELECT COUNT(*) AS n FROM subscriptions
          WHERE status != 'cancelled'
            AND ((plan_id = @id AND cycle = 'weekly') OR (pending_plan_id = @id AND pending_cycle = 'weekly'))`
      )
      .get({ id: planId });
    if (n > 0) {
      throw new BillingError(409, `${n} subscription${n === 1 ? ' is' : 's are'} billed weekly on this plan. Keep a weekly price while they are active.`);
    }
  }
  db.prepare(
    `UPDATE plans
        SET name = @name, status = @status, weekly_cents = @weekly_cents, monthly_cents = @monthly_cents,
            yearly_cents = @yearly_cents, memory_mb = @memory_mb, disk_mb = @disk_mb, cpu_pct = @cpu_pct,
            ptero_egg_id = @ptero_egg_id, ptero_docker_image = @ptero_docker_image,
            ptero_startup = @ptero_startup, egg_options = @egg_options, placement = @placement, node_id = @node_id,
            features = @features, sort_order = @sort_order
      WHERE id = @id`
  ).run(row);
  audit(db, actor, 'plan.update', planId, { name: row.name, status: row.status });
  return getPlan(db, planId, { admin: true });
}

/** Deletes a plan. Refused when any subscription (current or cancelled) uses it; freeze it instead. */
export function deletePlan(db, actor, planId) {
  requireAdmin(actor);
  getPlanRow(db, planId);
  const { n } = db
    .prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE plan_id = ? OR pending_plan_id = ?')
    .get(planId, planId);
  if (n > 0) {
    throw new BillingError(
      409,
      `${n} subscription${n === 1 ? ' uses' : 's use'} this plan. Set it to Frozen, Sold out or Not available instead of deleting it.`
    );
  }
  db.prepare('DELETE FROM plans WHERE id = ?').run(planId);
  audit(db, actor, 'plan.delete', planId);
}

// ---------------------------------------------------------------------------
// Plans (read)
// ---------------------------------------------------------------------------

function formatPlan(row, { admin }) {
  const plan = {
    id: row.id,
    name: row.name,
    status: row.status,
    statusText: row.status === 'active' ? null : STATUS_TEXT[row.status],
    purchasable: row.status === 'active',
    weeklyCents: row.weekly_cents,
    monthlyCents: row.monthly_cents,
    yearlyCents: row.yearly_cents,
    memoryMb: row.memory_mb,
    diskMb: row.disk_mb,
    cpuPct: row.cpu_pct,
    features: JSON.parse(row.features),
    sortOrder: row.sort_order,
    placement: row.placement,
    nodeId: row.node_id,
  };
  const eggs = JSON.parse(row.egg_options || '[]');
  plan.eggChoices = eggs.map(({ eggId, eggName, dockerImage }) => ({ eggId, eggName, dockerImage }));
  if (admin) {
    plan.eggOptions = eggs;
    plan.ptero = {
      eggId: row.ptero_egg_id,
      dockerImage: row.ptero_docker_image,
      startup: row.ptero_startup,
    };
  }
  return plan;
}

export function listPlans(db, { admin = false } = {}) {
  return db
    .prepare('SELECT * FROM plans ORDER BY sort_order, monthly_cents, id')
    .all()
    .map((row) => formatPlan(row, { admin }));
}

function getPlanRow(db, id) {
  const row = db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
  if (!row) throw new BillingError(404, 'Plan not found');
  return row;
}

export function getPlan(db, id, { admin = false } = {}) {
  return formatPlan(getPlanRow(db, id), { admin });
}

// ---------------------------------------------------------------------------
// Coupons and balance
// ---------------------------------------------------------------------------

export function couponById(db, id) {
  return db.prepare('SELECT * FROM coupons WHERE id = ?').get(id) ?? null;
}

/** Codes are case-insensitive (the column uses NOCASE). */
export function findCouponByCode(db, code) {
  const normalized = String(code ?? '').trim();
  if (!normalized) return null;
  return db.prepare('SELECT * FROM coupons WHERE code = ?').get(normalized) ?? null;
}

export function planCovered(coupon, planId) {
  if (coupon.plan_ids == null) return true;
  return JSON.parse(coupon.plan_ids).includes(planId);
}

/** Cents a coupon takes off a gross amount. Never more than the amount itself. */
export function discountFor(coupon, grossCents) {
  if (coupon.kind === 'percent') return Math.min(grossCents, Math.round((grossCents * coupon.amount) / 100));
  return Math.min(grossCents, coupon.amount);
}

/** How many period invoices a product coupon discounts on a subscription. NULL means no limit. */
function periodsFor(coupon) {
  if (coupon.duration === 'once') return 1;
  if (coupon.duration === 'temporary') return coupon.duration_periods;
  return null;
}

/** Throws unless the customer may use this coupon now, for this target and (for plans) this plan. */
export function assertRedeemable(db, coupon, { userId, target, planId = null, now }) {
  if (!coupon) throw new BillingError(404, 'That coupon code does not exist');
  if (!coupon.active) throw new BillingError(409, 'This coupon is no longer active');
  if (coupon.starts_at != null && now < coupon.starts_at) throw new BillingError(409, 'This coupon is not active yet');
  if (coupon.expires_at != null && now >= coupon.expires_at) throw new BillingError(409, 'This coupon has expired');
  if (coupon.target !== target) {
    throw new BillingError(
      400,
      coupon.target === 'balance'
        ? 'This is a top-up code. Enter it under Add credit on your account page instead.'
        : 'This is a plan discount. Enter it when you buy a plan.'
    );
  }
  if (target === 'product' && !planCovered(coupon, planId)) {
    throw new BillingError(409, 'This coupon does not apply to that plan');
  }
  const { total } = db.prepare('SELECT COUNT(*) AS total FROM coupon_redemptions WHERE coupon_id = ?').get(coupon.id);
  if (coupon.max_uses_total != null && total >= coupon.max_uses_total) {
    throw new BillingError(409, 'This coupon has been fully used');
  }
  const { mine } = db
    .prepare('SELECT COUNT(*) AS mine FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ?')
    .get(coupon.id, userId);
  if (coupon.max_uses_per_user != null && mine >= coupon.max_uses_per_user) {
    throw new BillingError(409, 'You have already used this coupon');
  }
}

/** What a product coupon would take off a plan for a cycle, for the customer to see before buying. */
export function previewCoupon(db, user, { code, planId, cycle }, now = Date.now()) {
  if (!CYCLES.includes(cycle)) throw new BillingError(400, 'Invalid billing cycle');
  const plan = getPlanRow(db, planId);
  const gross = priceFor(plan, cycle);
  if (gross == null) throw new BillingError(409, `${plan.name} is not offered on a ${cycle} cycle`);
  const coupon = findCouponByCode(db, code);
  assertRedeemable(db, coupon, { userId: user.id, target: 'product', planId, now });
  const discount = discountFor(coupon, gross);
  return {
    code: coupon.code,
    name: coupon.name,
    grossCents: gross,
    discountCents: discount,
    netCents: gross - discount,
    duration: coupon.duration,
    durationPeriods: coupon.duration_periods,
  };
}

export function balanceOf(db, userId) {
  return db.prepare('SELECT balance_cents FROM users WHERE id = ?').get(userId)?.balance_cents ?? 0;
}

/**
 * Redeems a top-up code: its fixed amount is added to the customer's balance, and the balance then
 * pays any open invoices. `events` lists the subscription changes those payments caused, for the
 * caller to carry out in the panel.
 */
export function redeemBalanceCoupon(db, user, code, now = Date.now()) {
  return transaction(db, () => {
    const coupon = findCouponByCode(db, code);
    assertRedeemable(db, coupon, { userId: user.id, target: 'balance', now });
    db.prepare('INSERT INTO coupon_redemptions (coupon_id, user_id, subscription_id, created_at) VALUES (?, ?, NULL, ?)').run(
      coupon.id,
      user.id,
      now
    );
    db.prepare('UPDATE users SET balance_cents = balance_cents + ? WHERE id = ?').run(coupon.amount, user.id);
    const events = applyBalanceToOpenInvoices(db, user.id, now);
    return {
      addedCents: coupon.amount,
      balanceCents: balanceOf(db, user.id),
      invoicesPaid: events.length,
      events,
    };
  });
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

function subscriptionRow(db, userId) {
  return db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get(userId) ?? null;
}

/** The egg a subscription's server is built from: the one chosen at purchase, or the plan's default. */
function subscriptionEgg(sub, planRow) {
  const options = JSON.parse(planRow.egg_options || '[]');
  const eggId = sub.ptero_egg_id ?? planRow.ptero_egg_id;
  const egg = options.find((o) => o.eggId === eggId);
  if (!egg) return null;
  return { eggId, eggName: egg.eggName, dockerImage: sub.ptero_docker_image ?? egg.dockerImage };
}

/** The ID of a customer's subscription, or null. */
export function subscriptionIdFor(db, userId) {
  return subscriptionRow(db, userId)?.id ?? null;
}

/** Records the egg a subscription's server uses, so later changes and renewals keep it. */
export function setSubscriptionEgg(db, subscriptionId, { eggId, dockerImage, startup }) {
  db.prepare('UPDATE subscriptions SET ptero_egg_id = ?, ptero_docker_image = ?, ptero_startup = ? WHERE id = ?').run(
    eggId,
    dockerImage,
    startup,
    subscriptionId
  );
}

export function getSubscription(db, userId) {
  const sub = subscriptionRow(db, userId);
  if (!sub) return null;
  const planRow = getPlanRow(db, sub.plan_id);
  const pendingPlan = sub.pending_plan_id ? getPlan(db, sub.pending_plan_id) : null;
  const openInvoice = db
    .prepare("SELECT number, amount_cents, due_at FROM invoices WHERE subscription_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
    .get(sub.id);
  const coupon = sub.coupon_id != null ? couponById(db, sub.coupon_id) : null;
  return {
    id: sub.id,
    status: sub.status,
    cycle: sub.cycle,
    periodStart: sub.period_start,
    periodEnd: sub.period_end,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    nodeId: sub.node_id,
    egg: subscriptionEgg(sub, planRow),
    plan: formatPlan(planRow, { admin: false }),
    priceCents: priceFor(planRow, sub.cycle),
    pending: pendingPlan
      ? {
          plan: pendingPlan,
          cycle: sub.pending_cycle ?? sub.cycle,
          kind: sub.pending_kind,
          effectiveAt: sub.pending_kind === 'upgrade' ? null : sub.period_end,
        }
      : null,
    openInvoice: openInvoice
      ? { number: openInvoice.number, amountCents: openInvoice.amount_cents, dueAt: openInvoice.due_at }
      : null,
    coupon: coupon
      ? {
          code: coupon.code,
          name: coupon.name,
          kind: coupon.kind,
          amount: coupon.amount,
          duration: coupon.duration,
          periodsLeft: sub.coupon_periods_left,
        }
      : null,
    server: {
      provisioned: sub.ptero_server_id != null,
      identifier: sub.ptero_identifier,
      suspended: Boolean(sub.suspended),
      deleteAt: sub.suspended && sub.suspended_at ? sub.suspended_at + SUSPENDED_DATA_MS : null,
      // The panel's own error text can name internal addresses; customers get a plain message.
      // Staff see the detail in the overview.
      error: sub.provision_error ? 'The panel reported a problem. It will be retried automatically.' : null,
    },
  };
}

function nextInvoiceNumber(db, now) {
  const year = new Date(now).getUTCFullYear();
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE number LIKE ?').get(`RV-${year}-%`);
  return `RV-${year}-${String(n + 1).padStart(5, '0')}`;
}

/**
 * Issues an invoice. The discount is taken off first, then the customer's balance covers what it can.
 * What is left is the amount due; if that is zero the caller settles the invoice straight away.
 */
function createInvoice(db, { userId, subscriptionId, description, grossCents, discountCents = 0, now }) {
  const afterDiscount = Math.max(0, grossCents - discountCents);
  const balanceCents = Math.min(balanceOf(db, userId), afterDiscount);
  const netCents = afterDiscount - balanceCents;
  if (balanceCents > 0) {
    db.prepare('UPDATE users SET balance_cents = balance_cents - ? WHERE id = ?').run(balanceCents, userId);
  }
  const number = nextInvoiceNumber(db, now);
  const result = db
    .prepare(
      `INSERT INTO invoices (number, user_id, subscription_id, description, amount_cents, discount_cents, balance_cents,
                             currency, status, issued_at, due_at, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL)`
    )
    .run(
      number,
      userId,
      subscriptionId ?? null,
      description,
      netCents,
      discountCents,
      balanceCents,
      CURRENCY,
      now,
      now + INVOICE_DUE_DAYS * DAY_MS
    );
  return { invoiceId: Number(result.lastInsertRowid), netCents };
}

/**
 * Charges one billing period of a plan. A product coupon on the subscription discounts it while
 * it still has periods left, and each discounted period uses one up.
 */
function chargePeriod(db, { subscriptionId, userId, plan, cycle, description, now }) {
  const sub = db.prepare('SELECT coupon_id, coupon_periods_left FROM subscriptions WHERE id = ?').get(subscriptionId);
  const grossCents = priceFor(plan, cycle);
  const hasPeriods = sub.coupon_periods_left === null || sub.coupon_periods_left > 0;
  const coupon = sub.coupon_id != null && hasPeriods ? couponById(db, sub.coupon_id) : null;
  const applies = coupon != null && coupon.target === 'product' && planCovered(coupon, plan.id);
  const discountCents = applies ? discountFor(coupon, grossCents) : 0;

  const { invoiceId, netCents } = createInvoice(db, { userId, subscriptionId, description, grossCents, discountCents, now });
  if (applies && sub.coupon_periods_left !== null) {
    db.prepare('UPDATE subscriptions SET coupon_periods_left = coupon_periods_left - 1 WHERE id = ?').run(subscriptionId);
  }
  return { invoiceId, netCents, grossCents, discountCents };
}

/** Marks an invoice paid and returns what the subscription should do about it. */
function markPaid(db, invoiceId, now) {
  db.prepare("UPDATE invoices SET status = 'paid', paid_at = ? WHERE id = ?").run(now, invoiceId);
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  return activateFromInvoice(db, invoice, now);
}

/** Settles an invoice that the discount and balance covered in full. */
function settle(db, invoiceId, providerRef, now) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  db.prepare('INSERT INTO payments (invoice_id, provider_ref, amount_cents, created_at) VALUES (?, ?, ?, ?)').run(
    invoiceId,
    providerRef ?? null,
    invoice.amount_cents,
    now
  );
  return markPaid(db, invoiceId, now);
}

/**
 * Pays open invoices from the customer's balance, oldest due date first. Invoices are paid only
 * this way, so a balance top-up is what settles them. Returns the subscription event for each
 * invoice that became fully paid.
 */
function applyBalanceToOpenInvoices(db, userId, now) {
  const events = [];
  const open = db
    .prepare("SELECT id FROM invoices WHERE user_id = ? AND status = 'open' AND amount_cents > 0 ORDER BY due_at, id")
    .all(userId);
  for (const { id } of open) {
    const balance = balanceOf(db, userId);
    if (balance <= 0) break;
    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
    const pay = Math.min(balance, invoice.amount_cents);
    db.prepare('UPDATE users SET balance_cents = balance_cents - ? WHERE id = ?').run(pay, userId);
    db.prepare('UPDATE invoices SET amount_cents = amount_cents - ?, balance_cents = balance_cents + ? WHERE id = ?').run(
      pay,
      pay,
      id
    );
    db.prepare('INSERT INTO payments (invoice_id, provider_ref, amount_cents, created_at) VALUES (?, ?, ?, ?)').run(
      id,
      'balance',
      pay,
      now
    );
    if (invoice.amount_cents - pay === 0) events.push(markPaid(db, id, now));
  }
  return events;
}

/** Voids an open invoice and gives back any balance it used. */
function voidInvoice(db, invoiceId) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice || invoice.status !== 'open') return;
  db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(invoiceId);
  if (invoice.balance_cents > 0) {
    db.prepare('UPDATE users SET balance_cents = balance_cents + ? WHERE id = ?').run(invoice.balance_cents, invoice.user_id);
  }
}

/** Drops a purchase that will not be paid: voids its invoices and frees its coupon use. */
function releasePurchase(db, subscriptionId) {
  for (const { id } of db.prepare("SELECT id FROM invoices WHERE subscription_id = ? AND status = 'open'").all(subscriptionId)) {
    voidInvoice(db, id);
  }
  db.prepare('DELETE FROM coupon_redemptions WHERE subscription_id = ?').run(subscriptionId);
}

/** Periods that apply when a plan change takes effect at `now`. */
function periodsForChange(sub, cycle, now) {
  if (cycle === sub.cycle) return { start: sub.period_start, end: sub.period_end };
  return { start: now, end: addCycle(now, cycle) };
}

function activateFromInvoice(db, invoice, now) {
  if (!invoice.subscription_id) return { event: 'paid', subscriptionId: null };
  const sub = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(invoice.subscription_id);
  if (!sub) return { event: 'paid', subscriptionId: null };
  const base = { subscriptionId: sub.id };

  if (sub.status === 'pending_payment') {
    db.prepare(
      "UPDATE subscriptions SET status = 'active', period_start = ?, period_end = ?, pending_invoice_id = NULL WHERE id = ?"
    ).run(now, addCycle(now, sub.cycle), sub.id);
    return { ...base, event: 'activated' };
  }

  if (sub.pending_kind === 'upgrade' && sub.pending_invoice_id === invoice.id) {
    const periods = periodsForChange(sub, sub.pending_cycle, now);
    db.prepare(
      `UPDATE subscriptions
          SET plan_id = ?, cycle = ?, period_start = ?, period_end = ?,
              pending_plan_id = NULL, pending_cycle = NULL, pending_kind = NULL, pending_invoice_id = NULL
        WHERE id = ?`
    ).run(sub.pending_plan_id, sub.pending_cycle, periods.start, periods.end, sub.id);
    return { ...base, event: 'upgraded', planId: sub.pending_plan_id };
  }

  if (sub.status === 'past_due') {
    db.prepare("UPDATE subscriptions SET status = 'active' WHERE id = ?").run(sub.id);
    return { ...base, event: 'reactivated' };
  }
  return { ...base, event: 'paid' };
}

/**
 * The node a purchase lands on. A fixed plan always uses its node. For other plans the node
 * has already been chosen (or picked at random) and checked by the service layer.
 */
export function resolveNode(plan, chosenNodeId) {
  if (plan.placement === 'fixed') {
    if (chosenNodeId != null && chosenNodeId !== '' && Number(chosenNodeId) !== plan.node_id) {
      throw new BillingError(400, 'This plan is placed on a fixed node, so the location cannot be changed');
    }
    return plan.node_id;
  }
  if (chosenNodeId == null || chosenNodeId === '') throw new BillingError(400, 'Choose a location for your server');
  const id = Number(chosenNodeId);
  if (!Number.isInteger(id) || id <= 0) throw new BillingError(400, 'Invalid location');
  return id;
}

/**
 * Starts a purchase. The subscription stays `pending_payment` until its first invoice is paid.
 * An invoice that the discount and balance cover in full is settled straight away.
 */
/** The egg a customer chose on a plan. A plan with one egg needs no choice; several need one. */
function chooseEgg(plan, eggId) {
  const options = JSON.parse(plan.egg_options || '[]');
  if (options.length === 0) throw new BillingError(409, `${plan.name} has no egg set up`);
  if (eggId === undefined || eggId === null || eggId === '') {
    if (options.length === 1) return options[0];
    throw new BillingError(400, 'Choose an egg for your server');
  }
  const chosen = options.find((o) => o.eggId === Number(eggId));
  if (!chosen) throw new BillingError(400, 'That egg is not offered on this plan');
  return chosen;
}

export function purchase(db, user, { planId, cycle, nodeId, eggId, couponCode }, now = Date.now()) {
  if (!CYCLES.includes(cycle)) throw new BillingError(400, 'Invalid billing cycle');

  return transaction(db, () => {
    const plan = getPlanRow(db, planId);
    if (plan.status !== 'active') {
      throw new BillingError(409, `${plan.name} is ${STATUS_TEXT[plan.status]} and cannot be purchased right now`);
    }
    if (priceFor(plan, cycle) == null) {
      throw new BillingError(409, `${plan.name} is not offered on a ${cycle} cycle`);
    }

    const chosenNode = resolveNode(plan, nodeId);
    const chosenEgg = chooseEgg(plan, eggId);
    const existing = subscriptionRow(db, user.id);
    if (existing && existing.status !== 'cancelled') {
      throw new BillingError(409, 'You already have a plan. Change it from your current plan instead.');
    }

    const wanted = String(couponCode ?? '').trim();
    const coupon = wanted ? findCouponByCode(db, wanted) : null;
    if (wanted) assertRedeemable(db, coupon, { userId: user.id, target: 'product', planId, now });
    const couponId = coupon ? coupon.id : null;
    const couponPeriods = coupon ? periodsFor(coupon) : null;

    let subId;
    if (existing) {
      subId = existing.id;
      db.prepare(
        `UPDATE subscriptions
            SET plan_id = ?, cycle = ?, status = 'pending_payment', period_start = NULL, period_end = NULL,
                cancel_at_period_end = 0, pending_plan_id = NULL, pending_cycle = NULL, pending_kind = NULL,
                pending_invoice_id = NULL, provision_error = NULL, coupon_id = ?, coupon_periods_left = ?
          WHERE id = ?`
      ).run(planId, cycle, couponId, couponPeriods, subId);
    } else {
      subId = Number(
        db
          .prepare(
            `INSERT INTO subscriptions (user_id, plan_id, cycle, status, cancel_at_period_end, suspended,
                                        coupon_id, coupon_periods_left, created_at)
             VALUES (?, ?, ?, 'pending_payment', 0, 0, ?, ?, ?)`
          )
          .run(user.id, planId, cycle, couponId, couponPeriods, now).lastInsertRowid
      );
    }

    db.prepare('UPDATE subscriptions SET node_id = ?, ptero_egg_id = ?, ptero_docker_image = ?, ptero_startup = ? WHERE id = ?').run(
      chosenNode,
      chosenEgg.eggId,
      chosenEgg.dockerImage,
      chosenEgg.startup,
      subId
    );
    if (coupon) {
      db.prepare('INSERT INTO coupon_redemptions (coupon_id, user_id, subscription_id, created_at) VALUES (?, ?, ?, ?)').run(
        coupon.id,
        user.id,
        subId,
        now
      );
    }

    const charge = chargePeriod(db, {
      subscriptionId: subId,
      userId: user.id,
      plan,
      cycle,
      description: `${plan.name} plan (${cycle}), first period`,
      now,
    });

    let event = null;
    if (charge.netCents === 0) event = settle(db, charge.invoiceId, charge.grossCents === 0 ? 'free' : 'balance', now);
    return {
      subscriptionId: subId,
      invoiceId: charge.invoiceId,
      amountCents: charge.netCents,
      grossCents: charge.grossCents,
      discountCents: charge.discountCents,
      nodeId: chosenNode,
      activated: event?.event === 'activated',
    };
  });
}

/**
 * Changes an active subscription's plan or cycle.
 * - Scheduled changes take effect at the period end.
 * - Immediate changes that cost money create an invoice; the change applies when it is paid.
 * - Immediate changes that cost nothing after the balance is applied apply now.
 */
export function changePlan(db, userId, { planId, cycle }, now = Date.now()) {
  if (!CYCLES.includes(cycle)) throw new BillingError(400, 'Invalid billing cycle');

  return transaction(db, () => {
    const sub = subscriptionRow(db, userId);
    if (!sub) throw new BillingError(404, 'You do not have a plan yet');
    if (sub.status === 'pending_payment') throw new BillingError(409, 'Your first invoice must be paid before changing plans');
    if (sub.status === 'past_due') throw new BillingError(409, 'Pay your overdue invoice before changing plans');
    if (sub.status === 'cancelled') throw new BillingError(409, 'Your plan has ended. Purchase a plan to start again.');
    if (sub.cancel_at_period_end) throw new BillingError(409, 'Keep your plan before changing it');
    if (sub.pending_kind === 'upgrade') throw new BillingError(409, 'An upgrade invoice is awaiting payment');

    const target = getPlanRow(db, planId);
    if (target.id !== sub.plan_id && target.status !== 'active') {
      throw new BillingError(409, `${target.name} is ${STATUS_TEXT[target.status]} and cannot be selected`);
    }
    if (priceFor(target, cycle) == null) {
      throw new BillingError(409, `${target.name} is not offered on a ${cycle} cycle`);
    }

    const change = planChange({
      current: { plan: getPlanRow(db, sub.plan_id), cycle: sub.cycle },
      target,
      cycle,
      periodStart: sub.period_start,
      periodEnd: sub.period_end,
      now,
    });

    if (change.type === 'noop') return { type: 'noop' };

    if (change.type === 'scheduled') {
      db.prepare("UPDATE subscriptions SET pending_plan_id = ?, pending_cycle = ?, pending_kind = 'scheduled' WHERE id = ?").run(
        planId,
        cycle,
        sub.id
      );
      return { type: 'scheduled', effectiveAt: change.effectiveAt, planId, cycle };
    }

    if (change.amountCents === 0) {
      db.prepare(
        `UPDATE subscriptions
            SET plan_id = ?, cycle = ?, period_start = ?, period_end = ?,
                pending_plan_id = NULL, pending_cycle = NULL, pending_kind = NULL, pending_invoice_id = NULL
          WHERE id = ?`
      ).run(planId, cycle, change.periodStart, change.periodEnd, sub.id);
      return { type: 'applied', planId, cycle };
    }

    const { invoiceId, netCents } = createInvoice(db, {
      userId,
      subscriptionId: sub.id,
      description: `Change to ${target.name} (${cycle}), prorated`,
      grossCents: change.amountCents,
      now,
    });
    db.prepare(
      "UPDATE subscriptions SET pending_plan_id = ?, pending_cycle = ?, pending_kind = 'upgrade', pending_invoice_id = ? WHERE id = ?"
    ).run(planId, cycle, invoiceId, sub.id);

    // The balance covered the whole change: apply it now.
    if (netCents === 0) {
      settle(db, invoiceId, 'balance', now);
      return { type: 'applied', planId, cycle };
    }
    return { type: 'invoice', invoiceId, amountCents: netCents, planId, cycle };
  });
}

/**
 * Customer cancellation. A pending purchase is cancelled at once; an active plan ends at the
 * period end; an overdue plan ends at once.
 */
export function cancelSubscription(db, userId, now = Date.now()) {
  return transaction(db, () => {
    const sub = subscriptionRow(db, userId);
    if (!sub || sub.status === 'cancelled') throw new BillingError(409, 'There is no active plan to cancel');

    if (sub.status === 'pending_payment') {
      releasePurchase(db, sub.id);
      db.prepare("UPDATE subscriptions SET status = 'cancelled' WHERE id = ?").run(sub.id);
      return { type: 'cancelled' };
    }
    if (sub.status === 'past_due') {
      db.prepare("UPDATE subscriptions SET status = 'cancelled', cancel_at_period_end = 0 WHERE id = ?").run(sub.id);
      return { type: 'ended', serverId: sub.ptero_server_id };
    }
    db.prepare('UPDATE subscriptions SET cancel_at_period_end = 1 WHERE id = ?').run(sub.id);
    return { type: 'scheduled', effectiveAt: sub.period_end };
  });
}

export function resumeSubscription(db, userId) {
  const sub = subscriptionRow(db, userId);
  if (!sub || sub.status === 'cancelled') throw new BillingError(409, 'There is no plan to keep');
  db.prepare('UPDATE subscriptions SET cancel_at_period_end = 0 WHERE id = ?').run(sub.id);
}

// ---------------------------------------------------------------------------
// Invoices and payments
// ---------------------------------------------------------------------------

function formatInvoice(row) {
  return {
    id: row.id,
    number: row.number,
    description: row.description,
    amountCents: row.amount_cents,
    discountCents: row.discount_cents,
    balanceCents: row.balance_cents,
    currency: row.currency,
    status: row.status,
    issuedAt: row.issued_at,
    dueAt: row.due_at,
    paidAt: row.paid_at,
  };
}

/** Unpaid invoices across all customers, for admins to record payments against. */
export function listOpenInvoices(db) {
  return db
    .prepare(
      `SELECT i.*, u.email AS customer_email FROM invoices i JOIN users u ON u.id = i.user_id
        WHERE i.status = 'open' ORDER BY i.due_at, i.id`
    )
    .all()
    .map((row) => ({ ...formatInvoice(row), customerEmail: row.customer_email }));
}

export function listInvoices(db, userId) {
  return db
    .prepare('SELECT * FROM invoices WHERE user_id = ? ORDER BY issued_at DESC, id DESC')
    .all(userId)
    .map(formatInvoice);
}

/** Customer accounts (not administrators), for the admin's customer list. */
export function listCustomers(db, actor) {
  requireStaff(actor);
  return db
    .prepare(
      `SELECT id, email, name, balance_cents, created_at, totp_enabled FROM users
        WHERE is_admin = 0 AND staff_role IS NULL ORDER BY created_at DESC, id DESC`
    )
    .all()
    .map((row) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      balanceCents: row.balance_cents,
      createdAt: row.created_at,
      totpEnabled: Boolean(row.totp_enabled),
    }));
}

/** Open invoices due within a day that have not had a reminder yet. */
export function invoicesDueSoon(db, now) {
  return db
    .prepare(
      `SELECT id, user_id FROM invoices
        WHERE status = 'open' AND reminder_sent_at IS NULL AND due_at > ? AND due_at <= ?`
    )
    .all(now, now + DAY_MS);
}

export function markReminded(db, invoiceId, now) {
  db.prepare('UPDATE invoices SET reminder_sent_at = ? WHERE id = ?').run(now, invoiceId);
}

/**
 * Numbers for the admin overview: money received in the last 30 days, active plans by cycle, overdue
 * invoices and servers that failed to provision.
 */
export function adminReport(db, actor, now = Date.now()) {
  requireStaff(actor);
  const since = now - 30 * 24 * 60 * 60 * 1000;
  const received = db
    .prepare('SELECT COALESCE(SUM(amount_cents), 0) AS cents, COUNT(*) AS payments FROM payments WHERE created_at >= ?')
    .get(since);
  const active = db
    .prepare(
      `SELECT plan_id, cycle, COUNT(*) AS n FROM subscriptions WHERE status = 'active' GROUP BY plan_id, cycle
        ORDER BY plan_id, cycle`
    )
    .all();
  const overdue = db
    .prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM invoices WHERE status = 'open' AND due_at < ?"
    )
    .get(now);
  const failures = db
    .prepare(
      `SELECT s.id, s.plan_id, s.provision_error, u.email
         FROM subscriptions s JOIN users u ON u.id = s.user_id
        WHERE s.provision_error IS NOT NULL AND s.status = 'active' ORDER BY s.id`
    )
    .all();
  return {
    receivedLast30Days: { cents: received.cents, payments: received.payments },
    activeByPlan: active.map((r) => ({ planId: r.plan_id, cycle: r.cycle, count: r.n })),
    overdueInvoices: { count: overdue.n, cents: overdue.cents },
    provisioningFailures: failures.map((r) => ({
      subscriptionId: r.id,
      planId: r.plan_id,
      email: r.email,
      error: r.provision_error,
    })),
  };
}

// ---------------------------------------------------------------------------
// Renewal job
// ---------------------------------------------------------------------------

/**
 * Advances subscriptions through their billing cycle. Returns the server actions the caller must
 * carry out in Pterodactyl. Safe to run repeatedly.
 *
 * - An active plan whose period has ended gets its next invoice. Scheduled changes apply now.
 * - A cancelled-at-period-end plan ends and its server is suspended.
 * - An invoice still unpaid after its due date suspends the plan (past due). An unpaid upgrade is voided instead.
 * - An unpaid first invoice after its due date cancels the pending purchase.
 */
export function processRenewals(db, now = Date.now()) {
  return transaction(db, () => {
    const actions = [];
    const summary = { renewed: 0, ended: 0, overdue: 0, cancelledPurchases: 0 };

    // 1. Pending purchases never paid in time are cancelled.
    const stalePurchases = db
      .prepare(
        `SELECT s.id FROM subscriptions s JOIN invoices i ON i.subscription_id = s.id
          WHERE s.status = 'pending_payment' AND i.status = 'open' AND i.due_at <= ?`
      )
      .all(now);
    for (const { id } of stalePurchases) {
      releasePurchase(db, id);
      db.prepare("UPDATE subscriptions SET status = 'cancelled' WHERE id = ?").run(id);
      summary.cancelledPurchases++;
    }

    // 2. Active plans whose period has ended.
    const due = db.prepare("SELECT * FROM subscriptions WHERE status = 'active' AND period_end <= ?").all(now);
    for (const sub of due) {
      if (sub.cancel_at_period_end) {
        db.prepare("UPDATE subscriptions SET status = 'cancelled', cancel_at_period_end = 0 WHERE id = ?").run(sub.id);
        actions.push({ type: 'suspend', subscriptionId: sub.id, serverId: sub.ptero_server_id });
        summary.ended++;
        continue;
      }

      // An upgrade still unpaid at renewal is dropped; the scheduled change, if any, applies.
      if (sub.pending_kind === 'upgrade' && sub.pending_invoice_id) {
        voidInvoice(db, sub.pending_invoice_id);
      }
      const planId = sub.pending_kind === 'scheduled' && sub.pending_plan_id ? sub.pending_plan_id : sub.plan_id;
      const cycle = sub.pending_kind === 'scheduled' && sub.pending_cycle ? sub.pending_cycle : sub.cycle;
      const plan = getPlanRow(db, planId);
      const periodStart = sub.period_end;
      const periodEnd = addCycle(periodStart, cycle);

      db.prepare(
        `UPDATE subscriptions
            SET plan_id = ?, cycle = ?, period_start = ?, period_end = ?,
                pending_plan_id = NULL, pending_cycle = NULL, pending_kind = NULL, pending_invoice_id = NULL
          WHERE id = ?`
      ).run(planId, cycle, periodStart, periodEnd, sub.id);

      const charge = chargePeriod(db, {
        subscriptionId: sub.id,
        userId: sub.user_id,
        plan,
        cycle,
        description: `${plan.name} plan (${cycle}), ${new Date(periodStart).toISOString().slice(0, 10)} to ${new Date(periodEnd).toISOString().slice(0, 10)}`,
        now,
      });
      // Fully covered by the discount and balance: nothing to collect.
      if (charge.netCents === 0) settle(db, charge.invoiceId, 'balance', now);
      else actions.push({ type: 'invoice-issued', invoiceId: charge.invoiceId, userId: sub.user_id });

      if (planId !== sub.plan_id) {
        actions.push({ type: 'apply-plan', subscriptionId: sub.id, serverId: sub.ptero_server_id, planId });
      }
      summary.renewed++;
    }

    // 3. Renewal invoices overdue: suspend the plan until it is paid.
    const overdue = db
      .prepare(
        `SELECT i.id AS invoice_id, i.subscription_id, s.pending_invoice_id, s.pending_kind, s.ptero_server_id, s.status
           FROM invoices i JOIN subscriptions s ON s.id = i.subscription_id
          WHERE i.status = 'open' AND i.due_at <= ? AND s.status = 'active'`
      )
      .all(now);
    for (const row of overdue) {
      if (row.pending_kind === 'upgrade' && row.pending_invoice_id === row.invoice_id) {
        voidInvoice(db, row.invoice_id);
        db.prepare('UPDATE subscriptions SET pending_plan_id = NULL, pending_cycle = NULL, pending_kind = NULL, pending_invoice_id = NULL WHERE id = ?').run(row.subscription_id);
        continue;
      }
      db.prepare("UPDATE subscriptions SET status = 'past_due' WHERE id = ?").run(row.subscription_id);
      actions.push({ type: 'suspend', subscriptionId: row.subscription_id, serverId: row.ptero_server_id });
      summary.overdue++;
    }

    return { summary, actions };
  });
}

/** Subscriptions whose server should exist and be running but may not be yet. */
export function subscriptionsNeedingSync(db) {
  return db
    .prepare(
      "SELECT id FROM subscriptions WHERE status = 'active' AND (ptero_server_id IS NULL OR suspended = 1)"
    )
    .all()
    .map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Server bookkeeping used by the service layer
// ---------------------------------------------------------------------------

/** How long a suspended server's data is kept before the server is deleted. */
export const SUSPENDED_DATA_DAYS = 3;
export const SUSPENDED_DATA_MS = SUSPENDED_DATA_DAYS * 24 * 60 * 60 * 1000;

export function setServerState(db, subscriptionId, { serverId, identifier, suspended, error }, now = Date.now()) {
  const sets = [];
  const params = [];
  if (serverId !== undefined) { sets.push('ptero_server_id = ?'); params.push(serverId); }
  if (identifier !== undefined) { sets.push('ptero_identifier = ?'); params.push(identifier); }
  if (suspended !== undefined) {
    sets.push('suspended = ?');
    params.push(suspended ? 1 : 0);
    // The first suspension starts the clock; suspending again does not restart it.
    sets.push(suspended ? 'suspended_at = COALESCE(suspended_at, ?)' : 'suspended_at = NULL');
    if (suspended) params.push(now);
  }
  if (error !== undefined) { sets.push('provision_error = ?'); params.push(error); }
  if (sets.length === 0) return;
  params.push(subscriptionId);
  db.prepare(`UPDATE subscriptions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

/** Suspended servers whose data has been kept long enough to delete. */
export function suspendedServersDueForDeletion(db, suspendedBefore) {
  return db
    .prepare(
      `SELECT id, user_id, ptero_server_id FROM subscriptions
        WHERE suspended = 1 AND ptero_server_id IS NOT NULL AND suspended_at IS NOT NULL AND suspended_at <= ?`
    )
    .all(suspendedBefore);
}

/** The server is gone from the panel. A later payment creates a new, empty server. */
export function setServerDeleted(db, subscriptionId) {
  db.prepare(
    `UPDATE subscriptions SET ptero_server_id = NULL, ptero_identifier = NULL, suspended = 0,
        suspended_at = NULL, provision_error = NULL WHERE id = ?`
  ).run(subscriptionId);
}

export function subscriptionById(db, id) {
  const sub = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id);
  if (!sub) return null;
  return { ...sub, plan: getPlanRow(db, sub.plan_id) };
}

export function userRowById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

export function setPterodactylUser(db, userId, pterodactylUserId) {
  db.prepare('UPDATE users SET pterodactyl_user_id = ? WHERE id = ?').run(pterodactylUserId, userId);
}

/** An invoice for printing: the customer who owns it, or staff. Anyone else gets 'not found'. */
export function invoiceForViewer(db, user, number) {
  const row = db
    .prepare(
      `SELECT i.*, u.email, u.name AS customer_name, u.id AS owner_id
         FROM invoices i JOIN users u ON u.id = i.user_id WHERE i.number = ?`
    )
    .get(String(number));
  if (!row || (row.owner_id !== user.id && !user.isAdmin && !user.isSupport)) {
    throw new BillingError(404, 'Invoice not found');
  }
  return row;
}

export function invoiceByNumber(db, number) {
  return db.prepare('SELECT * FROM invoices WHERE number = ?').get(number) ?? null;
}
