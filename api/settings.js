// Per-account settings: buy-ins and payouts, tanking list, blacklists,
// tiers and the other choices a user makes, kept under their Sleeper
// username so any browser signed in as them gets the same Desk.
//
//   GET  /api/settings?u=<username>         -> { data, updated_at } or { data: null }
//   POST /api/settings  { username, data }  -> { updated_at }
//
// Stored in Supabase through two security-definer functions that check the
// same server-side token the props pull uses, so the browser never holds a
// key that can write. Uses DESK_SUPABASE_URL, DESK_SUPABASE_KEY and
// PROPS_WRITE_TOKEN.

const MAX_BYTES = 512 * 1024;

async function rpc(name, body) {
  const url = process.env.DESK_SUPABASE_URL, key = process.env.DESK_SUPABASE_KEY;
  if (!url || !key) throw new Error('not configured');
  const r = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ p_token: process.env.PROPS_WRITE_TOKEN || '' }, body)),
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}`);
  return r.json();
}

const okName = (u) => typeof u === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(u);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const u = req.query.u;
      if (!okName(u)) return res.status(400).json({ error: 'bad username' });
      const row = await rpc('get_user_settings', { p_username: u });
      return res.status(200).json(row || { data: null });
    }
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (!okName(body.username) || !body.data || typeof body.data !== 'object') return res.status(400).json({ error: 'bad request' });
      if (JSON.stringify(body.data).length > MAX_BYTES) return res.status(413).json({ error: 'too large' });
      const t = await rpc('save_user_settings', { p_username: body.username, p_data: body.data });
      return res.status(200).json({ updated_at: t });
    }
    return res.status(405).json({ error: 'method' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
