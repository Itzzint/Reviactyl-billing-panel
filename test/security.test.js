import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../src/db.js';
import { createApp, unconfiguredPanel } from '../src/server.js';
import * as auth from '../src/auth.js';
import { PterodactylError } from '../src/pterodactyl.js';
import { RateLimiter, clientAddress, isSameOrigin, sessionFromCookie, sessionCookie } from '../src/security.js';

const ADMIN = { email: 'owner@example.com', name: 'Owner', password: 'owner-password-1' };
const CUSTOMER = { email: 'sam@example.com', name: 'Sam', password: 'sam-password-1' };

/** A running app over HTTP with an administrator and a customer, plus a raw request helper. */
async function start({ ptero = unconfiguredPanel(), ...options } = {}) {
  const db = openDb(':memory:');
  auth.setupAdmin(db, ADMIN);
  const server = createServer(createApp({ db, ptero, ...options }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const raw = (method, path, { headers = {}, body, json = true } = {}) =>
    fetch(base + path, {
      method,
      headers: json && body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });

  return {
    db,
    base,
    raw,
    close: () => new Promise((resolve) => server.close(resolve)),
    async login(email, password) {
      const res = await raw('POST', '/api/auth/login', { body: { email, password }, headers: { Origin: base } });
      const session = (res.headers.get('set-cookie') ?? '').match(/rb_session=([a-f0-9]{64})/);
      return { status: res.status, token: session ? session[1] : undefined, body: await res.json() };
    },
  };
}

describe('session cookies', () => {
  let app;
  before(async () => {
    app = await start();
  });
  after(() => app.close());

  test('signing in sets an HttpOnly, SameSite=Strict, Secure cookie and does not return the token to scripts', async () => {
    const res = await app.raw('POST', '/api/auth/login', { body: { email: ADMIN.email, password: ADMIN.password } });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /^rb_session=[a-f0-9]{64}; /);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /Path=\//);
    const body = await res.json();
    assert.equal(body.token, undefined, 'the token is not in the response body');
    assert.equal(body.user.email, ADMIN.email);
  });

  test('a bearer header is no longer accepted: only the cookie signs a request in', async () => {
    const { token } = await app.login(ADMIN.email, ADMIN.password);
    const bearer = await app.raw('GET', '/api/me', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(bearer.status, 401);
    const cookie = await app.raw('GET', '/api/me', { headers: { Cookie: `rb_session=${token}` } });
    assert.equal(cookie.status, 200);
  });

  test('signing out clears the cookie and ends the session', async () => {
    const { token } = await app.login(ADMIN.email, ADMIN.password);
    const out = await app.raw('POST', '/api/auth/logout', { body: {}, headers: { Cookie: `rb_session=${token}` } });
    assert.equal(out.status, 204);
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await app.raw('GET', '/api/me', { headers: { Cookie: `rb_session=${token}` } })).status, 401);
  });
});

describe('cross-site and content checks', () => {
  let app;
  let token;
  before(async () => {
    app = await start();
    token = (await app.login(ADMIN.email, ADMIN.password)).token;
  });
  after(() => app.close());

  test('a change from another site is refused even with a valid session', async () => {
    const res = await app.raw('POST', '/api/admin/coupons', {
      body: {},
      headers: { Cookie: `rb_session=${token}`, Origin: 'https://evil.example' },
    });
    assert.equal(res.status, 403);
  });

  test('a change marked as cross-site by the browser is refused', async () => {
    const res = await app.raw('POST', '/api/auth/logout', {
      body: {},
      headers: { Cookie: `rb_session=${token}`, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(res.status, 403);
  });

  test('a change from this site is allowed', async () => {
    const res = await app.raw('POST', '/api/auth/login', {
      body: { email: ADMIN.email, password: ADMIN.password },
      headers: { Origin: app.base },
    });
    assert.notEqual(res.status, 403);
  });

  test('changes must be sent as JSON', async () => {
    const res = await app.raw('POST', '/api/auth/login', {
      body: 'email=owner%40example.com&password=owner-password-1',
      json: false,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(res.status, 415);
  });

  test('a malformed JSON body is a 400, not a crash', async () => {
    const res = await app.raw('POST', '/api/auth/login', { body: '{"email":', json: false, headers: { 'Content-Type': 'application/json' } });
    assert.equal(res.status, 400);
  });
});

describe('rate limits', () => {
  test('repeated wrong passwords for one email are refused with Retry-After, while other accounts still work', async () => {
    const app = await start();
    try {
      for (let i = 0; i < 10; i++) {
        assert.equal((await app.login(ADMIN.email, 'wrong-password-x')).status, 401);
      }
      const blocked = await app.raw('POST', '/api/auth/login', { body: { email: ADMIN.email, password: ADMIN.password } });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      assert.equal((await app.login('nobody@example.com', 'wrong-password-x')).status, 401);
    } finally {
      await app.close();
    }
  });

  test('coupon codes cannot be guessed at speed', async () => {
    const app = await start();
    try {
      const customer = await app.raw('POST', '/api/auth/register', {
        body: { email: CUSTOMER.email, name: CUSTOMER.name, password: CUSTOMER.password },
      });
      const session = (customer.headers.get('set-cookie') ?? '').match(/rb_session=([a-f0-9]{64})/)[1];
      let last;
      for (let i = 0; i < 31; i++) {
        last = await app.raw('POST', '/api/coupons/redeem', { body: { code: `GUESS${i}` }, headers: { Cookie: `rb_session=${session}` } });
      }
      assert.equal(last.status, 429);
    } finally {
      await app.close();
    }
  });

  test('registration is limited per address', async () => {
    const app = await start({ limiter: new RateLimiter() });
    try {
      let last;
      for (let i = 0; i < 21; i++) {
        last = await app.raw('POST', '/api/auth/register', {
          body: { email: `bulk${i}@example.com`, name: 'Bulk', password: 'bulk-password-1' },
        });
      }
      assert.equal(last.status, 429);
    } finally {
      await app.close();
    }
  });
});

describe('passwords', () => {
  test('a password shorter than ten characters is refused at sign-up', async () => {
    const app = await start();
    try {
      const res = await app.raw('POST', '/api/auth/register', { body: { email: 'short@example.com', name: 'S', password: 'ninechars' } });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /at least 10/);
    } finally {
      await app.close();
    }
  });

  test('an absurdly long password is refused rather than hashed', async () => {
    const app = await start();
    try {
      const res = await app.raw('POST', '/api/auth/register', { body: { email: 'long@example.com', name: 'L', password: 'x'.repeat(5000) } });
      assert.equal(res.status, 400);
    } finally {
      await app.close();
    }
  });
});

describe('responses', () => {
  test('every response carries the hardening headers; HSTS is sent when cookies are Secure', async () => {
    const secure = await start({ secureCookies: true });
    const insecure = await start({ secureCookies: false });
    try {
      const res = await secure.raw('GET', '/api/health');
      assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
      assert.match(res.headers.get('content-security-policy'), /object-src 'none'/);
      assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('strict-transport-security'), /max-age=/);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal((await insecure.raw('GET', '/api/health')).headers.get('strict-transport-security'), null);
    } finally {
      await secure.close();
      await insecure.close();
    }
  });

  test('a panel error reaches the customer as a plain message; the detail stays on the server', async () => {
    const panel = {
      async listNodes() {
        throw new PterodactylError(500, 'SQLSTATE[HY000] host db-internal.local password=hunter2', { trace: 'secret' });
      },
      async listLocations() {
        return new Map();
      },
      async listFreeAllocations() {
        return [];
      },
    };
    const app = await start({ ptero: panel });
    try {
      const token = (await app.login(ADMIN.email, ADMIN.password)).token;
      const res = await app.raw('GET', '/api/nodes', { headers: { Cookie: `rb_session=${token}` } });
      assert.equal(res.status, 502);
      const text = await res.text();
      assert.doesNotMatch(text, /hunter2|db-internal|SQLSTATE/);
    } finally {
      await app.close();
    }
  });

  test('a file outside the public folder is never served, and malformed paths are a clean 404', async () => {
    const app = await start();
    try {
      assert.equal((await app.raw('GET', '/..%2fpackage.json')).status, 404);
      assert.equal((await app.raw('GET', '/%2e%2e/package.json')).status, 404);
      assert.equal((await app.raw('GET', '/%E0%A4%A')).status, 404);
      assert.equal((await app.raw('GET', '/%00.html')).status, 404);
    } finally {
      await app.close();
    }
  });
});

describe('helpers', () => {
  test('the rate limiter counts only what it should and reports the wait', () => {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    const options = { max: 2, windowMs: 1000 };
    assert.equal(limiter.take('k', options), 0);
    assert.equal(limiter.take('k', options), 0);
    assert.equal(limiter.take('k', options), 1, 'the third attempt waits for the first to age out');
    now = 1001;
    assert.equal(limiter.take('k', options), 0, 'the window has passed');
    limiter.clear('k');
    assert.equal(limiter.blocked('k', options), 0);
  });

  test('a forwarded address is trusted only behind a proxy', () => {
    const req = { headers: { 'x-forwarded-for': '1.2.3.4, 9.9.9.9' }, socket: { remoteAddress: '127.0.0.1' } };
    assert.equal(clientAddress(req, { trustProxy: false }), '127.0.0.1');
    assert.equal(clientAddress(req, { trustProxy: true }), '9.9.9.9', 'the address the proxy added last');
  });

  test('same-origin checks accept this host and refuse others', () => {
    const req = (headers) => ({ headers });
    assert.equal(isSameOrigin(req({ host: 'bill.example.com' }), { trustProxy: false }), true);
    assert.equal(isSameOrigin(req({ host: 'bill.example.com', origin: 'https://bill.example.com' }), { trustProxy: false }), true);
    assert.equal(isSameOrigin(req({ host: 'bill.example.com', origin: 'https://evil.example' }), { trustProxy: false }), false);
    assert.equal(isSameOrigin(req({ host: 'bill.example.com', origin: 'null' }), { trustProxy: false }), false);
    assert.equal(isSameOrigin(req({ host: 'bill.example.com', 'sec-fetch-site': 'cross-site' }), { trustProxy: false }), false);
  });

  test('the session cookie is parsed strictly and written with the right attributes', () => {
    const token = 'a'.repeat(64);
    assert.equal(sessionFromCookie(`theme=dark; rb_session=${token}; other=1`), token);
    assert.equal(sessionFromCookie(`rb_session=${token}x`), null);
    assert.equal(sessionFromCookie('rb_session=short'), null);
    assert.match(sessionCookie(token, { secure: false }), /HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    assert.match(sessionCookie(token, { secure: true }), /; Secure$/);
  });
});
