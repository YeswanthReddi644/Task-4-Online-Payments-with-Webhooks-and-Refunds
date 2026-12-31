import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startShop } from './helpers.js';

async function createCheckout(shop, slot = 'VN-C1-2026-12-19-18', phone = '9000000301') {
  const hold = await shop.post('/api/holds', { slotId: slot, name: 'Payment Test', phone });
  assert.equal(hold.status, 201);
  const checkout = await shop.post(`/api/holds/${hold.body.holdId}/checkout`);
  assert.equal(checkout.status, 201);
  return { holdId: hold.body.holdId, orderId: checkout.body.orderId };
}

test('P5 captured payment books the held slot', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await createCheckout(shop);
    const { payment } = shop.sim.pay(orderId, 'success');
    const result = await shop.visit(shop.sim.returnUrlFor(orderId, payment.id));
    assert.equal(result.status, 200);
    assert.match(result.text, /Your slot is booked/);
    const hold = await shop.get(`/api/holds/${holdId}`);
    assert.equal(hold.body.state, 'booked');
    assert.ok(hold.body.bookingRef);
  } finally { await shop.close(); }
});

test('P5 failed payment is recorded but does not book the slot', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await createCheckout(shop, 'VN-C1-2026-12-19-19', '9000000302');
    const { payment, event } = shop.sim.pay(orderId, 'fail');
    const hook = await shop.sim.deliver(event.id);
    assert.equal(hook.status, 200);
    const result = await shop.visit(shop.sim.returnUrlFor(orderId, payment.id));
    assert.match(result.text, /Your payment did not go through/);
    assert.equal((await shop.get(`/api/holds/${holdId}`)).body.state, 'held');
  } finally { await shop.close(); }
});

test('P4 wrong webhook signature returns 401 and changes nothing', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await createCheckout(shop, 'VN-C1-2026-12-19-20', '9000000303');
    const { event } = shop.sim.pay(orderId, 'success');
    const bad = await shop.sim.deliver(event.id, { badSignature: true });
    assert.equal(bad.status, 401);
    assert.equal((await shop.get(`/api/holds/${holdId}`)).body.state, 'held');
    const good = await shop.sim.deliver(event.id);
    assert.equal(good.status, 200);
    assert.equal((await shop.get(`/api/holds/${holdId}`)).body.state, 'booked');
  } finally { await shop.close(); }
});

test('P4 repeated webhook event creates only one booking', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await createCheckout(shop, 'VN-C2-2026-12-19-18', '9000000304');
    const { event } = shop.sim.pay(orderId, 'success');
    assert.equal((await shop.sim.deliver(event.id)).status, 200);
    assert.equal((await shop.sim.deliver(event.id)).status, 200);
    const hold = await shop.get(`/api/holds/${holdId}`);
    assert.equal(hold.body.state, 'booked');
    assert.ok(hold.body.bookingRef);
    const bookings = shop.db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE hold_id=?').get(holdId);
    assert.equal(bookings.n, 1);
  } finally { await shop.close(); }
});

test('P6 gateway refuses a refund larger than the remaining captured amount', async () => {
  const shop = await startShop();
  try {
    const { orderId } = await createCheckout(shop, 'VN-C2-2026-12-19-19', '9000000305');
    const { payment, event } = shop.sim.pay(orderId, 'success');
    assert.equal((await shop.sim.deliver(event.id)).status, 200);
    const booking = await shop.get(`/api/bookings/${shop.db.prepare('SELECT ref FROM bookings WHERE payment_id=?').get(payment.id).ref}`);
    assert.equal(booking.status, 200);
    const auth = `Basic ${Buffer.from(`${shop.keys.keyId}:${shop.keys.keySecret}`).toString('base64')}`;
    // Refund the full amount once using the app's cancellation flow.
    const cancelled = await shop.post(`/api/bookings/${booking.body.ref}/cancel`, { phone: '9000000305' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.booking.refund.status, 'processed');
    assert.equal(shop.sim.refundsForPayment(payment.id).length, 1);
    // A new idempotency key cannot refund money that has already been returned.
    const tooLarge = await fetch(`${shop.gatewayBase}/v1/payments/${payment.id}/refunds`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json', 'idempotency-key': 'test-extra-refund' },
      body: JSON.stringify({ amount: payment.amount }),
    });
    assert.equal(tooLarge.status, 400);
    assert.equal((await tooLarge.json()).error.code, 'REFUND_TOO_LARGE');
  } finally { await shop.close(); }
});
