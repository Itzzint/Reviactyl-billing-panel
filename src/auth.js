import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { transaction } from './db.js';
import * as totp from './totp.js';
import { openSecret, sealSecret } from './secrets.js';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 10;
// Long enough for any real password; the cap also keeps the scrypt work per request bounded.
const MAX_PASSWORD_LENGTH = 200;
const MAX_EMAIL_LENGTH = 254;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function toPublicUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    isAdmin: Boolean(row.is_admin),
    isSupport: row.staff_role === 'support',
    totpEnabled: Boolean(row.totp_enabled),
  };
}

const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
/** How long a password check stays valid while the second factor is entered, and how many tries it gets. */
const CHALLENGE_MS = 5 * 60 * 1000;
const CHALLENGE_ATTEMPTS = 5;

function rowById(db, userId) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
}

function replaceRecoveryCodes(db, userId, codes) {
  db.prepare('DELETE FROM totp_recovery WHERE user_id = ?').run(userId);
  const insert = db.prepare('INSERT INTO totp_recovery (user_id, code_hash) VALUES (?, ?)');
  for (const code of codes) insert.run(userId, totp.hashRecoveryCode(code));
}

/**
 * Checks a 6-digit code from the authenticator app, or an unused recovery code. A correct recovery
 * code is used up. Returns 'totp', 'recovery' or null.
 */
function checkSecondFactor(db, row, code, now) {
  if (row.totp_enabled && row.totp_secret) {
    const step = totp.matchStep(openSecret(db, row.totp_secret), code, { now, lastStep: row.totp_last_step });
    if (step !== null) {
      db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, row.id);
      return 'totp';
    }
  }
  const recovery = db
    .prepare('SELECT id FROM totp_recovery WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
    .get(row.id, totp.hashRecoveryCode(code));
  if (recovery) {
    db.prepare('UPDATE totp_recovery SET used_at = ? WHERE id = ?').run(now, recovery.id);
    return 'recovery';
  }
  return null;
}

function validateCredentials({ email, name, password }) {
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  const cleanName = String(name ?? '').trim();
  if (cleanEmail.length > MAX_EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new AuthError(400, 'Enter a valid email address');
  }
  if (cleanName.length < 1 || cleanName.length > 80) throw new AuthError(400, 'Name must be 1-80 characters');
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new AuthError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) throw new AuthError(400, 'Password is too long');
  return { email: cleanEmail, name: cleanName };
}

function startSession(db, userId, now) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, now + SESSION_TTL_MS);
  return token;
}

/** True until the first administrator has been created. */
export function needsSetup(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
}

/**
 * First-run setup: creates the one administrator account. Only works while no users exist,
 * so it cannot be used to take over an installation later.
 */
export function setupAdmin(db, { email, name, password }, now = Date.now()) {
  const clean = validateCredentials({ email, name, password });
  return transaction(db, () => {
    if (!needsSetup(db)) throw new AuthError(409, 'Setup is already complete');
    const id = Number(
      db
        .prepare('INSERT INTO users (email, name, password_hash, is_admin, created_at) VALUES (?, ?, ?, 1, ?)')
        .run(clean.email, clean.name, hashPassword(password), now).lastInsertRowid
    );
    const user = toPublicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    return { token: startSession(db, id, now), user };
  });
}

/** Customer self-registration. */
/** Creates an account for staff, without signing it in. role is 'admin' or 'support'. */
export function createStaffAccount(db, { email, name, password }, { role, now = Date.now() } = {}) {
  const clean = validateCredentials({ email, name, password });
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(clean.email)) {
      throw new AuthError(409, 'An account with this email already exists');
    }
    const id = Number(
      db
        .prepare('INSERT INTO users (email, name, password_hash, is_admin, staff_role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(clean.email, clean.name, hashPassword(password), role === 'admin' ? 1 : 0, role === 'support' ? 'support' : null, now)
        .lastInsertRowid
    );
    return toPublicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  });
}

export function register(db, { email, name, password }, now = Date.now()) {
  const clean = validateCredentials({ email, name, password });
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(clean.email)) {
      throw new AuthError(409, 'An account with this email already exists');
    }
    const id = Number(
      db
        .prepare('INSERT INTO users (email, name, password_hash, is_admin, created_at) VALUES (?, ?, ?, 0, ?)')
        .run(clean.email, clean.name, hashPassword(password), now).lastInsertRowid
    );
    const user = toPublicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    return { token: startSession(db, id, now), user };
  });
}

export function login(db, email, password, now = Date.now()) {
  const row = db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(String(email ?? '').trim().toLowerCase());
  // Always run a hash comparison so response timing does not reveal whether the email exists.
  // Passwords cannot be longer than MAX_PASSWORD_LENGTH, so anything longer is wrong without hashing it.
  const candidate = String(password ?? '').slice(0, MAX_PASSWORD_LENGTH + 1);
  const ok = verifyPassword(candidate, row?.password_hash ?? 'scrypt$00$00');
  if (!row || !ok) return null;
  // With two-factor sign-in on, the password is only the first step: no session until the code is right.
  if (row.totp_enabled) return { challenge: createChallenge(db, row.id, now), user: toPublicUser(row) };
  return { token: startSession(db, row.id, now), user: toPublicUser(row) };
}

function createChallenge(db, userId, now) {
  db.prepare('DELETE FROM login_challenges WHERE expires_at <= ?').run(now);
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO login_challenges (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    sha256(token),
    userId,
    now + CHALLENGE_MS
  );
  return token;
}

/** Second step of sign-in: the challenge from the password check, plus a code. Returns a session or null. */
export function completeLogin(db, challenge, code, now = Date.now()) {
  const tokenHash = sha256(challenge ?? '');
  const pending = db.prepare('SELECT * FROM login_challenges WHERE token_hash = ? AND expires_at > ?').get(tokenHash, now);
  if (!pending) return null;
  if (pending.attempts >= CHALLENGE_ATTEMPTS) {
    db.prepare('DELETE FROM login_challenges WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  const row = rowById(db, pending.user_id);
  if (!row || checkSecondFactor(db, row, code, now) === null) {
    db.prepare('UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  db.prepare('DELETE FROM login_challenges WHERE token_hash = ?').run(tokenHash);
  return { token: startSession(db, row.id, now), user: toPublicUser(row) };
}

/** Step 1 of turning on two-factor sign-in: a new secret, not active until a code confirms it. */
export function startTwoFactorSetup(db, userId) {
  const row = rowById(db, userId);
  if (!row) throw new AuthError(404, 'No such account');
  if (row.totp_enabled) throw new AuthError(409, 'Two-factor sign-in is already on');
  const secret = totp.newSecret();
  db.prepare('UPDATE users SET totp_secret = ?, totp_last_step = -1 WHERE id = ?').run(sealSecret(db, secret), userId);
  return secret;
}

/** Step 2: the app's code proves it has the secret. Returns the recovery codes, shown once. */
export function enableTwoFactor(db, userId, code, now = Date.now()) {
  const row = rowById(db, userId);
  if (!row) throw new AuthError(404, 'No such account');
  if (row.totp_enabled) throw new AuthError(409, 'Two-factor sign-in is already on');
  if (!row.totp_secret) throw new AuthError(409, 'Start the set-up first');
  const step = totp.matchStep(openSecret(db, row.totp_secret), code, { now });
  if (step === null) throw new AuthError(400, 'That code is not right. Check the time on your phone and try again.');
  const codes = totp.newRecoveryCodes();
  transaction(db, () => {
    db.prepare('UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?').run(step, userId);
    replaceRecoveryCodes(db, userId, codes);
  });
  return codes;
}

/** Turning off, or making new recovery codes, needs the password and a current code. */
function assertPasswordAndCode(db, userId, password, code, now) {
  const row = rowById(db, userId);
  if (!row || !row.totp_enabled) throw new AuthError(409, 'Two-factor sign-in is not on');
  const candidate = String(password ?? '').slice(0, MAX_PASSWORD_LENGTH + 1);
  if (!verifyPassword(candidate, row.password_hash)) throw new AuthError(401, 'The password is not right');
  if (checkSecondFactor(db, row, code, now) === null) throw new AuthError(400, 'That code is not right');
}

export function disableTwoFactor(db, userId, password, code, now = Date.now()) {
  assertPasswordAndCode(db, userId, password, code, now);
  clearTwoFactor(db, userId);
}

export function regenerateRecoveryCodes(db, userId, password, code, now = Date.now()) {
  assertPasswordAndCode(db, userId, password, code, now);
  const codes = totp.newRecoveryCodes();
  transaction(db, () => replaceRecoveryCodes(db, userId, codes));
  return codes;
}

/** Removes two-factor sign-in from an account: used by the owner, and by an administrator who resets it. */
export function clearTwoFactor(db, userId) {
  transaction(db, () => {
    db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_last_step = -1 WHERE id = ?').run(userId);
    db.prepare('DELETE FROM totp_recovery WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM login_challenges WHERE user_id = ?').run(userId);
  });
}

export function userFromToken(db, token, now = Date.now()) {
  if (!token) return null;
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(token, now);
  return row ? toPublicUser(row) : null;
}

export function logout(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

/** A random password to hand to a customer once. Readable, and long enough to change afterwards. */
export function generateTemporaryPassword() {
  return randomBytes(9).toString('base64url');
}

/** Sets a new password and signs the account out everywhere, so the old sessions stop working. */
export function setPassword(db, userId, password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new AuthError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  transaction(db, () => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), userId);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  });
}
