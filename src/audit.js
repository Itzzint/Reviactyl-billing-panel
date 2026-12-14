// Audit trail for administrator changes. Records who did what and when; never passwords.
export function audit(db, actor, action, target = null, detail = {}, now = Date.now()) {
  db.prepare(
    'INSERT INTO audit_log (actor_id, actor_email, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(actor?.id ?? null, actor?.email ?? 'system', action, target == null ? null : String(target), JSON.stringify(detail), now);
}

/** Newest entries first. */
export function listAudit(db, limit = 100) {
  return db
    .prepare('SELECT id, actor_email, action, target, detail, created_at FROM audit_log ORDER BY id DESC LIMIT ?')
    .all(Math.min(Math.max(Number(limit) || 100, 1), 500))
    .map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
}
