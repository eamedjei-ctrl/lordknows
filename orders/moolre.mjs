// Moolre: a hosted payment page per order, and Moolre's own answer on whether it was paid.
// https://docs.moolre.com  (guides: payment links, collect payments)
const API = 'https://api.moolre.com';

export class MoolreError extends Error {}

export function moolre({ MOOLRE_USER: user, MOOLRE_PUBKEY: key, MOOLRE_ACCOUNT: account }) {
  if (!user || !key || !account) return null;
  const call = async (path, body) => {
    const r = await fetch(API + path, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'X-API-USER': user, 'X-API-PUBKEY': key },
      body: JSON.stringify({ ...body, accountnumber: account }),
    });
    const out = await r.json().catch(() => ({}));
    return { ok: r.ok, ...out };
  };
  return {
    // One-time page for this order; Moolre sends the customer back to `back` afterwards.
    async link(order, { email, back, callback }) {
      const out = await call('/embed/link', {
        type: 1, amount: order.total.toFixed(2), currency: order.currency, externalref: order.reference,
        email, reusable: '0', expiration_time: 60, redirect: back, callback, metadata: { reference: order.reference },
      });
      if (out.code !== 'POS09' || !out.data?.authorization_url) throw new MoolreError(`link: ${out.code} ${out.message || ''}`);
      return out.data.authorization_url;
    },
    // { paid: true, amount, id } | { failed: true } | {} (not settled yet)
    async status(reference) {
      const out = await call('/open/transact/status', { type: 1, idtype: 1, id: reference });
      const d = out.data || {};
      if (String(d.txstatus) === '1') return { paid: true, amount: Number(d.amount), id: String(d.transactionid || '') };
      if (String(d.txstatus) === '2') return { failed: true };
      return {};
    },
  };
}
