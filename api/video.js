// KAIMDV API - Inferway video proxy. Key ONLY in Vercel env (INFERWAY_API_KEY).
// All regular video models from catalog. Limit: 3 videos/day per IP, 5 seconds fixed.
const KEY = process.env.INFERWAY_API_KEY;
const ORIGIN = 'https://avigyani.github.io';
const ORIGINS = ['https://avigyani.github.io', 'https://avigyani.com', 'https://www.avigyani.com'];
const { originOk, checkLimit } = require('./_ratelimit');
const BASE = 'https://api.inferway.ai/v1';
// i2v = supports first_frame image input
const MODELS = {
  'minimax/h3-768p': { i2v: true },
  'alibaba/happywan-480p': { i2v: false },
  'alibaba/wan-3.0-480p': { i2v: true },
  'minimax/h3-2k': { i2v: true },
  'alibaba/wan-2.7-720p': { i2v: false },
  'bytedance/seedance-2.5-flash-480p': { i2v: true },
  'alibaba/happywan-720p': { i2v: false },
  'alibaba/wan-3.0-720p': { i2v: true },
  'alibaba/wan-2.7-1080p': { i2v: false },
  'alibaba/happywan-1080p': { i2v: false },
  'bytedance/seedance-2.5-flash-720p': { i2v: true },
  'alibaba/wan-3.0-1080p': { i2v: true },
  'bytedance/seedance-2.5-720p': { i2v: true },
  'bytedance/seedance-2.5-1080p': { i2v: true }
};
const DAILY_LIMIT = 3;
const DURATION = 5;
// Best-effort in-memory counter (per warm serverless instance).
const counts = global.__kaimdvVideoCounts || (global.__kaimdvVideoCounts = {});
function todayKey(ip) {
  return new Date().toISOString().slice(0, 10) + '|' + ip;
}
async function inferway(body, extraHeaders) {
  const r = await fetch(BASE + '/interactions', {
    method: 'POST',
    headers: Object.assign(
      { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY },
      extraHeaders || {}
    ),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const d = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, data: d };
}
module.exports = async (req, res) => {
  const reqOrigin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', ORIGINS.includes(reqOrigin) ? reqOrigin : ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!originOk(req, ORIGINS)) return res.status(403).json({ error: 'origin not allowed' });
  if (!KEY) return res.status(500).json({ error: 'INFERWAY_API_KEY missing in Vercel env' });
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  b = b || {};
  try {
    if (b.action === 'get') {
      if (!(await checkLimit(req, res, 'video-get', 60, 2000, 0))) return;
      const id = String(b.id || '');
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return res.status(400).json({ error: 'bad id' });
      const r = await inferway({ op: 'get', interaction_id: id });
      if (!r.ok) return res.status(502).json({ error: 'Inferway HTTP ' + r.status, detail: r.data });
      const d = r.data || {};
      return res.status(200).json({
        state: d.state,
        download_url: (d.result && d.result.download_url) || null,
        queue: d.queue || null,
        progress: d.progress || null,
        failure: d.failure || null
      });
    }
    const model = MODELS[b.model] ? b.model : null;
    if (!model) return res.status(400).json({ error: 'unknown model' });
    const prompt = String(b.prompt || '').slice(0, 2000).trim();
    if (!prompt) return res.status(400).json({ error: 'no prompt' });
    // 2/min per IP + 30/day global budget cap (per-IP 3/day below)
    if (!(await checkLimit(req, res, 'video', 2, 0, 30))) return;
    const ip = String(req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
    const k = todayKey(ip);
    if ((counts[k] || 0) >= DAILY_LIMIT) {
      return res.status(429).json({ error: 'ಇಂದಿನ ವೀಡಿಯೊ ಮಿತಿ (3) ಮುಗಿಯಿತು — ನಾಳೆ ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ' });
    }
    const body = {
      op: 'create', model, mode: 'background',
      duration_seconds: DURATION, prompt,
      aspect_ratio: b.aspect === '9:16' ? '9:16' : '16:9'
    };
    if (b.image) {
      if (!MODELS[model].i2v) return res.status(400).json({ error: 'ಈ model ಗೆ ಫೋಟೋ ಆಗುವುದಿಲ್ಲ — ಬೇರೆ model ಆಯ್ಕೆ ಮಾಡಿ' });
      const buf = Buffer.from(String(b.image), 'base64');
      if (!buf.length || buf.length > 10 * 1024 * 1024) return res.status(400).json({ error: 'image too large' });
      const prep = await inferway({
        op: 'prepare_upload', purpose: 'first_frame',
        content_type: 'image/jpeg', content_length: buf.length
      });
      if (!prep.ok || !prep.data || !prep.data.upload_url) {
        return res.status(502).json({ error: 'upload ticket failed HTTP ' + prep.status, detail: prep.data });
      }
      // upload_url is a relative path like /v1/interactions/uploads/<id>:
      // join it to the API origin, not to BASE (…/v1 + interactions = 404).
      const rawUp = String(prep.data.upload_url);
      const upUrl = rawUp.startsWith('http') ? rawUp
        : rawUp.startsWith('/') ? new URL(rawUp, 'https://api.inferway.ai').toString()
        : BASE + '/' + rawUp.replace(/^v1\//, '');
      const up = await fetch(upUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg', 'Authorization': 'Bearer ' + KEY },
        body: buf,
        signal: AbortSignal.timeout(30000)
      });
      const upd = await up.json().catch(() => null);
      if (!up.ok || !upd || !upd.upload_id) {
        return res.status(502).json({ error: 'image upload failed HTTP ' + up.status, detail: upd });
      }
      body.first_frame = { upload_id: upd.upload_id };
    }
    const idem = 'kaimdv-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    const r = await inferway(body, { 'Idempotency-Key': idem });
    if (!r.ok || !r.data || !r.data.id) {
      const m402 = r.status === 402 ? 'Inferway account ನಲ್ಲಿ balance ಇಲ್ಲ — inferway.ai/console/billing ನಲ್ಲಿ credit ಹಾಕಬೇಕು' : ('Inferway HTTP ' + r.status);
      return res.status(502).json({ error: m402, detail: r.data });
    }
    counts[k] = (counts[k] || 0) + 1;
    return res.status(200).json({ id: r.data.id, model, left: DAILY_LIMIT - counts[k] });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
};
