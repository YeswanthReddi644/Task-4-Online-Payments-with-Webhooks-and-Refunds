-- Payment lifecycle records. Money is stored as whole paise.
CREATE TABLE payment_orders (
  id TEXT PRIMARY KEY,
  hold_id TEXT NOT NULL UNIQUE REFERENCES holds(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at INTEGER NOT NULL
);
CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES payment_orders(id),
  hold_id TEXT NOT NULL REFERENCES holds(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  status TEXT NOT NULL CHECK (status IN ('failed','captured','refunded')),
  decision TEXT CHECK (decision IN ('failed','booked','refunded')),
  booking_ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX one_payment_decision ON payments(id) WHERE decision IS NOT NULL;
CREATE TABLE refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  booking_ref TEXT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  gateway_refund_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('requested','processed')),
  created_at INTEGER NOT NULL
);
CREATE TABLE webhook_events (
  event_id TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL
);
