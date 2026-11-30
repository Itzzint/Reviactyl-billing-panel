// Advances billing and keeps Pterodactyl servers in step with it.
// Schedule hourly, for example with cron:  0 * * * *  cd /opt/reviactyl-billing && npm run renew
import { openDb } from '../src/db.js';
import { panelFromEnv } from '../src/server.js';
import { runRenewals } from '../src/service.js';

const db = openDb();
const summary = await runRenewals(db, panelFromEnv(), Date.now());
console.log(
  `[${new Date().toISOString()}] renewed=${summary.renewed} ended=${summary.ended} ` +
    `overdue=${summary.overdue} cancelled_purchases=${summary.cancelledPurchases}`
);
db.close();
