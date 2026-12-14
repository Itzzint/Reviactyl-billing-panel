# Reviactyl Billing

Billing for Reviactyl. Customers buy a plan, the plan's server is created on the Pterodactyl/Reviactyl panel, and renewals, upgrades and overdue payments keep that server in step with billing.

Requires **Node.js 22.13 or newer**. There are no npm dependencies.

## Setup

```bash
export PTERODACTYL_URL=https://panel.example.com
export PTERODACTYL_API_KEY=ptla_xxxxxxxxxxxxxxxxxxxx     # Application API key (see below)

npm start                                                 # http://localhost:3000
```

Open the page. The first visit asks you to create the **administrator account**. That is the only account created during setup, and the setup screen closes as soon as it exists. Customers register themselves afterwards.

Other environment variables: `PORT` (default 3000), `DB_PATH` (default `data/billing.db`), `COOKIE_SECURE` (default `true`; sessions only travel over HTTPS) and `TRUST_PROXY` (default `false`; set `true` behind a reverse proxy so rate limits see real addresses). `DATA_ENCRYPTION_KEY` (optional; see Two-factor sign-in). Backups: `BACKUPS_ENABLED` (default `true`), `BACKUP_DIR` (default `backups` next to the database), `BACKUP_KEEP` (default `14`) and `BACKUP_EVERY_HOURS` (default `24`). See Backups. See Security.

Email (optional): set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` and `SMTP_SECURE` (`true` for implicit TLS on port 465; otherwise STARTTLS is used when the server offers it). Without `SMTP_HOST` no email is sent. A password is never sent over an unencrypted connection. Customers get emails when an invoice is issued (including renewal invoices), a day before an unpaid invoice is due, when a top-up pays invoices, and when a server is suspended or deleted.

### Pterodactyl API key

In the panel's admin area, create an **Application API key** with read and write access to **Users** and **Servers**, and read access to **Nodes**, **Locations** and **Allocations** (needed for the node list). Use that key as `PTERODACTYL_API_KEY`.

Without the panel variables, billing still works, but servers cannot be created. The error is shown on the customer's plan and retried by the renewal job once the variables are set.

### Nodes and locations

A **node** is a physical machine that runs game servers. A **location** is a named group of nodes, usually a data centre or region such as "Frankfurt" or "Prague".

Billing reads the nodes from the panel on every request, so new nodes appear without any configuration. Every node is listed with its location, node name and the room left on it (free memory, disk and ports).

A node is **unavailable** when it is in maintenance or has no free port. Unavailable nodes are shown with the reason and cannot be picked, by customers or by admins. A node that lacks memory or disk for a plan cannot take that plan.

Each plan has a **Placement** setting, chosen in the admin plan form:

- **Customer can select**: the customer picks a location, or **Random**, when buying. Random picks a node at random from those that are available and have room.
- **Random**: no choice. The server goes to a random available node with room for the plan.
- **Fixed node**: every server on that plan goes to that node, and customers do not choose. If that node is unavailable, the plan shows "Location unavailable" and cannot be bought.

The node is chosen when the customer buys and never changes afterwards. Plan changes and upgrades resize the same server on the same node. Moving a customer to another node is a manual job on the panel.

### Docker

```bash
cp .env.example .env       # then set ADMIN_EMAIL, ADMIN_PASSWORD and the panel settings
docker compose up -d --build
```

On first start the administrator is created from `ADMIN_EMAIL`, `ADMIN_NAME` and `ADMIN_PASSWORD` in `.env`. The setup screen is skipped because the account already exists. The variables are read only while there are no users, so changing `ADMIN_PASSWORD` later does nothing. The database lives in the `billing-data` volume and survives rebuilds.

Renewals run automatically inside the container, so there is nothing to schedule on the host. Each run is logged, visible with `docker compose logs`.

## Creating plans

Plans are created from the admin area of the panel. Each plan has:

- **Plan ID**: made automatically from the name (lowercase, dashes, up to 32 characters; a repeated name gets `-2`, `-3`…). It cannot be changed later.
- **Name**, **monthly** and **yearly** prices (USD), and **memory**, **disk** and **CPU** limits, which are applied to the server.
- **Status**, explained below.
- **Egg**: chosen from the list of eggs the panel reports. The **Docker image** list follows the chosen egg, and the **startup command** is filled in from the egg. You can edit the startup command for this plan.
- **Placement**: customer can select, random, or a fixed node (see above).
- **Display order** and a **feature list** (up to 12 lines) shown to customers.

Plans can be edited at any time. Changes apply to new purchases and future renewals. Existing periods are not repriced, and the server limits of current customers change only when they upgrade or renew with a new plan.

### Status

| Status | Customers | Meaning |
| ------ | --------- | ------- |
| Active | Can buy | On sale |
| Frozen | Cannot buy | Paused for now |
| Sold out | Cannot buy | Capacity reached |
| Not available | Cannot buy | Withdrawn |

Plans that are not active stay visible to customers, marked with their status. Existing customers on those plans keep their server.

### Deleting

A plan can only be deleted if no subscription has ever used it. Otherwise set it to Frozen, Sold out or Not available. This keeps history consistent for existing customers.

## Purchasing and provisioning

1. The customer chooses a plan, a cycle and, if the plan allows it, a location. The node is checked for room. An invoice is issued, and the subscription is **awaiting payment**. No server is created yet.
2. The customer tops up their balance with a top-up code, which pays the invoice (see Paying invoices).
3. The subscription becomes active, and a Pterodactyl user is found or created for the customer's email. A server is created on the chosen node, on its first free port, from the plan's egg, image, startup command and limits.
4. Upgrades and changes to limits apply when their invoice is paid. Downgrades apply at the end of the period.
5. An invoice still unpaid after its due date (14 days) suspends the server. Recording its payment unsuspends the server immediately.
6. Cancelling at the end of the period suspends the server when the period ends. Suspended servers keep their files.

A plan with price 0 activates immediately, so free plans work without any payment step.

Each customer has one subscription and therefore one server. Customers who cancel and later buy again get their existing server back, sized to the new plan.

## Paying invoices

Invoices are paid **only from the customer's account balance**. The balance is credited with a **top-up code**, which an admin creates under Coupons (see below). Adding a top-up pays the customer's open invoices automatically, oldest due date first. Whatever a top-up does not cover stays as balance for the next invoice.

When an invoice is paid this way, the same things happen as before: a purchase activates and its server is created, an upgrade applies, a renewal continues, or a suspended server is restored. An invoice the balance cannot cover yet stays open and, past its due date, suspends the server.

There is no "mark as paid". Admins see unpaid invoices under **Unpaid invoices**, for information only. Card checkout is not built; when it is, it will only add balance.

## Renewals

The app runs the renewal job itself, once an hour and once shortly after every start. No cron job or host setup is needed, with or without Docker. Set `RENEWALS_ENABLED=false` only if you run the job elsewhere. To run it by hand: `npm run renew`.

Each run issues renewal invoices (and emails them to the customer), sends a reminder for unpaid invoices due within a day, applies scheduled changes, ends cancelled plans, suspends overdue servers, cancels unpaid first purchases after their due date, and retries any server that failed to be created or updated. It is safe to run as often as you like.

**Overdue servers:** a suspended server stays suspended on the panel and its files and data are kept for 3 days (`SUSPENDED_DATA_DAYS` in `src/billing.js`). After 3 days the renewal job deletes the server from the panel. Paying the invoice before then restores the server with its data; paying after the deletion creates a new, empty server. Customers are emailed when a server is suspended and when it is deleted.

## Security

What is in place:

- **Sessions** are random 256-bit tokens in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie. Scripts on the page cannot read them, and browsers do not send them on requests started by other sites. Sessions last seven days and end on sign-out or when an admin resets the password.
- **Cross-site requests** are refused: every change must come from this site (checked with `Sec-Fetch-Site` and `Origin`) and must be JSON, which other sites cannot send without permission. Combined with the cookie setting, this covers cross-site request forgery.
- **Cross-site scripting**: all text from the database and the panel is escaped before it is shown, and a content security policy only runs scripts from this site, so injected inline script does nothing.
- **Brute force**: failed sign-ins are limited per address (30 per 15 minutes) and per email (10 per 15 minutes). Sign-up is limited per address, and coupon codes per account and per address (30 and 120 per 15 minutes), so codes cannot be guessed.
- **Two-factor sign-in** is optional for every account (time-based codes from an authenticator app, with one-time recovery codes). Codes cannot be reused, and an administrator can turn it off for someone who lost their phone.
- **Passwords** are at least 10 characters, hashed with scrypt, and capped at 200 characters.
- **Errors** do not show panel details or stack traces to customers. The details go to the server log.
- **Headers**: frames are refused (`X-Frame-Options`, `frame-ancestors`), content types are fixed, and HSTS is sent over HTTPS. Requests cannot read files outside the public folder.
- **Database**: every query uses parameters; no user input is put into SQL.
- **Container**: runs as a non-root user with a read-only file system, no added Linux capabilities, and the port bound to localhost.

What it does not cover, which you should handle around it: HTTPS certificates and the proxy (see setup.md), backups of the data volume, firewall rules, keeping the server and the Node image up to date, and an independent security test before taking real payments. No software can be guaranteed unhackable; these measures close the common routes and make the rest expensive.

## Layout

```
src/
  db.js          SQLite connection, schema, transaction helper
  auth.js        setup, registration, login, sessions, scrypt password hashing
  billing.js     plans, purchases, changes, invoices, payments, renewals (no panel calls)
  pterodactyl.js client for the Pterodactyl Application API
  service.js     runs billing changes and makes the panel match them
  server.js      HTTP API, static files, security headers
scripts/
  renew.js       renewal job
  set-password.js recovery: set a billing password from the server
public/          single-page panel (no build step)
test/            billing rules, HTTP API (against a fake panel)
```

## API

All endpoints except setup, registration, login and health require `Authorization: Bearer <token>`.

| Method | Path | Purpose |
| ------ | ---- | ------- |
| GET | `/api/setup` | Whether the administrator still needs to be created |
| POST | `/api/setup` | `{name, email, password}`: creates the administrator (once only) |
| POST | `/api/auth/register` | `{name, email, password}`: customer account |
| POST | `/api/auth/login` | `{email, password}` → `{token, user}` |
| POST | `/api/auth/logout` | End the session |
| GET | `/api/me` | Current user, with `isAdmin` |
| GET | `/api/plans` | Plans (admins also see panel settings and placement) |
| GET | `/api/nodes` | Every node with its location, free capacity, and `available` / `unavailableReason` |
| GET | `/api/subscription` | Plan, status, period, node, pending change, open invoice, server state |
| POST | `/api/subscription/purchase` | `{planId, cycle, nodeId?}` → issues the first invoice. `nodeId` is a node ID or `"random"`, required for customer-can-select plans, ignored otherwise |
| POST | `/api/subscription/change` | `{planId, cycle}` → scheduled, invoice, or applied |
| POST | `/api/subscription/cancel` | Cancel (pending purchases now, plans at period end) |
| POST | `/api/subscription/resume` | Undo a scheduled cancellation |
| GET | `/api/invoices` | Invoice history |
| GET | `/api/admin/invoices` | Unpaid invoices across all customers (admin) |
| GET | `/api/admin/customers` | Customer accounts with their balances (admin) |
| POST | `/api/admin/customers/:id/reset-password` | New random billing password, returned once. The panel password is not changed (admin) |
| POST | `/api/admin/users/:id/reset-2fa` | Turns off two-factor sign-in for an account (admin) |
| POST | `/api/auth/login/verify` | Second sign-in step: `{challenge, code}` where code is an authenticator code or a recovery code |
| POST | `/api/account/2fa/start` | Creates a secret for setup; returns `{secret, uri}` |
| POST | `/api/account/2fa/enable` | `{code}`: turns it on and returns the 10 recovery codes once |
| POST | `/api/account/2fa/disable` | `{password, code}`: turns it off |
| POST | `/api/account/2fa/recovery-codes` | `{password, code}`: replaces the recovery codes |
| POST | `/api/admin/plans` | Create a plan (admin) |
| PUT | `/api/admin/plans/:id` | Edit a plan, including its status (admin) |
| DELETE | `/api/admin/plans/:id` | Delete an unused plan (admin) |

Errors come back as `{"error": "message"}`.

## Verifying against a real panel

The panel calls (nodes, locations, free allocations, and `allocation` on server creation) follow the Pterodactyl Application API as documented, but the test suite runs against a fake panel. Before going live, buy a test plan on a staging panel and check that the server appears on the expected node, with the expected limits and allocation.

## Not built yet

- **Card payments.** Checkout and a payment provider's notifications. Until then, the only way to pay is a top-up code, and a card payment would simply add balance.
- **Email from a payment provider** (payment confirmations, failed payments). Comes with card payments.
- **Off-site backups.** Copies are made on the server; copying them elsewhere is yours to set up.
- **Taxes and other currencies**: USD only.

## Billing cycles, coupons and balance

### Cycles

Plans can be billed **weekly**, **monthly** or **yearly**, each with its own price. Leave the weekly price empty on a plan to stop offering it weekly. A weekly subscription renews every seven days. A plan's weekly price cannot be removed while weekly subscriptions use it.

Changing cycle follows the same rules as changing plan: moving to a longer cycle or a higher rate takes effect now (prorated); moving to a shorter cycle or a lower rate on the same cycle waits for the end of the period.

### Two kinds of code

Codes come in two kinds, and each is only accepted where it belongs:

- **Plan discount**: takes a percentage or a fixed amount off a plan purchase. Customers enter it above the plans, and can check it before buying. Discounts apply to period invoices, not to prorated upgrades.
- **Top-up**: adds a fixed amount of credit to the customer's **account balance**. It is not a discount. Customers enter it under **Add credit** on their account page, and the balance then pays their open invoices (see Paying invoices).

Create codes under **Coupons** in the admin area. Each has:

- **Type**: plan discount or top-up.
- **Discount type** and **amount** (plan discounts): a percentage, or a fixed amount in USD. A top-up is always a fixed amount.
- **Plans** and **duration** (plan discounts): limited to chosen plans or all plans; first period only, a set number of billing periods, or every period.
- **Limits**: total uses (across all customers) and uses per customer. Empty means unlimited; the default is one use per customer.
- **Dates**: an optional start and expiry.
- **Active**: a code can be switched off at any time.

A code that has been used cannot be deleted, so its history is kept; turn it off instead. Cancelling an unpaid purchase frees its use of a plan discount.

### Balance

The balance is credit from top-up codes, and it is used in two places:

- when an invoice is issued, the balance covers what it can, after any plan discount;
- when a top-up is added, the balance pays open invoices, oldest first.

An invoice the balance covers in full is paid at once. If an unpaid invoice is voided, the balance it used is returned.

## Passwords

Customers cannot reset their own password. When someone asks, an administrator opens **Customers** on the admin page and clicks **Reset password**. The app makes a new random billing password and shows it once. Only the billing login changes: the customer's panel password is managed in the panel and is not touched. Their old billing password and sessions stop working at once. Pass the new password on and ask them to change it after signing in.

If no administrator can sign in, reset the administrator's password on the server. This changes the billing password only:

```bash
docker compose exec billing node scripts/set-password.js admin@example.com 'a-new-password'
```

## Two-factor sign-in

Each account can turn on two-factor sign-in itself, on the billing page under **Two-factor sign-in**. Setup:

1. Click **Set up two-factor sign-in**, add the secret to an authenticator app, and type the 6-digit code it shows.
2. Save the 10 recovery codes that appear. They are shown only once. Each one signs you in once.

When it is on, signing in asks for the password first and then a code from the app (or a recovery code). Turning it off, or making new recovery codes, needs the password and a current code. If the phone is lost and no recovery code is at hand, an administrator clicks **Reset 2FA** next to the customer. The customer then signs in with the password alone and can turn it on again.

Secrets are encrypted in the database with AES-256-GCM. The key is `DATA_ENCRYPTION_KEY` if you set it. Otherwise the app creates a random key in `secret.key` next to the database on first start. Keep that key: without it the secrets cannot be read, and each account's two-factor sign-in must be reset by an administrator. Changing `DATA_ENCRYPTION_KEY` after secrets were stored has the same effect, so set it before the first sign-up with two-factor. Recovery codes are stored only as hashes.

Two-factor sign-in is optional for customers. For admin and support accounts, an administrator can turn on **Require two-factor sign-in for admin and support accounts** under **Settings** in the admin area. Those accounts can still sign in, but the admin area stays locked until they turn it on from their account page. The administrator must have it on first, or the setting locks them out too.

Administrators reset two-factor sign-in for a customer or staff member with **Reset 2FA** on the Customers or Staff table.

## Backups

The app copies the database itself, once shortly after each start and then every 24 hours (`BACKUP_EVERY_HOURS`). Each copy is a consistent snapshot taken while the app runs, saved in `backups` next to the database, and only the newest 14 (`BACKUP_KEEP`) are kept. **Back up now** in the admin Settings makes one at any time. The copies stay on the same server, so also copy the data volume to another place. The encryption key is not in the copies. Keep it with your configuration, or restore the whole volume, which includes `secret.key`.

### Upgrading an existing database

Databases created by earlier versions are upgraded automatically at start-up. Existing subscriptions, invoices and plans are kept.

### API additions

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/coupons/preview` | `{code, planId, cycle}` → what the coupon takes off that plan |
| POST | `/api/coupons/redeem` | `{code}` → adds a top-up's credit and pays open invoices from it; returns `events` |
| GET | `/api/admin/coupons` | All coupons with use counts |
| POST | `/api/admin/coupons` | Create a coupon |
| PUT | `/api/admin/coupons/:id` | Change a coupon |
| DELETE | `/api/admin/coupons/:id` | Delete a coupon that has not been used |

`/api/subscription/purchase` accepts `couponCode`. `/api/me` includes `balanceCents`.

## Pages

| Page | Who | What |
| --- | --- | --- |
| `/` (`index.html`) | Everyone | Front page: what the service is, how it works, links to plans and sign-in |
| `/plans.html` | Everyone | Plans with prices by cycle; "Sign in to buy" |
| `/login.html` | Everyone | Sign in or create an account. On first run, creates the administrator instead |
| `/account.html` | Signed-in customers | Subscription, balance and top-up codes, plans (buy, switch, cancel), plan discount codes, invoices |
| `/admin.html` | Administrators | Unpaid invoices, plan catalogue, coupons and top-ups, customers (password resets) |

Setup instructions for a new server are in [setup.md](setup.md).

Admins signing in are sent to `admin.html`, customers to `account.html`. Visiting a page you are not allowed to see redirects to the right place.

## Staff, audit and overview

- **Administrators** do everything, including adding staff, changing roles and retrying server setup.
- **Support staff** can open the admin area and read customers, plans, invoices, coupons, the overview and the audit trail, but cannot change anything. Create them under Staff on the admin page. You cannot change your own role, and at least one administrator must remain.
- Every administrator change (plans, coupons, staff roles, password resets, retries) is recorded in the audit trail with who did it and when. Passwords are never recorded.
- The overview shows money received in the last 30 days, overdue invoices, active plans by cycle, and servers the panel failed to create or suspend. **Try again** retries one of them.

## Customer server

On the account page the customer sees the server's ID and a link to it in the panel. They can switch to another egg offered on their plan, and reset the startup command to the egg's default. Changing the egg applies at once and is not charged. When a plan change moves to a plan that does not offer the current egg, the server switches to that plan's first egg.

Invoices have a **Print** link that opens a printable page (use the browser's print command to save it as PDF).

