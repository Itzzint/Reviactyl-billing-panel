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

- **ID and name**: the ID is permanent (lowercase letters, digits and dashes), the name is shown to customers.
- **Status**: `active` to sell it. Frozen, Sold out and Not available keep it visible but block purchases.
- **Prices**: in USD for weekly (optional, leave empty to not offer weekly), monthly and yearly.
- **Memory, disk and CPU**: the limits the server is created with.
- **Egg ID, Docker image and startup command**: copy them from the egg in the panel (Admin, then Nests, then the egg). The egg ID is the number in the egg's address.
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

## 10. Updating

After you change the code (or pull new commits):

```bash
git pull
docker compose up -d --build
```

Your data is in the `billing-data` volume and survives rebuilds. Existing databases are upgraded automatically at start-up.

## 11. Backing up

Your customers, invoices and subscriptions live in one database file inside the volume. Back it up regularly. The volume is named `<folder>_billing-data`, so with the folder called `reviactyl-billing` it is `reviactyl-billing_billing-data`:

```bash
docker run --rm -v reviactyl-billing_billing-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/billing-$(date +%F).tgz -C /data .
```

Store the archive somewhere other than the server.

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
