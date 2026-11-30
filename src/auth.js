import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { transaction } from './db.js';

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
  };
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
  return { token: startSession(db, row.id, now), user: toPublicUser(row) };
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
