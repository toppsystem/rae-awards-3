// GET /api/health  -> {"ok":true} only if the database really answers.
// Point UptimeRobot at this every 5 minutes: it also keeps the free Supabase project from pausing.
export async function onRequestGet({ env }) {
  const out = (o, s) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  try {
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return out({ ok: false, error: 'not configured' }, 503);
    const h = { apikey: env.SUPABASE_ANON_KEY };
    if (String(env.SUPABASE_ANON_KEY).startsWith('eyJ')) h.Authorization = 'Bearer ' + env.SUPABASE_ANON_KEY;
    const r = await fetch(env.SUPABASE_URL + '/rest/v1/categories?select=id&limit=1', { headers: h });
    return r.ok ? out({ ok: true, db: 'up' }, 200) : out({ ok: false, db: 'down', status: r.status }, 503);
  } catch (e) { return out({ ok: false, db: 'unreachable' }, 503); }
}
