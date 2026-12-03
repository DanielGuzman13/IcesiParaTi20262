import { kvHSet, kvSAdd } from '../lib/kv.js';

function slug(s) {
  return (s || '').toString().trim().toLowerCase();
}
function normSalon(s) {
  const v = (s || '').toString().trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  return v || 'general';
}

// Registro simple: solo nombre + salón. Crea el registro de la persona que usan
// los retos, el muro de ideas y el marcador.
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const name = (body.name || '').toString().trim().slice(0, 40);
    const salon = normSalon(body.salon);
    if (!name) { res.status(400).json({ error: 'Falta tu nombre' }); return; }

    const personKey = 'person:' + slug(name);
    await kvHSet(personKey, 'name', name);
    await kvHSet(personKey, 'salon', salon);
    await kvSAdd('people:index:' + salon, personKey);

    res.status(200).json({ ok: true, name, salon });
  } catch (e) {
    res.status(500).json({ error: 'Error interno', detail: String(e && e.message || e) });
  }
}
