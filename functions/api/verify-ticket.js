// POST /api/verify-ticket { reference, email }  -> verifies with Paystack, issues (or returns) the pass
const J = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
// Paystack may add its fee on top of the ticket price. Accept price .. price + fee allowance.
const amountOk = (paid, price) => {
  paid = Number(paid); price = Number(price);
  return Number.isFinite(paid) && paid >= price && paid <= price + Math.max(Math.round(price * 0.05), 50000);
};
// Emails you once per payment reference when a paid ticket cannot be issued (needs RESEND_API_KEY, ALERT_EMAIL, ALERT_FROM).
const alertOnce = async (env, ref, subject, lines) => {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL || !env.ALERT_FROM) return;
  try {
    if (typeof caches !== 'undefined') {
      const k = new Request('https://alerts.rae.local/' + encodeURIComponent(ref)), c = caches.default;
      if (await c.match(k)) return;
      await c.put(k, new Response('1', { headers: { 'Cache-Control': 'max-age=86400' } }));
    }
    await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.ALERT_FROM, to: [env.ALERT_EMAIL], subject, text: lines.concat(['', 'Reference: ' + ref, 'Check Paystack and Supabase, then issue or refund by hand.']).join('\n') }) });
  } catch (e) { /* alerts must never break payments */ }
};
const svc = (env) => {
  const h = { apikey: env.SUPABASE_SERVICE_ROLE_KEY };
  if (String(env.SUPABASE_SERVICE_ROLE_KEY).startsWith('eyJ')) h.Authorization = `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`;
  return h;
};

export async function onRequestPost({ request, env }) {
  try {
    for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'PAYSTACK_SECRET_KEY']) {
      if (!env[k]) return J({ error: `Server not configured (missing ${k}).` }, 500);
    }
    let body;
    try { body = await request.json(); } catch { return J({ error: 'Invalid request.' }, 400); }
    const reference = String(body.reference || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[A-Za-z0-9._-]{6,100}$/.test(reference) || !/^.+@.+\..+$/.test(email)) {
      return J({ error: 'Enter a valid payment reference and email.' }, 400);
    }

    const pr = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}` }
    });
    const pj = await pr.json().catch(() => ({}));
    if (!pj.status || !pj.data) {
      return J({ error: 'Payment not found yet. If you were charged, wait a minute and try again.', retry: true }, 404);
    }
    const tx = pj.data;
    if (tx.status !== 'success') {
      const pending = ['pending', 'ongoing', 'processing', 'queued'].includes(tx.status);
      return J({ error: pending ? 'Payment is still processing.' : 'This payment was not completed.', retry: pending }, pending ? 202 : 400);
    }
    if (tx.reference !== reference) return J({ error: 'Reference mismatch.' }, 400);
    if (String(tx.customer && tx.customer.email || '').toLowerCase() !== email) {
      return J({ error: 'That email does not match this payment.' }, 403);
    }
    if (tx.currency !== 'NGN') return J({ error: 'Unsupported currency.' }, 400);

    let meta = tx.metadata || {}; if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
    const tier_id = String(meta.tier_id || '').trim();
    const buyer_name = String(meta.buyer_name || '').trim().slice(0, 120);
    const phone = String(meta.phone || '').trim().slice(0, 30);
    if (!tier_id || !buyer_name) { await alertOnce(env, reference, 'RAE: paid ticket has incomplete details', ['Email: ' + email, 'Amount: ' + tx.amount]); return J({ error: 'Payment details incomplete. Contact the organisers with your reference.' }, 400); }

    const S = svc(env), base = env.SUPABASE_URL + '/rest/v1';
    const tr = await fetch(`${base}/ticket_tiers?id=eq.${encodeURIComponent(tier_id)}&select=id,name,kind,price_kobo`, { headers: S });
    const tiers = await tr.json();
    if (!Array.isArray(tiers) || !tiers[0]) { await alertOnce(env, reference, 'RAE: paid ticket has an unknown type', ['Tier: ' + tier_id, 'Email: ' + email]); return J({ error: 'Unknown ticket type. Contact the organisers with your reference.' }, 400); }
    const tier = tiers[0];
    if (!amountOk(tx.amount, tier.price_kobo)) {
      await alertOnce(env, reference, 'RAE: paid amount does not match the price', ['Paid (kobo): ' + tx.amount, 'Price (kobo): ' + tier.price_kobo, 'Email: ' + email]);
      return J({ error: 'Amount paid does not match the ticket price. Contact the organisers with your reference.' }, 400);
    }

    // Idempotent: the webhook or an earlier call may already have inserted it.
    const ins = await fetch(`${base}/tickets?on_conflict=reference`, {
      method: 'POST',
      headers: { ...S, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ reference, tier_id, buyer_name, phone, email, amount_kobo: Number(tx.amount), verified: true })
    });
    if (!ins.ok) { console.error('ticket insert', ins.status, await ins.text()); await alertOnce(env, reference, 'RAE: paid ticket could not be saved', ['Database status: ' + ins.status, 'Email: ' + email, 'Buyer: ' + buyer_name]); return J({ error: 'Could not save your pass (database error ' + ins.status + ').', retry: true }, 500); }

    const gr = await fetch(`${base}/tickets?reference=eq.${encodeURIComponent(reference)}&select=reference,tier_id,buyer_name,qr_token,checked_in_at,revoked`, { headers: S });
    const rows = await gr.json();
    if (!Array.isArray(rows) || !rows[0]) return J({ error: 'Could not load your pass. Try again.', retry: true }, 500);
    if (rows[0].revoked) return J({ error: 'This pass is no longer valid. Contact the organisers.' }, 403);
    delete rows[0].revoked;
    // If the buyer is signed in, link this ticket to their account (best effort).
    const auth = request.headers.get('Authorization') || '';
    if (/^Bearer\s+\S+$/.test(auth) && env.SUPABASE_ANON_KEY) {
      try {
        const ur = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey: env.SUPABASE_ANON_KEY } });
        const u = ur.ok ? await ur.json() : null;
        if (u && u.id && String(u.email || '').toLowerCase() === email) {
          await fetch(`${base}/tickets?reference=eq.${encodeURIComponent(reference)}&user_id=is.null`, {
            method: 'PATCH', headers: { ...S, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
            body: JSON.stringify({ user_id: u.id })
          });
        }
      } catch (e) { /* ignore */ }
    }
    return J({ success: true, ticket: rows[0], tier_name: tier.name, kind: tier.kind });
  } catch (e) {
    console.error('verify error', e && e.message);
    return J({ error: 'Server error. Please try again.', retry: true }, 500);
  }
}
