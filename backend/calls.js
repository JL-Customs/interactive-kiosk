// ─────────────────────────────────────────────────────────────
// "Video Call an Expert" - rings staff phones and connects one expert to the
// kiosk over a private, one-time Daily room.
//
//   ringing -> connecting -> answered -> ended
//      |-> missed     nobody answered in time (or the alert couldn't be sent)
//      '-> cancelled  the customer hung up, or the kiosk went away
//
// Calls live in memory only. Every call has two secrets: one for the kiosk and
// one inside the alert link. Nobody can see or join a call without one.
// ─────────────────────────────────────────────────────────────
const crypto = require('crypto');

const RING_MS = (Number(process.env.CALL_RING_SECONDS) || 60) * 1000;
const MAX_CALL_MS = 60 * 60 * 1000;
const KIOSK_GONE_MS = 20 * 1000;         // kiosk stopped checking in while ringing
const KIOSK_GONE_IN_CALL_MS = 60 * 1000; // ...or during a call
const KEEP_FINISHED_MS = 30 * 60 * 1000;
const MAX_CALLS_PER_WINDOW = 12;
const CALL_WINDOW_MS = 10 * 60 * 1000;

const DAILY_API = (process.env.DAILY_API_URL || 'https://api.daily.co/v1').replace(/\/+$/, '');
const NTFY_URL = (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, '');
const env = (name) => (process.env[name] || '').trim().replace(/^["']|["']$/g, '');

const calls = new Map();
const recentStarts = new Map(); // ip -> [timestamps]

const newKey = () => crypto.randomBytes(24).toString('base64url');
const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const isFinished = (call) => ['ended', 'missed', 'cancelled'].includes(call.status);

function sameKey(a, b) {
  const hash = (s) => crypto.createHash('sha256').update(String(s || '')).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

async function daily(method, path, body) {
  const res = await fetch(`${DAILY_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env('DAILY_API_KEY')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Daily ${method} ${path} returned ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res.json();
}

// Published as JSON so names with accents or symbols arrive intact.
async function alertStaff(message) {
  const headers = { 'Content-Type': 'application/json' };
  if (env('NTFY_TOKEN')) headers.Authorization = `Bearer ${env('NTFY_TOKEN')}`;
  const res = await fetch(NTFY_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ topic: env('NTFY_TOPIC'), ...message }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`ntfy returned ${res.status}: ${detail.slice(0, 200)}`);
  }
}

async function openRoom(call) {
  const exp = Math.floor((Date.now() + MAX_CALL_MS) / 1000);
  const room = await daily('POST', '/rooms', {
    name: `jl-${crypto.randomUUID()}`,
    privacy: 'private',
    // Two people, plus room for a phone that drops and rejoins.
    properties: { exp, eject_at_room_exp: true, max_participants: 4, enable_chat: false, enable_screenshare: false },
  });
  const token = (user_name) => daily('POST', '/meeting-tokens', {
    properties: { room_name: room.name, user_name, exp },
  });
  const [kiosk, expert] = await Promise.all([token(call.name || 'Customer'), token('JL Customs')]);
  return { name: room.name, url: room.url, kioskToken: kiosk.token, expertToken: expert.token };
}

function closeRoom(call) {
  if (!call.room) return;
  const { name } = call.room;
  call.room = null;
  daily('DELETE', `/rooms/${name}`).catch((err) => console.error('Close room:', err.message));
}

module.exports = function mountCalls(app, { json, getBaseUrl, leads }) {
  function finish(call, status) {
    if (isFinished(call)) return;
    call.status = status;
    call.finishedAt = Date.now();
    closeRoom(call);
    if (status === 'ended') return;

    leads.recordCall(call, status);
    if (status === 'missed' && call.alerted) {
      alertStaff({
        title: 'Missed video call',
        message: `${call.name || 'A customer'} tried to call. Their number is in Customer Leads.`,
        priority: 3,
        tags: ['telephone_receiver'],
      }).catch((err) => console.error('Missed-call alert:', err.message));
    }
  }

  function refresh(call) {
    const now = Date.now();
    if (call.status === 'ringing') {
      if (now - call.kioskSeenAt > KIOSK_GONE_MS) finish(call, 'cancelled');
      else if (now >= call.ringUntil) finish(call, 'missed');
    } else if (call.status === 'answered') {
      if (now - call.answeredAt > MAX_CALL_MS || now - call.kioskSeenAt > KIOSK_GONE_IN_CALL_MS) finish(call, 'ended');
    }
  }

  setInterval(() => {
    for (const [id, call] of calls) {
      refresh(call);
      if (isFinished(call) && Date.now() - call.finishedAt > KEEP_FINISHED_MS) calls.delete(id);
    }
    for (const [ip, times] of recentStarts) {
      if (times.every((t) => Date.now() - t > CALL_WINDOW_MS)) recentStarts.delete(ip);
    }
  }, 5000).unref();

  // Finds the call and works out who is asking. Unknown call and wrong key look
  // the same from outside.
  function withCall(req, res, next) {
    const call = calls.get(req.params.id);
    const key = req.get('X-Call-Key');
    if (call && key) {
      if (sameKey(key, call.kioskKey)) req.role = 'kiosk';
      else if (sameKey(key, call.expertKey)) req.role = 'expert';
    }
    if (!req.role) return res.status(404).json({ error: 'This call is no longer available.' });
    if (req.role === 'kiosk') call.kioskSeenAt = Date.now();
    refresh(call);
    req.call = call;
    next();
  }

  // The kiosk starts a call.
  app.post('/api/calls', json, async (req, res) => {
    if (!env('DAILY_API_KEY') || !env('NTFY_TOPIC')) {
      return res.status(503).json({ error: 'Video calls are not set up on the server.' });
    }
    const now = Date.now();
    const times = (recentStarts.get(req.ip) || []).filter((t) => now - t < CALL_WINDOW_MS);
    if (times.length >= MAX_CALLS_PER_WINDOW) {
      return res.status(429).json({ error: 'Too many calls. Please try again in a few minutes.' });
    }
    recentStarts.set(req.ip, [...times, now]);

    const body = req.body || {};
    const call = {
      id: crypto.randomUUID(),
      kioskKey: newKey(),
      expertKey: newKey(),
      status: 'ringing',
      leadId: clean(body.leadId, 60),
      name: clean(body.name, 80),
      phone: clean(body.phone, 40),
      company: clean(body.company, 60),
      startedAt: now,
      kioskSeenAt: now,
      ringUntil: now + RING_MS,
      alerted: false,
      room: null,
    };
    calls.set(call.id, call);

    // After the #, so the secret never reaches server or proxy logs.
    const link = `${getBaseUrl(req)}/call/#${call.id}.${call.expertKey}`;
    try {
      await alertStaff({
        title: 'Customer calling',
        message: `${call.name || 'A customer'} is at the kiosk${call.company ? ` (${call.company})` : ''}. Tap to answer.`,
        priority: 5,
        tags: ['video_camera'],
        click: link,
        actions: [{ action: 'view', label: 'Answer', url: link, clear: true }],
      });
      call.alerted = true;
      const at = Date.now();
      call.kioskSeenAt = at;
      call.ringUntil = at + RING_MS;
    } catch (err) {
      console.error('Call alert:', err.message);
      finish(call, 'missed');
      return res.status(502).json({ error: 'Could not alert an expert.' });
    }
    res.json({ id: call.id, key: call.kioskKey, status: call.status });
  });

  // Both sides poll this. The kiosk gets its room pass once someone answers.
  app.get('/api/calls/:id', withCall, (req, res) => {
    const { call, role } = req;
    const out = { status: call.status };
    if (role === 'expert') Object.assign(out, { name: call.name, phone: call.phone, company: call.company });
    if (role === 'kiosk' && call.status === 'answered') Object.assign(out, { url: call.room.url, token: call.room.kioskToken });
    res.set('Cache-Control', 'no-store').json(out);
  });

  // First expert to answer gets the call. Their page keeps answerId, so a
  // reload can rejoin while everyone else is told it's taken.
  app.post('/api/calls/:id/answer', json, withCall, async (req, res) => {
    const { call, role } = req;
    if (role !== 'expert') return res.status(403).json({ error: 'Not allowed.' });
    const joined = () => res.json({ url: call.room.url, token: call.room.expertToken, answerId: call.answerId });

    if (call.status === 'answered' && sameKey((req.body || {}).answerId, call.answerId)) return joined();
    if (isFinished(call)) return res.status(410).json({ status: call.status, error: 'This call has ended.' });
    if (call.status !== 'ringing') return res.status(409).json({ status: 'taken', error: 'Someone else answered this call.' });

    call.status = 'connecting';
    let room;
    try {
      room = await openRoom(call);
    } catch (err) {
      console.error('Open room:', err.message);
      if (call.status === 'connecting') {
        call.status = 'ringing'; // keep ringing so they, or someone else, can retry
        refresh(call);
      }
      return res.status(502).json({ error: 'Could not connect the call. Try again.' });
    }
    call.room = room;
    if (call.status !== 'connecting') { // the customer hung up meanwhile
      closeRoom(call);
      return res.status(410).json({ status: call.status, error: 'This call has ended.' });
    }
    call.answerId = newKey();
    call.status = 'answered';
    call.answeredAt = Date.now();
    leads.recordCall(call, 'answered');
    joined();
  });

  app.post('/api/calls/:id/end', json, withCall, (req, res) => {
    const { call, role } = req;
    // Only the expert who answered can end a call for the customer.
    if (role === 'expert' && !(call.answerId && sameKey((req.body || {}).answerId, call.answerId))) {
      return res.status(403).json({ error: 'Not allowed.' });
    }
    // "missed" from the kiosk: the call never connected, even if it was answered.
    if (role === 'kiosk' && req.body && req.body.missed === true) finish(call, 'missed');
    else finish(call, call.status === 'answered' ? 'ended' : 'cancelled');
    res.json({ status: call.status });
  });
};
