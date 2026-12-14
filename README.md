# 🤖 Chat Boy AI — a secret chat hiding inside an AI chatbot

Open it and it looks (and acts) like a cute offline AI buddy. Triple-tap the 🤖
logo, enter your shared secret as the "API key", and the same screen becomes a
real end-to-end-encrypted chat with your friend. No links to share — ever.

## How you two use it

1. Agree on ONE secret phrase **in person / by voice** (e.g. `purple mango thunder 42`).
   Longer = stronger. This is both your room and your encryption key.
2. Both open the app → triple-tap the 🤖 logo → type the secret → **Connect**.
3. Compare the **Session code** once (call out `8F3K-Q2LM` to each other). Same code =
   same room, no wrong-password mix-ups.
4. Chat. Your friend's messages arrive looking like bot replies — same bubbles,
   same screen. Tap 🔒 (or just close the tab) to lock back to the decoy.
5. Notifications say only **"Chat Boy AI — You have a new notification"**.
   Tapping one opens the locked decoy screen, never the chat.

## How the secrecy works

| Requirement | Implementation |
|---|---|
| Nobody can read it, not even the server | AES-256-GCM, key = PBKDF2(secret, 210k rounds). Server only stores ciphertext + a room hash. There is no plaintext anywhere outside your two screens. |
| Faster reconnects | Each device caches encrypted message blobs in IndexedDB; reconnect sync sends only missing/edited messages. The cache is reconciled with server history and expires one hour after a message is seen. |
| Unread retention | Unseen messages remain in server RAM until a recipient reads them. The first read starts a one-hour expiry timer; messages are removed after that hour (checked every 30 seconds). Disconnecting does not wipe messages. A server restart still clears all RAM-only history. |
| Room memory safety | The relay holds up to 1,000 messages / 50 MB of ciphertext per room. If full, it rejects a new send with a visible retry state rather than silently evicting unread or unexpired messages. |
| No links | Room ID = `SHA-256("room:" + secret)`. Same secret ⇒ same room, automatically. |
| Discreet notifications | Push payload is a fixed generic string. No sender, no content, no metadata in the notification. |
| Looks like an AI app | Default screen is a working offline chatbot (jokes, facts, time…). The unlock gesture is invisible; the password field is disguised as an "API key". |
| Idle safety | Auto-locks after 5 min idle; the key exists in RAM only and is dropped on lock. |

## Run it

```bash
cd secret-chat
npm install
node server.js
# open http://localhost:3000 (use two browsers/tabs to test both sides)
```

## Persisting room settings

The room-wide Aisha On/Off setting is saved to `aisha-settings.json` inside the server data directory, so it survives process restarts when that directory is on persistent storage. By default the data directory is `./data`; set `DATA_DIR` to a mounted persistent directory on your host if needed. On ephemeral hosts (including Render's free service), the mobile device that last changed the switch also caches the setting in its local storage and restores it when it reconnects—no database is required. The setting may remain at its default until that device reconnects; clearing that device's browser storage also removes its saved copy.

## Put it on the internet (Render, free, ~5 min)

Push notifications require **HTTPS**, so the app needs a permanent home:

1. Push this folder to a GitHub repo (e.g. `chat-boy-ai`).
2. Go to **render.com** → sign in with GitHub → **New → Blueprint** →
   pick the repo → Deploy. (`render.yaml` is already in this folder.)
3. In Render → your service → **Environment**, add these two variables
   (generate your own pair with `node -e "import('web-push').then(w=>console.log(JSON.stringify(w.default.generateVAPIDKeys())))"`):
   - `VAPID_PUBLIC_KEY` = your public key
   - `VAPID_PRIVATE_KEY` = your private key
   - `GEMINI_KEY` = your Google AI Studio key (Aisha's brain — lives only on
     the server, never on any phone)
   - `TELEGRAM_BOT_TOKEN` = bot token (OPTIONAL backup notifications:
     BotFather → /newbot → paste; each human saves their @userinfobot
     id in the app's Family settings and taps START on the bot)
   - ntfy backup needs NO env var and NO account: install the ntfy app →
     subscribe a secret topic → paste the same topic in the app's
     Family settings → Save
   - WhatsApp backup (CallMeBot, free, personal use): WhatsApp the bot
     number shown on callmebot.com — it changes sometimes — the line
     "I allow callmebot to send me messages" → it replies your apikey →
     paste phone (digits with country code, e.g. 91…) + apikey in the
     app's Family settings → Save
   - Email backup (Resend HTTPS API, free): sign up at resend.com with
     your Gmail → API Keys → create one → put RESEND_API_KEY in Render
     env → paste the SAME address in the app's Family settings → Save.
     (Render free blocks SMTP ports, so Gmail SMTP can't work there.)
4. Render gives you a URL like `https://chat-boy-ai.onrender.com`.
   **That's the one link you share with your friend, once.** Done forever.
5. (REQUIRED for Aisha + instant delivery) Stop cold-start sleeps: create a free **UptimeRobot**
   monitor (HTTP, every 5 min) pointing at
   `https://chat-boy-ai.onrender.com/api/health`. This keeps the free
   server awake so messages + notifications are instant, 24/7.

On iPhone, push needs the app **installed to Home Screen** (Share → Add to
Home Screen) on iOS 16.4+. Android works straight from the browser
(Chrome / Samsung Internet).

## Honest limitations

- A weak secret (`1234`, your names) can be brute-forced by anyone holding the
  server data. Use 4+ random words.
- The server host can see *metadata* (when a room is active, IPs) — just never
  the content.
- No protection against someone physically holding your unlocked phone, or a
  compromised browser. Lock (🔒) when done.

## Features

- 🔔 **Push that survives closes** — generic *"You have a new notification"* (no names,
  no content). Tapping it opens the locked decoy. 🔔 bell is an on/off switch;
  🔒 locking never stops notifications. A "Send test notification" button in
  Developer settings verifies it end-to-end.
- 🔄 **Refresh-safe session** — the tab remembers the secret until closed, so a
  refresh reconnects instantly. New/closed tab = locked again.
- ✏️ **Edit** — long-press it → Edit, then revise right in the chat box. No popups.
- ↩️ **Reply** — swipe any bubble sideways (either direction), double-click it, or long-press → Reply. Works on your own messages too.
- ⬇️ **Smart auto-scroll** — sticks to bottom while chatting; a "↓ New messages"
  pill appears when you're reading history.
- **Espresso & paper themes** — warm charcoal dark mode and warm paper light mode with an amber accent. Toggle in the header, remembered per device.
- 🔒 **Quick rejoin** — the 🔒 button stays in the header. Single-tap to lock, triple-tap it to jump straight back into the same room (the tab remembers the secret until closed).
- ✓✓ **Seen receipts** — your messages show *✓ Sent*, flipping to *Seen ✓✓* the moment your friend reads them — synced even if you were offline when they read it.
- **Clean icon set** — Lucide-style SVG icons and a self-hosted Inter font. No emoji buttons.
- **Install banner** — nags (politely, every visit) until the app is installed; silent afterwards. iPhone users get Add-to-Home-Screen guidance (required for iOS notifications).
- **Notification watchdog** — the bell shows the truth (permission-aware, turns red when broken), and a persistent banner with a fix button appears if notifications get blocked or were never allowed.
- **Message timestamps + day dividers** — every bubble shows its time; your status line reads "10:42 PM · Seen".
- **Honest ticks** — Sent → Delivered (server ack) → Seen; failed sends keep your draft instead of eating it.
- **App icon badge + pop sound + vibrate** on new messages.
- **Reconnecting indicator**, **accent picker** (amber/forest/oxblood in Developer settings), **shake-to-lock**, **tap any quote to jump to the original**.
- **Photos** — gallery or camera, auto-compressed, E2E-encrypted, fullscreen viewer with save. Same wipe rules as text.
- **PDF documents** — select multiple PDFs together; each is sent as a separate E2E-encrypted chat attachment (10 MB per PDF) with open and download actions.
- **Voice notes** — one-tap record (120s max), custom player, E2E-encrypted, same wipe rules as text.
