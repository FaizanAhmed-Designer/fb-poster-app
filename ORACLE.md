# Oracle Cloud Always Free — 24/7 deployment

This is the supported production path for an always-on FB Poster: one Ubuntu ARM VM,
three containers (PostgreSQL, the app, Caddy), automatic TLS, nightly backups and a
watchdog. Videos live on the VM's persistent volume (`FBPOSTER_STORAGE=disk`);
Cloudinary remains an option for platforms without a volume.

> The compose stack and scripts are checked by `test/oracledeploy.test.cjs` and
> `bash -n`. Docker is not installed on the development PC, so the live checks in
> `deploy/oracle/verify.sh` are the ones to run on the VM after the first boot.

## What you need

- An Oracle Cloud account (Always Free is enough, with one caveat in §12).
- A domain name, **or** the free `sslip.io` name that follows your reserved public IP
  (`203.0.113.10.sslip.io`). Let's Encrypt issues certificates for both.
- An SSH client and about 20 minutes.

## 1. Create the VM

Console → Compute → Instances → **Create instance**.

| Field | Value |
|---|---|
| Image | Canonical Ubuntu 24.04 (aarch64) |
| Shape | `VM.Standard.A1.Flex` — 2 OCPU / 12 GB (or 1 OCPU / 6 GB, see §12) |
| Boot volume | 100 GB (Always Free includes 200 GB total) |
| Public IP | **Reserved** public IPv4 (an ephemeral IP changes on stop/start and breaks DNS) |
| SSH key | your public key |

If creation fails with **"Out of host capacity"**, try the other availability domain,
the 1 OCPU / 6 GB shape, or retry later. This is an Oracle capacity limit, not a
configuration mistake.

To let the retry run itself, open **Cloud Shell** (the terminal icon in the console
top right, where the `oci` CLI is already installed and authenticated) and run:

```bash
bash deploy/oracle/launch-instance.sh
```

It creates the instance itself, rotating over the availability domains until an
ARM host frees up, and reserves the public IP so it survives a stop/start. Run it
from a clone of this repository, or paste the script (Cloud Shell has no checkout
yet); `DRY_RUN=1` prints what it would run without creating anything.

## 2. Open the ports — both firewalls

**OCI Security List** (Networking → VCN → Security Lists → default):

| Direction | Port | Source |
|---|---|---|
| Ingress | 22 | your IP only |
| Ingress | 80 | `0.0.0.0/0` (Let's Encrypt HTTP challenge) |
| Ingress | 443 | `0.0.0.0/0` |
| Egress | all | `0.0.0.0/0` |

Oracle's Ubuntu image also ships an iptables `REJECT` rule. `install.sh` (§6) inserts
ACCEPT rules for 80/443 before it and saves them with `netfilter-persistent`. Opening
only the Security List is the classic "DNS is right but the certificate never issues"
mistake.

PostgreSQL (5432) and the app port (8081) must stay closed. The compose file publishes
8081 on `127.0.0.1` only, and never publishes 5432.

## 3. Point DNS at the VM

Create an `A` record for the hostname you will use, e.g. `fb.example.com` → reserved IP.
Or skip DNS entirely and use `<reserved-ip>.sslip.io`; the wildcard DNS resolves to your
IP automatically.

Check before starting Caddy:

```bash
dig +short fb.example.com    # must print the reserved IP
```

## 4. Put the code on the VM

Push this branch to your own fork and clone it, or copy a bundle (the checkout on the
development PC has no working remote):

```bash
# on the PC, from the repository root
git bundle create fb-poster.bundle --all
scp fb-poster.bundle ubuntu@<ip>:

# on the VM
sudo mkdir -p /opt/fb-poster && sudo chown "$USER" /opt/fb-poster
git clone ~/fb-poster.bundle /opt/fb-poster
cd /opt/fb-poster && git checkout agent/oracle-always-free

# The clone's origin is the bundle file, so updates would have nowhere to pull from.
# Point it at the real repository (push the branch there first). A private repo needs
# a read-only deploy key or a fine-grained token in the git credential helper.
git remote set-url origin https://github.com/<you>/fb-poster-app.git
```

`update.sh` refuses to run while origin is a local path.

## 5. Configure the environment

```bash
cd /opt/fb-poster
cp deploy/oracle/.env.example deploy/oracle/.env
chmod 600 deploy/oracle/.env
mkdir -p deploy/oracle/inbox

openssl rand -hex 24     # POSTGRES_PASSWORD (URL-safe: it goes inside DATABASE_URL)
openssl rand -base64 24  # PUBLIC_PASSWORD (the app's HTTP Basic password)
nano deploy/oracle/.env
```

Fill at minimum `DOMAIN`, `POSTGRES_PASSWORD`, `PUBLIC_PASSWORD`. Keep
`FBPOSTER_STORAGE=disk`. `TZ` sets the process timezone; each page keeps its own.

## 6. Install Docker, open the guest firewall, start

```bash
cd /opt/fb-poster
sudo bash deploy/oracle/install.sh

cd deploy/oracle
docker compose up -d --build     # first build takes 2–4 minutes on ARM
docker compose ps                # db, app and caddy should become healthy
```

Watch the first boot if anything looks wrong:

```bash
docker compose logs -f app
```

The app refuses to start with exit **4** if it is bound publicly without
`PUBLIC_PASSWORD`, and exit **5** if the storage choice is unusable. Both are deliberate.

## 7. Verify the deployment

```bash
bash verify.sh
```

It checks the env file, all three containers, PostgreSQL, the schema version, writable
storage, free disk, HTTPS, `/ready`, and that `/api/queue` is 401 anonymously and 200 with
the password. Fix anything it reports before trusting the instance.

## 8. First login

Open `https://<DOMAIN>` and enter `PUBLIC_USER` / `PUBLIC_PASSWORD`. Then:

1. **Settings → AI** if you want automatic captions (or set `GROQ_API_KEY` in `.env`).
2. **Notifications** — Discord, Slack or Telegram. There is no email channel.
3. **Connect a Facebook page** and confirm the token is valid.
4. Upload one short video, schedule it a few minutes ahead, and watch it post.

## 9. Moving an existing install

Accounts, pages, settings, queue rows and `posted_log` (the duplicate shield) all live in
PostgreSQL. Copy the database, then the videos.

```bash
# 1. on the old machine: a plain SQL dump, compatible across minor versions
pg_dump -h 127.0.0.1 -p 5433 -U outreachpro -d fb_poster --no-owner --no-privileges -f fb_poster.sql
#    (use the pg_dump that ships with that installation if it is not on PATH)

# 2. copy it to the VM, then restore into the container BEFORE the app starts writing
scp fb_poster.sql ubuntu@<ip>:/opt/fb-poster/
cd /opt/fb-poster/deploy/oracle
docker compose stop app
docker compose exec -T db psql -U fbposter -d postgres \
  -c 'drop database if exists fb_poster;' -c 'create database fb_poster owner fbposter;'
docker compose exec -T db psql -U fbposter -d fb_poster < /opt/fb-poster/fb_poster.sql
docker compose start app
```

If the dump came from a newer PostgreSQL major than 15, restore it into a matching
`postgres:16`/`17` image instead (and keep `pg_dump` and the server on the same major).

Videos:

```bash
# on the PC
scp -r "D:\path\to\videos" ubuntu@<ip>:/opt/fb-poster/deploy/oracle/inbox/
```

Then, in the app, point each page's sync folder at `/data/inbox/<folder>` and run a
folder sync. It matches files by content hash and re-links the existing queue rows, so
the schedule and captions survive. Rows whose file never arrives stay visible as
*file missing* and can be removed with the queue's bulk action.

`tools/migrate-data.cjs --source-env old.env --target-env new.env --apply` remains the
right tool when the VM can reach both databases directly.

## 10. Backups

`backup.sh` runs `pg_dump` inside the database container, gzips it, verifies the archive,
encrypts it when `BACKUP_PASSPHRASE` is set, writes mode 600, copies it off the VM when
`BACKUP_REMOTE` is set, and deletes local dumps older than 7 days. A dump contains
Facebook page tokens — treat it like the `.env`.

Encryption matters because the off-box copy sits in someone else's storage. Keep the
passphrase in a password manager: `.env` alone dies with the VM.

```bash
# once, as root (the user that owns the crontab); install.sh already installs rclone
rclone config                    # create a remote, e.g. "r2" for Cloudflare R2
rclone lsd r2:                   # proves the remote works

# deploy/oracle/.env
# BACKUP_PASSPHRASE: openssl rand -base64 32   (store it in a password manager)
# BACKUP_REMOTE:     r2:fb-poster-backups      (the bucket must already exist)
```

The encrypted file is `fb_poster-<stamp>.sql.gz.enc`. The plaintext is deleted only after
the ciphertext decrypts back through `gzip -t`, so a truncated write cannot destroy the
last good copy. Without `BACKUP_PASSPHRASE` the old plaintext `.sql.gz` behaviour is kept;
`verify.sh` fails until encryption and an off-box target are configured.

```bash
crontab -e
# nightly database
15 3 * * * /opt/fb-poster/deploy/oracle/backup.sh >> /var/log/fb-poster-backup.log 2>&1
# watchdog every 5 minutes
*/5 * * * * /opt/fb-poster/deploy/oracle/watchdog.sh >> /var/log/fb-poster-watchdog.log 2>&1
```

Restore drill (do it once before you need it). Encrypted dump:

```bash
cd /opt/fb-poster/deploy/oracle
docker compose stop app
docker compose exec -T db psql -U fbposter -d postgres \
  -c 'drop database if exists fb_poster;' -c 'create database fb_poster owner fbposter;'
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in ../../backups/fb_poster-<stamp>.sql.gz.enc \
  | gunzip -c | docker compose exec -T db psql -U fbposter -d fb_poster
docker compose start app
bash verify.sh
```

A plaintext dump uses `gunzip -c ../../backups/fb_poster-<stamp>.sql.gz | ...` instead.
`scp` to another machine is an acceptable off-box target; the point is that at least one
copy leaves this disk.

## 11. Updates

```bash
cd /opt/fb-poster
bash deploy/oracle/update.sh
```

It backs up first, pulls `--ff-only`, rebuilds only the app image, restarts, and waits
for `/ready`. If readiness never arrives it prints the last 80 log lines and exits 1;
the previous image is still on disk.

## 12. Keeping it alive

**Docker restarts a crashed container, not a hung one.** That is why the watchdog exists:
three failed `/ready` probes (about 15 minutes) trigger `docker compose restart app`, and
three failed `https://DOMAIN/health` probes restart Caddy — a hung proxy looks like a dead
app from the outside while the app is healthy.

Optional dead-man's switch: create a check at healthchecks.io, put its ping URL in
`.env` as `HEALTHCHECKS_PING_URL`, and let the watchdog ping it. The external service
alerts when pings stop — which is exactly the failure a local watchdog cannot report.

**Always Free idle reclamation.** Oracle defines an Always Free A1 instance as idle when,
over 7 days, p95 CPU is under 20%, network is under 20%, *and* mean memory is under 20%
of the shape. This app is idle most of the day, so a 2 OCPU / 12 GB instance can qualify.
It is not a guarantee of 24/7. Two honest options:

1. **Upgrade the account to Pay-As-You-Go** and stay inside the Always Free limits. This
   is the reliable option; free resources stay free, and a budget alert catches overage.
2. **Stay Always Free and use 1 OCPU / 6 GB.** Normal memory use (Node, PostgreSQL,
   Caddy) is then a larger share of the VM and usually stays above the 20% memory line.
   Keep backups off the VM regardless — they are what make a reclaim survivable.

Useful checks:

```bash
docker compose ps
docker compose logs --tail=100 app
curl -u "$PUBLIC_USER:$PUBLIC_PASSWORD" https://$DOMAIN/api/health | python3 -m json.tool
df -h /
docker stats --no-stream
docker system df
```

## 13. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Out of host capacity` | A1 capacity in that AD | another AD, 1/6 shape, retry (`deploy/oracle/launch-instance.sh` retries for you) |
| Caddy cannot get a certificate | DNS not pointing at the IP, or 80 blocked | `dig +short $DOMAIN`; Security List; `sudo iptables -L INPUT -n` |
| 502 from Caddy | app not healthy yet or crashed | `docker compose logs app`; `docker compose ps` |
| app exits 4 | public bind with no `PUBLIC_PASSWORD` | set it in `.env`, `docker compose up -d` |
| app exits 5 | storage misconfigured | `FBPOSTER_STORAGE=disk` needs an absolute writable `UPLOAD_DIR` |
| cannot connect to database | wrong password with `@`, `:`, `/` | use `openssl rand -hex 24`, or percent-encode the password |
| disk fills up | old uploads/frames/backups | lower `delete_after_post`, run retention, check `backups/` |
| container "unhealthy" but running | a slow query or DB restart | `docker compose restart app`; watchdog does this after 3 strikes |
| instance stopped unexpectedly | Always Free idle reclamation | restore from backup on a new VM; see §12 |
| `pg_dump: command not found` | custom image lost the client | keep `postgresql-client` in the Dockerfile |

## 14. Security notes

- Basic auth is the only gate. It is safe here **because Caddy terminates TLS**; never
  publish 8081 or 5432 to the internet to "check something quickly".
- Restrict SSH (22) to your own IP in the Security List.
- `.env` is mode 600; backups are mode 600. Both contain Facebook page tokens: set
  `BACKUP_PASSPHRASE` so dumps are encrypted, and keep the passphrase off this VM.
  Rotate `PUBLIC_PASSWORD` if it leaks and re-run `docker compose up -d`.
- The app runs as the unprivileged `node` user, read-only except `/data` and `/tmp`, with
  all capabilities dropped.
- Keep the host patched: `sudo apt-get update && sudo apt-get upgrade -y` (or enable
  unattended-upgrades), then `docker compose up -d --build` if the base image changed.

## 15. File map

| File | Purpose |
|---|---|
| `docker-compose.yml` | db + app + caddy, volumes, healthchecks, log caps |
| `Caddyfile` | TLS, security headers, reverse proxy, access log |
| `.env.example` | every setting the stack reads |
| `install.sh` | Docker + guest firewall (run once) |
| `backup.sh` | nightly verified `pg_dump`, encrypted, optional rclone upload, 7-day retention |
| `watchdog.sh` | restarts a hung app, warns on low disk, optional external ping |
| `update.sh` | backup → pull → rebuild → readiness gate |
| `verify.sh` | post-deploy checks |
| `launch-instance.sh` | retries the A1 launch until OCI has host capacity (run in Cloud Shell) |
| `inbox/` | host directory mounted at `/data/inbox` for SFTP imports |
