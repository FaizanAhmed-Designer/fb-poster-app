# Installing FB Poster (Windows)

FB Poster is a self-contained app. You do **not** need to install Node.js,
PostgreSQL, or anything else first — the installer includes everything.

## 1. Install
1. Download the installer from whoever provided FB Poster — you'll get a single
   setup program.
2. Double-click **`setup.exe`** (its real file name may look like
   `FBPoster-Setup-1.1.0.exe`). If Windows SmartScreen appears (the app is not
   code-signed yet), click **More info → Run anyway**.
3. Wait for it to finish. On first run it creates a small private database for
   you automatically — this happens once and takes a few seconds.
4. When it's done, FB Poster opens in your browser at **http://127.0.0.1:8081**.
   (If the page says it can't connect, wait a few seconds and press **F5** —
   the app can take a moment to come up.)

No administrator rights are needed for the normal install.

## 2. Use it
- Start it any time from the **FB Poster** shortcut (Start Menu, and the desktop
  if you ticked "Create a desktop shortcut").
- A console window stays open while FB Poster runs in the background — **closing
  that window stops the app**.
- Connect your Facebook pages inside the app (Pages → Connect). Your page tokens
  are stored only on your PC, in your private database.
- To start automatically when you sign in, tick **"Start FB Poster when I sign
  in"** during install (no admin rights needed), or set up 24/7 below.

## 3. Keep it running 24/7 (optional)
The simple option is the **"Start FB Poster when I sign in"** box at install time
(starts after you log on; no password stored). For always-on even before you log
on, open the **FB Poster (Enable 24-7)** shortcut from the Start Menu. It asks
for administrator approval once, then you choose:
- **At startup** — runs even before you log on (Windows stores your password,
  protected by the OS), or
- **At logon** — no password stored; runs after you sign in.

To turn 24/7 off, open the **FB Poster (Remove 24-7)** shortcut from the Start Menu.

## 4. Your data
Everything you add — connected pages and tokens, queued videos, uploads,
settings, and backups — is stored in `%LOCALAPPDATA%\FBPoster`, **separate from
the program files**.

## 5. Update
There is **no automatic update**. To update, download the newer installer from
whoever provided FB Poster and run it — it replaces the program files and
**keeps all your data**. You may see an "update available" notice inside the app;
it only means a newer version exists, so get the new installer as above.

## 6. Uninstall
Uninstall from Windows Settings → Apps → FB Poster. By default your data is
**kept**. You'll be asked whether to also delete your data; choose **No** unless
you want everything gone permanently.

## Troubleshooting
- If FB Poster won't start, open the **FB Poster** shortcut from the Start Menu —
  it runs in a console window and prints the exact error (the automatic
  background launcher hides its window, so use this to see what went wrong).
- If the browser can't reach the page right after install, wait a few seconds
  and press **F5**.
- Run **FB Poster Status** (Start Menu) to check whether the database and the app
  are both up.
- Logs live in `%LOCALAPPDATA%\FBPoster\logs\`.
