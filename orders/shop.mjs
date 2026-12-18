// Orders on the Netlify site: check, price, store, and track them through a Telegram bot.
// `store` is a Netlify Blobs store and `tg(method, body)` calls Telegram; both are passed in so tests can fake them.
import { randomInt } from 'node:crypto';

export class Refused extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

// ---- Bag ----
export function readBag(items, shop) {
  if (!Array.isArray(items) || !items.length || items.length > 50) throw new Refused('Your bag is empty.');
  return items.map((it) => {
    const [slug, size] = String(it?.id).split('/');
    const p = Object.hasOwn(shop.products, slug) ? shop.products[slug] : null;
    if (!p || !p.sizes.includes(size)) throw new Refused('A piece in your bag is no longer available. Reload the page to update your bag.', 409);
    if (!Number.isInteger(it.quantity) || it.quantity < 1 || it.quantity > 20) throw new Refused('Please check the quantities in your bag.');
    return { slug, size, quantity: it.quantity, name: p.name, meta: p.meta, price: p.price };
  });
}

// Same rules as backend/app/routers/checkout.py: every complete look in the bag gets the full-look saving.
export function quote(lines, shop) {
  if (lines.some((l) => l.price === null)) return { subtotal: null, saving: null, total: null };
  const cents = (slug) => Math.round(shop.products[slug].price * 100);
  const left = {};
  lines.forEach((l) => { left[l.slug] = (left[l.slug] || 0) + l.quantity; });
  const subtotal = lines.reduce((s, l) => s + cents(l.slug) * l.quantity, 0);
  const offers = shop.looks
    .filter((look) => look.every((s) => left[s]))
    .map((look) => {
      const full = look.reduce((s, slug) => s + cents(slug), 0);
      return { look, off: full - Math.round(Number((full * (1 - shop.bundleSaving)).toFixed(4))) };
    })
    .sort((a, b) => b.off - a.off);
  let saving = 0;
  for (const { look, off } of offers) {
    const sets = Math.min(...look.map((s) => Math.floor(left[s] / look.filter((x) => x === s).length)));
    saving += off * sets;
    look.forEach((s) => { left[s] -= sets; });
  }
  return { subtotal: subtotal / 100, saving: saving / 100, total: (subtotal - saving) / 100 };
}

// ---- Placing an order ----
const FIELDS = {
  name: [/^.{2,120}$/, 'Please enter your name.'],
  email: [/^(?=.{3,254}$)[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Please enter a valid email address.'],
  phone: [/^\+?[0-9 ()-]{7,20}$/, 'Please enter a valid phone number.'],
  address: [/^.{3,300}$/, 'Please enter your address.'],
  city: [/^.{2,120}$/, 'Please enter your town or city.'],
};
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0, 1: easy to read out
export const REFERENCE = /^LK-\d{6}-[A-HJKMNP-Z2-9]{8}$/;

// With `pay` (Moolre) and a priced bag, the order waits for payment and the shop hears of it once paid.
export async function placeOrder(body, { shop, store, tg, owner, pay, now = new Date() }) {
  const lines = readBag(body?.items, shop);
  const customer = {};
  for (const [field, [rule, problem]] of Object.entries(FIELDS)) {
    const value = String(body[field] ?? '').replace(/\s+/g, ' ').trim();
    if (!rule.test(value)) throw new Refused(problem);
    customer[field] = value;
  }
  const code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
  const order = {
    reference: `LK-${now.toISOString().slice(2, 10).replaceAll('-', '')}-${code}`,
    status: 'new', placed: now.toISOString(), customer, currency: shop.currency,
    lines: lines.map(({ name, meta, size, quantity }) => ({ name, meta, size, quantity })),
    ...quote(lines, shop), followers: [],
  };
  order.payment = pay && order.total > 0 ? 'awaiting' : 'none';
  await store.setJSON(order.reference, order);
  if (order.payment === 'awaiting') {
    try {
      return { order, payUrl: await pay(order) };
    } catch (e) {
      await store.delete(order.reference);
      throw e;
    }
  }
  try {
    await tg('sendMessage', { chat_id: owner, text: `🛍 New order\n\n${describe(order)}`, reply_markup: buttons(order) });
  } catch (e) {
    await store.delete(order.reference); // the shop never heard about it, so don't tell the customer it was placed
    throw e;
  }
  return { order };
}

// Ask Moolre about an order still waiting for payment, and record the answer.
export async function settle(reference, { store, tg, owner, moolre }) {
  const order = REFERENCE.test(reference) ? await read(store, reference) : null;
  if (!order) return null;
  if (order.payment !== 'awaiting' || !moolre) return order;
  const s = await moolre.status(reference);
  if (s.failed) {
    order.payment = 'failed';
    await store.setJSON(reference, order);
  } else if (s.paid) {
    if (Math.round(s.amount * 100) !== Math.round(order.total * 100)) {
      console.error(`moolre amount ${s.amount} for ${reference}, expected ${order.total}`);
      await tg('sendMessage', { chat_id: owner, text: `⚠️ ${reference}: Moolre reports ${order.currency} ${s.amount}, but the order is ${order.currency} ${order.total.toFixed(2)}. Check it in Moolre before sending anything.` });
      order.payment = 'mismatch';
      await store.setJSON(reference, order);
      return order;
    }
    order.payment = 'paid';
    order.paid = { at: new Date().toISOString(), moolre: s.id };
    await store.setJSON(reference, order);
    await tg('sendMessage', { chat_id: owner, text: `💰 New paid order\n\n${describe(order)}`, reply_markup: buttons(order) });
  }
  return order;
}

// ---- The bot ----
const STATUS = {
  new: ['🆕', 'New', 'We have your order and will contact you to confirm it.'],
  confirmed: ['✅', 'Confirmed', 'Your order is confirmed.'],
  sent: ['🚚', 'Sent', 'Your order is on its way.'],
  delivered: ['📦', 'Delivered', 'Your order has been delivered.'],
  cancelled: ['❌', 'Cancelled', 'Your order was cancelled.'],
};
const label = (s) => `${STATUS[s][0]} ${STATUS[s][1]}`;

function describe(o) {
  const c = o.customer;
  return [
    o.reference, `Status: ${label(o.status)}`, '',
    ...o.lines.map((l) => `${l.quantity} × ${l.name} (${l.meta}), ${l.size}`), '',
    o.total === null ? 'Total: not priced yet' : `Total: ${o.currency} ${o.total.toFixed(2)}${o.saving ? ` (full look saving ${o.saving.toFixed(2)})` : ''}`,
    o.payment === 'paid' ? `💰 Paid with Moolre${o.paid?.moolre ? ` (${o.paid.moolre})` : ''}` : 'Not paid online', '', c.name, c.phone, c.email, `${c.address}, ${c.city}`,
  ].join('\n').slice(0, 4000);
}

function buttons(o) {
  const b = Object.keys(STATUS).filter((s) => s !== o.status && s !== 'new')
    .map((s) => ({ text: label(s), callback_data: `${s}:${o.reference}` }));
  return { inline_keyboard: [b.slice(0, 2), b.slice(2)].filter((r) => r.length) };
}

const read = (store, reference) => store.get(reference, { type: 'json' });

// References start with the date, so the newest sort last.
async function load(store, since = '', most = Infinity) {
  const { blobs } = await store.list();
  const keys = blobs.map((b) => b.key).filter((k) => REFERENCE.test(k) && k.slice(3, 9) >= since).sort().slice(-most);
  const orders = [];
  for (let i = 0; i < keys.length; i += 50) orders.push(...await Promise.all(keys.slice(i, i + 50).map((k) => read(store, k))));
  return orders.filter((o) => o && !['awaiting', 'failed'].includes(o.payment)); // unpaid checkouts aren't orders
}

// A sale is an order you've confirmed, sent or delivered. Days are UTC, which is Ghana time.
async function sales(store, now) {
  const day = (n) => new Date(now - n * 864e5).toISOString().slice(0, 10);
  const orders = await load(store, day(29).slice(2).replaceAll('-', ''));
  const sold = orders.filter((o) => ['confirmed', 'sent', 'delivered'].includes(o.status));
  const part = (title, from) => {
    const list = sold.filter((o) => o.placed.slice(0, 10) >= from);
    const priced = list.filter((o) => o.total !== null);
    const sum = priced.reduce((s, o) => s + Math.round(o.total * 100), 0) / 100;
    const pieces = list.reduce((n, o) => n + o.lines.reduce((m, l) => m + l.quantity, 0), 0);
    const missing = list.length - priced.length;
    return `${title}: ${list.length} sold, ${pieces} pcs${priced.length ? `, ${priced[0].currency} ${sum.toFixed(2)}` : ''}${missing ? ` (${missing} without a price)` : ''}`;
  };
  const count = {};
  sold.forEach((o) => o.lines.forEach((l) => { const k = `${l.name} (${l.meta})`; count[k] = (count[k] || 0) + l.quantity; }));
  const top = Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n], i) => `${i + 1}. ${k}: ${n}`);
  const waiting = orders.filter((o) => o.status === 'new').length;
  return ['📊 Sales', '', part('Today', day(0)), part('Last 7 days', day(6)), part('Last 30 days', day(29)),
    ...(top.length ? ['', 'Best sellers, 30 days', ...top] : []), '', `Waiting for you to confirm: ${waiting}`].join('\n');
}

async function listOrders(store, all) {
  const orders = (await load(store, '', 200))
    .filter((o) => all || !['delivered', 'cancelled'].includes(o.status))
    .sort((a, b) => b.placed.localeCompare(a.placed));
  if (!orders.length) return all ? 'No orders yet.' : 'No open orders.';
  const rows = orders.slice(0, 30).map((o) =>
    `${STATUS[o.status][0]} ${o.reference}\n${o.customer.name} · ${o.lines.reduce((n, l) => n + l.quantity, 0)} pcs · ${STATUS[o.status][1]}`);
  return `${all ? 'Latest' : 'Open'} orders: ${orders.length}\n\n${rows.join('\n\n')}\n\nSend an order number to open it.`;
}

export async function handleUpdate(update, { store, tg, owner, now = new Date() }) {
  const isOwner = (id) => String(id) === String(owner);

  if (update.callback_query) {
    const q = update.callback_query;
    const answer = (text) => tg('answerCallbackQuery', { callback_query_id: q.id, text });
    const [status, reference] = String(q.data).split(':');
    if (!isOwner(q.from.id) || !Object.hasOwn(STATUS, status) || !REFERENCE.test(reference)) return answer('Not allowed.');
    const order = await read(store, reference);
    if (!order) return answer('That order no longer exists.');
    if (order.status !== status) {
      order.status = status;
      await store.setJSON(reference, order);
      for (const id of order.followers) {
        // a customer may have blocked the bot: carry on
        await tg('sendMessage', { chat_id: id, text: `${reference}\n${label(status)}\n${STATUS[status][2]}` }).catch(() => {});
      }
    }
    await answer(label(status));
    if (q.message) {
      // Telegram refuses an edit that changes nothing (a double tap): harmless
      await tg('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: describe(order), reply_markup: buttons(order) }).catch(() => {});
    }
    return;
  }

  const m = update.message;
  if (!m?.text || m.chat.type !== 'private') return;
  const say = (text, extra = {}) => tg('sendMessage', { chat_id: m.chat.id, text, ...extra });
  const text = m.text.trim();
  const reference = text.replace(/^\/start\s+/, '').toUpperCase();
  const order = REFERENCE.test(reference) ? await read(store, reference) : null;

  if (isOwner(m.from.id)) {
    if (order) return say(describe(order), { reply_markup: buttons(order) });
    if (/^\/sales\b/.test(text)) return say(await sales(store, now));
    if (/^\/all\b/.test(text)) return say(await listOrders(store, true));
    if (/^\/orders\b/.test(text)) return say(await listOrders(store, false));
    return say(`${REFERENCE.test(reference) ? 'I can’t find that order.\n\n' : ''}/sales: sales summary\n/orders: open orders\n/all: latest orders\nOr send an order number to open it.\n\nNew orders arrive here by themselves.`);
  }
  if (order && ['awaiting', 'failed'].includes(order.payment)) return say(`${reference}\nWe haven’t received payment for this order.`);
  if (!order) return say(REFERENCE.test(reference) ? 'I can’t find that order. Please check the number.' : 'Send me your order number to see where your order is. It looks like LK-261217-ABCD2345.');
  if (!order.followers.includes(m.chat.id) && order.followers.length < 5) {
    order.followers.push(m.chat.id);
    await store.setJSON(reference, order);
  }
  return say(`${reference}\n${label(order.status)}\n${STATUS[order.status][2]}\n\nI’ll message you here when this changes.`);
}

// ---- Telegram ----
export const telegram = (token) => async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const out = await r.json().catch(() => ({}));
  if (!out.ok) throw new Error(`Telegram ${method}: ${out.error_code || r.status} ${out.description || ''}`);
  return out.result;
};
