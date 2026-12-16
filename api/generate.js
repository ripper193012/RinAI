// Vercel Serverless Function: /api/generate
// Supports Cloudflare Workers AI (Flux.1 Schnell - ~170 free images/day), Google Imagen, and Pollinations.ai

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const {
      provider = 'auto',
      prompt,
      model = 'flux',
      width = 1024,
      height = 1024,
      seed = 42,
      aspectRatio = '1:1',
      steps = 4,
      cfAccountId = '',
      cfApiToken = '',
    } = req.body || {};

    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ error: 'Thiếu mô tả ảnh (prompt).' });
    }

    // 1. Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)
    const accountId = (cfAccountId || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
    const apiToken = (cfApiToken || process.env.CLOUDFLARE_API_TOKEN || '').trim();
    if (provider === 'cloudflare' || (provider === 'auto' && accountId && apiToken)) {
      if (!accountId || !apiToken) {
        return res.status(400).json({
          error: 'Chưa cấu hình CLOUDFLARE_ACCOUNT_ID và CLOUDFLARE_API_TOKEN (trên Vercel hoặc trong Cài đặt RinAI).',
        });
      }
      const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const r = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt, num_steps: Math.min(8, Math.max(1, Number(steps) || 4)) }),
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        return res.status(r.status).json({ error: `Cloudflare AI lỗi (${r.status}): ${errTxt.slice(0, 140)}` });
      }
      const data = await r.json();
      const b64 = data?.result?.image;
      if (!b64) return res.status(502).json({ error: 'Cloudflare không trả về dữ liệu ảnh.' });
      return res.status(200).json({ image: `data:image/jpeg;base64,${b64}` });
    }

    // 2. Google Imagen API (if GEMINI_API_KEY is set on Vercel)
    if (process.env.GEMINI_API_KEY) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: { sampleCount: 1, aspectRatio },
        }),
      });
      if (!r.ok) return res.status(r.status).json({ error: `Google Imagen lỗi (${r.status})` });
      const data = await r.json();
      const b64 = data?.predictions?.[0]?.bytesBase64Encoded;
      if (!b64) return res.status(502).json({ error: 'Google Imagen không trả về ảnh.' });
      return res.status(200).json({ image: `data:image/png;base64,${b64}` });
    }

    // 3. Pollinations.ai fallback
    const headers = process.env.POLLINATIONS_API_KEY
      ? { Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}` }
      : {};
    const url = `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?width=${width}&height=${height}&seed=${seed}&model=${encodeURIComponent(model)}&enhance=true`;
    const r = await fetch(url, { headers });
    if (!r.ok) return res.status(r.status).json({ error: `Pollinations lỗi (${r.status})` });
    const buf = Buffer.from(await r.arrayBuffer());
    const mime = r.headers.get('content-type') || 'image/jpeg';
    return res.status(200).json({ image: `data:${mime};base64,${buf.toString('base64')}` });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Lỗi máy chủ nội bộ.' });
  }
}
