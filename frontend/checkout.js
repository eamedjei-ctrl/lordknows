/* Lord Knows — checkout. Uses the bag and catalogue from runway.js (window.LordKnows). */
(() => {
  'use strict';
  const { Bag, BagRows, money, hasPrice } = window.LordKnows;
  const $ = (s) => document.querySelector(s);
  // Payments started from this browser and what was in the bag for each, so a
  // finished one is recognised even if the customer never came back from Paystack.
  const Started = {
    KEY: 'lk-checkout-started',
    all() { try { const v = JSON.parse(localStorage.getItem(this.KEY)); return Array.isArray(v) ? v : []; } catch { return []; } },
    save(list) { try { localStorage.setItem(this.KEY, JSON.stringify(list.slice(-5))); } catch { /* storage blocked */ } },
    add(reference, items) { this.save([...this.all(), { reference, items }]); },
    drop(reference) { this.save(this.all().filter((s) => s.reference !== reference)); },
  };

  // Back from Paystack: take the paid pieces out of the bag, once.
  const result = $('[data-result]');
  if (result) {
    const { result: outcome, reference } = result.dataset;
    const order = Started.all().find((s) => s.reference === reference);
    if (outcome === 'paid' && order) {
      Started.drop(reference);
      order.items.forEach(({ id, quantity }) => {
        const left = Bag.items.find((e) => e.id === id);
        if (left) Bag.setQty(id, left.quantity - quantity);
      });
    }
    return;
  }

  const form = $('[data-co-form]');
  const pay = $('[data-co-pay]');
  const error = $('[data-co-error]');
  const list = $('[data-co-items]');
  const totals = $('[data-co-totals]');
  const live = form.dataset.payments === 'on'; // pay through Paystack
  let ordering = false; // or send the order to the shop (the Netlify copy)…
  let moolrePay = false; // …paid on Moolre's page when the bag is priced
  let done = false;
  let total = null;
  let latest = 0;
  let paying = false;

  async function post(url, body) {
    let r;
    try {
      r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new Error('We couldn’t connect. Check your internet and try again.'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Please check your details and try again.');
    return data;
  }

  // Already paid, or still being approved (mobile money)? Show that instead of charging again.
  async function alreadyPaying() {
    for (const { reference } of Started.all()) {
      const r = await fetch(`/api/checkout/status?reference=${encodeURIComponent(reference)}`).catch(() => null);
      const state = r?.ok ? (await r.json()).result : 'unknown';
      if (state === 'paid' || state === 'pending') {
        location.assign(`/checkout/complete?reference=${encodeURIComponent(reference)}`);
        return true;
      }
      if (state === 'unknown') throw new Error('We couldn’t check your last payment. Please try again in a minute.');
    }
    return false;
  }

  const payLabel = () => (ordering && !(moolrePay && total) ? 'Place order' : total ? `Pay ${money(total)}` : 'Pay');
  const note = () => {
    $('[data-co-open]').textContent = moolrePay && total
      ? 'You’ll pay by mobile money on Moolre’s secure page.'
      : 'Nothing is charged now. We’ll contact you to confirm your order, payment and delivery.';
  };
  const row = (label, value, cls = '') => `<div class="${cls}"><dt>${label}</dt><dd>${value}</dd></div>`;

  async function render() {
    if (paying || done) return; // the order is fixed once payment is opening
    const empty = !Bag.items.length;
    $('[data-co-empty]').hidden = !empty;
    $('[data-co-body]').hidden = empty;
    const turn = ++latest;
    total = null;
    pay.disabled = true;
    pay.type = 'submit';
    if (empty) return;
    list.innerHTML = BagRows.html();
    try {
      // an unpriced piece means no total: no need to ask the server
      const priced = Bag.items.every((e) => hasPrice(e.id.split('/')[0]));
      const q = priced ? await post('/api/checkout/quote', { items: Bag.items }) : { total: null };
      if (turn !== latest) return; // the bag changed while this was loading
      error.textContent = '';
      total = q.total;
      totals.innerHTML = total === null
        ? row('Total', ordering ? 'We’ll confirm it' : 'Not available yet', 'is-total')
        : (q.saving ? row('Subtotal', money(q.subtotal)) + row('Full look saving', `−${money(q.saving)}`) : '') + row('Total', money(total), 'is-total');
      pay.textContent = payLabel();
      note();
      pay.disabled = !ordering && (!live || !total);
      if (live && !total) error.textContent = 'Some pieces in your bag don’t have a price yet, so they can’t be paid for online.';
    } catch (err) {
      if (turn !== latest) return;
      totals.innerHTML = '';
      error.textContent = err.message;
      pay.type = 'button'; // asks for the total again (see the click below)
      pay.textContent = 'Try again';
      pay.disabled = false;
    }
  }

  BagRows.listen(list, () => $('[data-co-empty] a'));
  document.addEventListener('lk:bag', render);

  pay.addEventListener('click', (e) => { if (pay.type === 'button') { e.preventDefault(); render(); } });

  async function placeOrder() {
    const { reference, track, pay: payUrl } = await post('/api/order', { ...Object.fromEntries(new FormData(form)), items: Bag.items });
    if (payUrl) { location.assign(payUrl); return; } // the bag empties once Moolre confirms
    finish(reference, track, 'Order placed.', 'We’ll contact you to confirm it.');
  }

  function finish(reference, track, title, text) {
    done = true;
    Bag.items = [];
    Bag.save();
    $('[data-co-empty]').hidden = true;
    $('[data-co-body]').hidden = true;
    $('[data-co-done]').hidden = false;
    $('[data-co-done-text]').textContent = `${text} Your order number is ${reference}.`;
    $('[data-co-track]').href = track;
    $('[data-co-track]').hidden = !track;
    $('#co-title').textContent = title;
    $('#co-title').focus();
    scrollTo(0, 0);
  }

  // Back from Moolre: wait for Moolre to confirm the payment.
  async function awaitPayment(reference) {
    done = true;
    $('[data-co-body]').hidden = true;
    $('[data-co-empty]').hidden = true;
    $('#co-title').textContent = 'Checking your payment…';
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`/api/order?reference=${encodeURIComponent(reference)}`).then((x) => x.json()).catch(() => ({}));
      if (r.payment === 'paid') return finish(reference, r.track, 'Payment received.', 'Thank you. We’ll contact you to arrange delivery.');
      if (r.payment === 'failed' || r.payment === undefined) {
        done = false;
        $('#co-title').textContent = 'Checkout.';
        await render(); // (it clears old messages)
        error.textContent = 'Your payment didn’t go through, so nothing was ordered. Your bag is still here: try again.';
        return;
      }
      await new Promise((ok) => setTimeout(ok, 3000));
    }
    finish(reference, '', 'Payment not confirmed yet.', 'If you paid, we’ll still receive it and contact you; please don’t pay again.');
  }

  const setPaying = (on) => { paying = on; list.inert = on; };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (pay.disabled || !(ordering || (live && total))) return;
    error.textContent = '';
    setPaying(true);
    pay.disabled = true;
    pay.textContent = ordering ? 'Placing order…' : 'Opening payment…';
    const items = Bag.items.map((i) => ({ ...i }));
    try {
      if (ordering) { await placeOrder(); return; }
      if (await alreadyPaying()) return;
      const { url, reference } = await post('/api/checkout', { ...Object.fromEntries(new FormData(form)), items, total: total.toFixed(2) });
      Started.add(reference, items);
      location.assign(url);
    } catch (err) {
      setPaying(false);
      error.textContent = err.message;
      pay.disabled = false;
      pay.textContent = payLabel();
    }
  });
  // Coming back with the browser's Back button: unlock the page and check that payment.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    setPaying(false);
    render();
    if (live) alreadyPaying().catch(() => {});
  });

  if (live) alreadyPaying().catch(() => {});
  if (form.dataset.payments === 'request') {
    fetch('/api/order').then((r) => r.json()).then((r) => {
      if (!r.open) return;
      ordering = true;
      moolrePay = Boolean(r.pay);
      $('[data-co-closed]').hidden = true;
      $('[data-co-open]').hidden = false;
      const back = new URLSearchParams(location.search).get('order');
      if (back) awaitPayment(back); else render();
    }).catch(() => { /* ordering stays closed and the page says to email */ });
  }
  render();
})();
