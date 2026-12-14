// Encrypts two-factor secrets before they are stored (AES-256-GCM).
// The key comes from DATA_ENCRYPTION_KEY when it is set. Otherwise a random key is created once in
// secret.key next to the database. The key must stay with the database for its secrets to be readable:
// if it is lost, administrators reset two-factor sign-in for each account.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const PREFIX = 'v1:';
const keys = new WeakMap();

export function loadSecretKey(file, env = process.env.DATA_ENCRYPTION_KEY) {
  if (env) return createHash('sha256').update(env).digest();
  if (file === ':memory:') return randomBytes(32);
  const keyFile = join(dirname(file), 'secret.key');
  if (existsSync(keyFile)) return Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
  mkdirSync(dirname(keyFile), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(keyFile, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  return key;
}

/** Loads the key for this database. Called once, when the database is opened. */
export function attachSecretKey(db, file) {
  keys.set(db, loadSecretKey(file));
}

function keyOf(db) {
  const key = keys.get(db);
  if (!key) throw new Error('The secret key is not loaded for this database.');
  return key;
}

export function sealSecret(db, plain) {
  if (plain == null) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(db), iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return PREFIX + [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64')).join(':');
}

export function openSecret(db, stored) {
  if (stored == null) return null;
  // Secrets stored before encryption existed are plain base32 text, which never starts with the prefix.
  if (!stored.startsWith(PREFIX)) return stored;
  const [iv, tag, body] = stored.slice(PREFIX.length).split(':').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', keyOf(db), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

/** Encrypts secrets written by earlier versions. Runs at start-up; a no-op once everything is encrypted. */
export function encryptLegacySecrets(db) {
  const rows = db
    .prepare("SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL AND substr(totp_secret, 1, 3) <> 'v1:'")
    .all();
  const update = db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?');
  for (const row of rows) update.run(sealSecret(db, row.totp_secret), row.id);
  return rows.length;
}
