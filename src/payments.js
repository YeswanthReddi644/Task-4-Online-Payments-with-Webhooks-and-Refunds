// Payment lifecycle for the fictional Kaudi Pay sandbox. See docs/payments-spec.md (P2-P10).
import { randomBytes } from 'node:crypto';
import { ApiError } from './http.js';
import { getHold, effectiveState, isSlotFreeFor, slotStartMs, inTransaction } from './holds.js';
import { GatewayError, verifyWebhookSignature, verifyReturnSignature } from './gateway-client.js';
import { page, escapeHtml } from './pages.js';
import { normalisePhone } from './phone.js';
import { toIstIso } from './ist.js';
import { formatRupees, formatHour } from '../public/format.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bookingChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function bookingRef() { const b = randomBytes(6); return 'KB-' + [...b].map((x) => bookingChars[x % bookingChars.length]).join(''); }
function bookingRow(db, ref) { return db.prepare(`SELECT b.*, h.phone FROM bookings b JOIN holds h ON h.id=b.hold_id WHERE b.ref=?`).get(ref) ?? null; }
function refundView(db, paymentId) {
  return db.prepare(`SELECT amount_paise,status FROM refunds WHERE payment_id=? ORDER BY id LIMIT 1`).get(paymentId) ?? null;
}

export async function startCheckout(ctx, holdId) {
  const hold = getHold(ctx.db, holdId);
  if (!hold) throw new ApiError(404, 'NO_SUCH_HOLD', 'There is no such hold.');
  const existing = ctx.db.prepare('SELECT id,amount_paise FROM payment_orders WHERE hold_id=?').get(hold.id);
  if (existing) return { status: 200, body: { orderId: existing.id, amountPaise: existing.amount_paise, checkoutUrl: `${ctx.config.gateway.baseUrl}/checkout/${encodeURIComponent(existing.id)}` } };
  if (effectiveState(hold, ctx.now) !== 'held') throw new ApiError(409, 'HOLD_NOT_ACTIVE', 'This hold is no longer active.');
  let order;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      order = await ctx.gateway.createOrder({ amountPaise: hold.amount_paise, receipt: hold.id, callbackUrl: `${ctx.config.publicBaseUrl}/pay/return`, notes: { slot_id: hold.slot_id } });
      break;
    } catch (err) {
      if (!(err instanceof GatewayError) || (err.status >= 400 && err.status < 500)) throw new ApiError(502, 'GATEWAY_UNAVAILABLE', 'The payment service could not create an order.');
      if (attempt === 2) throw new ApiError(502, 'GATEWAY_UNAVAILABLE', 'The payment service is unavailable. Please try again.');
      await wait(40);
    }
  }
  inTransaction(ctx.db, () => {
    ctx.db.prepare(`INSERT OR IGNORE INTO payment_orders(id,hold_id,amount_paise,created_at) VALUES(?,?,?,?)`).run(order.id, hold.id, hold.amount_paise, ctx.now);
  });
  const saved = ctx.db.prepare('SELECT id,amount_paise FROM payment_orders WHERE hold_id=?').get(hold.id);
  return { status: 201, body: { orderId: saved.id, amountPaise: saved.amount_paise, checkoutUrl: `${ctx.config.gateway.baseUrl}/checkout/${encodeURIComponent(saved.id)}` } };
}

// The same synchronous, atomic decision is used by webhook and browser return.
function decidePayment(ctx, payment) {
  return inTransaction(ctx.db, () => {
    const prior = ctx.db.prepare('SELECT * FROM payments WHERE id=?').get(payment.id);
    if (prior?.decision) return { decision: prior.decision, bookingRef: prior.booking_ref, holdId: prior.hold_id, paymentId: payment.id };
    const order = ctx.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(payment.order_id);
    if (!order) return { ignored: true };
    const hold = getHold(ctx.db, order.hold_id);
    if (!hold) return { ignored: true };
    const status = payment.status === 'captured' ? 'captured' : 'failed';
    if (status === 'failed') {
      ctx.db.prepare(`INSERT INTO payments(id,order_id,hold_id,amount_paise,status,decision,created_at) VALUES(?,?,?,?,?,'failed',?) ON CONFLICT(id) DO NOTHING`).run(payment.id, order.id, hold.id, payment.amount, 'failed', ctx.now);
      return { decision: 'failed', holdId: hold.id, paymentId: payment.id };
    }
    const existingPayment = ctx.db.prepare('SELECT id FROM payments WHERE id=?').get(payment.id);
    if (existingPayment) return { decision: 'refunded', holdId: hold.id, paymentId: payment.id };
    let reason = null;
    if (ctx.db.prepare(`SELECT 1 FROM bookings WHERE hold_id=?`).get(hold.id)) reason = 'duplicate';
    else if (payment.amount !== hold.amount_paise) reason = 'amount';
    else if (['refund_pending','refunded','cancelled'].includes(hold.state)) reason = 'hold_state';
    else if (slotStartMs(hold.slot_id) <= ctx.now) reason = 'started';
    else if (!isSlotFreeFor(ctx.db, hold.slot_id, hold.id, ctx.now)) reason = 'taken';
    if (reason) {
      ctx.db.prepare(`INSERT INTO payments(id,order_id,hold_id,amount_paise,status,decision,created_at) VALUES(?,?,?,?,?,'refunded',?)`).run(payment.id, order.id, hold.id, payment.amount, 'captured', ctx.now);
      if (!['booked','cancelled','refunded'].includes(hold.state)) ctx.db.prepare(`UPDATE holds SET state='refund_pending' WHERE id=?`).run(hold.id);
      ctx.db.prepare(`INSERT OR IGNORE INTO refunds(payment_id,amount_paise,idempotency_key,status,created_at) VALUES(?,?,?,'requested',?)`).run(payment.id, payment.amount, `refund-${payment.id}`, ctx.now);
      return { decision: 'refunded', holdId: hold.id, paymentId: payment.id, refundKey: `refund-${payment.id}` };
    }
    let ref;
    for (let i=0;i<10;i++) { const candidate=bookingRef(); try { ctx.db.prepare(`INSERT INTO bookings(ref,hold_id,slot_id,amount_paise,payment_id,state,created_at) VALUES(?,?,?,?,?,'confirmed',?)`).run(candidate,hold.id,hold.slot_id,hold.amount_paise,payment.id,ctx.now); ref=candidate; break; } catch (e) { if (!String(e.message).includes('UNIQUE')) throw e; } }
    if (!ref) throw new Error('Could not allocate a booking reference.');
    ctx.db.prepare(`INSERT INTO payments(id,order_id,hold_id,amount_paise,status,decision,booking_ref,created_at) VALUES(?,?,?,?,?,'booked',?,?)`).run(payment.id,order.id,hold.id,payment.amount,'captured',ref,ctx.now);
    ctx.db.prepare(`UPDATE holds SET state='booked' WHERE id=?`).run(hold.id);
    return { decision: 'booked', bookingRef: ref, holdId: hold.id, paymentId: payment.id };
  });
}

async function sendPendingRefund(ctx, paymentId) {
  const refund = ctx.db.prepare('SELECT * FROM refunds WHERE payment_id=? ORDER BY id LIMIT 1').get(paymentId);
  if (!refund || refund.status === 'processed') return;
  try {
    const result = await ctx.gateway.refund(paymentId, { amountPaise: refund.amount_paise, idempotencyKey: refund.idempotency_key });
    inTransaction(ctx.db, () => {
      ctx.db.prepare(`UPDATE refunds SET gateway_refund_id=?,status=? WHERE id=?`).run(result.id, result.status === 'processed' ? 'processed' : 'requested', refund.id);
      if (result.status === 'processed') ctx.db.prepare(`UPDATE holds SET state='refunded' WHERE id=? AND state='refund_pending'`).run(refund.hold_id ?? ctx.db.prepare('SELECT hold_id FROM payments WHERE id=?').get(paymentId)?.hold_id);
    });
  } catch { /* Persisted as requested; a repeated event/return/cancel retries with same key. */ }
}

async function markRefundProcessed(ctx, refund) {
  if (!refund?.id) return;
  inTransaction(ctx.db, () => {
    const row = ctx.db.prepare('SELECT * FROM refunds WHERE gateway_refund_id=? OR idempotency_key=? OR payment_id=?').get(refund.id, refund.idempotency_key ?? '', refund.payment_id ?? '');
    if (!row) return;
    ctx.db.prepare(`UPDATE refunds SET gateway_refund_id=?,status='processed' WHERE id=?`).run(refund.id, row.id);
    const hold = ctx.db.prepare('SELECT hold_id FROM payments WHERE id=?').get(row.payment_id);
    if (hold) ctx.db.prepare(`UPDATE holds SET state='refunded' WHERE id=? AND state='refund_pending'`).run(hold.hold_id);
  });
}

export async function handleWebhook(ctx, rawBody, headers) {
  const signature = headers['x-kaudi-signature'];
  if (!verifyWebhookSignature(rawBody, signature, ctx.config.gateway.webhookSecret)) return { status: 401, body: { error: { code: 'BAD_SIGNATURE', message: 'The webhook signature is invalid.' } } };
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { error: { code: 'BAD_EVENT', message: 'The event body is invalid.' } } }; }
  if (!event?.id || !event?.type) return { status: 400, body: { error: { code: 'BAD_EVENT', message: 'The event needs an id and type.' } } };
  if (ctx.db.prepare('SELECT 1 FROM webhook_events WHERE event_id=?').get(event.id)) {
    const paymentId = event.payload?.payment?.id;
    if (paymentId) await sendPendingRefund(ctx, paymentId);
    return { status: 200, body: { ok: true, duplicate: true } };
  }
  try {
    if (event.type === 'payment.captured' || event.type === 'payment.failed') {
      const result = decidePayment(ctx, event.payload?.payment ?? {});
      if (result.refundKey) await sendPendingRefund(ctx, result.paymentId);
      else if (result.decision === 'refunded') await sendPendingRefund(ctx, result.paymentId);
    } else if (event.type === 'refund.processed') await markRefundProcessed(ctx, event.payload?.refund);
    inTransaction(ctx.db, () => ctx.db.prepare('INSERT OR IGNORE INTO webhook_events(event_id,processed_at) VALUES(?,?)').run(event.id,ctx.now));
    return { status: 200, body: { ok: true } };
  } catch (err) { return { status: 500, body: { error: { code: 'WEBHOOK_FAILED', message: 'The event could not be processed.' } } }; }
}

export async function handleReturn(ctx, query) {
  const { order_id: orderId, payment_id: paymentId, signature } = query;
  if (!verifyReturnSignature(orderId, paymentId, signature, ctx.config.gateway.keySecret)) return { status: 400, html: page({ title: 'Payment verification', heading: 'We could not verify this payment', tone: 'error', body: '<p>Please return to booking and check your payment status.</p>' }) };
  let payment;
  try { payment = await ctx.gateway.fetchPayment(paymentId); } catch { return { status: 502, html: page({ title: 'Payment pending', heading: 'Please refresh in a minute', body: '<p>We could not check the payment yet. Please do not pay again.</p>' }) }; }
  if (payment.order_id !== orderId) return { status: 400, html: page({ title: 'Payment verification', heading: 'We could not verify this payment', tone: 'error', body: '<p>The payment does not belong to this order.</p>' }) };
  const result = decidePayment(ctx, payment);
  if (result.decision === 'refunded') await sendPendingRefund(ctx, paymentId);
  if (result.decision === 'booked') {
    const booking = bookingRow(ctx.db, result.bookingRef);
    return { status: 200, html: page({ title: 'Booking confirmed', heading: 'Your slot is booked', tone: 'ok', body: `<p>Booking reference: <strong>${escapeHtml(booking.ref)}</strong></p><p>Slot: ${escapeHtml(booking.slot_id)}</p><p>Amount: ${escapeHtml(formatRupees(booking.amount_paise))}</p><p><a href="/booking.html?ref=${encodeURIComponent(booking.ref)}">View booking</a></p>` }) };
  }
  if (result.decision === 'refunded') return { status: 200, html: page({ title: 'Refund started', heading: 'Your slot could not be booked', body: '<p>A full refund has been started. Please check again shortly for the refund status.</p>' }) };
  const hold = result.holdId ? getHold(ctx.db, result.holdId) : null;
  return { status: 200, html: page({ title: 'Payment not completed', heading: 'Your payment did not go through', body: `<p>${hold && effectiveState(hold,ctx.now)==='held' ? 'Your hold is still active. You may try again.' : 'Your hold is no longer active.'}</p>` }) };
}

export function getBooking(ctx, ref) {
  const b = bookingRow(ctx.db, ref);
  if (!b) throw new ApiError(404, 'NO_SUCH_BOOKING', 'There is no such booking.');
  return { ref: b.ref, slotId: b.slot_id, amountPaise: b.amount_paise, state: b.state, startsAt: toIstIso(slotStartMs(b.slot_id)), canCancel: b.state === 'confirmed' && slotStartMs(b.slot_id)-ctx.now >= 24*60*60*1000, refund: refundView(ctx.db,b.payment_id) ? { amountPaise: refundView(ctx.db,b.payment_id).amount_paise, status: refundView(ctx.db,b.payment_id).status } : null };
}

export async function cancelBooking(ctx, ref, body) {
  const phone = normalisePhone(body?.phone);
  const result = inTransaction(ctx.db, () => {
    const b = bookingRow(ctx.db, ref);
    if (!b || !phone || b.phone !== phone) throw new ApiError(404, 'NO_SUCH_BOOKING', 'There is no such booking.');
    if (b.state === 'cancelled') return b;
    if (slotStartMs(b.slot_id)-ctx.now < 24*60*60*1000) throw new ApiError(422, 'TOO_LATE_TO_CANCEL', 'Bookings can only be cancelled 24 hours or more before the slot.');
    ctx.db.prepare(`UPDATE bookings SET state='cancelled',cancelled_at=? WHERE ref=?`).run(ctx.now,ref);
    ctx.db.prepare(`UPDATE holds SET state='cancelled' WHERE id=?`).run(b.hold_id);
    ctx.db.prepare(`INSERT OR IGNORE INTO refunds(payment_id,booking_ref,amount_paise,idempotency_key,status,created_at) VALUES(?,?,?,?,'requested',?)`).run(b.payment_id,ref,b.amount_paise,`cancel-${ref}`,ctx.now);
    return bookingRow(ctx.db,ref);
  });
  await sendPendingRefund(ctx,result.payment_id);
  return { status: 200, body: { booking: getBooking(ctx,ref) } };
}
