// Copies of the database. Each copy is a consistent snapshot taken with VACUUM INTO, so it is safe
// while the app is running. Only the newest BACKUP_KEEP copies are kept.
// The encryption key (secret.key, or DATA_ENCRYPTION_KEY) is not copied: keep it with your
// configuration, or the two-factor secrets in a copy cannot be read after a restore.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getSetting, setSetting } from './settings.js';

export const LAST_BACKUP = 'last_backup_at';
const NAME = /^billing-\d{8}-\d{6}\.db$/;

export function defaultBackupDir(dbFile) {
  return process.env.BACKUP_DIR || join(dirname(dbFile), 'backups');
}

// 2026-12-12T21:25:00.000Z -> 20261212-212500
const stamp = (now) => new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function makeBackup(db, dir, now = Date.now()) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `billing-${stamp(now)}.db`);
  if (existsSync(file)) rmSync(file);
  db.prepare('VACUUM INTO ?').run(file);
  setSetting(db, LAST_BACKUP, String(now));
  return file;
}

/** Newest first. */
export function listBackups(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => NAME.test(name))
    .sort()
    .reverse()
    .map((name) => ({ name, bytes: statSync(join(dir, name)).size }));
}

/** Removes all but the newest `keep` copies. Returns how many were removed. */
export function pruneBackups(dir, keep) {
  const old = listBackups(dir).slice(keep);
  for (const backup of old) rmSync(join(dir, backup.name));
  return old.length;
}

export function backupDue(db, now, everyMs) {
  return now - Number(getSetting(db, LAST_BACKUP, '0')) >= everyMs;
}

/** Makes a copy and prunes old ones. Returns the new file's path. */
export function runBackup(db, dir, keep, now = Date.now()) {
  const file = makeBackup(db, dir, now);
  pruneBackups(dir, keep);
  return file;
}
