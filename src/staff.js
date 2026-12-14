// Staff accounts: full admins, and support staff who can read the admin area but change nothing.
import * as auth from './auth.js';
import { BillingError, requireAdmin, requireStaff, userRowById } from './billing.js';
import { audit } from './audit.js';

const ROLES = ['admin', 'support', 'customer'];

export function listStaff(db, actor) {
  requireStaff(actor);
  return db
    .prepare(
      'SELECT id, email, name, is_admin, staff_role, totp_enabled FROM users WHERE is_admin = 1 OR staff_role IS NOT NULL ORDER BY id'
    )
    .all()
    .map((row) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.is_admin ? 'admin' : 'support',
      totpEnabled: Boolean(row.totp_enabled),
    }));
}

export function createStaff(db, actor, { email, name, password, role }, now = Date.now()) {
  requireAdmin(actor);
  if (role !== 'admin' && role !== 'support') throw new BillingError(400, 'Role must be admin or support');
  const user = auth.createStaffAccount(db, { email, name, password }, { role, now });
  audit(db, actor, 'staff.create', user.email, { role }, now);
  return { id: user.id, email: user.email, name: user.name, role };
}

/** Changes a staff member's role. Use 'customer' to remove staff access. */
export function setStaffRole(db, actor, userId, role) {
  requireAdmin(actor);
  if (!ROLES.includes(role)) throw new BillingError(400, 'Role must be admin, support or customer');
  if (actor.id === userId) throw new BillingError(400, 'You cannot change your own role');
  const user = userRowById(db, userId);
  if (!user) throw new BillingError(404, 'No such user');
  if (user.is_admin && role !== 'admin') {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get();
    if (n <= 1) throw new BillingError(409, 'At least one administrator must remain');
  }
  db.prepare('UPDATE users SET is_admin = ?, staff_role = ? WHERE id = ?').run(
    role === 'admin' ? 1 : 0,
    role === 'support' ? 'support' : null,
    userId
  );
  audit(db, actor, 'staff.role', user.email, { role });
  return { id: userId, email: user.email, role };
}
