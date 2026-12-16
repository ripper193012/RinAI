// Vercel Serverless Function: /api/generate
// Supports Cloudflare Workers AI:
//   - action: "translate" -> Llama 3.3 70B FP8 Fast (restores unaccented VI + optional cinematic prompt expansion)
//   - cfQuality: "pro"      -> @cf/black-forest-labs/flux-2-dev (25 steps, highest fidelity, supports 0-4 ref images)
//   - cfQuality: "balanced" -> @cf/black-forest-labs/flux-2-klein-4b (4 steps, fast FLUX.2, supports 0-4 ref images)
//   - cfQuality: "fast"     -> @cf/black-forest-labs/flux-1-schnell (6 steps, ~170 free images/day; auto-upgrades to klein-4b if ref images attached)
// Plus Google Imagen & Pollinations fallbacks.

function dataUrlToBlob(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return null;
  return new Blob([Buffer.from(m[2], 'base64')], { type: m[1] });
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
      cfQuality = 'balanced',
      enhance = true,
      styleName = '',
      width = 1024,
      height = 1024,
      seed = 42,
      aspectRatio = '1:1',
      steps = 6,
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
    // ACTION: SMART UNACCENTED VI RESTORATION + OPTIONAL PRO PROMPT EXPANSION
    // =========================================================================
    if (action === 'translate') {
      if (!accountId || !apiToken) {
        return res.status(200).json({ fallback: true });
      }
      const styleHint = styleName ? ` Target art style: ${styleName}.` : '';
      const sysPrompt = enhance
        ? 'You are an elite AI art director and Vietnamese-to-English image prompt engineer. ' +
          'The user may write Vietnamese WITHOUT diacritics (e.g. "co gai mac ao dai trang", "con meo beo"), teencode/shorthand ("ko", "dc", "ng"), accented Vietnamese, or any other language. ' +
          '1) If input is Vietnamese (accented or unaccented), accurately restore proper Vietnamese diacritics in "vi". Otherwise keep "vi" empty. ' +
          '2) Expand the user idea into a rich, vivid, high-craft English image-generation prompt (40-85 words) in "en" with concrete subject details, natural lighting, composition, camera/lens feel, color harmony, and atmosphere while staying 100% faithful to what the user asked.' +
          styleHint +
          ' Respond ONLY with raw valid JSON: {"vi":"...","en":"..."} — no markdown, no explanation.'
        : 'You are an expert Vietnamese-to-English image prompt translator. ' +
          'The user may write Vietnamese WITHOUT diacritics, teencode/shorthand, accented Vietnamese, or any other language. ' +
          '1) If input is Vietnamese, accurately restore proper Vietnamese diacritics in "vi". Otherwise keep "vi" empty. ' +
          '2) Translate accurately into a clear English image-generation prompt in "en" without inventing unrelated elements. ' +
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
              max_tokens: 320,
              temperature: enhance ? 0.55 : 0.2,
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
    // 1. CLOUDFLARE WORKERS AI (FLUX.2 DEV PRO / FLUX.2 KLEIN 4B / FLUX.1 SCHNELL)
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

      const useFlux2Dev = cfQuality === 'pro';
      const useFlux2Klein = !useFlux2Dev && (cfQuality === 'balanced' || validRefs.length > 0);

      // 1A. FLUX.2 [dev] (Pro, 25 steps) or FLUX.2 [klein] 4B (Balanced / Ref Images) -> multipart/form-data
      if (useFlux2Dev || useFlux2Klein) {
        const cfModelId = useFlux2Dev
          ? '@cf/black-forest-labs/flux-2-dev'
          : '@cf/black-forest-labs/flux-2-klein-4b';
        const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${cfModelId}`;

        const form = new FormData();
        form.append('prompt', prompt.slice(0, 2048));
        const clampedW = Math.min(1536, Math.max(256, Math.round((Number(width) || 1024) / 16) * 16));
        const clampedH = Math.min(1536, Math.max(256, Math.round((Number(height) || 1024) / 16) * 16));
        form.append('width', String(clampedW));
        form.append('height', String(clampedH));
        if (useFlux2Dev) {
          form.append('steps', '25');
          form.append('guidance', validRefs.length > 0 ? '3.5' : '4.0');
        }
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
          return res.status(r.status).json({
            error: `Cloudflare ${useFlux2Dev ? 'FLUX.2 Pro' : 'FLUX.2'} lỗi (${r.status}): ${errTxt.slice(0, 150)}`,
          });
        }
        const data = await r.json();
        const b64 = data?.result?.image;
        if (!b64) return res.status(502).json({ error: 'Cloudflare FLUX.2 không trả về dữ liệu ảnh.' });
        return res.status(200).json({
          image: `data:image/jpeg;base64,${b64}`,
          engineUsed: useFlux2Dev ? 'Cloudflare FLUX.2 Pro' : 'Cloudflare FLUX.2',
        });
      }

      // 1B. FLUX.1 [schnell] (Fast & High Quota, 6 steps)
      const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const r = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt: prompt.slice(0, 2048),
          steps: Math.min(8, Math.max(1, Number(steps) || 6)),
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
        engineUsed: 'Cloudflare Flux 1',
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
