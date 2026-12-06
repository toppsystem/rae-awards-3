// GET  /api/nominate -> my submitted cards
// POST /api/nominate  (multipart form) category_id, name, biz, turnstile_token, photo (file, max 150 KB), thumb (optional 160 px file)
// Authorization: Bearer <supabase user jwt>. Needs SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, TURNSTILE_SECRET_KEY.
// Optional: TURNSTILE_SKIP_HOSTNAME=1 on staging (Cloudflare test keys report another hostname).
const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const svc = (env) => { const h = { apikey: env.SUPABASE_SERVICE_ROLE_KEY }; if (String(env.SUPABASE_SERVICE_ROLE_KEY).startsWith('eyJ')) h.Authorization = 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY; return h; };
const MAX_PHOTO = 150 * 1024, MAX_THUMB = 30 * 1024, CACHE = 'max-age=31536000';
async function who(request, env) {
  const a = request.headers.get('Authorization') || '';
  if (!/^Bearer\s+\S+$/.test(a)) return null;
  const r = await fetch(env.SUPABASE_URL + '/auth/v1/user', { headers: { Authorization: a, apikey: env.SUPABASE_ANON_KEY } });
  const u = r.ok ? await r.json() : null;
  return u && u.id && u.email && u.email_confirmed_at ? u : null;
}
// Look at the first bytes: the file type label sent by the browser is not trusted.
async function kind(file) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { mime: 'image/webp', ext: 'webp' };
  return null;
}
const FIELDS = 'id,category_id,name,biz,status,active,photo_url,submitted_at';
export async function onRequestGet({ request, env }) {
  try {
    const u = await who(request, env); if (!u) return J({ error: 'Please sign in again.' }, 401);
    const q = (f) => fetch(`${env.SUPABASE_URL}/rest/v1/nominees?submitted_by=eq.${u.id}&select=${f}&order=submitted_at.desc&limit=20`, { headers: svc(env) });
    let r = await q(FIELDS + ',reject_reason'); if (!r.ok) r = await q(FIELDS);
    return J({ items: r.ok ? await r.json() : [] });
  } catch (e) { return J({ items: [] }); }
}
export async function onRequestPost({ request, env }) {
  try {
    for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'TURNSTILE_SECRET_KEY']) if (!env[k]) { console.error('nominate: missing env', k); return J({ error: 'Something went wrong. Please try again.' }, 500); }
    const u = await who(request, env); if (!u) return J({ error: 'Please sign in again.' }, 401);
    if (!(request.headers.get('Content-Type') || '').startsWith('multipart/form-data')) return J({ error: 'Invalid request.' }, 400);
    let f; try { f = await request.formData(); } catch (e) { return J({ error: 'Invalid request.' }, 400); }
    const category_id = Number(f.get('category_id')), name = String(f.get('name') || '').trim(), biz = String(f.get('biz') || '').trim(), token = String(f.get('turnstile_token') || '').trim();
    const photo = f.get('photo'), thumb = f.get('thumb');
    if (!Number.isInteger(category_id) || category_id < 1 || name.length < 2 || name.length > 120 || biz.length > 120) return J({ error: 'Check your name and category.' }, 400);
    if (!photo || typeof photo === 'string' || photo.size < 200 || photo.size > MAX_PHOTO) return J({ error: 'Photo is too large (max 150 KB) or the wrong format.' }, 400);
    const pk = await kind(photo); if (!pk) return J({ error: 'Photo must be a WebP, JPG or PNG image.' }, 400);
    if (!token) return J({ error: 'Please complete the security check.', retry: true }, 400);

    const base = env.SUPABASE_URL + '/rest/v1', H = svc(env), JH = { ...H, 'Content-Type': 'application/json' };
    // Nomination window. Needs settings.nominations_open; if the column does not exist yet, nominations stay open.
    const sr = await fetch(`${base}/settings?id=eq.true&select=nominations_open`, { headers: H });
    if (sr.ok) { const s = await sr.json(); if (Array.isArray(s) && s[0] && s[0].nominations_open === false) return J({ error: 'Nominations are closed.' }, 403); }

    const mine = await (await fetch(`${base}/nominees?submitted_by=eq.${u.id}&select=id`, { headers: H })).json();
    if (Array.isArray(mine) && mine.length >= 3) return J({ error: 'You have reached the limit of 3 cards.' }, 429);

    // Bot check (last, so a token is not spent on a request that would be refused anyway)
    const fd = new FormData(); fd.append('secret', env.TURNSTILE_SECRET_KEY); fd.append('response', token);
    const ip = request.headers.get('CF-Connecting-IP'); if (ip) fd.append('remoteip', ip);
    const t = await (await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: fd })).json();
    if (!t.success) return J({ error: 'Security check failed. Please try again.', retry: true }, 403);
    if (env.TURNSTILE_SKIP_HOSTNAME !== '1' && t.hostname && t.hostname !== new URL(request.url).hostname) return J({ error: 'Security check failed.' }, 403);

    const ir = await fetch(`${base}/nominees`, { method: 'POST', headers: { ...JH, Prefer: 'return=representation' }, body: JSON.stringify({ category_id, name, biz: biz || null, status: 'pending', active: true, submitted_by: u.id }) });
    if (!ir.ok) { const tx = await ir.text(); return J({ error: ir.status === 409 || tx.includes('23505') ? 'You already sent a card for this category.' : 'Could not save your card. Please try again.' }, ir.status === 409 ? 409 : 400); }
    const row = (await ir.json())[0];
    const put = (path, file, mime) => fetch(`${env.SUPABASE_URL}/storage/v1/object/nominees/${path}`, { method: 'POST', headers: { ...H, 'Content-Type': mime, 'cache-control': CACHE, 'x-upsert': 'true' }, body: file });
    let r = await put(`${row.id}.${pk.ext}`, photo, pk.mime);
    if (!r.ok && (r.status === 404 || r.status === 400)) {   // bucket missing: create it with the size and type limits, then retry
      await fetch(`${env.SUPABASE_URL}/storage/v1/bucket`, { method: 'POST', headers: JH, body: JSON.stringify({ id: 'nominees', name: 'nominees', public: true, file_size_limit: MAX_PHOTO, allowed_mime_types: ['image/webp', 'image/jpeg', 'image/png'] }) });
      r = await put(`${row.id}.${pk.ext}`, photo, pk.mime);
    }
    if (!r.ok) { console.error('nominate photo', r.status); await fetch(`${base}/nominees?id=eq.${row.id}`, { method: 'DELETE', headers: H }); return J({ error: 'Photo could not be saved. Please try again.' }, 500); }
    // Small list picture (best effort). Stored as <id>_t.webp so the app can find it from the photo address.
    if (thumb && typeof thumb !== 'string' && thumb.size > 100 && thumb.size <= MAX_THUMB) { const tk = await kind(thumb); if (tk) await put(`${row.id}_t.webp`, thumb, tk.mime).catch(() => {}); }
    await fetch(`${base}/nominees?id=eq.${row.id}`, { method: 'PATCH', headers: { ...JH, Prefer: 'return=minimal' }, body: JSON.stringify({ photo_url: `${env.SUPABASE_URL}/storage/v1/object/public/nominees/${row.id}.${pk.ext}?v=${Date.now()}` }) });
    return J({ ok: true });
  } catch (e) { console.error('nominate error', e && e.message); return J({ error: 'Something went wrong. Please try again.' }, 500); }
}
