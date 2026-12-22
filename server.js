// ─────────────────────────────────────────────────────────────
// Chat Boy AI — server
// A relay that can NEVER read the chat: it only ever sees room IDs
// (a hash) and AES-encrypted blobs. (One exception: Aisha's brain —
// phones send it readable prompts transiently, never logged or stored,
// because Gemini cannot read ciphertext.)
// Messages live in RAM only; unread messages stay until first seen, then
// expire one hour later. A restart clears everything instantly.
// ─────────────────────────────────────────────────────────────
import express from 'express';
import { WebSocketServer } from 'ws';
import webpush from 'web-push';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });

// ── VAPID keys for Web Push.
// On hosts with ephemeral disks (Render free), keys MUST come from env vars —
// otherwise every restart generates new keys and kills existing subscriptions.
// Locally / on a VPS, they're auto-generated once and stored in data/vapid.json.
const vapidPath = path.join(DATA, 'vapid.json');
let vapid;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  console.log('Using VAPID keys from environment');
} else if (fs.existsSync(vapidPath)) {
  vapid = JSON.parse(fs.readFileSync(vapidPath, 'utf8'));
} else {
  vapid = webpush.generateVAPIDKeys();
  fs.writeFileSync(vapidPath, JSON.stringify(vapid));
  console.log('Generated new VAPID keys');
}
webpush.setVapidDetails('mailto:hello@chatboy.local', vapid.publicKey, vapid.privateKey);

// ── Push subscriptions (persisted so notifications survive restarts).
// Shape: { roomId: [ { subId, subscription } ] } — no names, no content. ──
const subsPath = path.join(DATA, 'subs.json');
let subs = {};
try { subs = JSON.parse(fs.readFileSync(subsPath, 'utf8')); } catch { /* first run */ }
const saveSubs = () => fs.writeFileSync(subsPath, JSON.stringify(subs));

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/vapid-public-key', (req, res) => res.json({ key: vapid.publicKey }));

// Health check (Render + cron-job.org keep-alive pings this)
app.get('/api/health', (req, res) => res.json({ ok: true, rooms: rooms.size }));

app.post('/api/subscribe', (req, res) => {
  const { roomId, subId, subscription } = req.body || {};
  const tgId = (/^\d{5,20}$/.test((req.body && req.body.tgId) || '')) ? req.body.tgId : null; // optional telegram backup id
  const ntf = (/^[A-Za-z0-9_-]{8,64}$/.test((req.body && req.body.ntf) || '')) ? req.body.ntf : null; // optional ntfy backup topic
  const waPhone = String((req.body && req.body.waPhone) || '').replace(/^\+/, '');
  const waKey = String((req.body && req.body.waKey) || '');
  const wa = (/^\d{10,15}$/.test(waPhone) && /^[A-Za-z0-9_-]{4,64}$/.test(waKey)) ? { phone: waPhone, key: waKey } : null; // optional whatsapp backup
  const em = (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String((req.body && req.body.em) || '').trim())) ? String(req.body.em).trim().slice(0, 80) : null; // optional email backup
  const richNotif = req.body && req.body.richNotif === true;
  if (!roomId || !/^[a-f0-9]{64}$/.test(roomId) || !subId || !subscription?.endpoint) {
    return res.status(400).json({ error: 'bad request' });
  }
  subs[roomId] = (subs[roomId] || []).filter(s => s.subId !== subId);
  subs[roomId].push({ subId, subscription, tgId, ntf, wa, em, richNotif });
  saveSubs();
  console.log(`[push] subscribed ${subId.slice(0, 6)}… to room ${roomId.slice(0, 8)}… (${subs[roomId].length} device(s), rich=${richNotif})`);
  res.json({ ok: true, subId, hasTg: !!tgId, hasNtf: !!ntf, hasWa: !!wa, hasEm: !!em, richNotif });
});

// Allows the service worker to send an already-encrypted reply directly from a notification.
app.post('/api/sw-reply', (req, res) => {
  const { roomId, subId, id, iv, ct, sender } = req.body || {};
  if (!roomId || !/^[a-f0-9]{64}$/.test(roomId) || typeof iv !== 'string' || typeof ct !== 'string') {
    return res.status(400).json({ error: 'bad request' });
  }
  const safeSubId = (typeof subId === 'string' && subId.trim()) ? subId.trim() : 'android-apk';
  // Allow both opted-in Web Push subscriptions and native Android APK inline replies
  // (which use the same room-derived AES-GCM encryption and roomId).
  if (ct.length > 20000) return res.status(413).json({ error: 'too-large' });
  const r = getRoom(roomId);
  const msgId = (typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id)) ? id : crypto.randomUUID();
  const msg = { id: msgId, from: safeSubId, iv, ct, ts: Date.now(), seenBy: [] };
  if (!r.messages.some(x => x.id === msgId)) {
    const storedChars = r.messages.reduce((n, x) => n + (x.ct || '').length, 0);
    if (r.messages.length >= MAX_ROOM_MESSAGES || storedChars + ct.length > MAX_ROOM_CIPHER) {
      return res.status(507).json({ error: 'room-full' });
    }
    r.messages.push(msg);
  }
  // When replying from a notification, mark the other person's earlier messages as seen
  // (just like WhatsApp: replying proves you read them).
  const newlySeen = [];
  for (const prev of r.messages) {
    if (prev.id === msgId || prev.from === safeSubId) continue;
    prev.seenBy = Array.isArray(prev.seenBy) ? prev.seenBy : [];
    if (!prev.seenBy.includes(safeSubId)) {
      prev.seenBy.push(safeSubId);
      newlySeen.push(prev.id);
    }
  }
  for (const c of r.clients) {
    if (c.readyState === 1) {
      if (newlySeen.length) c.send(JSON.stringify({ type: 'seen', ids: newlySeen, by: safeSubId }));
      c.send(JSON.stringify({ type: 'msg', message: msg }));
    }
  }
  const safeSender = (typeof sender === 'string' && /^[A-Za-z ]{1,24}$/.test(sender.trim())) ? sender.trim() : '';
  notifyRoom(roomId, safeSubId, false, safeSender, msg).catch(() => {});
  res.json({ ok: true, id: msgId });
});

app.post('/api/unsubscribe', (req, res) => {
  const { roomId, subId } = req.body || {};
  if (subs[roomId]) subs[roomId] = subs[roomId].filter(s => s.subId !== subId);
  saveSubs();
  res.json({ ok: true });
});

// Sends a real push to EVERY subscription in the room (including the sender)
// so users can verify notifications work. Generic text only, like all pushes.
app.post('/api/test-push', async (req, res) => {
  const { roomId } = req.body || {};
  if (!roomId || !/^[a-f0-9]{64}$/.test(roomId)) return res.status(400).json({ error: 'bad request' });
  await notifyRoom(roomId, '__nobody__', true);
  res.json({ ok: true, targets: (subs[roomId] || []).length });
});

// ── Aisha's brain (server proxy). The Gemini key lives ONLY here (Render env
// var), never on any phone. Phones POST the prompt they built from decrypted
// chat; the server asks Gemini and returns the reply text or a reason.
const AISHA_MODELS_SRV = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const AISHA_SAFE_SRV = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT']
  .map(c => ({ category: 'HARM_CATEGORY_' + c, threshold: 'BLOCK_ONLY_HIGH' }));

const GEMINI_KEY = (process.env.GEMINI_KEY || '').trim(); // env pastes often smuggle whitespace — clients always trimmed
console.log('[aisha] brain key:', GEMINI_KEY ? `configured (len ${GEMINI_KEY.length})` : 'MISSING — set GEMINI_KEY env var');

app.get('/api/aisha-status', (req, res) => res.json({ ok: !!GEMINI_KEY }));

app.post('/api/aisha', async (req, res) => {
  const key = GEMINI_KEY;
  if (!key) return res.json({ ok: false, reason: 'no key' });
  const prompt = (req.body && req.body.prompt) || '';
  if (typeof prompt !== 'string' || prompt.length < 4 || prompt.length > 6000) {
    return res.json({ ok: false, reason: 'bad prompt' });
  }
  let reason = 'unreachable';
  const body = JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 120, temperature: 0.9 }, safetySettings: AISHA_SAFE_SRV });
  for (const m of AISHA_MODELS_SRV) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 25000);
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent?key=' + encodeURIComponent(key), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: ctl.signal });
      clearTimeout(to);
      if (!r.ok) { try { const je = await r.json(); reason = r.status + ' ' + (((je || {}).error || {}).message || ''); } catch { reason = String(r.status); } continue; }
      const j = await r.json();
      const cand0 = ((j.candidates || [])[0] || {});
      const parts = ((cand0.content || {}).parts || []);
      const txt = (parts.map(p => p.text || '').join('') || '').trim();
      if (txt) return res.json({ ok: true, text: txt.slice(0, 300) });
      const blocked = (((j.promptFeedback || {}).blockReason) || ((cand0.finishReason && cand0.finishReason !== 'STOP') ? cand0.finishReason : '') || '');
      reason = 'filtered' + (blocked ? ' ' + blocked : '');
    } catch { reason = reason || 'unreachable'; }
  }
  console.log('[aisha] brain failed:', reason.slice(0, 80));
  res.json({ ok: false, reason: reason.slice(0, 120) });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`Chat Boy AI up on port ${PORT}`)
);

// ── Realtime relay. RAM only — a restart wipes every room instantly. ──
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 40_000_000 });
const rooms = new Map(); // roomId -> { clients:Set, messages:[], wipeTimer }
const aishaSettings = new Map(); // roomId -> persisted room-wide Aisha toggle
const aishaSettingsPath = path.join(DATA, 'aisha-settings.json');
try {
  const saved = JSON.parse(fs.readFileSync(aishaSettingsPath, 'utf8'));
  for (const [id, enabled] of Object.entries(saved)) {
    if (/^[a-f0-9]{64}$/.test(id) && typeof enabled === 'boolean') aishaSettings.set(id, enabled);
  }
} catch { /* first run or no settings file yet */ }
function saveAishaSettings() {
  const tmp = aishaSettingsPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(aishaSettings)));
  fs.renameSync(tmp, aishaSettingsPath); // atomic replace, so a crash cannot leave half-written JSON
}

// Unread messages stay available until a recipient reads them. The one-hour
// expiry clock starts at that first read, not at send time.
const MAX_AGE = 60 * 60 * 1000;
const MAX_ROOM_MESSAGES = 1000;
const MAX_ROOM_CIPHER = 50_000_000;
function sweep(r) {
  const now = Date.now();
  r.messages = r.messages.filter(m => !m.seenAt || now - m.seenAt < MAX_AGE);
}
function expireOldMessages() {
  for (const [roomId, r] of rooms) {
    const before = r.messages.length;
    sweep(r);
    if (r.messages.length !== before) {
      const payload = JSON.stringify({ type: 'prune', ids: r.messages.map(m => m.id) });
      for (const c of r.clients) if (c.readyState === 1) c.send(payload);
      if (!r.clients.size && !r.messages.length) rooms.delete(roomId);
    }
  }
}
const expiryTimer = setInterval(expireOldMessages, 30_000);
if (expiryTimer.unref) expiryTimer.unref();

function getRoom(id) {
  if (!rooms.has(id)) rooms.set(id, { clients: new Set(), messages: [], wipeTimer: null, aishaEnabled: aishaSettings.get(id) ?? true });
  return rooms.get(id);
}

function broadcastPresence(roomId) {
  const r = rooms.get(roomId);
  if (!r) return;
  const payload = JSON.stringify({ type: 'presence', online: r.clients.size });
  for (const c of r.clients) if (c.readyState === 1) c.send(payload);
}

// ── FCM HTTP v1 (native Android APK closed-app push, zero extra deps) ──
const FCM_FILE = path.join(__dirname, 'fcm.json');
let fcmTokens = {};
try { fcmTokens = JSON.parse(fs.readFileSync(FCM_FILE, 'utf8')); } catch {}
function saveFcm() { try { fs.writeFileSync(FCM_FILE, JSON.stringify(fcmTokens)); } catch {} }

let _fcmSa = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    _fcmSa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  }
} catch (e) { console.warn('[fcm] invalid FIREBASE_SERVICE_ACCOUNT:', e.message); }

let _fcmAccess = { token: '', exp: 0 };
function b64url(s) { return Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
async function getFcmAccessToken() {
  if (!_fcmSa) return null;
  const now = Math.floor(Date.now() / 1000);
  if (_fcmAccess.token && _fcmAccess.exp > now + 60) return _fcmAccess.token;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: _fcmSa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: _fcmSa.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(header + '.' + claim);
  const sig = signer.sign(_fcmSa.private_key, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const resp = await fetch(_fcmSa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claim}.${sig}` })
  });
  const data = await resp.json();
  if (!data.access_token) throw new Error('FCM OAuth failed: ' + JSON.stringify(data));
  _fcmAccess = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return _fcmAccess.token;
}

app.post('/api/fcm-register', (req, res) => {
  const { roomId, subId, token } = req.body || {};
  if (!roomId || !token) return res.status(400).json({ error: 'missing fields' });
  const list = (fcmTokens[roomId] = fcmTokens[roomId] || []).filter(x => x.token !== token && (!subId || x.subId !== subId));
  list.push({ subId: String(subId || ''), token: String(token), ts: Date.now() });
  fcmTokens[roomId] = list.slice(-20);
  saveFcm();
  console.log(`[fcm] registered ${String(subId || '').slice(0, 6)}… in room ${String(roomId).slice(0, 8)}… (${fcmTokens[roomId].length} device(s))`);
  res.json({ ok: true });
});

async function sendFcmToRoom(roomId, exceptSubId, force, sender, previewMsg, othersOnline) {
  if (!_fcmSa) return 0;
  const list = fcmTokens[roomId] || [];
  if (!list.length) return 0;
  const canEnc = previewMsg && !previewMsg.kind && previewMsg.iv && previewMsg.ct && previewMsg.ct.length <= 3000;
  if (!canEnc) return 0;
  let accessToken;
  try { accessToken = await getFcmAccessToken(); } catch (e) { console.warn('[fcm] auth err:', e.message); return 0; }
  const url = `https://fcm.googleapis.com/v1/projects/${_fcmSa.project_id}/messages:send`;
  let sent = 0;
  for (const entry of list) {
    if (entry.subId && entry.subId === exceptSubId) continue;
    if (!force && entry.subId && othersOnline.has(entry.subId)) continue;
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: entry.token,
            android: { priority: 'HIGH' },
            data: { sender: String(sender || ''), iv: String(previewMsg.iv), ct: String(previewMsg.ct), roomId: String(roomId) }
          }
        })
      });
      if (r.ok) { sent++; console.log(`[fcm] sent to ${entry.subId.slice(0, 6)}…`); }
      else {
        const body = await r.text();
        console.warn(`[fcm] FAILED status=${r.status} ${body.slice(0, 120)}`);
        if (r.status === 404 || body.includes('UNREGISTERED')) {
          fcmTokens[roomId] = fcmTokens[roomId].filter(x => x.token !== entry.token);
          saveFcm();
        }
      }
    } catch (e) { console.warn('[fcm] fetch err:', e.message); }
  }
  return sent;
}

// Default: sender label only (Daddy/Mommy/Aisha) — never content (E2E).
// If a device explicitly opted into richNotif, send ciphertext so its service worker
// can decrypt locally and offer inline reply (server still never sees plaintext).
async function notifyRoom(roomId, exceptSubId, force = false, sender = '', previewMsg = null) {
  const list = subs[roomId] || [];
  const room = rooms.get(roomId);
  const othersOnline = new Set();
  if (room) for (const c of room.clients) { if (c.readyState === 1 && c._subId && c._subId !== exceptSubId && c._vis === true) othersOnline.add(c._subId); } // LOOKING only — backgrounded still gets pushed
  const online = othersOnline.size > 0;
  let sent = 0;
  // Fire FCM pushes for native Android APK devices (works even when app is fully closed)
  sendFcmToRoom(roomId, exceptSubId, force, sender, previewMsg, othersOnline).catch(() => {});
  if (!list.length) { console.log(`[push] room ${roomId.slice(0, 8)}… has no web subscriptions`); return { sent: 0, online }; }
  const baseObj = { title: 'Chat Boy AI', body: sender ? sender + ' sent a message' : 'You have a new notification' };
  const basePayload = JSON.stringify(baseObj);
  const canRich = previewMsg && !previewMsg.kind && previewMsg.iv && previewMsg.ct && previewMsg.ct.length <= 3000;
  for (const s of list) {
    if (s.subId === exceptSubId) continue;
    if (!force && othersOnline.has(s.subId)) continue; // already looking at the chat
    const isRich = !!(s.richNotif && canRich);
    const payload = isRich
      ? JSON.stringify({ ...baseObj, rich: true, sender: sender || '', roomId, subId: s.subId, msgId: previewMsg.id, iv: previewMsg.iv, ct: previewMsg.ct })
      : basePayload;
    try {
      await webpush.sendNotification(s.subscription, payload, { urgency: 'high' }); // high-priority FCM: wakes dozing/Oppo phones instead of batching on open
      sent++;
      console.log(`[push] sent to ${s.subId.slice(0, 6)}… in room ${roomId.slice(0, 8)}… (rich=${isRich})`);
    } catch (e) {
      console.warn(`[push] FAILED to ${s.subId.slice(0, 6)}… status=${e.statusCode} ${e.body || e.message || ''}`);
      // 403 = keys rotated or revoked, 404/410 = subscription dead. All three
      // mean "will never work again" — drop it; the client re-subscribes
      // automatically on every unlock.
      if ([403, 404, 410].includes(e.statusCode)) {
        subs[roomId] = subs[roomId].filter(x => x.subId !== s.subId);
        saveSubs();
      }
    }
  }
  return { sent, online };
}

// Email backup via Resend's HTTPS API. (Render free blocks outbound SMTP —
// Gmail's 465 AND 587 both time out on every try — but HTTPS rides the same
// healthy channel as web push.) Owner signs up at resend.com with their
// Gmail, creates an API key → RESEND_API_KEY in Render env. Free tier sends
// from onboarding@resend.dev to the account's own address — exactly our
// self-notify case. Same skip rules, generic text, failures never break chat.
async function sendViaResend(msg) {
  const key = (process.env.RESEND_API_KEY || '').trim();
  if (!key) return { ok: false, errs: ['no-key'] };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Chat Boy AI <onboarding@resend.dev>', to: msg.to, subject: msg.subject, text: msg.text })
    });
    const body = await r.text();
    if (r.ok) {
      let id = '';
      try { id = JSON.parse(body).id || ''; } catch {}
      return { ok: true, via: 'resend', id };
    }
    return { ok: false, errs: ['http' + r.status + ':' + body.slice(0, 60)] };
  } catch (e) { return { ok: false, errs: [String((e && e.message) || e).slice(0, 40)] }; }
}
async function mailPing(roomId, exceptSubId) {
  try {
    if (!(process.env.RESEND_API_KEY || '').trim()) return;
    const list = subs[roomId] || [];
    const room = rooms.get(roomId);
    const looking = new Set();
    if (room) for (const c of room.clients) { if (c.readyState === 1 && c._subId && c._vis === true) looking.add(c._subId); }
    const targets = [...new Set(list.filter(s => s.em && s.subId !== exceptSubId && !looking.has(s.subId)).map(s => s.em))];
    if (!targets.length) return;
    for (const to of targets) {
      const msg = { to, subject: 'Chat Boy AI: new notification', text: 'You have a new notification.\n\n— Chat Boy AI (automated ping, do not reply)' };
      const r = await sendViaResend(msg);
      const who = '*@' + String(to).split('@')[1];
      if (r.ok) console.log('[mail] sent to', who, 'via resend' + (r.id ? ' ' + r.id : ''));
      else console.warn('[mail] failed', who, (r.errs || []).join(' '));
    }
  } catch (e) { console.warn('[mail] error', String(e && e.message || e).slice(0, 80)); }
}

// ── WhatsApp backup ping (optional, via free CallMeBot relay). User messages
// the CallMeBot number once to get an apikey, saves phone+key in settings.
// Same skip rules as the other backups (not sender, not looking). Generic
// text only. Unofficial relay — treated as bonus layer, failures never matter.
async function waPing(roomId, exceptSubId) {
  try {
    const list = subs[roomId] || [];
    const room = rooms.get(roomId);
    const looking = new Set();
    if (room) for (const c of room.clients) { if (c.readyState === 1 && c._subId && c._vis === true) looking.add(c._subId); }
    const targets = list.filter(s => s.wa && s.subId !== exceptSubId && !looking.has(s.subId));
    const seen = new Set();
    for (const t of targets) {
      if (seen.has(t.wa.phone)) continue;
      seen.add(t.wa.phone);
      try {
        const url = 'https://api.callmebot.com/whatsapp.php?phone=' + encodeURIComponent('+' + t.wa.phone) + '&text=' + encodeURIComponent('Chat Boy AI: you have a new notification') + '&apikey=' + encodeURIComponent(t.wa.key);
        const r = await fetch(url);
        const txt = await r.text().catch(() => '');
        if (!r.ok || /error/i.test(txt.slice(0, 120))) console.warn('[wa] send failed', r.status, txt.slice(0, 60));
        else console.log('[wa] pinged', t.wa.phone.slice(-4).padStart(4, '*'));
      } catch (e) { console.warn('[wa] unreachable', String(e && e.message || e).slice(0, 60)); }
    }
  } catch (e) { console.warn('[wa] error', String(e && e.message || e).slice(0, 80)); }
}

// ── ntfy backup ping (optional). Same idea as Telegram but needs no account:
// user installs the ntfy app, subscribes a secret topic, saves it in settings.
// Server POSTs a generic high-priority ping for recipients who aren't LOOKING.
// Generic text only. Failures never break chat.
async function ntfyPing(roomId, exceptSubId) {
  try {
    const list = subs[roomId] || [];
    const room = rooms.get(roomId);
    const looking = new Set();
    if (room) for (const c of room.clients) { if (c.readyState === 1 && c._subId && c._vis === true) looking.add(c._subId); }
    const targets = [...new Set(list.filter(s => s.ntf && s.subId !== exceptSubId && !looking.has(s.subId)).map(s => s.ntf))];
    if (!targets.length) return;
    for (const topic of targets) {
      try {
        const r = await fetch('https://ntfy.sh/' + encodeURIComponent(topic), { method: 'POST', headers: { Title: 'Chat Boy AI', Priority: 'high', Tags: 'speech_balloon' }, body: 'You have a new notification' });
        if (!r.ok) console.warn('[ntfy] send failed', r.status);
        else console.log('[ntfy] pinged', topic.slice(-4).padStart(4, '*'));
      } catch (e) { console.warn('[ntfy] unreachable', String(e && e.message || e).slice(0, 60)); }
    }
  } catch (e) { console.warn('[ntfy] error', String(e && e.message || e).slice(0, 80)); }
}

// ── Telegram backup ping (optional). If TELEGRAM_BOT_TOKEN is set and a user
// saved their chat id in settings, every message ALSO triggers a generic
// Telegram ping for recipients who aren't LOOKING — Telegram's push infra is
// whitelisted almost everywhere, covering OEMs that eat web pushes. Generic
// text only, same decoy rule as web push. Failures never break chat.
async function telegramPing(roomId, exceptSubId) {
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return;
    const list = subs[roomId] || [];
    const room = rooms.get(roomId);
    const looking = new Set();
    if (room) for (const c of room.clients) { if (c.readyState === 1 && c._subId && c._vis === true) looking.add(c._subId); }
    const targets = [...new Set(list.filter(s => s.tgId && s.subId !== exceptSubId && !looking.has(s.subId)).map(s => s.tgId))];
    if (!targets.length) return;
    for (const chat_id of targets) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id, text: '💬 Chat Boy AI: you have a new notification' }) });
        if (!r.ok) console.warn('[tg] send failed', r.status);
        else console.log('[tg] pinged', String(chat_id).slice(-4).padStart(4, '*'));
      } catch (e) { console.warn('[tg] unreachable', String(e && e.message || e).slice(0, 60)); }
    }
  } catch (e) { console.warn('[tg] error', String(e && e.message || e).slice(0, 80)); }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://local');
  const roomId = url.searchParams.get('room');
  const subId = url.searchParams.get('sub') || '';
  if (!roomId || !/^[a-f0-9]{64}$/.test(roomId)) return ws.close();

  const r = getRoom(roomId);
  if (r.wipeTimer) { clearTimeout(r.wipeTimer); r.wipeTimer = null; } // someone's back — cancel wipe
  r.clients.add(ws);
  ws._subId = subId;
  ws._vis = false; // assume AWAY until proven looking — unknown means PUSH (reliability-first)
  sweep(r);

  const sendHistory = knownIds => {
    if (ws.readyState !== 1 || ws._historySent) return;
    ws._historySent = true;
    const known = new Set(Array.isArray(knownIds) ? knownIds.filter(id => typeof id === 'string').slice(0, 200) : []);
    // Send only missing messages (plus edits); cached ciphertext is identified by ID.
    const messages = r.messages.filter(m => !known.has(m.id) || m.edited).map(m => ({
      id: m.id, from: m.from, iv: m.iv, ct: m.ct, ts: m.ts, kind: m.kind || 'text',
      edited: !!m.edited, seen: m.seenBy.some(s => s !== subId), seenAt: m.seenAt || null,
    }));
    const seenMessages = r.messages.filter(m => m.seenBy.some(s => s !== subId));
    const seenIds = seenMessages.map(m => m.id);
    const seenAtById = Object.fromEntries(seenMessages.map(m => [m.id, m.seenAt || null]));
    ws.send(JSON.stringify({ type: 'history', aishaEnabled: r.aishaEnabled !== false, aishaPersisted: aishaSettings.has(roomId), messages, allIds: r.messages.map(m => m.id), seenIds, seenAtById }));
  };
  // Compatibility fallback for already-open/older clients that don't send a sync request.
  ws._historyTimer = setTimeout(() => sendHistory(null), 1500);
  broadcastPresence(roomId);

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'sync') {
      clearTimeout(ws._historyTimer);
      sendHistory(Array.isArray(m.known) ? m.known : []);
      return;
    }
    if (m.type === 'ping') { if (typeof m.vis === 'boolean') ws._vis = m.vis; if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong' })); return; }
    if (m.type === 'vis') { ws._vis = (m.on === true || m.vis === true); return; }
    // Room-wide Aisha switch. Broadcast the authoritative value to every device.
    if (m.type === 'aisha-setting' && typeof m.enabled === 'boolean') {
      r.aishaEnabled = m.enabled;
      aishaSettings.set(roomId, m.enabled);
      try { saveAishaSettings(); }
      catch (e) { console.error('[aisha] failed to persist room setting:', e.message); }
      const payload = JSON.stringify({ type: 'aisha-setting', enabled: r.aishaEnabled, owner: subId });
      for (const c of r.clients) if (c.readyState === 1) c.send(payload);
      return;
    }
    // Typing indicator: relayed live, never stored (carries no content).
    if (m.type === 'typing') {
      for (const c of r.clients) {
        if (c !== ws && c.readyState === 1) c.send(JSON.stringify({ type: 'typing', from: subId, on: m.on === true }));
      }
      return;
    }
    // Read receipt: client confirms it rendered these messages.
    // The sender(s) get told live so their ✓ can flip to Seen.
    if (m.type === 'seen' && Array.isArray(m.ids)) {
      if (ws._vis === false) return;
      const confirmed = [];
      for (const msg of r.messages) {
        if (!m.ids.includes(msg.id)) continue;
        if (!msg.seenBy.includes(subId)) msg.seenBy.push(subId);
        if (subId !== msg.from && !msg.seenAt) msg.seenAt = Date.now();
        confirmed.push(msg.id);
      }
      if (confirmed.length) {
        const seenAtById = Object.fromEntries(confirmed.map(id => [id, r.messages.find(msg => msg.id === id)?.seenAt || null]));
        const payload = JSON.stringify({ type: 'seen', by: subId, ids: confirmed, seenAtById });
        for (const c of r.clients) {
          if (c !== ws && c.readyState === 1) c.send(payload);
        }
      }
      return;
    }
    // Edit: only the original sender may edit (basic from-match guard).
    if (m.type === 'edit' && typeof m.id === 'string' && typeof m.iv === 'string' && typeof m.ct === 'string' && m.ct.length <= 20000) {
      const msg = r.messages.find(x => x.id === m.id);
      if (msg && msg.from === subId && !msg.kind) {
        msg.iv = m.iv; msg.ct = m.ct; msg.edited = true;
        for (const c of r.clients) {
          if (c !== ws && c.readyState === 1) c.send(JSON.stringify({ type: 'edit', message: msg }));
        }
      }
      return;
    }
    if (m.type === 'msg' && typeof m.iv === 'string' && typeof m.ct === 'string') {
      const kind = (m.kind === 'img' || m.kind === 'audio' || m.kind === 'video' || m.kind === 'pdf') ? m.kind : null;
      if (m.ct.length > (kind ? 37000000 : 20000)) return;
      // Client-generated id (lets the sender render + edit instantly).
      const id = (typeof m.id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(m.id)) ? m.id : crypto.randomUUID();
      const existing = r.messages.some(x => x.id === id);
      const msg = { id, from: subId, iv: m.iv, ct: m.ct, ts: Date.now(), seenBy: [], ...(kind ? { kind } : {}) };
      if (!existing) {
        const storedChars = r.messages.reduce((n, x) => n + (x.ct || '').length, 0);
        if (r.messages.length >= MAX_ROOM_MESSAGES || storedChars + m.ct.length > MAX_ROOM_CIPHER) {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'nack', clientId: id, reason: 'room-full' }));
          return; // never evict unread or not-yet-expired history to make space
        }
        r.messages.push(msg);
      }
      for (const c of r.clients) {
        if (c !== ws && c.readyState === 1) c.send(JSON.stringify({ type: 'msg', message: msg }));
      }
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'acked', clientId: m.id, id }));
      const sender = (typeof m.sender === 'string' && /^[A-Za-z ]{1,24}$/.test(m.sender.trim())) ? m.sender.trim() : '';
      notifyRoom(roomId, subId, false, sender, msg).then(r => { if (ws.readyState === 1) { try { ws.send(JSON.stringify({ type: 'pushinfo', count: r.sent, online: r.online })); } catch {} } }).catch(() => {});
      telegramPing(roomId, subId).catch(() => {}); // backup channel — never blocks chat
      ntfyPing(roomId, subId).catch(() => {}); // second backup — never blocks chat
      waPing(roomId, subId).catch(() => {}); // third backup — never blocks chat
      mailPing(roomId, subId).catch(() => {}); // fourth backup — never blocks chat
    }
  });

  ws.on('close', () => {
    clearTimeout(ws._historyTimer);
    r.clients.delete(ws);
    broadcastPresence(roomId);
    // No disconnect-based wipe: unread messages remain; seen messages are
    // removed by sweep() one hour after their first read.
    if (r.clients.size === 0 && r.messages.length === 0) rooms.delete(roomId);
  });
});
