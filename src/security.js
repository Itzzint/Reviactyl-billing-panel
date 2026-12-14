// Request-level protections: session cookies, same-origin checks, rate limits and client addresses.
// No dependencies; everything here is small enough to read in one sitting.

export const SESSION_COOKIE = 'rb_session';
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

const TOKEN_IN_COOKIE = /(?:^|;\s*)rb_session=([a-f0-9]{64})(?=;|$)/;

/** The session token from the Cookie header, or null. */
export function sessionFromCookie(header) {
  const match = String(header ?? '').match(TOKEN_IN_COOKIE);
  return match ? match[1] : null;
}

/**
 * The session cookie. HttpOnly keeps it away from page scripts, SameSite=Strict stops browsers
 * sending it on requests started by other sites, and Secure keeps it to HTTPS.
 */
export function sessionCookie(token, { secure }) {
  const attributes = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${SESSION_MAX_AGE_SECONDS}`];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

export function clearedSessionCookie({ secure }) {
  const attributes = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

/**
 * Browsers say which site a request came from. A state-changing request must come from this site,
 * and if it names an Origin it must be this host. Requests from other tools (no headers) pass.
 */
export function isSameOrigin(req, { trustProxy }) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * The address to rate-limit on. Behind a reverse proxy, the proxy adds the real client address as
 * the last X-Forwarded-For entry; only trust that when TRUST_PROXY is on, because otherwise a
 * client could send any address it likes.
 */
export function clientAddress(req, { trustProxy }) {
  if (trustProxy) {
    const parts = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Sliding-window rate limits held in memory. A restart clears them, which is acceptable for
 * slowing down guessing. Use `blocked` before an attempt and `record` for failures, or `take`
 * to count every attempt.
 */
export class RateLimiter {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.hits = new Map();
  }

  #recent(key, windowMs) {
    const cutoff = this.now() - windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length) this.hits.set(key, recent);
    else this.hits.delete(key);
    return recent;
  }

  /** Seconds until another attempt is allowed, or 0 when the key is under its limit. */
  blocked(key, { max, windowMs }) {
    const recent = this.#recent(key, windowMs);
    if (recent.length < max) return 0;
    return Math.ceil((recent[0] + windowMs - this.now()) / 1000);
  }

  record(key, { windowMs }) {
    const recent = this.#recent(key, windowMs);
    recent.push(this.now());
    this.hits.set(key, recent);
  }

  /** Counts an attempt. Returns seconds to wait when it is over the limit (and does not count it). */
  take(key, options) {
    const wait = this.blocked(key, options);
    if (wait === 0) this.record(key, options);
    return wait;
  }

  clear(key) {
    this.hits.delete(key);
  }
}

/**
 * The same rules as RateLimiter, with the hits kept in the database so a restart does not clear them.
 * Used by the app; RateLimiter stays for tests and tools that need no database.
 */
export class DbRateLimiter {
  constructor(db, now = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  #recent(key, windowMs) {
    this.db.prepare('DELETE FROM rate_hits WHERE key = ? AND at <= ?').run(key, this.now() - windowMs);
    return this.db
      .prepare('SELECT at FROM rate_hits WHERE key = ? ORDER BY at')
      .all(key)
      .map((row) => row.at);
  }

  blocked(key, { max, windowMs }) {
    const recent = this.#recent(key, windowMs);
    if (recent.length < max) return 0;
    return Math.ceil((recent[0] + windowMs - this.now()) / 1000);
  }

  record(key) {
    const now = this.now();
    this.db.prepare('INSERT INTO rate_hits (key, at) VALUES (?, ?)').run(key, now);
    // No window in the app is longer than an hour, so older rows are never needed.
    this.db.prepare('DELETE FROM rate_hits WHERE at < ?').run(now - 24 * 60 * 60 * 1000);
  }

  take(key, options) {
    const wait = this.blocked(key, options);
    if (wait === 0) this.record(key, options);
    return wait;
  }

  clear(key) {
    this.db.prepare('DELETE FROM rate_hits WHERE key = ?').run(key);
  }
}

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
