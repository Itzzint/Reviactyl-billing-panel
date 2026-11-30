// Recovery for when nobody can sign in as an administrator any more. Sets a billing password from
// the server itself. It does not change a panel password.
//
//   docker compose exec billing node scripts/set-password.js admin@example.com 'a-new-password'
//   node scripts/set-password.js admin@example.com 'a-new-password'          (without Docker)
//
// The password is visible in your shell history; clear it afterwards with `history -d` or similar.
import { openDb } from '../src/db.js';
import { setPassword } from '../src/auth.js';

const [email, password] = process.argv.slice(2);
if (!email || !password) {
  console.error("Usage: node scripts/set-password.js <email> '<new password>'");
  process.exit(1);
}

const db = openDb();
try {
  const row = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!row) {
    console.error(`No account has the email ${email}`);
    process.exit(1);
  }
  setPassword(db, row.id, password);
  console.log(`Password changed for ${email}. Every session for that account has been signed out.`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  db.close();
}
