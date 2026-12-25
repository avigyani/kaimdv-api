// KAIMDV shared rate limiter (not a route: underscore prefix).
// Per-IP per-minute + per-day caps, plus an optional global daily cap
// (budget guard). Storage: Vercel KV / Upstash Redis REST if its env
// vars exist (KV_REST_API_URL+KV_REST_API_TOKEN or
// UPSTASH_REDIS_REST_URL+UPSTASH_REDIS_REST_TOKEN) — durable across
// instances. Otherwise best-effort in-memory per warm instance
// (attacker spread over many instances gets a multiple of the cap;
// still stops single-source quota theft, which is the real risk).
// Caps are env-tunable: RL_<BUCKET>_MIN, RL_<BUCKET>_DAY,
// RL_<BUCKET>_GLOBAL_DAY (bucket uppercased, '-' -> '_').
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const mem = global.__kaimdvRl || (global.__kaimdvRl = new Map());

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || String(req.headers['x-real-ip'] || 'unknown');
}

// Browsers always send Origin on POST fetch; reject foreign origins.
// Missing Origin (curl, some app webviews) is allowed through to the
// rate limiter — Origin can be spoofed outside a browser anyway, so
// this only stops other websites embedding our quota in their pages.
function originOk(req, origins) {
  const o = req.headers.origin;
  return !o || origins.includes(o);
}

function envCap(bucket, suffix, fallback) {
  const v = parseInt(process.env['RL_' + bucket.toUpperCase().replace(/-/g, '_') + suffix] || '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

async function kvIncr(key, ttlSec) {
  const r = await fetch(KV_URL + '/incr/' + encodeURIComponent(key), {
    headers: { Authorization: 'Bearer ' + KV_TOKEN },
    signal: AbortSignal.timeout(3000)
  });
  if (!r.ok) throw new Error('kv ' + r.status);
  const n = (await r.json()).result;
  if (n === 1) {
    await fetch(KV_URL + '/expire/' + encodeURIComponent(key) + '/' + ttlSec, {
      headers: { Authorization: 'Bearer ' + KV_TOKEN },
      signal: AbortSignal.timeout(3000)
    }).catch(() => {});
  }
  return n;
}

function memIncr(key, ttlSec) {
  const now = Date.now();
  if (mem.size > 5000) { // prune expired so the map cannot grow forever
    for (const [k, v] of mem) if (v.exp <= now) mem.delete(k);
  }
  const e = mem.get(key);
  if (!e || e.exp <= now) { mem.set(key, { n: 1, exp: now + ttlSec * 1000 }); return 1; }
  e.n += 1;
  return e.n;
}

async function incr(key, ttlSec) {
  if (KV_URL && KV_TOKEN) {
    try { return await kvIncr(key, ttlSec); } catch (e) { /* fall through to memory */ }
  }
  return memIncr(key, ttlSec);
}

// Returns true if allowed. On limit, writes the 429 response itself.
async function checkLimit(req, res, bucket, perMinute, perDay, globalPerDay) {
  perMinute = envCap(bucket, '_MIN', perMinute);
  perDay = envCap(bucket, '_DAY', perDay);
  globalPerDay = globalPerDay ? envCap(bucket, '_GLOBAL_DAY', globalPerDay) : 0;
  const ip = clientIp(req);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const minute = Math.floor(now.getTime() / 60000);
  const checks = [
    { key: 'rl:' + bucket + ':m:' + minute + ':' + ip, ttl: 120, cap: perMinute, retry: 60 },
    { key: 'rl:' + bucket + ':d:' + day + ':' + ip, ttl: 90000, cap: perDay, retry: 3600 }
  ];
  if (globalPerDay) checks.push({ key: 'rl:' + bucket + ':g:' + day, ttl: 90000, cap: globalPerDay, retry: 3600 });
  for (const c of checks) {
    if (!c.cap) continue;
    const n = await incr(c.key, c.ttl);
    if (n > c.cap) {
      res.setHeader('Retry-After', String(c.retry));
      res.status(429).json({ error: 'Rate limit — ಸ್ವಲ್ಪ ಹೊತ್ತು ಬಿಟ್ಟು ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ (too many requests, try again later)' });
      return false;
    }
  }
  return true;
}

module.exports = { clientIp, originOk, checkLimit };
