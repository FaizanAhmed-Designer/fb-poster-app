# Installing FB Poster (Windows)

FB Poster is a self-contained app. You do **not** need to install Node.js,
PostgreSQL, or anything else first — the installer includes everything.

## 1. Install
1. Download `FBPoster-Setup-<version>.exe`.
2. Double-click the **`setup.exe`** you downloaded (its real file name looks like `FBPoster-Setup-1.1.0.exe`).
   If Windows SmartScreen appears (the app is not code-signed yet),
   click **More info → Run anyway**.
3. Wait for it to finish. On first run it creates a small private database for
   you automatically — this happens once and takes a few seconds.
4. When it's done, FB Poster opens in your browser at **http://127.0.0.1:8081**.

No administrator rights are needed for the normal install.

## 2. Use it
- Start it any time from the **FB Poster** shortcut (Start Menu or desktop).
- Connect your Facebook pages inside the app (Pages → Connect). Your page tokens
  are stored only on your PC, in your private database.
- To have it start automatically when you sign in, tick "Start FB Poster when I
  sign in" during install, or run **Enable 24-7** later (see below).

## 3. Keep it running 24/7 (optional)
Run **Enable 24-7 (admin)** from the FB Poster Start Menu folder. It asks for
administrator approval once. Choose:
- **At startup** — runs even before you log on (Windows stores your password,
  protected by the OS), or
- **At logon** — no password stored; runs after you sign in.

To turn this off, run **Uninstall 24-7**.

## 4. Your data
Everything you add — connected pages and tokens, queued videos, uploads,
settings, and backups — is stored in `%LOCALAPPDATA%\FBPoster`, **separate from
the program files**.

## 5. Update
Download the new `FBPoster-Setup-<version>.exe` and run it. It replaces the
program files and **keeps all your data**. If the app shows an "update
available" banner, it links to the new installer.

## 6. Uninstall
Uninstall from Windows Settings → Apps → FB Poster. By default your data is
**kept**. You'll be asked whether to also delete your data; choose **No** unless
you want everything gone permanently.

## Troubleshooting
- Run **FB Poster Status** (Start Menu) to see whether the database and app are
  up.
- If the app won't start, look at `%LOCALAPPDATA%\FBPoster\logs\`.
- If the browser page says it can't reach the site right after install, wait a few seconds and press **F5** — the app can take a moment to come up on first launch.
- If FB Poster won't start, open the **Start FB Poster** shortcut from the Start Menu (the automatic background launcher hides its window, so run this to see the full error on screen).

---
### Developers
This project can also be run from source without the installer:
`npm install && npm start` (needs Node 20+ and a PostgreSQL server; set `PG_*`
in a root `.env`). See `RUN-LOCALHOST.md`.
