// Settlement reconciliation rules R1-R7. All money is converted to integer paise first.
import { parseCsv } from '../csv.js';

function moneyToPaise(value) {
  const s = String(value ?? '').trim().replace(/,/g, '');
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(s)) throw new Error(`Invalid rupee amount: ${value}`);
  const negative = s.startsWith('-');
  const unsigned = negative ? s.slice(1) : s;
  const [whole, fraction = ''] = unsigned.split('.');
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return negative ? -n : n;
}
const roundPercent = (amount, percent) => Math.floor((amount * percent + 50) / 100);
const indiaDate = (iso) => new Date(Date.parse(iso) + 330 * 60 * 1000).toISOString().slice(0, 10);
const addDays = (date, days) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function reconcile(appCsvText, settlementCsvText, { settledUpTo }) {
  const app = parseCsv(appCsvText);
  const settlements = parseCsv(settlementCsvText).map((r) => ({
    ...r, amount_paise: moneyToPaise(r.amount), fee_paise: moneyToPaise(r.fee),
    tax_paise: moneyToPaise(r.tax), net_paise: moneyToPaise(r.net),
  }));
  const appEntities = [];
  for (const r of app) {
    const amount = Number(r.amount_paise);
    const date = addDays(indiaDate(r.captured_at), 2);
    appEntities.push({ entity_id: r.payment_id, kind: 'payment', payment_id: r.payment_id, app_paise: amount, expected_settle_date: date });
    if (r.refund_id) appEntities.push({ entity_id: r.refund_id, kind: 'refund', payment_id: r.payment_id, app_paise: Number(r.refund_paise), expected_settle_date: addDays(indiaDate(r.refunded_at), 2) });
  }
  const known = new Set(appEntities.map((e) => e.entity_id));
  for (const r of settlements) if (!known.has(r.entity_id)) appEntities.push({ entity_id: r.entity_id, kind: r.type, payment_id: r.payment_id, app_paise: null, expected_settle_date: null });
  appEntities.sort((a,b) => (a.kind === b.kind ? cmp(a.entity_id,b.entity_id) : a.kind === 'payment' ? -1 : b.kind === 'payment' ? 1 : cmp(a.kind,b.kind)));

  const lines = appEntities.map((e) => {
    const found = settlements.filter((s) => s.entity_id === e.entity_id);
    const settled = found.length ? found.reduce((n,s) => n+s.amount_paise,0) : null;
    const fee = found.length ? found.reduce((n,s) => n+s.fee_paise,0) : null;
    const tax = found.length ? found.reduce((n,s) => n+s.tax_paise,0) : null;
    const net = found.length ? found.reduce((n,s) => n+s.net_paise,0) : null;
    let expectedFee = null, expectedTax = null, outcome;
    if (e.app_paise === null) outcome = 'NOT_IN_APP';
    else {
      const expectedAmount = e.kind === 'refund' ? -e.app_paise : e.app_paise;
      expectedFee = e.kind === 'refund' ? 0 : roundPercent(e.app_paise, 2);
      expectedTax = e.kind === 'refund' ? 0 : roundPercent(expectedFee, 18);
      const expectedNet = e.kind === 'refund' ? expectedAmount : expectedAmount - expectedFee - expectedTax;
      if (found.length >= 2) outcome = 'DUPLICATE_IN_SETTLEMENT';
      else if (found.length === 1 && settled !== expectedAmount) outcome = 'AMOUNT_MISMATCH';
      else if (found.length === 1 && (fee !== expectedFee || tax !== expectedTax || net !== expectedNet)) outcome = 'FEE_MISMATCH';
      else if (found.length === 1) outcome = 'MATCHED';
      else if (e.expected_settle_date > settledUpTo) outcome = 'IN_TRANSIT';
      else outcome = 'MISSING_IN_SETTLEMENT';
    }
    return { entity_id:e.entity_id, kind:e.kind, payment_id:e.payment_id, outcome, app_paise:e.app_paise,
      settled_paise:settled, fee_paise:fee, tax_paise:tax, expected_fee_paise:expectedFee,
      expected_tax_paise:expectedTax, expected_settle_date:e.expected_settle_date };
  });
  const sum = (rows, key) => rows.reduce((n,r) => n + r[key],0);
  const totals = {
    appPaymentsPaise: sum(app.filter((r)=>r.payment_id).map((r)=>({v:Number(r.amount_paise)})), 'v'),
    appRefundsPaise: app.reduce((n,r)=>n+(r.refund_id ? Number(r.refund_paise) : 0),0),
    settledGrossPaise: sum(settlements,'amount_paise'), feePaise:sum(settlements,'fee_paise'),
    taxPaise:sum(settlements,'tax_paise'), netPaise:sum(settlements,'net_paise'),
    inTransitPaise: lines.filter((l)=>l.outcome==='IN_TRANSIT').reduce((n,l)=>n+(l.kind==='refund'?-l.app_paise:l.app_paise),0),
  };
  return { lines, totals };
}
