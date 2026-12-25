// KAIMDV API - Inferway proxy. Key lives ONLY in Vercel env (INFERWAY_API_KEY).
// OpenAI-compatible streaming chat. Only allowlisted regular models.
const KEY = process.env.INFERWAY_API_KEY;
const ORIGIN = 'https://avigyani.github.io';
const ORIGINS = ['https://avigyani.github.io', 'https://avigyani.com', 'https://www.avigyani.com'];
const { originOk, checkLimit } = require('./_ratelimit');
const MODELS = [
  'anthropic/claude-fable-5.2','anthropic/claude-haiku-5.5','anthropic/claude-opus-5.5',
  'anthropic/claude-opus-5.6','anthropic/claude-sonnet-5.5','anthropic/claude-sonnet-5.6',
  'deepseek/deepseek-v4.1-flash-1214','minimax/minimax-m3.1-flash','minimax/minimax-m4',
  'moonshotai/kimi-k3.1-pro','openai/gpt-6-luna','openai/gpt-6.1-terra',
  'openai/gpt-6.2-astra','openai/gpt-6.2-sol','openai/gpt-6.3-astra',
  'qwen/qwen4-35b-a3b','xiaomi/mimo-v2.6-flash','z-ai/glm-5.3',
  'z-ai/glm-5.3-flash','z-ai/glm-5.4'
];
module.exports = async (req, res) => {
  const reqOrigin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', ORIGINS.includes(reqOrigin) ? reqOrigin : ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!originOk(req, ORIGINS)) return res.status(403).json({ error: 'origin not allowed' });
  // Paid balance: tightest caps. 10/min, 60/day per IP, 500/day global.
  if (!(await checkLimit(req, res, 'inferway', 10, 60, 500))) return;
  if (!KEY) return res.status(500).json({ error: 'INFERWAY_API_KEY missing in Vercel env' });
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  b = b || {};
  const model = MODELS.includes(b.model) ? b.model : MODELS[0];
  const prompt = String(b.prompt || '').slice(0, 12000);
  if (!prompt) return res.status(400).json({ error: 'no prompt' });
  try {
    const r = await fetch('https://api.inferway.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY },
      body: JSON.stringify({ model, stream: true, max_tokens: 2048, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(55000)
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      let msg = '';
      try { msg = (JSON.parse(t).error || {}).message || ''; } catch (e) {}
      const friendly = r.status === 402
        ? 'Inferway account ನಲ್ಲಿ balance ಇಲ್ಲ — inferway.ai/console/billing ನಲ್ಲಿ credit ಹಾಕಬೇಕು'
        : ('Inferway HTTP ' + r.status + (msg ? ': ' + msg : ''));
      return res.status(502).json({ error: friendly, detail: t.slice(0, 500) });
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Model', model);
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    return res.end();
  } catch (e) {
    if (!res.headersSent) return res.status(500).json({ error: String((e && e.message) || e) });
    return res.end();
  }
};
