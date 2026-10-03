> **End users:** install with `setup.exe` instead — see [INSTALL.md](INSTALL.md).
> This page is for running from source (developers).

# FB Poster - Localhost par kaise chalayein

Do modes hain. Dono localhost par ready hain.

---

## MODE 1 — LOCAL (free, khud use karne ke liye)

Ye normal app hai. Aap khud FB token connect karte hain, posting aapke apne
PC se hoti hai. Koi login, koi credit, kuch nahi. Login/credits ka UI apne aap
chhup jata hai.

**Chalane ka tarika:**

1. `start-local.cmd` par double-click karo.
2. Browser mein kholo: http://127.0.0.1:8081
3. Bas. Pehle jaisa hi kaam karega.

---

## MODE 2 — SERVER (bechne ke liye, credits system)

Ye 2 cheezein ek saath chalata hai:

- **License server** (port 8090) — login, credits, Stripe payment, aur FB
  posting server se hoti hai.
- **Desktop app** (port 8081) — user ka UI. Upar login + credits badge dikhta
  hai. Har video post = 1 credit. Bina credit ke post nahi ho sakta (bypass-proof).

**Chalane ka tarika:**

1. `start-server-mode.cmd` par double-click karo.
   - Ek alag window mein license server chalega (8090).
   - Main window mein desktop app chalega (8081).
2. Browser mein kholo: http://127.0.0.1:8081
3. Upar dayein "Login" button dikhega. Signup karo → 5 free credits milte hain.
4. Account modal mein FB token connect karo (server-side).
5. Video queue karo → post hote hi 1 credit kat jayega.
6. Credits khatam? "Buy Credits" se pack khareedo (Stripe).

---

## Zaroori baatein

- **PostgreSQL 5433 par chal raha hona chahiye** (dono DB pehle se maujood hain:
  `fb_poster` local ke liye, `fbposter_saas` server ke liye).
- **Ek waqt mein ek hi mode** chalao. Agar `start-local.cmd` pehle se chal raha
  hai to server-mode chalane se pehle uski window band karo (warna port 8081
  clash karega).
- **Stripe abhi test placeholder hai.** Asli paise lene ke liye Stripe dashboard
  se 3 products banao aur unke `price_...` IDs `license-server\.env` ke
  `STRIPE_PRICE_100/500/1000` mein daalo.
- Online bechne (asli VPS) ke liye: `license-server\DEPLOY.md` follow karo.

---

## Verify hua (localhost test)

| Step | Result |
|------|--------|
| status (login se pehle) | serverMode:true, loggedIn:false, credits:0 |
| signup | 5 free credits mile |
| status (login ke baad) | loggedIn:true, credits:5 |
| me | credits:5 |
| logout | ok |
| local mode | serverMode:false (UI hidden) |

Sab pass.
