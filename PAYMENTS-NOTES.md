# Payment notes

All amounts are stored as integer paise. Kaudi Pay and Khelbaadi Turfs are fictional; the integration uses only the local sandbox.

## 1. How a payment flows

```mermaid
sequenceDiagram
    participant Customer
    participant App
    participant Kaudi
    participant Database
    Customer->>App: Create a 10-minute slot hold
    App->>Database: Save hold and amount in paise
    Customer->>App: POST /api/holds/:id/checkout
    App->>Kaudi: POST /v1/orders with hold id as receipt
    Kaudi-->>App: order id
    App-->>Customer: checkout URL
    Customer->>Kaudi: Pay or fail in sandbox
    Kaudi-->>Customer: Signed return URL
    Kaudi->>App: Signed POST /webhooks/kaudi
    App->>App: Verify HMAC-SHA256 on raw bytes
    App->>Database: Record event and decide payment once
    App->>Database: Book slot or write refund request
    App->>Kaudi: Refund with stable idempotency key
    App-->>Customer: Booking or refund result
```

The return URL and webhook may arrive in either order. Both call the same atomic payment-decision function. The return page fetches the payment from Kaudi and never trusts the `status` query parameter.

## 2. Your migration (002)

| Table | Primary key / unique keys | Protects against |
| --- | --- | --- |
| `payment_orders` | `id` primary key, `hold_id` unique | More than one Kaudi order for a hold |
| `payments` | `id` primary key; unique decision index on non-null decision | Deciding the same payment more than once |
| `refunds` | integer primary key, `idempotency_key` unique, `gateway_refund_id` unique | Creating a second refund for one retry key or recording a gateway refund twice |
| `webhook_events` | `event_id` primary key | Processing the same webhook event more than once |

`001_create_tables.sql` was not changed. The new migration adds only payment lifecycle records and foreign keys to existing holds and payment records.

## 3. Five decisions

1. A failed gateway request during a refund leaves the refund row as `requested`. The next payment/return/cancellation touch retries with the same idempotency key; the app does not invent a new refund.
2. An unmatched `refund.processed` event is acknowledged and ignored. It cannot safely change a booking without a matching local refund record.
3. A captured payment for an unknown order is acknowledged and ignored. The app must not create a booking from an order it did not issue.
4. Booking references use six random characters from the allowed alphabet. A database primary key and the unique confirmed-booking-per-slot index remain the final protection against collisions and double booking.
5. A cancellation is idempotent. Once a booking is cancelled, a repeated cancellation returns its existing state and reuses `cancel-<booking ref>` rather than issuing another refund.

## 4. Settlement reconciliation: what to do now

The report was generated with `npm run reconcile` using `settledUpTo: 2026-12-14`. It contains 126 lines: 103 matched and 23 requiring attention or waiting.

| Outcome | Lines | Entity ids | Probably | Action and owner |
| --- | ---: | --- | --- | --- |
| `FEE_MISMATCH` | 3 | `pay_JNUFFpA5EEoJbU`, `pay_NR29nVv2MdEr0S`, `pay_uutO9qP2ECqM5x` | Kaudi's fee, GST or net calculation differs from the 2% + 18% GST rule. | Finance should raise a settlement query with Kaudi and retain the source report. |
| `AMOUNT_MISMATCH` | 1 | `pay_HE2tttdtSUCxVR` | The settlement gross is ₹1,400 but the app recorded ₹1,600. | Finance should request the underlying transaction detail from Kaudi and verify the bank credit. |
| `DUPLICATE_IN_SETTLEMENT` | 1 | `pay_NmUHPIygk4ZYTc` | The same payment appears twice in the settlement report. | Finance should ask Kaudi to confirm whether the duplicate was actually transferred and correct the statement. |
| `IN_TRANSIT` | 12 | `pay_7pYygraMa1m3fP`, `pay_FHohCg3H7Cy0nw`, `pay_KdY1rh1Jci2Wz1`, `pay_UhKi3MOY1wpOjP`, `pay_aToG2yrfbkjrex`, `pay_idv49VzgSrL6aT`, `pay_qs1dSaYBDy75D2`, `pay_x0ET9AHTUv5h5S`, `pay_xxJb33OHy3S8mJ`, `pay_y4anzcIrgMWiMx`, `rfnd_7Y3SlVTZEefAPb`, `rfnd_SH21fgGFGo858P` | Expected settlement date is 15 December, after the report cutoff. | Finance should wait for the next settlement report and match these ids; no escalation yet. |
| `MISSING_IN_SETTLEMENT` | 3 | `pay_OTzYUALaAodqvZ`, `pay_sKrElkBylfAEOs`, `rfnd_IXnbtOche3a2md` | Expected settlement date has passed but no line exists. | Finance should open a ticket with Kaudi and check the bank statement. Support should contact the customer if a refund is missing. |
| `NOT_IN_APP` | 3 | `pay_abP6pVo4Fg8i0p`, `pay_z64DLfA8H1L76R`, `rfnd_Mv9O0rznMc7PUZ` | Kaudi reports entities absent from the app export. | Engineering should investigate the webhook/order records; Finance should not book these as app revenue until explained. |

Pilot totals: app payments ₹1,13,314.00; app refunds ₹9,525.00; settlement gross ₹96,640.00; fees ₹2,101.28; GST ₹378.24; net settled ₹94,160.48; in transit ₹8,181.00.

## 5. Desk runbook: “I paid but I have no booking”

1. Ask for the booking reference if available. Open `/booking.html?ref=<reference>` and check the booking state and refund status. Do not ask the customer to pay again while the status is uncertain.
2. If there is no booking reference, ask the customer to wait briefly and refresh the return page. If the gateway is temporarily unavailable, tell them to refresh in a minute and not to pay again. A captured payment with an available slot is booked by the webhook even if the customer closed the return page.
3. If the slot was taken before the captured payment was processed, the app starts a full refund and shows no booking reference. Explain that the refund is being processed and check the booking/payment status again before escalating to support.

## 6. What you would do next

- Add structured operational logs and alerts for webhook retries, gateway timeouts and refunds stuck in `requested`.
- Add authenticated office staff access and an audit trail for cancellation/refund actions.
- Before real payments, complete gateway security review, compliance checks, monitoring, backup/restore testing and independent penetration testing. This sandbox is not suitable for real money.
