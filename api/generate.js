// Vercel Serverless Function: /api/generate
// Supports:
// 1. Cloudflare Workers AI:
//    - action: "translate" -> Llama 3.3 70B FP8 Fast (restores unaccented Vietnamese & translates to English prompt)
//    - With referenceImages (1-4) -> @cf/black-forest-labs/flux-2-klein-4b (multipart/form-data)
//    - Text-to-image -> @cf/black-forest-labs/flux-1-schnell (JSON { prompt, steps })
// 2. Google Imagen (if GEMINI_API_KEY is set)
// 3. Pollinations.ai fallback

function dataUrlToBlob(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return null;
  const mime = m[1];
  const buf = Buffer.from(m[2], 'base64');
  return new Blob([buf], { type: mime });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const {
      action = 'generate',
      provider = 'auto',
      prompt,
      model = 'flux',
      width = 1024,
      height = 1024,
      seed = 42,
      aspectRatio = '1:1',
      steps = 4,
      guidance = 7.5,
      referenceImages = [],
      cfAccountId = '',
      cfApiToken = '',
    } = req.body || {};

    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ error: 'Thiếu mô tả ảnh (prompt).' });
    }

    const accountId = (cfAccountId || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
    const apiToken = (cfApiToken || process.env.CLOUDFLARE_API_TOKEN || '').trim();

    // =========================================================================
    // ACTION: SMART UNACCENTED VIETNAMESE RESTORATION & TRANSLATION
    // =========================================================================
    if (action === 'translate') {
      if (!accountId || !apiToken) {
        return res.status(200).json({ fallback: true });
      }
      const sysPrompt =
        'You are an expert Vietnamese-to-English image prompt translator. ' +
        'The user may write Vietnamese WITHOUT diacritics (e.g. "co gai mac ao dai trang", "con meo beo ngu tren giuong"), teencode/shorthand ("ko", "dc", "ng"), accented Vietnamese, or any other language. ' +
        '1) If the input is Vietnamese (accented or unaccented), accurately restore proper Vietnamese diacritics in "vi". Otherwise keep "vi" empty. ' +
        '2) Translate the exact intended meaning into a clear, vivid, natural English image-generation prompt in "en". ' +
        'Respond ONLY with raw valid JSON: {"vi":"...","en":"..."} — no markdown, no explanation.';

      const modelsToTry = [
        '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
      ];
      for (const llm of modelsToTry) {
        try {
          const llmUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${llm}`;
          const r = await fetch(llmUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              messages: [
                { role: 'system', content: sysPrompt },
                { role: 'user', content: prompt.slice(0, 1200) },
              ],
              max_tokens: 260,
              temperature: 0.2,
            }),
          });
          if (!r.ok) continue;
          const data = await r.json();
          const rawOut = String(data?.result?.response || '').trim();
          const jsonMatch = rawOut.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (parsed && typeof parsed.en === 'string' && parsed.en.trim().length > 1) {
              return res.status(200).json({
                vi: typeof parsed.vi === 'string' ? parsed.vi.trim() : '',
                en: parsed.en.trim(),
              });
            }
          }
        } catch (e) {
          // Try next model or fall back to client
        }
      }
      return res.status(200).json({ fallback: true });
    }

    // =========================================================================
    // 1. CLOUDFLARE WORKERS AI (FLUX.2 KLEIN 4B FOR REF IMAGES / FLUX.1 SCHNELL)
    // =========================================================================
    if (provider === 'cloudflare' || (provider === 'auto' && accountId && apiToken)) {
      if (!accountId || !apiToken) {
        return res.status(400).json({
          error: 'Chưa cấu hình CLOUDFLARE_ACCOUNT_ID và CLOUDFLARE_API_TOKEN (trên Vercel hoặc trong Cài đặt RinAI).',
        });
      }

      const validRefs = Array.isArray(referenceImages)
        ? referenceImages.filter(s => typeof s === 'string' && s.startsWith('data:image/')).slice(0, 4)
        : [];

      // 1A. Reference Image Mode -> @cf/black-forest-labs/flux-2-klein-4b (multipart/form-data)
      if (validRefs.length > 0) {
        const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-2-klein-4b`;
        const form = new FormData();
        form.append('prompt', prompt.slice(0, 2048));
        const clampedW = Math.min(1536, Math.max(256, Math.round((Number(width) || 1024) / 16) * 16));
        const clampedH = Math.min(1536, Math.max(256, Math.round((Number(height) || 1024) / 16) * 16));
        form.append('width', String(clampedW));
        form.append('height', String(clampedH));
        if (seed !== undefined && !Number.isNaN(Number(seed))) {
          form.append('seed', String(Math.max(1, Math.floor(Math.abs(Number(seed))))));
        }
        validRefs.forEach((dataUrl, idx) => {
          const blob = dataUrlToBlob(dataUrl);
          if (blob) form.append(`input_image_${idx}`, blob, `ref_${idx}.jpg`);
        });

        const r = await fetch(cfUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiToken}` },
          body: form,
        });
        if (!r.ok) {
          const errTxt = await r.text().catch(() => '');
          return res.status(r.status).json({ error: `Cloudflare FLUX.2 lỗi (${r.status}): ${errTxt.slice(0, 150)}` });
        }
        const data = await r.json();
        const b64 = data?.result?.image;
        if (!b64) return res.status(502).json({ error: 'Cloudflare FLUX.2 không trả về dữ liệu ảnh.' });
        return res.status(200).json({
          image: `data:image/jpeg;base64,${b64}`,
          engineUsed: 'Cloudflare FLUX.2',
        });
      }

      // 1B. Standard Text-to-Image -> @cf/black-forest-labs/flux-1-schnell
      const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const r = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt: prompt.slice(0, 2048),
          steps: Math.min(8, Math.max(1, Number(steps) || 4)),
        }),
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        return res.status(r.status).json({ error: `Cloudflare AI lỗi (${r.status}): ${errTxt.slice(0, 140)}` });
      }
      const data = await r.json();
      const b64 = data?.result?.image;
      if (!b64) return res.status(502).json({ error: 'Cloudflare không trả về dữ liệu ảnh.' });
      return res.status(200).json({
        image: `data:image/jpeg;base64,${b64}`,
        engineUsed: 'Cloudflare Flux',
      });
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
      return res.status(200).json({ image: `data:image/png;base64,${b64}`, engineUsed: 'Google Imagen' });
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
    return res.status(200).json({ image: `data:${mime};base64,${buf.toString('base64')}`, engineUsed: 'Pollinations' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Lỗi máy chủ nội bộ.' });
  }
}
