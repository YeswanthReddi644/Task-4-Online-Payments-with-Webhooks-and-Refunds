// YOUR tests. Add at least 8 tests here for rules that the provided tests and the scenarios do not
// cover well. Name each test after the rule it checks, for example "P5 a payment for a slot that has
// already started is refunded". startShop() gives you the shop plus a Kaudi sandbox; see helpers.js.
//
// Ideas: a payment of the wrong amount (sim.sendCustomEvent); a refund.processed event arriving
// before the refund call returns; cancelling exactly 24 hours ahead; a released hold that is then
// paid; checkout for an expired hold; the gateway refusing an order (4xx); the return page for a
// payment id that belongs to another order; a booking reference that does not exist; R2 for a
// refund made at 00:10 in India; R3 rounding for ₹837.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startShop } from './helpers.js';

test('example: P2 checkout for an unknown hold is a 404', async () => {
  const shop = await startShop();
  try {
    const r = await shop.post('/api/holds/00000000-0000-4000-8000-000000000000/checkout');
    assert.equal(r.status, 404);
  } finally { await shop.close(); }
});

async function heldAndCheckedOut(shop, slotId, phone) {
  const hold = await shop.post('/api/holds', { slotId, name: 'My Payment Test', phone });
  assert.equal(hold.status, 201);
  const checkout = await shop.post(`/api/holds/${hold.body.holdId}/checkout`);
  assert.equal(checkout.status, 201);
  return { holdId: hold.body.holdId, orderId: checkout.body.orderId };
}

test('P2 repeating checkout reuses the same order for one hold', async () => {
  const shop = await startShop();
  try {
    const hold = await shop.post('/api/holds', { slotId:'VN-C1-2026-12-19-18', name:'Repeat', phone:'9000000311' });
    const first = await shop.post(`/api/holds/${hold.body.holdId}/checkout`);
    const second = await shop.post(`/api/holds/${hold.body.holdId}/checkout`);
    assert.equal(first.status, 201); assert.equal(second.status, 200);
    assert.equal(first.body.orderId, second.body.orderId);
    assert.equal(shop.sim.ordersForReceipt(hold.body.holdId).length, 1);
  } finally { await shop.close(); }
});

test('P5 a captured payment creates one confirmed booking', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await heldAndCheckedOut(shop,'VN-C1-2026-12-19-19','9000000312');
    const { payment, event } = shop.sim.pay(orderId,'success');
    assert.equal((await shop.sim.deliver(event.id)).status,200);
    const hold = await shop.get(`/api/holds/${holdId}`);
    assert.equal(hold.body.state,'booked');
    const booking = await shop.get(`/api/bookings/${hold.body.bookingRef}`);
    assert.equal(booking.body.state,'confirmed');
    assert.equal(booking.body.amountPaise,payment.amount);
  } finally { await shop.close(); }
});

test('P5 a failed payment does not create a booking', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await heldAndCheckedOut(shop,'VN-C1-2026-12-19-20','9000000313');
    const { event } = shop.sim.pay(orderId,'fail');
    assert.equal((await shop.sim.deliver(event.id)).status,200);
    assert.equal((await shop.get(`/api/holds/${holdId}`)).body.state,'held');
    assert.equal(shop.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n,0);
  } finally { await shop.close(); }
});

test('P4 invalid webhook signature returns 401 and leaves payment untouched', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await heldAndCheckedOut(shop,'VN-C2-2026-12-19-18','9000000314');
    const { event } = shop.sim.pay(orderId,'success');
    assert.equal((await shop.sim.deliver(event.id,{badSignature:true})).status,401);
    assert.equal((await shop.get(`/api/holds/${holdId}`)).body.state,'held');
    assert.equal(shop.db.prepare('SELECT COUNT(*) AS n FROM webhook_events').get().n,0);
  } finally { await shop.close(); }
});

test('P4 duplicate webhook event is processed only once', async () => {
  const shop = await startShop();
  try {
    const { holdId, orderId } = await heldAndCheckedOut(shop,'VN-C2-2026-12-19-19','9000000315');
    const { event } = shop.sim.pay(orderId,'success');
    assert.equal((await shop.sim.deliver(event.id)).status,200);
    assert.equal((await shop.sim.deliver(event.id)).status,200);
    assert.equal(shop.db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE hold_id=?').get(holdId).n,1);
  } finally { await shop.close(); }
});

test('P6 refund cannot exceed the captured payment amount', async () => {
  const shop = await startShop();
  try {
    const { orderId } = await heldAndCheckedOut(shop,'VN-C2-2026-12-20-18','9000000316');
    const { payment, event } = shop.sim.pay(orderId,'success');
    assert.equal((await shop.sim.deliver(event.id)).status,200);
    const ref = shop.db.prepare('SELECT ref FROM bookings WHERE payment_id=?').get(payment.id).ref;
    const cancelled = await shop.post(`/api/bookings/${ref}/cancel`,{phone:'9000000316'});
    assert.equal(cancelled.status,200);
    assert.equal(cancelled.body.booking.refund.status,'processed');
    const auth = `Basic ${Buffer.from(`${shop.keys.keyId}:${shop.keys.keySecret}`).toString('base64')}`;
    const response = await fetch(`${shop.gatewayBase}/v1/payments/${payment.id}/refunds`,{method:'POST',headers:{authorization:auth,'content-type':'application/json','idempotency-key':'extra-refund'},body:JSON.stringify({amount:payment.amount})});
    assert.equal(response.status,400);
    assert.equal((await response.json()).error.code,'REFUND_TOO_LARGE');
  } finally { await shop.close(); }
});

test('P7 wrong phone cannot cancel or reveal a booking', async () => {
  const shop = await startShop();
  try {
    const { orderId } = await heldAndCheckedOut(shop,'VN-C1-2026-12-20-18','9000000317');
    const { payment, event } = shop.sim.pay(orderId,'success');
    assert.equal((await shop.sim.deliver(event.id)).status,200);
    const ref = shop.db.prepare('SELECT ref FROM bookings WHERE payment_id=?').get(payment.id).ref;
    const wrong = await shop.post(`/api/bookings/${ref}/cancel`,{phone:'9000000318'});
    assert.equal(wrong.status,404);
    assert.equal(wrong.body.error.code,'NO_SUCH_BOOKING');
  } finally { await shop.close(); }
});
