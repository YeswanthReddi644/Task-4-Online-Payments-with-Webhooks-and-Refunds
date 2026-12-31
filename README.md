# Task 4: Online Payments with Webhooks and Refunds

A full-stack booking and payment application for the fictional Khelbaadi Turfs, integrated with the fictional Kaudi Pay sandbox. **No real money or real payment gateway is used.**

## Overview

Customers can hold a turf slot, start a payment, pay on the local Kaudi sandbox checkout page, and receive a confirmed booking. The application verifies webhook signatures, handles duplicate and late events, and refunds captured payments when a booking cannot be completed or is cancelled in time.

## Payment flow

```mermaid
sequenceDiagram
    participant Customer
    participant App
    participant Kaudi
    participant Database
    Customer->>App: Hold a slot
    App->>Database: Save 10-minute hold
    Customer->>App: POST /api/holds/:id/checkout
    App->>Kaudi: POST /v1/orders with hold receipt
    Kaudi-->>App: Order and checkout URL
    App-->>Customer: Redirect to Kaudi checkout
    Customer->>Kaudi: Pay or cancel in sandbox
    Kaudi-->>Customer: Redirect to /pay/return
    Kaudi->>App: POST /webhooks/kaudi signed event
    App->>App: Verify HMAC on raw body
    App->>Kaudi: GET /v1/payments/:id
    Kaudi-->>App: Authoritative payment status
    App->>Database: Decide once and book or record refund
    App->>Kaudi: POST refund with stable idempotency key when needed
    App-->>Customer: Show booking or refund result
```

The browser return and webhook may arrive in either order. Both use the same atomic payment-decision logic. The return page fetches the payment from Kaudi and does not trust the `status` query parameter.

## Main features

- Ten-minute slot holds and checkout order creation.
- Reused order receipts and retry handling for gateway timeouts or 5xx responses.
- HMAC-SHA256 signature verification using constant-time comparison.
- Raw-body webhook verification and event idempotency.
- One-time payment decisions, with database protection against duplicate bookings.
- Full refunds with stable idempotency keys and retryable refund records.
- Booking lookup and cancellation with phone verification and a 24-hour cutoff.
- Settlement reconciliation with integer-paise arithmetic, India settlement dates, fees and GST.

## Technology

- Node.js 22.13 or newer (ES modules)
- Built-in `node:sqlite` database
- Native Node.js HTTP server and `fetch`
- HTML, CSS and browser JavaScript
- No third-party npm packages

## Run locally

Check Node.js:

```bash
node --version
```

Start the shop and the fictional Kaudi Pay sandbox together:

```bash
npm run demo
```

Open `http://localhost:3000`. The shop uses port 3000 and the sandbox uses port 4010. The demo clock is set to 17 December 2026 at 10:00 IST.

To run only the shop and start the sandbox separately, use `npm start` and `npm run gateway` in separate terminals.

## Tests and reconciliation

```bash
npm test
npm run scenarios
npm run reconcile -- --sample
npm run reconcile
```

- `npm test` runs the automated test suite, including eight task-specific tests in `test/my-payments.test.js`.
- `npm run scenarios` runs the 12 payment scenarios and writes `output/scenarios.txt`.
- `npm run reconcile -- --sample` checks the reconciliation logic against the supplied expected sample.
- `npm run reconcile` creates `output/recon-report.csv` and `output/recon-summary.txt` for the pilot data.

Latest local verification:

- Automated tests: **28 passed, 0 failed**.
- Payment scenarios: **12/12 passed**.
- Reconciliation sample: matches the supplied expected report.
- Pilot reconciliation: 126 report lines (103 matched, 23 requiring follow-up or awaiting settlement).

## Project structure

| Path | Purpose |
| --- | --- |
| `src/payments.js` | Checkout, webhook, return, booking, cancellation, payment decisions and refunds |
| `src/gateway-client.js` | Kaudi API client and signature verification |
| `src/recon/reconcile.js` | Settlement reconciliation |
| `db/migrations/001_create_tables.sql` | Original holds and bookings schema (unchanged) |
| `db/migrations/002_payments.sql` | Orders, payments, refunds and webhook event schema |
| `gateway/` | Fictional local payment gateway sandbox; do not change |
| `tools/scenarios.js` | Supplied 12-scenario acceptance runner; do not change |
| `tools/reconcile.js` | Supplied reconciliation report runner; do not change |
| `test/` | Automated tests |
| `PAYMENTS-NOTES.md` | Design decisions, migration notes, reconciliation actions and desk runbook |

## API endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `POST` | `/api/holds` | Create a slot hold |
| `GET` | `/api/holds/:id` | Read hold state |
| `DELETE` | `/api/holds/:id` | Release a hold |
| `POST` | `/api/holds/:id/checkout` | Create or reuse a Kaudi order |
| `POST` | `/webhooks/kaudi` | Receive signed Kaudi events |
| `GET` | `/pay/return` | Verify the customer return and show payment result |
| `GET` | `/api/bookings/:ref` | View a booking |
| `POST` | `/api/bookings/:ref/cancel` | Cancel and request a full refund |

## Configuration and safety

The sandbox defaults are fake test credentials in `src/config.js`. Optional environment variables are `PUBLIC_BASE_URL`, `KAUDI_BASE_URL`, `KAUDI_KEY_ID`, `KAUDI_KEY_SECRET`, `KAUDI_WEBHOOK_SECRET`, and `KAUDI_TIMEOUT_MS`. Never commit `.env` files or real credentials. This project is an educational sandbox and must not be connected to real payment processing.
