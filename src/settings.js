// Settings the administrator can change in the admin area. Stored as text in the settings table.
export const REQUIRE_2FA_STAFF = 'require_2fa_staff';

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

export function requiresTwoFactorForStaff(db) {
  return getSetting(db, REQUIRE_2FA_STAFF, '0') === '1';
}

/** True when this account must turn on two-factor sign-in before it can use the admin area. */
export function twoFactorRequired(db, user) {
  return Boolean(user) && (user.isAdmin || user.isSupport) && !user.totpEnabled && requiresTwoFactorForStaff(db);
}
