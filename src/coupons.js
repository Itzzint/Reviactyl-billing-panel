// Coupon administration (admins only). Customers redeem and apply coupons through billing.js.
import { BillingError, requireAdmin, requireStaff, couponById, findCouponByCode } from './billing.js';
import { audit } from './audit.js';

const CODE_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const KINDS = ['percent', 'fixed'];
const TARGETS = ['product', 'balance'];
const DURATIONS = ['once', 'temporary', 'permanent'];
const MAX_FIXED_CENTS = 1_000_000;

/** Reads an optional whole number. Empty means no limit. Records an error when it is not valid. */
function optionalInt(value, { min, max, label }, errors) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${label} must be a whole number from ${min} to ${max}, or left empty`);
    return null;
  }
  return n;
}

/** Reads an optional date (ISO text or milliseconds). Empty means no date. */
function optionalDate(value, label, errors) {
  if (value === undefined || value === null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) {
    errors.push(`${label} must be a valid date and time`);
    return null;
  }
  return Math.round(ms);
}

/** Validates coupon input from the admin panel and returns column values. */
export function validateCouponInput(db, input, { existingId = null } = {}) {
  const errors = [];

  const code = String(input.code ?? '').trim();
  if (!CODE_PATTERN.test(code)) errors.push('Code must be 3-32 characters: letters, digits, dashes and underscores');
  const duplicate = findCouponByCode(db, code);
  if (duplicate && duplicate.id !== existingId) errors.push(`The code ${code.toUpperCase()} is already in use`);

  const name = String(input.name ?? '').trim();
  if (name.length < 1 || name.length > 60) errors.push('Name must be 1-60 characters');

  const kind = input.kind;
  if (!KINDS.includes(kind)) errors.push('Kind must be percent or fixed amount');
  const target = input.target;
  if (!TARGETS.includes(target)) errors.push('Applies to must be a plan or the account balance');
  if (target === 'balance' && kind !== 'fixed') {
    errors.push('A balance coupon adds a fixed amount to the account, so it must be a fixed amount, not a percentage');
  }

  const amount = Number(input.amount);
  const maxAmount = kind === 'percent' ? 100 : MAX_FIXED_CENTS;
  if (!Number.isInteger(amount) || amount < 1 || amount > maxAmount) {
    errors.push(
      kind === 'percent'
        ? 'Percentage must be a whole number from 1 to 100'
        : `Amount (in cents) must be a whole number from 1 to ${MAX_FIXED_CENTS}`
    );
  }

  // Plan coupons can be limited to some plans; an empty list means every plan.
  let planIds = null;
  if (target === 'product' && Array.isArray(input.planIds) && input.planIds.length > 0) {
    planIds = [...new Set(input.planIds.map(String))];
    for (const id of planIds) {
      if (!db.prepare('SELECT 1 FROM plans WHERE id = ?').get(id)) errors.push(`Plan "${id}" does not exist`);
    }
  }

  let duration = 'once';
  let durationPeriods = null;
  if (target === 'product') {
    duration = input.duration ?? 'once';
    if (!DURATIONS.includes(duration)) errors.push('Duration must be once, temporary or permanent');
    if (duration === 'temporary') {
      durationPeriods = optionalInt(input.durationPeriods, { min: 1, max: 120, label: 'Number of billing periods' }, errors);
      if (durationPeriods === null) errors.push('A temporary coupon needs a number of billing periods (1-120)');
    }
  }

  const maxUsesTotal = optionalInt(input.maxUsesTotal, { min: 1, max: 1_000_000, label: 'Total uses' }, errors);
  const maxUsesPerUser =
    input.maxUsesPerUser === undefined
      ? 1
      : optionalInt(input.maxUsesPerUser, { min: 1, max: 1000, label: 'Uses per customer' }, errors);

  const startsAt = optionalDate(input.startsAt, 'Start', errors);
  const expiresAt = optionalDate(input.expiresAt, 'Expiry', errors);
  if (startsAt !== null && expiresAt !== null && expiresAt <= startsAt) {
    errors.push('The expiry must be after the start');
  }

  if (errors.length) throw new BillingError(400, errors.join('. '));

  return {
    code: code.toUpperCase(),
    name,
    kind,
    amount,
    target,
    plan_ids: planIds ? JSON.stringify(planIds) : null,
    duration,
    duration_periods: durationPeriods,
    max_uses_total: maxUsesTotal,
    max_uses_per_user: maxUsesPerUser,
    starts_at: startsAt,
    expires_at: expiresAt,
    active: input.active === undefined ? 1 : input.active ? 1 : 0,
  };
}

function formatCoupon(row) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    amount: row.amount,
    target: row.target,
    planIds: row.plan_ids ? JSON.parse(row.plan_ids) : null,
    duration: row.duration,
    durationPeriods: row.duration_periods,
    maxUsesTotal: row.max_uses_total,
    maxUsesPerUser: row.max_uses_per_user,
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    active: Boolean(row.active),
    uses: row.uses ?? 0,
    createdAt: row.created_at,
  };
}

export function listCoupons(db, actor) {
  requireStaff(actor);
  return db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM coupon_redemptions r WHERE r.coupon_id = c.id) AS uses
         FROM coupons c ORDER BY c.created_at DESC, c.id DESC`
    )
    .all()
    .map(formatCoupon);
}

export function createCoupon(db, actor, input, now = Date.now()) {
  requireAdmin(actor);
  const row = validateCouponInput(db, input);
  const result = db
    .prepare(
      `INSERT INTO coupons (code, name, kind, amount, target, plan_ids, duration, duration_periods, max_uses_total,
                            max_uses_per_user, starts_at, expires_at, active, created_at)
       VALUES (@code, @name, @kind, @amount, @target, @plan_ids, @duration, @duration_periods, @max_uses_total,
               @max_uses_per_user, @starts_at, @expires_at, @active, @created_at)`
    )
    .run({ ...row, created_at: now });
  audit(db, actor, 'coupon.create', row.code, { kind: row.kind, target: row.target });
  return formatCoupon({ ...couponById(db, Number(result.lastInsertRowid)), uses: 0 });
}

export function updateCoupon(db, actor, id, input) {
  requireAdmin(actor);
  const existing = couponById(db, Number(id));
  if (!existing) throw new BillingError(404, 'Coupon not found');
  const row = validateCouponInput(db, input, { existingId: existing.id });
  db.prepare(
    `UPDATE coupons
        SET code = @code, name = @name, kind = @kind, amount = @amount, target = @target, plan_ids = @plan_ids,
            duration = @duration, duration_periods = @duration_periods, max_uses_total = @max_uses_total,
            max_uses_per_user = @max_uses_per_user, starts_at = @starts_at, expires_at = @expires_at, active = @active
      WHERE id = @id`
  ).run({ ...row, id: existing.id });
  audit(db, actor, 'coupon.update', row.code, { kind: row.kind, active: row.active });
  return listCoupons(db, actor).find((c) => c.id === existing.id);
}

/** Deletes a coupon nobody has used. Used coupons are switched off instead, so their history stays. */
export function deleteCoupon(db, actor, id) {
  requireAdmin(actor);
  const existing = couponById(db, Number(id));
  if (!existing) throw new BillingError(404, 'Coupon not found');
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM coupon_redemptions WHERE coupon_id = ?').get(existing.id);
  if (n > 0) {
    throw new BillingError(409, `This coupon has been used ${n} time${n === 1 ? '' : 's'}. Turn it off instead of deleting it.`);
  }
  db.prepare('DELETE FROM coupons WHERE id = ?').run(existing.id);
  audit(db, actor, 'coupon.delete', existing.code);
}
