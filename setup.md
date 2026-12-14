# Setting up Reviactyl billing

This guide takes you from a fresh server to a working shop: an administrator account, a first plan, and a test purchase that creates a real game server on your panel.

## What you need

- A Linux server (Debian or Ubuntu are fine) with **Docker** and the **Docker Compose plugin**.
- Your Pterodactyl or Reviactyl **panel URL**, for example `https://panel.example.com`.
- An **Application API key** from the panel (step 2).
- A domain name with **HTTPS** in front of the app (a reverse proxy such as Caddy or nginx). Customers sign in and pay through it, so it must not be served over plain HTTP on the internet.

Without Docker you also need **Node.js 22.13 or newer**. There are no packages to install.

## 1. Get the code

Either clone your repository:

```bash
git clone https://github.com/YOUR-USER/reviactyl-billing.git
cd reviactyl-billing
```

or unzip the project archive into a folder and `cd` into it.

## 2. Create the panel API key

In the panel's admin area, create an **Application API key** with these permissions:

| Resource | Permission |
| --- | --- |
| Users | Read and write |
| Servers | Read and write |
| Nodes | Read |
| Locations | Read |
| Allocations | Read |

The read permissions are needed to show locations and free ports. Without them the location list stays empty.

## 3. Configure

Copy the example settings file and edit it:

```bash
cp .env.example .env
nano .env
chmod 600 .env
```

Fill in:

| Setting | What it is |
| --- | --- |
| `ADMIN_NAME` | Display name of the administrator |
| `ADMIN_EMAIL` | The administrator's sign-in email |
| `ADMIN_PASSWORD` | The administrator's password (at least 10 characters). Used only when the database is empty |
| `PTERODACTYL_URL` | Your panel's address, for example `https://panel.example.com` |
| `PTERODACTYL_API_KEY` | The key from step 2 |

`.env` holds your password and API key. Keep it private; it is git-ignored, so it will not be committed.

## 4. Start it

```bash
docker compose up -d --build
docker compose logs -f
```

You should see `Administrator ... created from ADMIN_EMAIL / ADMIN_PASSWORD` the first time, and `Reviactyl billing running`. Check that it answers:

```bash
curl http://127.0.0.1:3000/api/health
```

The app listens on `127.0.0.1:3000`, so only this server can reach it. Put an HTTPS reverse proxy in front of it and open only ports 80 and 443 in the firewall.

### HTTPS and the reverse proxy

Sessions are cookies that only travel over HTTPS, and the rate limits need the visitor's real address, so the proxy must be set up as follows. Caddy does all of this by default:

```
billing.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

With nginx (use certbot for the certificate):

```nginx
server {
    listen 443 ssl http2;
    server_name billing.example.com;
    # ssl_certificate and ssl_certificate_key from certbot

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

Then set these in `.env` and run `docker compose up -d` again:

```
COOKIE_SECURE=true
TRUST_PROXY=true
```

`TRUST_PROXY=true` is safe only because the app is reachable solely through the proxy. Do not publish the port 3000 directly. `COOKIE_SECURE=false` is only for testing on plain http on your own machine; with it, sign-in does not stay active on a public site.

## 5. Sign in as administrator

Open `https://your-domain/login.html` and sign in with `ADMIN_EMAIL` and `ADMIN_PASSWORD`. You are taken to the **admin billing** page.

`ADMIN_PASSWORD` is read only while the database has no users, so changing it in `.env` later does nothing. Keep the password somewhere safe. Customers cannot reset their own password; you reset it for them from the **Customers** list on the admin page.

## 6. Create your first plan

On the admin page, fill in the plan form:

- **Name**: shown to customers. The plan ID is made from it automatically and cannot be changed later.
- **Status**: `active` to sell it. Frozen, Sold out and Not available keep it visible but block purchases.
- **Prices**: in USD for weekly (optional, leave empty to not offer weekly), monthly and yearly.
- **Memory, disk and CPU**: the limits the server is created with.
- **Egg**: pick it from the list. The list is read from your panel, so the panel's API key needs permission to read Nests. If the list is empty or shows an error, check the panel URL and key in the environment settings.
- **Docker image**: pick one of the images the egg offers. It follows the egg you chose.
- **Startup command**: filled in from the egg. Edit it only if this plan needs something different.
- **Placement**:
  - *Customer can select*: the customer picks a location, or Random.
  - *Random*: the system picks any available location with room.
  - *Fixed node*: every server on this plan goes to that node.
- **Features**: one per line, shown on the plans page.

Save it. The plan now appears on `https://your-domain/plans.html`.

## 7. Test a purchase

Before you sell to anyone, check the whole path once:

1. Open the plans page in a private browser window, create a customer account, and buy your test plan. The invoice is now open.
2. On the admin page, create a **top-up** code for exactly the invoice amount (Coupons, Type: Top-up, Amount: the price in USD, Uses per customer: 1).
3. In the private window, enter that code under **Add credit** on the account page. The balance pays the invoice straight away, and the server is created.
4. Within a few seconds, check on the panel that the server exists, on the node you expected, with the right memory, disk and CPU.

Customers can only pay invoices this way: there is no "mark as paid" button, and card payments are not built yet.

If the server does not appear, look at the subscription's **server error** on the customer's billing page and at `docker compose logs`.

## 8. Coupons (optional)

Under **Coupons** on the admin page there are two kinds of code:

- **Plan discount**: a percentage or fixed amount off a plan purchase, for the first period, a set number of periods, or permanently. Customers enter it when buying.
- **Top-up**: a fixed amount added to the customer's balance. It is not a discount. The balance pays their invoices, so this is how customers pay.

Set total and per-customer limits, and optional start and expiry dates. A code that has been used cannot be deleted; turn it off instead.

## 9. Renewals

Renewals run inside the app: once shortly after it starts, then every hour. Nothing needs to be scheduled on the server. Each run is logged; view them with:

```bash
docker compose logs billing
```

To turn the built-in schedule off, set `RENEWALS_ENABLED=false` in `.env` and run `docker compose up -d` again.

## 10. Updating to a new version

Back up first (section 11), then:

```bash
cd /opt/Reviactyl-billing-panel      # the folder you cloned into
git pull
docker compose up -d --build
docker compose logs --tail=50
curl http://127.0.0.1:3000/api/health   # should print {"ok":true}
```

- `up -d --build` rebuilds the image and restarts the app with the new code. The app keeps running during the build until the restart, so expect a few seconds of downtime.
- Your data is in the `billing-data` volume and survives rebuilds. Existing databases are upgraded automatically at start-up, so there is nothing to migrate by hand.
- Your `.env` is not touched by `git pull`. If a new version needs a new setting, the release notes will say so; add it to `.env` and run `docker compose up -d` again.
- Something wrong after the update? Go back to the previous version and restore the backup:

  ```bash
  git log --oneline -5                 # find the commit you were on before
  git checkout <that-commit>
  docker compose up -d --build
  ```

  If the data itself is damaged, restore the backup from section 11 (see "Restoring a backup" below).

## 11. Backing up

Your customers, invoices and subscriptions live in one database file inside the `billing-data` volume. Back it up before every update and regularly otherwise. Docker names the volume after the folder, so check the exact name first:

```bash
docker volume ls | grep billing-data      # for example reviactyl-billing-panel_billing-data
```

Then, with that name in place of `reviactyl-billing-panel_billing-data`:

```bash
docker run --rm -v reviactyl-billing-panel_billing-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/billing-$(date +%F).tgz -C /data .
```

Store the archive somewhere other than the server. The archive also contains `secret.key`, which is what unlocks the two-factor secrets, so store it as carefully as the database.

The app also makes its own copies every 24 hours in the `backups` folder inside the volume (the newest 14 are kept). Those are useful for undoing a mistake on the same server, but they are not a replacement for an archive stored elsewhere. In the admin area, **Settings** shows when the last copy was made, and **Back up now** makes one immediately.

## 12. Running it again, stopping and logs

The container restarts by itself after a reboot, unless you stopped it yourself. Commands, run from the folder that has `docker-compose.yml`:

| You want to                         | Run                                  |
| ----------------------------------- | ------------------------------------ |
| Start it (or start it again)        | `docker compose up -d`               |
| Stop it, keep all data              | `docker compose stop`                |
| Restart it (after changing `.env`)  | `docker compose up -d`               |
| Stop and remove the container, keep data | `docker compose down`           |
| See what it is doing                | `docker compose logs -f`             |
| Check that it answers               | `curl http://127.0.0.1:3000/api/health` |
| See whether it is running           | `docker compose ps`                  |

After you change `.env`, run `docker compose up -d` again so the container picks up the new values. A plain restart (`docker compose restart`) does not reload `.env`.

## 13. Restoring a backup

Stop the app first, restore the archive into the volume, then start it again. This replaces the current database, so take a fresh backup first if you might need it:

```bash
docker compose stop
docker run --rm -v reviactyl-billing-panel_billing-data:/data -v "$PWD":/backup alpine \
  sh -c "rm -rf /data/* && tar xzf /backup/billing-2026-12-01.tgz -C /data"
docker compose up -d
```

Use the name of your own archive in place of `billing-2026-12-01.tgz`.

To restore one of the app's own copies instead, stop the app, copy the chosen file from `backups` over `billing.db` in the volume (for example with `docker run` as above, using `cp /data/backups/billing-20261212-213000.db /data/billing.db`), delete any `billing.db-wal` and `billing.db-shm` files beside it, and start the app again.

## 14. Removing it

Do this only if you no longer want the billing panel. Keep a backup if anything in it matters, because the steps below delete customers, invoices and subscriptions.

1. Stop the app and remove its container. Your data is kept:

   ```bash
   cd /opt/Reviactyl-billing-panel
   docker compose down
   ```

2. To delete the data as well, remove the volume. **This cannot be undone:**

   ```bash
   docker compose down -v
   ```

3. Remove the image and the folder:

   ```bash
   docker image rm reviactyl-billing-panel-billing 2>/dev/null
   cd /opt && sudo rm -rf Reviactyl-billing-panel
   ```

4. If you set up nginx for it, remove the site file (for example `/etc/nginx/sites-enabled/billing.mail4fun.fun` and its copy in `sites-available`), then run `sudo nginx -t && sudo systemctl reload nginx`. Remove the certificate with `sudo certbot delete --cert-name billing.mail4fun.fun` if you no longer need it.

The Pterodactyl servers that were created for customers are not touched by any of these steps. Remove them in the panel if you want them gone too.

## Running without Docker

```bash
cd reviactyl-billing
export ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=change-this-password
export PTERODACTYL_URL=https://panel.example.com PTERODACTYL_API_KEY=ptla_xxxxxxxx
export DB_PATH=/var/lib/reviactyl-billing/billing.db PORT=3000
npm start
```

Run it under systemd or another process manager so it restarts after a reboot. Keep `DB_PATH` outside the project folder so updates do not touch your data.

## Troubleshooting

- **The location list is empty or shows an error.** The API key is missing the Nodes, Locations or Allocations read permission (step 2).
- **"Pterodactyl is not configured".** `PTERODACTYL_URL` or `PTERODACTYL_API_KEY` is empty in `.env`. Purchases on fixed-node plans are refused until the panel is set up.
- **A location is marked unavailable.** It is in maintenance or has no free ports. Customers cannot choose it until it is available again.
- **"No location has room".** No available node has enough free memory or disk for the plan.
- **Renewal runs fail.** Read the error in `docker compose logs billing`. A panel that is down or rejects the key is the usual cause; affected servers are retried on the next run.
- **Forgot the administrator password.** The Customers list does not include administrators, so set a new password on the server (this changes the billing password only):

  ```bash
  docker compose exec billing node scripts/set-password.js admin@example.com 'a-new-password'
  ```
- **"Cross-site requests are not allowed".** The proxy is not passing the site's Host name. Use the `Host` and `X-Forwarded-Host` lines from the proxy example above.
- **Sign-in does not stick.** The site is not on HTTPS, or `COOKIE_SECURE` is still `true` while you test over plain http. Use HTTPS, or `COOKIE_SECURE=false` for local testing only.
- **"Too many attempts".** Sign-in, sign-up and coupon codes are rate limited per address and per account. Wait for the time shown, or restart the app to clear the limits.
- **A customer forgot their password.** Reset it from the Customers list on the admin page and pass the new password on.
- **An invoice is not being paid.** Customers pay only from their balance. Check that they entered a top-up code of at least the invoice amount, and that it has not expired or been used up.

## Optional: email

Add these to your environment (for example in `.env`) to email customers about invoices, top-ups and suspensions:

- `SMTP_HOST`, `SMTP_PORT` (587 is typical), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- `SMTP_SECURE=true` only if the server uses implicit TLS (port 465). Otherwise leave it unset and the connection upgrades with STARTTLS when offered.

Without `SMTP_HOST` the billing panel works the same, just without email.

## Two-factor sign-in

Every account can turn on two-factor sign-in itself, under **Two-factor sign-in** on its billing page, using an authenticator app. Save the recovery codes it shows, because they are shown only once. If someone loses their phone and their recovery codes, open **Customers** on the admin page and click **Reset 2FA**. Their password stays the same.

Admins can require it for admin and support accounts under **Settings** in the admin area. Turn it on for your own account first, then for the rest; otherwise the admin area locks until the account sets it up.

## Staff accounts

Under Staff on the admin page, add a **support** account for someone who should look but not change anything, or an **admin** for someone who should have full access. Give them a temporary password and ask them to keep it private.

