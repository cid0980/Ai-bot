// Service worker: by default shows the generic decoy title/body.
// If the user explicitly enabled "Show message preview & reply in notifications"
// in Settings, the server sends E2E ciphertext and this worker decrypts it locally
// using the key stored in IndexedDB and attaches an inline reply action.

const NOTIF_DB = 'cb_notif_cfg';
const NOTIF_STORE = 'cfg';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(clients.claim()));

function openCfgDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(NOTIF_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(NOTIF_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readCfg() {
  try {
    const db = await openCfgDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(NOTIF_STORE, 'readonly');
      const r = tx.objectStore(NOTIF_STORE).get('main');
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

function b64d(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64e(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function importRoomKey(keyB64) {
  return crypto.subtle.importKey('raw', b64d(keyB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function decryptMsg(keyB64, ivB64, ctB64) {
  const key = await importRoomKey(keyB64);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(ivB64) }, key, b64d(ctB64));
  return JSON.parse(new TextDecoder().decode(pt));
}

async function encryptMsg(keyB64, obj) {
  const key = await importRoomKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  return { iv: b64e(iv), ct: b64e(ct) };
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let title = 'Chat Boy AI', body = 'You have a new notification';
    let showReply = false;
    let richMeta = null;
    try {
      const d = event.data && event.data.json();
      if (d && d.title) title = String(d.title).slice(0, 60);
      if (d && d.body) body = String(d.body).slice(0, 120);
      if (d && d.rich && d.iv && d.ct) {
        const cfg = await readCfg();
        if (!cfg) {
          body += ' [dbg: no cfg]';
        } else if (!cfg.enabled || !cfg.keyB64) {
          body += ' [dbg: no key]';
        } else if (d.roomId && cfg.roomId !== d.roomId) {
          body += ' [dbg: room mismatch]';
        } else {
          try {
            const obj = await decryptMsg(cfg.keyB64, d.iv, d.ct);
            if (obj && typeof obj.t === 'string' && obj.t.trim()) {
              title = d.sender ? String(d.sender).slice(0, 40) : 'Chat Boy AI';
              body = obj.t.trim().slice(0, 220);
              showReply = true;
              richMeta = { roomId: cfg.roomId, subId: cfg.subId, senderName: cfg.senderName || '' };
            } else {
              body += ' [dbg: empty text]';
            }
          } catch (err) {
            body += ' [dbg: decrypt ' + (err && err.name ? err.name : 'err') + ']';
          }
        }
      }
    } catch {}
    // Already looking at the chat? Don't buzz — the message is on screen.
    try {
      const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (wins.some(w => w.focused)) return;
    } catch {}
    try {
      const cur = (typeof navigator.getAppBadge === 'function') ? await navigator.getAppBadge() : 0;
      await navigator.setAppBadge(cur + 1);
    } catch {}
    const opts = {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [180, 80, 180, 80, 320],
      renotify: true,
      data: { url: '/', richMeta },
      ...(showReply ? { actions: [{ action: 'reply', type: 'text', title: 'Reply', placeholder: 'Write a reply...' }] } : {}),
    };
    try {
      await self.registration.showNotification(title, opts);
    } catch {
      try { await self.registration.showNotification(title, { body }); } catch {}
    }
  })());
});

// Inline reply sends encrypted message directly; tapping the notification opens the decoy screen, locked.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  if (event.action === 'reply' && event.reply && event.reply.trim()) {
    event.waitUntil((async () => {
      try {
        const cfg = await readCfg();
        if (!cfg || !cfg.enabled || !cfg.keyB64 || !cfg.roomId || !cfg.subId) return;
        const text = event.reply.trim().slice(0, 2000);
        const enc = await encryptMsg(cfg.keyB64, { t: text, ...(cfg.senderName ? { sender: cfg.senderName } : {}) });
        const id = (self.crypto && self.crypto.randomUUID) ? self.crypto.randomUUID() : ('sw-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10));
        await fetch('/api/sw-reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: cfg.roomId, subId: cfg.subId, id, iv: enc.iv, ct: enc.ct, sender: cfg.senderName || '' }),
        });
      } catch {}
    })());
    return;
  }
  event.waitUntil((async () => {
    try { await navigator.clearAppBadge(); } catch {}
    const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) if (c.url === self.registration.scope) return c.focus();
    return clients.openWindow('/');
  })());
});
