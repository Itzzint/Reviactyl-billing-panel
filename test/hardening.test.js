import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createApp, unconfiguredPanel } from '../src/server.js';
import { DbRateLimiter } from '../src/security.js';
import { openSecret } from '../src/secrets.js';
import { listBackups, makeBackup, pruneBackups, backupDue, runBackup } from '../src/backup.js';
import { setSetting, getSetting } from '../src/settings.js';
import * as totp from '../src/totp.js';
import * as service from '../src/service.js';

const DAY = 24 * 60 * 60 * 1000;

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'reviactyl-test-'));
}

async function startServer(db, options = {}) {
  const server = createServer(createApp({ db, ptero: unconfiguredPanel(), mailer: null, ...options }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (method, path, { token, body } = {}) => {
    const headers = {};
    if (token) headers.Cookie = `rb_session=${token}`;
    let payload;
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }
    const res = await fetch(base + path, { method, headers, body: payload });
    const text = await res.text();
    const cookie = res.headers.get('set-cookie') ?? '';
    const session = cookie.match(/rb_session=([a-f0-9]{64})/);
    return { status: res.status, body: text ? JSON.parse(text) : null, token: session ? session[1] : undefined };
  };
  return { server, send, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('rate limits survive a restart', () => {
  test('hits recorded in the database still count after the database is reopened', () => {
    const dir = tempDir();
    try {
      const file = join(dir, 'billing.db');
      const options = { max: 2, windowMs: 15 * 60 * 1000 };
      let db = openDb(file);
      const limiter = new DbRateLimiter(db);
      assert.equal(limiter.take('login:1', options), 0);
      assert.equal(limiter.take('login:1', options), 0);
      assert.ok(limiter.take('login:1', options) > 0, 'the third attempt is refused');
      db.close();

      db = openDb(file);
      assert.ok(new DbRateLimiter(db).take('login:1', options) > 0, 'still refused after a restart');
      new DbRateLimiter(db).clear('login:1');
      assert.equal(new DbRateLimiter(db).take('login:1', options), 0, 'clear() lets it through again');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('two-factor secrets are encrypted at rest', () => {
  test('a new secret is stored encrypted, and an old plain one is encrypted when the database opens', () => {
    const dir = tempDir();
    try {
      const file = join(dir, 'billing.db');
      let db = openDb(file);
      db.prepare(
        "INSERT INTO users (email, name, password_hash, totp_secret, totp_enabled, created_at) VALUES ('old@example.com', 'Old', 'x', ?, 1, 0)"
      ).run('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
      db.close();

      assert.ok(existsSync(join(dir, 'secret.key')), 'a key file is created next to the database');
      db = openDb(file);
      const stored = db.prepare("SELECT totp_secret FROM users WHERE email = 'old@example.com'").get().totp_secret;
      assert.ok(stored.startsWith('v1:'), 'the old secret is now encrypted');
      assert.equal(openSecret(db, stored), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('turning two-factor on stores an encrypted secret that still signs in', async () => {
    const db = openDb(':memory:');
    const app = await startServer(db);
    try {
      await app.send('POST', '/api/setup', { body: { name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' } });
      const reg = await app.send('POST', '/api/auth/register', { body: { name: 'Dana', email: 'dana@example.com', password: 'dana-password-1' } });
      const started = await app.send('POST', '/api/account/2fa/start', { token: reg.token });
      await app.send('POST', '/api/account/2fa/enable', { token: reg.token, body: { code: totp.codeAt(started.body.secret, Date.now()) } });

      const stored = db.prepare("SELECT totp_secret FROM users WHERE email = 'dana@example.com'").get().totp_secret;
      assert.ok(stored.startsWith('v1:'));
      assert.ok(!stored.includes(started.body.secret));

      const login = await app.send('POST', '/api/auth/login', { body: { email: 'dana@example.com', password: 'dana-password-1' } });
      const signedIn = await app.send('POST', '/api/auth/login/verify', {
        body: { challenge: login.body.challenge, code: totp.codeAt(started.body.secret, Date.now() + 30_000) },
      });
      assert.equal(signedIn.status, 200);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe('admin area can require two-factor sign-in for staff', () => {
  test('the setting blocks staff admin routes until they turn two-factor on', async () => {
    const db = openDb(':memory:');
    const app = await startServer(db);
    try {
      const owner = await app.send('POST', '/api/setup', { body: { name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' } });
      const adminToken = owner.token;

      // Support account, created by the admin.
      await app.send('POST', '/api/admin/staff', {
        token: adminToken,
        body: { name: 'Sam', email: 'sam@example.com', password: 'sam-password-1', role: 'support' },
      });
      const samLogin = await app.send('POST', '/api/auth/login', { body: { email: 'sam@example.com', password: 'sam-password-1' } });
      const samToken = samLogin.token;

      // Off by default: support reads the admin area.
      assert.equal((await app.send('GET', '/api/admin/report', { token: samToken })).status, 200);

      // The admin turns on two-factor for itself first, so it is not locked out by its own setting.
      const started = await app.send('POST', '/api/account/2fa/start', { token: adminToken });
      await app.send('POST', '/api/account/2fa/enable', { token: adminToken, body: { code: totp.codeAt(started.body.secret, Date.now()) } });

      const turnOn = await app.send('PUT', '/api/admin/settings', { token: adminToken, body: { require2faForStaff: true } });
      assert.equal(turnOn.status, 200);
      assert.equal(getSetting(db, 'require_2fa_staff'), '1');

      const blocked = await app.send('GET', '/api/admin/report', { token: samToken });
      assert.equal(blocked.status, 403);
      assert.match(blocked.body.error, /two-factor/);
      assert.equal((await app.send('GET', '/api/me', { token: samToken })).body.user.twoFactorRequired, true);
      assert.equal((await app.send('GET', '/api/me', { token: adminToken })).body.user.twoFactorRequired, false);
      assert.equal((await app.send('GET', '/api/invoices', { token: samToken })).status, 200, 'customer pages still load');

      // Support sets it up, and the admin area opens.
      const samStarted = await app.send('POST', '/api/account/2fa/start', { token: samToken });
      await app.send('POST', '/api/account/2fa/enable', { token: samToken, body: { code: totp.codeAt(samStarted.body.secret, Date.now()) } });
      assert.equal((await app.send('GET', '/api/admin/report', { token: samToken })).status, 200);
    } finally {
      await app.close();
      db.close();
    }
  });

  test('only an admin can change the setting, and the value must be a boolean', async () => {
    const db = openDb(':memory:');
    const app = await startServer(db);
    try {
      const owner = await app.send('POST', '/api/setup', { body: { name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' } });
      await app.send('POST', '/api/admin/staff', {
        token: owner.token,
        body: { name: 'Sam', email: 'sam@example.com', password: 'sam-password-1', role: 'support' },
      });
      const sam = (await app.send('POST', '/api/auth/login', { body: { email: 'sam@example.com', password: 'sam-password-1' } })).token;

      assert.equal((await app.send('GET', '/api/admin/settings', { token: sam })).status, 200, 'support can read it');
      assert.equal((await app.send('PUT', '/api/admin/settings', { token: sam, body: { require2faForStaff: false } })).status, 403);
      assert.equal((await app.send('PUT', '/api/admin/settings', { token: owner.token, body: { require2faForStaff: 'yes' } })).status, 400);
    } finally {
      await app.close();
      db.close();
    }
  });

  test('an admin can reset two-factor for a support account', async () => {
    const db = openDb(':memory:');
    const app = await startServer(db);
    try {
      const owner = await app.send('POST', '/api/setup', { body: { name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' } });
      await app.send('POST', '/api/admin/staff', {
        token: owner.token,
        body: { name: 'Sam', email: 'sam@example.com', password: 'sam-password-1', role: 'support' },
      });
      const samLogin = await app.send('POST', '/api/auth/login', { body: { email: 'sam@example.com', password: 'sam-password-1' } });
      const started = await app.send('POST', '/api/account/2fa/start', { token: samLogin.token });
      await app.send('POST', '/api/account/2fa/enable', { token: samLogin.token, body: { code: totp.codeAt(started.body.secret, Date.now()) } });

      const staffList = (await app.send('GET', '/api/admin/staff', { token: owner.token })).body.staff;
      const sam = staffList.find((s) => s.email === 'sam@example.com');
      assert.equal(sam.totpEnabled, true);

      assert.equal((await app.send('POST', `/api/admin/users/${sam.id}/reset-2fa`, { token: owner.token })).status, 200);
      const after = (await app.send('GET', '/api/admin/staff', { token: owner.token })).body.staff.find((s) => s.email === 'sam@example.com');
      assert.equal(after.totpEnabled, false);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe('backups', () => {
  test('a manual backup is a readable copy, and only the newest copies are kept', async () => {
    const dir = tempDir();
    const db = openDb(':memory:');
    const app = await startServer(db, { backupDir: join(dir, 'backups'), backupKeep: 2, backupsEnabled: true });
    try {
      const owner = await app.send('POST', '/api/setup', { body: { name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' } });
      const made = await app.send('POST', '/api/admin/backups', { token: owner.token });
      assert.equal(made.status, 200);
      assert.equal(made.body.backups.count, 1);
      assert.ok(made.body.backups.latest.startsWith('billing-'));

      const copy = openDb(join(dir, 'backups', made.body.backups.latest));
      assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'owner@example.com'").get().n, 1);
      copy.close();

      // Three more copies at different times: only the newest two stay.
      const base = Date.UTC(2026, 0, 1);
      for (let day = 0; day < 3; day++) makeBackup(db, join(dir, 'backups'), base + day * DAY);
      assert.equal(listBackups(join(dir, 'backups')).length, 4);
      assert.equal(pruneBackups(join(dir, 'backups'), 2), 2);
      assert.equal(listBackups(join(dir, 'backups')).length, 2);
    } finally {
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('backups can be switched off, and the scheduled copy waits for its interval', () => {
    const db = openDb(':memory:');
    try {
      const now = Date.UTC(2026, 5, 1);
      assert.equal(backupDue(db, now, DAY), true, 'never backed up yet');
      const dir = tempDir();
      try {
        runBackup(db, dir, 14, now);
        assert.equal(backupDue(db, now + DAY / 2, DAY), false, 'not again within the interval');
        assert.equal(backupDue(db, now + DAY, DAY), true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });
});

describe('renewal emails', () => {
  function setupSubscription(db, now) {
    const plan = { id: 'basic', name: 'Basic', monthly: 500 };
    db.prepare(
      `INSERT INTO plans (id, name, monthly_cents, yearly_cents, memory_mb, disk_mb, cpu_pct, ptero_egg_id, ptero_docker_image, ptero_startup)
       VALUES (?, ?, ?, ?, 1024, 1024, 100, 1, 'image', 'start')`
    ).run(plan.id, plan.name, plan.monthly, 5000);
    const user = db
      .prepare("INSERT INTO users (email, name, password_hash, created_at) VALUES ('kim@example.com', 'Kim', 'x', ?)")
      .run(now);
    db.prepare(
      `INSERT INTO subscriptions (user_id, plan_id, cycle, status, period_start, period_end, ptero_server_id, created_at)
       VALUES (?, 'basic', 'monthly', 'active', ?, ?, 77, ?)`
    ).run(Number(user.lastInsertRowid), now - 30 * DAY, now - 1000, now);
    return Number(user.lastInsertRowid);
  }

  test('a renewal invoice emails the customer, and a reminder goes out once before it is due', async () => {
    const db = openDb(':memory:');
    try {
      const now = Date.UTC(2026, 6, 1);
      const userId = setupSubscription(db, now);
      const sent = [];
      const notify = (uid, subject, text) => sent.push({ uid, subject, text });
      const panel = new Proxy({}, { get: () => async () => ({}) });

      await service.runRenewals(db, panel, now, notify);
      const issued = sent.filter((m) => m.uid === userId);
      assert.equal(issued.length, 1);
      assert.match(issued[0].subject, /^Invoice RV-.* is due$/);
      assert.match(issued[0].text, /Amount due: \$5\.00/);

      // Two weeks later the invoice is due in under a day: one reminder.
      const dueSoon = now + 13 * DAY + 12 * 60 * 60 * 1000;
      const before = sent.length;
      await service.runRenewals(db, panel, dueSoon, notify);
      const reminders = sent.slice(before).filter((m) => m.subject.startsWith('Reminder:'));
      assert.equal(reminders.length, 1);
      assert.match(reminders[0].subject, /is due soon$/);

      const again = sent.length;
      await service.runRenewals(db, panel, dueSoon + 60 * 60 * 1000, notify);
      assert.equal(sent.slice(again).filter((m) => m.subject.startsWith('Reminder:')).length, 0, 'no second reminder');
    } finally {
      db.close();
    }
  });
});
