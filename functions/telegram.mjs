// Telegram sends the bot's messages here. Only requests carrying our secret are accepted.
import { timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { handleUpdate, telegram } from '../orders/shop.mjs';

export default async (req) => {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: owner, TELEGRAM_WEBHOOK_SECRET: secret } = process.env;
  const sent = Buffer.from(req.headers.get('x-telegram-bot-api-secret-token') || '');
  const want = Buffer.from(secret || '');
  if (!token || !owner || !want.length || sent.length !== want.length || !timingSafeEqual(sent, want)) return new Response('Not allowed', { status: 401 });
  try {
    await handleUpdate(await req.json(), { owner, tg: telegram(token), store: getStore({ name: 'orders', consistency: 'strong' }) });
  } catch (e) {
    console.error('bot update failed:', e.message); // still answer 200, or Telegram repeats it for hours
  }
  return new Response('ok');
};

export const config = { path: '/api/telegram', method: 'POST' };
