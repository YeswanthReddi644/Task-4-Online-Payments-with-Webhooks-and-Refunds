// Customer booking lookup and cancellation (rules P7 and P9).
import { formatHour, formatRupees } from './format.js';
const $ = (id) => document.getElementById(id);
const els = {
  findForm: $('find-form'), ref: $('ref'), findError: $('find-error'), booking: $('booking'),
  bRef: $('b-ref'), bSlot: $('b-slot'), bAmount: $('b-amount'), bState: $('b-state'),
  bRefund: $('b-refund'), bRule: $('b-rule'), cancelForm: $('cancel-form'), phone: $('phone'),
  cancelBtn: $('cancel-btn'), cancelError: $('cancel-error'),
};
async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { 'content-type':'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  if (!res.ok) { const err = new Error(data?.error?.message || `Request failed (${res.status})`); err.code=data?.error?.code; throw err; }
  return data;
}
function describeSlot(slotId) {
  const m = /^([A-Z]+-[A-Z]\d)-(\d{4}-\d{2}-\d{2})-(\d{2})$/.exec(slotId);
  if (!m) return slotId;
  const h = Number(m[3]); const hh = (n) => `${String(n).padStart(2,'0')}:00`;
  return `${m[1]}, ${m[2]}, ${formatHour(hh(h))} - ${formatHour(hh(h+1))}`;
}
function render(booking) {
  els.bRef.textContent = booking.ref;
  els.bSlot.textContent = describeSlot(booking.slotId);
  els.bAmount.textContent = formatRupees(booking.amountPaise);
  els.bState.textContent = booking.state === 'confirmed' ? 'Confirmed' : 'Cancelled';
  els.bRefund.textContent = booking.refund ? `${formatRupees(booking.refund.amountPaise)} — ${booking.refund.status === 'processed' ? 'completed' : 'started'}` : 'None';
  els.cancelForm.hidden = !booking.canCancel;
  els.bRule.textContent = booking.state === 'cancelled' ? 'This booking has already been cancelled.' : booking.canCancel ? 'You can cancel up to 24 hours before the slot starts for a full refund.' : 'This booking can no longer be cancelled because the slot starts in less than 24 hours.';
  els.booking.hidden = false;
}
async function show(ref) {
  els.findError.textContent = ''; els.cancelError.textContent = ''; els.booking.hidden = true;
  try {
    const booking = await api('GET', `/api/bookings/${encodeURIComponent(ref)}`);
    els.ref.value = booking.ref; history.replaceState(null, '', `/booking.html?ref=${encodeURIComponent(booking.ref)}`); render(booking);
  } catch (err) { els.findError.textContent = err.code === 'NO_SUCH_BOOKING' ? 'We could not find that booking. Check the reference and try again.' : err.message; }
}
els.findForm.addEventListener('submit', (event) => { event.preventDefault(); show(els.ref.value.trim().toUpperCase()); });
els.cancelForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!confirm('Cancel this booking and request a full refund?')) return;
  els.cancelBtn.disabled = true; els.cancelError.textContent = '';
  try { const result = await api('POST', `/api/bookings/${encodeURIComponent(els.bRef.textContent)}/cancel`, { phone: els.phone.value }); render(result.booking); }
  catch (err) { els.cancelError.textContent = err.message; }
  finally { els.cancelBtn.disabled = false; }
});
const wanted = new URLSearchParams(location.search).get('ref');
if (wanted) { els.ref.value = wanted; show(wanted); }
