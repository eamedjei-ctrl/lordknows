// Moolre calls this when a payment finishes. The body is only a hint: whether the
// order was paid is asked of Moolre's own API (settle), so a forged call can't mark one paid.
import { getStore } from '@netlify/blobs';
import { moolre } from '../orders/moolre.mjs';
import { settle, telegram } from '../orders/shop.mjs';

export default async (req) => {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: owner } = process.env;
  const body = await req.json().catch(() => ({}));
  const reference = String(body?.data?.externalref || '');
  try {
    await settle(reference, { owner, moolre: moolre(process.env), tg: telegram(token), store: getStore({ name: 'orders', consistency: 'strong' }) });
  } catch (e) {
    console.error('moolre callback failed:', e.message);
    return new Response('try again', { status: 503 }); // Moolre retries
  }
  return new Response('ok');
};

export const config = { path: '/api/moolre', method: 'POST', rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
