# License Server — Free VPS Deployment (Oracle Cloud Always Free)

Yeh guide license/credits server ko ek **free** VPS par live karti hai taake aap desktop app
ko `APP_MODE=server` mein doosre users ko bech sakein aur har post par credit spend ho — bypass na ho.

Local desktop app bilkul waisa hi chalta rahega (`APP_MODE=local`); yeh sirf server side hai.

---

## 0) Architecture (1-minute recap)

```
[User ka desktop app]  --APP_MODE=server-->  [Aapka VPS: license-server:8090]
       licenseClient.cjs                          |-- Postgres (users, credits, fb_tokens, post_log)
                                                   |-- FB page token yahin encrypted store hota hai
                                                   |-- /post credit reserve -> Reel publish -> credit deduct
```

FB page ka token **server par** rehta hai (AES-256-GCM encrypted). Client kabhi khud post nahi
kar sakta — har post license-server ke `/post` se guzarta hai jahan credit atomically deduct hoti hai.

---

## 1) Oracle Cloud "Always Free" VPS banayein

1. https://www.oracle.com/cloud/free/ par sign up karein (credit card verify hoti hai, charge nahi hota jab tak "Always Free" resources use karein).
2. **Compute → Instances → Create Instance**.
3. Image: **Ubuntu 22.04**. Shape: **Ampere A1 (ARM, Always Free — up to 4 OCPU / 24 GB RAM)** ya **VM.Standard.E2.1.Micro (x86 Always Free)**.
4. SSH key add karein (apni public key), instance create karein.
5. **Public IP** note kar lein — maan lein `123.45.67.89`.

### Firewall (do jagah kholna zaroori hai)
- **Oracle VCN Security List / NSG**: Ingress rule add karein — Source `0.0.0.0/0`, TCP port **8090** (aur agar HTTPS reverse proxy laga rahe hain to **443**).
- **Ubuntu ka apna firewall**:
  ```bash
  sudo iptables -I INPUT -p tcp --dport 8090 -j ACCEPT
  sudo netfilter-persistent save    # ya: sudo apt install iptables-persistent
  ```
  (Oracle Ubuntu images default mein iptables se locked hoti hain — yeh step miss na karein.)

---

## 2) Server par dependencies install karein

SSH karein: `ssh ubuntu@123.45.67.89`

```bash
# Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git

# PostgreSQL
sudo apt-get install -y postgresql postgresql-contrib
sudo systemctl enable --now postgresql
```

### Postgres DB + user banayein
```bash
sudo -u postgres psql <<'SQL'
CREATE USER fbposter WITH PASSWORD 'ek-strong-password-yahan';
CREATE DATABASE fbposter_saas OWNER fbposter;
GRANT ALL PRIVILEGES ON DATABASE fbposter_saas TO fbposter;
SQL
```
(Schema `db.cjs` khud pehli baar `init()` par bana leta hai — manually tables banane ki zaroorat nahi.)

---

## 3) Code deploy karein

```bash
cd ~
git clone <aapka-repo-url> fb-poster    # ya sirf license-server folder scp karein
cd fb-poster/license-server
npm install --omit=dev
```

### `.env` banayein (yeh commit NAHI hoti)
```bash
cp .env.example .env
nano .env
```
Zaroori values:
```ini
PORT=8090
HOST=0.0.0.0                      # public reachable

PG_HOST=127.0.0.1
PG_PORT=5432                      # VPS ka default Postgres port
PG_USER=fbposter
PG_PASSWORD=ek-strong-password-yahan
PG_DATABASE=fbposter_saas

JWT_SECRET=<openssl rand -hex 32 se generate karein>
JWT_EXPIRES=30d
TOKEN_ENC_KEY=<openssl rand -hex 32 — exactly 64 hex chars>

SIGNUP_FREE_CREDITS=5

# Stripe (Section 5 dekhein)
STRIPE_SECRET_KEY=sk_live_ya_test_xxx
STRIPE_WEBHOOK_SECRET=whsec_xxx
STRIPE_PRICE_100=price_xxx
STRIPE_PRICE_500=price_yyy
STRIPE_PRICE_1000=price_zzz
STRIPE_SUCCESS_URL=https://aapka-domain/billing/success
STRIPE_CANCEL_URL=https://aapka-domain/billing/cancel
```

Secrets generate karne ke liye:
```bash
openssl rand -hex 32    # JWT_SECRET ke liye
openssl rand -hex 32    # TOKEN_ENC_KEY ke liye (64 hex chars = 32 bytes)
```

---

## 4) Process ko hamesha chalta rakhein (PM2 / systemd)

### Option A — PM2 (asaan)
```bash
sudo npm install -g pm2
pm2 start server.cjs --name license-server
pm2 save
pm2 startup            # jo command deta hai use copy-paste karein (reboot par auto-start)
```

### Option B — systemd
```ini
# /etc/systemd/system/license-server.service
[Unit]
Description=FB Poster License Server
After=network.target postgresql.service

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/fb-poster/license-server
ExecStart=/usr/bin/node server.cjs
Restart=always
RestartSec=5
EnvironmentFile=/home/ubuntu/fb-poster/license-server/.env

[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now license-server
sudo systemctl status license-server
```

### Test karein
```bash
curl http://123.45.67.89:8090/health   # ya koi bhi public endpoint
```

---

## 5) Stripe products/prices wire karein

1. Stripe dashboard → **Products** → 3 products banayein: "100 Credits", "500 Credits", "1000 Credits".
2. Har product ka **Price ID** (`price_...`) copy karein.
3. `.env` mein `STRIPE_PRICE_100/500/1000` un real IDs par set karein, phir restart:
   ```bash
   pm2 restart license-server     # ya: sudo systemctl restart license-server
   ```
4. **Webhook**: Stripe → Developers → Webhooks → endpoint add karein
   `https://aapka-domain/billing/webhook` (ya http IP agar HTTPS nahi laga).
   Event: `checkout.session.completed`. Signing secret ko `STRIPE_WEBHOOK_SECRET` mein daalein.

> Note: `billing.cjs` ab pack number (`100/500/1000`) ya raw `price_...` dono accept karta hai —
> front-end `100/500/1000` bhejta hai jo server par asli Stripe price ID mein resolve ho jata hai.

---

## 6) (Recommended) HTTPS + domain — Caddy se 2 minute

Bina HTTPS ke token/password plain HTTP par jayenge. Free domain + auto-TLS ke liye Caddy:
```bash
sudo apt install -y caddy
sudo nano /etc/caddy/Caddyfile
```
```
aapka-domain.com {
    reverse_proxy 127.0.0.1:8090
}
```
```bash
sudo systemctl restart caddy
```
Ab license server `https://aapka-domain.com` par live hai (Caddy khud Let's Encrypt cert le aata hai).

---

## 7) Client (desktop app) ko server-mode par point karein

Jis machine par app chalega, wahan environment set karein (ya `run-poster.cmd` mein add karein):
```bat
set APP_MODE=server
set LICENSE_SERVER_URL=https://aapka-domain.com
node server.cjs
```
- App khulte hi header mein **credits badge** + **Login** button dikhega.
- User signup/login karega → 5 free credits milenge.
- User apna FB page token modal mein paste karke server par connect karega.
- Har video post `/post` se jayega aur **1 credit** deduct hogi. Credit 0 ho to post block (`402 Insufficient credits`).

`APP_MODE` set na karein to app pehle jaisa **local** mode mein chalta hai (koi credit, koi login nahi).

---

## 8) Security checklist (bechne se pehle)

- [ ] `.env` git mein commit **nahi** hui (`.gitignore` mein hai).
- [ ] `JWT_SECRET` aur `TOKEN_ENC_KEY` random hain (example wali dummy values **nahi**).
- [ ] Postgres sirf `127.0.0.1` par listen kar raha hai (public expose na ho).
- [ ] HTTPS laga hua hai (Section 6) — warna passwords/tokens plain jayenge.
- [ ] Stripe webhook signing secret set hai (warna fake purchase inject ho sakta).
- [ ] Oracle VCN + iptables dono mein port khula hai.

---

## Quick reference — kaunsi file kya karti hai

| File | Role |
|------|------|
| `server.cjs` | Express app: `/auth/*`, `/fb/*`, `/post`, `/billing/*` |
| `auth.cjs` | signup/login, bcrypt, JWT, authMiddleware |
| `credits.cjs` | atomic reserve/refund/add credit (double-spend proof) |
| `fbstore.cjs` | FB token encrypt+store, page list, internal getPageToken |
| `fbpublish.cjs` | server-side Reel publish (FB Graph v26.0) |
| `billing.cjs` | Stripe checkout + webhook credit grant |
| `vault.cjs` | AES-256-GCM encrypt/decrypt |
| `db.cjs` | Postgres pool + schema auto-init |
