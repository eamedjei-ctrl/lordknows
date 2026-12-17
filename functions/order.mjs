// GET  /api/order           is ordering open?
// POST /api/order           place an order
// POST /api/checkout/quote  price a bag
import { getStore } from '@netlify/blobs';
import shop from '../orders/catalogue.mjs';
import { Refused, placeOrder, quote, readBag, telegram } from '../orders/shop.mjs';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export default async (req) => {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: owner, TELEGRAM_BOT_NAME: bot } = process.env;
  const open = Boolean(token && owner && bot);
  const url = new URL(req.url);
  if (req.method === 'GET') return json({ open });
  const origin = req.headers.get('origin');
  if (origin && origin !== url.origin) return json({ detail: 'This request came from another website and was refused.' }, 403);
  try {
    const text = await req.text();
    if (text.length > 20_000) throw new Refused('That order is too large.', 413);
    let body;
    try { body = JSON.parse(text); } catch { throw new Refused('Please check your details and try again.'); }
    if (url.pathname.endsWith('/quote')) return json(quote(readBag(body?.items, shop), shop));
    if (!open) throw new Refused('Ordering isn’t open yet.', 503);
    const order = await placeOrder(body, { shop, owner, tg: telegram(token), store: getStore({ name: 'orders', consistency: 'strong' }) });
    return json({ reference: order.reference, track: `https://t.me/${bot}?start=${order.reference}` });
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
