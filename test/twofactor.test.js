import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../src/db.js';
import { createApp, unconfiguredPanel } from '../src/server.js';
import * as totp from '../src/totp.js';

test('codes match the RFC 6238 test vector', () => {
  const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(totp.codeAt(secret, 59000), '287082');
  assert.equal(totp.base32Decode(secret).toString(), '12345678901234567890');
});

test('a code is accepted once, and never for an earlier step', () => {
  const secret = totp.newSecret();
  const now = Date.now();
  const code = totp.codeAt(secret, now);
  const step = totp.matchStep(secret, code, { now });
  assert.notEqual(step, null);
  assert.equal(totp.matchStep(secret, code, { now, lastStep: step }), null, 'the same step is refused');
  assert.equal(totp.matchStep(secret, 'abcdef', { now }), null);
});

describe('two-factor sign-in over HTTP', () => {
  let db;
  let server;
  let base;

  async function send(method, path, { token, body } = {}) {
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
  }

  test.before(async () => {
    db = openDb(':memory:');
    server = createServer(createApp({ db, ptero: unconfiguredPanel(), mailer: null }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  test('turning it on, signing in with a code, recovery codes, turning it off and admin reset', async () => {
    const admin = await send('POST', '/api/setup', { body: { name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' } });
    assert.equal(admin.status, 201);
    const user = await send('POST', '/api/auth/register', { body: { name: 'Carol', email: 'carol@example.com', password: 'carol-password-1' } });
    const token = user.token;

    // Set up: the app's code proves it has the secret.
    const started = await send('POST', '/api/account/2fa/start', { token });
    assert.equal(started.status, 200);
    assert.match(started.body.uri, /^otpauth:\/\/totp\//);
    const enabled = await send('POST', '/api/account/2fa/enable', { token, body: { code: totp.codeAt(started.body.secret, Date.now()) } });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.recoveryCodes.length, 10);
    assert.equal((await send('GET', '/api/me', { token })).body.user.totpEnabled, true);
    const recovery = enabled.body.recoveryCodes;

    // Signing in now stops at the code step: no session is issued.
    const first = await send('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-password-1' } });
    assert.equal(first.status, 200);
    assert.equal(first.body.needsCode, true);
    assert.equal(first.token, undefined);
    const challenge = first.body.challenge;

    assert.equal((await send('POST', '/api/auth/login/verify', { body: { challenge, code: '000000' } })).status, 401);
    const fresh = totp.codeAt(started.body.secret, Date.now() + 30_000);
    const signedIn = await send('POST', '/api/auth/login/verify', { body: { challenge, code: fresh } });
    assert.equal(signedIn.status, 200);
    assert.ok(signedIn.token, 'the session is issued after the code');

    // A used code cannot be replayed.
    const again = await send('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-password-1' } });
    assert.equal((await send('POST', '/api/auth/login/verify', { body: { challenge: again.body.challenge, code: fresh } })).status, 401);

    // A recovery code signs in once.
    const viaRecovery = await send('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-password-1' } });
    assert.equal((await send('POST', '/api/auth/login/verify', { body: { challenge: viaRecovery.body.challenge, code: recovery[0] } })).status, 200);
    const reused = await send('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-password-1' } });
    assert.equal((await send('POST', '/api/auth/login/verify', { body: { challenge: reused.body.challenge, code: recovery[0] } })).status, 401);

    // Turning it off needs the password and a current factor.
    assert.equal((await send('POST', '/api/account/2fa/disable', { token: signedIn.token, body: { password: 'wrong-password-1', code: recovery[1] } })).status, 401);
    assert.equal((await send('POST', '/api/account/2fa/disable', { token: signedIn.token, body: { password: 'carol-password-1', code: recovery[1] } })).status, 200);
    const plain = await send('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-password-1' } });
    assert.ok(plain.token, 'with it off, the password alone signs in');

    // Turn it on again, then an administrator clears it for someone who lost their phone.
    const restarted = await send('POST', '/api/account/2fa/start', { token: plain.token });
    const reenabled = await send('POST', '/api/account/2fa/enable', { token: plain.token, body: { code: totp.codeAt(restarted.body.secret, Date.now()) } });
    assert.equal(reenabled.status, 200);
    assert.equal((await send('POST', '/api/admin/users/2/reset-2fa', { token: admin.token })).status, 200);
    const afterReset = await send('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-password-1' } });
    assert.ok(afterReset.token, 'after the administrator reset, the password alone signs in');
  });
});
