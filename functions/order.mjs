// GET  /api/order           is ordering open? can bags be paid for?
// GET  /api/order?reference=   has this order been paid?
// POST /api/order           place an order
// POST /api/checkout/quote  price a bag
import { getStore } from '@netlify/blobs';
import shop from '../orders/catalogue.mjs';
import { moolre as connect } from '../orders/moolre.mjs';
import { Refused, placeOrder, quote, readBag, settle, telegram } from '../orders/shop.mjs';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export default async (req) => {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: owner, TELEGRAM_BOT_NAME: bot } = process.env;
  const open = Boolean(token && owner && bot);
  const url = new URL(req.url);
  const pay = connect(process.env);
  const store = getStore({ name: 'orders', consistency: 'strong' });
  if (req.method === 'GET') {
    const reference = url.searchParams.get('reference');
    if (!reference) return json({ open, pay: open && Boolean(pay) });
    try {
      const order = await settle(reference, { store, owner, moolre: pay, tg: telegram(token) });
      if (!order) return json({ detail: 'Order not found.' }, 404);
      return json({ payment: order.payment, track: `https://t.me/${bot}?start=${order.reference}` });
    } catch (e) {
      console.error('payment check failed:', e.message);
      return json({ payment: 'awaiting' }); // ask again in a moment
    }
  }
  const origin = req.headers.get('origin');
  if (origin && origin !== url.origin) return json({ detail: 'This request came from another website and was refused.' }, 403);
  try {
    const text = await req.text();
    if (text.length > 20_000) throw new Refused('That order is too large.', 413);
    let body;
    try { body = JSON.parse(text); } catch { throw new Refused('Please check your details and try again.'); }
    if (url.pathname.endsWith('/quote')) return json(quote(readBag(body?.items, shop), shop));
    if (!open) throw new Refused('Ordering isn’t open yet.', 503);
    const site = url.origin;
    const { order, payUrl } = await placeOrder(body, {
      shop, owner, store, tg: telegram(token),
      pay: pay && ((o) => pay.link(o, { email: shop.contactEmail, back: `${site}/checkout?order=${o.reference}`, callback: `${site}/api/moolre` })),
    });
    return json({ reference: order.reference, pay: payUrl, track: `https://t.me/${bot}?start=${order.reference}` });
  } catch (e) {
    if (e instanceof Refused) return json({ detail: e.message }, e.status);
    console.error('order failed:', e.message);
    return json({ detail: 'We couldn’t place your order. Please try again.' }, 502);
  }
};

export const config = {
  path: ['/api/order', '/api/checkout/quote'],
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 40, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
