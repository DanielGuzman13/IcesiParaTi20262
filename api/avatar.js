import { kvLPush, kvLRange, kvLTrim, kvHSet, kvSAdd } from '../lib/kv.js';

// Generación de imágenes con Pollinations (gen.pollinations.ai).
// Con POLLINATIONS_API_KEY (sk_...) en Vercel no hay límite por IP; sin ella se usa el endpoint
// anónimo (1 imagen cada ~45 s por IP), que solo sirve como respaldo.
const POLLINATIONS_API_KEY = process.env.POLLINATIONS_API_KEY;
const POLLINATIONS_MODEL = process.env.POLLINATIONS_MODEL || 'flux';
const IMG_SIZE = 512; // suficiente para la galería y mantiene liviano lo que se guarda en Redis

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function slug(s) {
  return (s || '').toString().trim().toLowerCase();
}
function normSalon(s) {
  const v = (s || '').toString().trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  return v || 'general';
}

// Avatar de reserva: un SVG con las iniciales de la persona sobre un color determinístico.
// No depende de red — si la IA falla o se demora, esto SIEMPRE está disponible al instante.
function fallbackAvatar(name) {
  const initials = (name || '?').trim().split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
  const palette = ['#5eead4', '#f2b544', '#b79cf2', '#f2917b', '#7dd3fc', '#fca5a5'];
  let hash = 0;
  for (const ch of (name || '')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const bg = palette[hash % palette.length];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="${bg}"/><text x="50%" y="50%" font-family="Arial, sans-serif" font-size="200" font-weight="700" fill="#0a1120" text-anchor="middle" dominant-baseline="central">${initials}</text></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

async function fetchImageOnce(prompt, seed, timeoutMs) {
  const q = new URLSearchParams({ model: POLLINATIONS_MODEL, width: String(IMG_SIZE), height: String(IMG_SIZE), seed: String(seed), nologo: 'true' });
  const enc = encodeURIComponent(prompt);
  const url = POLLINATIONS_API_KEY
    ? `https://gen.pollinations.ai/image/${enc}?${q}`
    : `https://image.pollinations.ai/prompt/${enc}?${q}`;
  const headers = POLLINATIONS_API_KEY ? { Authorization: `Bearer ${POLLINATIONS_API_KEY}` } : {};
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers, signal: controller.signal });
    if (!r.ok) {
      const err = new Error(`Pollinations ${r.status}`);
      err.status = r.status;
      err.retryAfter = Number(r.headers.get('retry-after')) || 0;
      throw err;
    }
    const type = r.headers.get('content-type') || 'image/jpeg';
    if (!type.startsWith('image/')) throw new Error('Pollinations no devolvió una imagen');
    const buf = Buffer.from(await r.arrayBuffer());
    return `data:${type.split(';')[0]};base64,${buf.toString('base64')}`;
  } finally {
    clearTimeout(t);
  }
}

// Hasta 3 intentos dentro de ~50 s, con espera creciente (y aleatoria, para que 25 personas
// que reintentan al mismo tiempo no choquen otra vez juntas).
async function generateAvatarDataUri(prompt) {
  const deadline = Date.now() + 50000;
  const seed = Math.floor(Math.random() * 1e9);
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 5000) break;
    try {
      return await fetchImageOnce(prompt, seed, Math.min(30000, remaining));
    } catch (e) {
      lastErr = e;
      const retryable = !e.status || e.status === 429 || e.status === 402 || e.status >= 500;
      if (!retryable) break;
      const wait = Math.min((e.retryAfter || 0) * 1000 || (1500 * 2 ** attempt), 8000) + Math.random() * 1000;
      if (Date.now() + wait > deadline - 5000) break;
      await sleep(wait);
    }
  }
  throw lastErr || new Error('No se pudo generar la imagen');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  try {
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const name = (body.name || '').toString().trim().slice(0, 40);
      const description = (body.description || 'un ingeniero de sistemas futurista').toString().trim().slice(0, 200);
      const salon = normSalon(body.salon);

      if (!name) { res.status(400).json({ error: 'Falta tu nombre' }); return; }

      const fullPrompt = `retrato digital de ${description}, estilo arte conceptual, avatar de perfil centrado, iluminacion cinematica, alta calidad, muy detallado`;

      let imageUrl;
      let generatedByAI = true;
      try {
        imageUrl = await generateAvatarDataUri(fullPrompt);
      } catch (e) {
        generatedByAI = false;
        imageUrl = fallbackAvatar(name); // nunca se traba el formulario aunque la IA falle o se demore
      }

      // Gallery entry (for the projector wall), scoped per salón
      const entry = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, description, imageUrl, salon, generatedByAI, createdAt: new Date().toISOString() };
      await kvLPush('avatar:list:' + salon, entry);
      await kvLTrim('avatar:list:' + salon, 0, 199);

      // Person record — a Redis HASH (atomic per-field writes, no read/modify/write races).
      const personKey = 'person:' + slug(name);
      await kvHSet(personKey, 'name', name);
      await kvHSet(personKey, 'avatarUrl', imageUrl);
      await kvHSet(personKey, 'salon', salon);
      await kvSAdd('people:index:' + salon, personKey);

      res.status(200).json({ ok: true, entry });
      return;
    }

    if (req.method === 'GET') {
      const salon = normSalon(req.query && req.query.salon);
      const submissions = await kvLRange('avatar:list:' + salon, 0, 199);
      res.status(200).json({ submissions });
      return;
    }

    res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    res.status(500).json({ error: 'Error interno', detail: String(e && e.message || e) });
  }
}
