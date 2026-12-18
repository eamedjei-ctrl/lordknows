import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleUpdate, placeOrder, quote, readBag, REFERENCE } from './shop.mjs';

const shop = { currency: 'GHS', bundleSaving: 0.1, looks: [['tee', 'cap']],
  products: { tee: { name: 'Tee', meta: 'Black', sizes: ['S', 'M'], price: 100 }, cap: { name: 'Cap', meta: 'Red', sizes: ['One size'], price: 50 }, bag: { name: 'Tote', meta: '', sizes: ['One size'], price: null } } };
const WHO = { name: 'Ama Test', email: 'ama@example.com', phone: '024 123 4567', address: '1 Ring Road', city: 'Accra' };
const LOOK = [{ id: 'tee/M', quantity: 2 }, { id: 'cap/One size', quantity: 1 }];
const OWNER = 1; const CUSTOMER = 2;

function setup(fail) {
  const data = new Map(); const sent = [];
  const store = { setJSON: async (k, v) => { data.set(k, JSON.stringify(v)); }, get: async (k) => (data.has(k) ? JSON.parse(data.get(k)) : null),
    delete: async (k) => { data.delete(k); }, list: async () => ({ blobs: [...data.keys()].map((key) => ({ key })) }) };
  const tg = async (method, body) => { if (fail) throw new Error('down'); sent.push({ method, ...body }); };
  return { data, sent, deps: { shop, store, tg, owner: OWNER } };
}
const msg = (id, text) => ({ message: { text, from: { id }, chat: { id, type: 'private' } } });
const tap = (id, data) => ({ callback_query: { id: 'q', data, from: { id }, message: { message_id: 9, chat: { id } } } });

test('prices a bag with the full-look saving', () => {
  assert.deepEqual(quote(readBag(LOOK, shop), shop), { subtotal: 250, saving: 15, total: 235 });
  assert.equal(quote(readBag([{ id: 'bag/One size', quantity: 1 }], shop), shop).total, null);
});

test('refuses bad bags and details', async () => {
  for (const items of [[], null, [{ id: 'nope/M', quantity: 1 }], [{ id: 'constructor/M', quantity: 1 }], [{ id: 'tee/XL', quantity: 1 }], [{ id: 'tee/M', quantity: 0 }]]) assert.throws(() => readBag(items, shop));
  const { deps, data } = setup();
  await assert.rejects(placeOrder({ ...WHO, phone: 'x', items: LOOK }, deps), /phone/);
  assert.equal(data.size, 0);
});

test('order, status change and customer tracking', async () => {
  const { deps, sent, data } = setup();
  const { order: { reference } } = await placeOrder({ ...WHO, items: LOOK }, deps);
  assert.match(reference, REFERENCE);
  assert.equal(sent[0].chat_id, OWNER);
  assert.match(sent[0].text, /2 × Tee \(Black\), M[\s\S]*GHS 235\.00[\s\S]*1 Ring Road, Accra/);

  await handleUpdate(msg(CUSTOMER, `/start ${reference}`), deps);
  assert.match(sent.at(-1).text, /New/);
  assert.doesNotMatch(sent.at(-1).text, /Ama|Ring Road/); // no personal details to whoever holds the number

  await handleUpdate(tap(OWNER, `sent:${reference}`), deps);
  assert.equal(JSON.parse(data.get(reference)).status, 'sent');
  assert.ok(sent.some((s) => s.chat_id === CUSTOMER && /on its way/.test(s.text)));
  await handleUpdate(msg(OWNER, '/orders'), deps);
  assert.match(sent.at(-1).text, new RegExp(reference));
  await handleUpdate(tap(OWNER, `delivered:${reference}`), deps);
  await placeOrder({ ...WHO, items: LOOK }, deps); // still new: not a sale
  await handleUpdate(msg(OWNER, '/sales'), deps);
  assert.match(sent.at(-1).text, /Today: 1 sold, 3 pcs, GHS 235\.00[\s\S]*1\. Tee \(Black\): 2[\s\S]*confirm: 1/);
  data.delete([...data.keys()].find((k) => k !== reference));
  await handleUpdate(msg(OWNER, '/orders'), deps);
  assert.equal(sent.at(-1).text, 'No open orders.');
});

test('only the owner can list or change orders', async () => {
  const { deps, sent, data } = setup();
  const { order: { reference } } = await placeOrder({ ...WHO, items: LOOK }, deps);
  await handleUpdate(tap(CUSTOMER, `cancelled:${reference}`), deps);
  assert.equal(JSON.parse(data.get(reference)).status, 'new');
  await handleUpdate(msg(CUSTOMER, '/orders'), deps);
  assert.doesNotMatch(sent.at(-1).text, new RegExp(reference));
});

test('an order the shop was not told about is not kept', async () => {
  const { deps, data } = setup(true);
  await assert.rejects(placeOrder({ ...WHO, items: LOOK }, deps));
  assert.equal(data.size, 0);
});

test('Moolre: paid only when Moolre says so, for the right amount', async () => {
  const { deps, sent, data } = setup();
  let answer = {};
  const moolre = { status: async () => answer };
  const { order, payUrl } = await placeOrder({ ...WHO, items: LOOK }, { ...deps, pay: async (o) => `https://pay.example/${o.reference}` });
  assert.equal(payUrl, `https://pay.example/${order.reference}`);
  assert.equal(sent.length, 0); // nothing to the shop until paid
  await handleUpdate(msg(OWNER, '/orders'), deps);
  assert.equal(sent.at(-1).text, 'No open orders.');

  const { settle } = await import('./shop.mjs');
  assert.equal((await settle(order.reference, { ...deps, moolre })).payment, 'awaiting');
  answer = { paid: true, amount: 1, id: 'M1' };
  assert.equal((await settle(order.reference, { ...deps, moolre })).payment, 'mismatch');
  data.set(order.reference, JSON.stringify({ ...JSON.parse(data.get(order.reference)), payment: 'awaiting' }));
  answer = { paid: true, amount: 235, id: 'M2' };
  assert.equal((await settle(order.reference, { ...deps, moolre })).payment, 'paid');
  assert.match(sent.at(-1).text, /New paid order[\s\S]*Paid with Moolre \(M2\)/);
  const n = sent.length;
  await settle(order.reference, { ...deps, moolre }); // a repeat callback
  assert.equal(sent.length, n);
});

test('Moolre: a failed payment is not an order; an unpriced bag skips payment', async () => {
  const { deps, sent } = setup();
  const { order } = await placeOrder({ ...WHO, items: LOOK }, { ...deps, pay: async () => 'u' });
  const { settle } = await import('./shop.mjs');
  assert.equal((await settle(order.reference, { ...deps, moolre: { status: async () => ({ failed: true }) } })).payment, 'failed');
  await handleUpdate(msg(CUSTOMER, order.reference), deps);
  assert.match(sent.at(-1).text, /haven’t received payment/);
  const r = await placeOrder({ ...WHO, items: [{ id: 'bag/One size', quantity: 1 }] }, { ...deps, pay: async () => 'u' });
  assert.equal(r.payUrl, undefined);
  assert.equal(r.order.payment, 'none');
});
