-- Canoptek Wraith schema for Supabase Postgres. Safe to run more than once (npm run db:setup).

CREATE TABLE IF NOT EXISTS products (
  id        SERIAL PRIMARY KEY,
  name      TEXT NOT NULL,
  code      TEXT,                 -- distributor short code
  price     NUMERIC(10,2),        -- price shown on the owner document
  category  TEXT,
  active    BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE INDEX IF NOT EXISTS idx_products_name ON products (lower(name));
CREATE INDEX IF NOT EXISTS idx_products_code ON products (lower(code));

-- One round of ordering from the distributor. Exactly one is "open" at a time.
CREATE TABLE IF NOT EXISTS batches (
  id           SERIAL PRIMARY KEY,
  status       TEXT NOT NULL DEFAULT 'open',      -- open | submitted
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_batch ON batches (status) WHERE status = 'open';

-- One order per customer per batch.
CREATE TABLE IF NOT EXISTS orders (
  id             SERIAL PRIMARY KEY,
  batch_id       INTEGER NOT NULL REFERENCES batches(id),
  irl_name       TEXT NOT NULL,
  discord_handle TEXT,
  discord_id     TEXT,             -- real Discord user id, or "manual:<handle>" for hand-entered orders
  prepaid        BOOLEAN NOT NULL DEFAULT FALSE,
  status         TEXT NOT NULL DEFAULT 'requested',  -- requested | ordered | arrived | picked_up
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_batch_customer ON orders (batch_id, discord_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);

-- product_id is NULL when a customer asked for something not in the catalog yet.
CREATE TABLE IF NOT EXISTS order_items (
  id         SERIAL PRIMARY KEY,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  request    TEXT NOT NULL,
  qty        INTEGER NOT NULL DEFAULT 1
);

-- Restock items the store orders for its own shelves.
CREATE TABLE IF NOT EXISTS store_lines (
  id         SERIAL PRIMARY KEY,
  batch_id   INTEGER NOT NULL REFERENCES batches(id),
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  request    TEXT NOT NULL,
  qty        INTEGER NOT NULL DEFAULT 1
);

-- Remembers each Discord user's real name.
CREATE TABLE IF NOT EXISTS customers (
  discord_id     TEXT PRIMARY KEY,
  irl_name       TEXT NOT NULL,
  discord_handle TEXT
);

-- DMs the website asks the bot to send (the website can't reach the bot on your PC directly).
CREATE TABLE IF NOT EXISTS outbox (
  id         SERIAL PRIMARY KEY,
  discord_id TEXT NOT NULL,
  message    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',   -- pending | sent | failed
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The bot writes a heartbeat here so the website can show whether it's online.
CREATE TABLE IF NOT EXISTS bot_heartbeat (
  id       INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  tag      TEXT,
  seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2: richer catalog from the GW trade range sheet, out-of-stock flags, and per-user order log for rate limits.
ALTER TABLE products ADD COLUMN IF NOT EXISTS raw_name TEXT;          -- name exactly as on the GW sheet
ALTER TABLE products ADD COLUMN IF NOT EXISTS retail   NUMERIC(10,2); -- US retail (price = US trade)
ALTER TABLE products ADD COLUMN IF NOT EXISTS system   TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS barcode  TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS release  TEXT;

ALTER TABLE order_items ADD COLUMN IF NOT EXISTS out_of_stock    BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS oos_notified_at TIMESTAMPTZ;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS created_at      TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE outbox ADD COLUMN IF NOT EXISTS channel_id TEXT;   -- set when a refused DM was posted in a server channel instead
ALTER TABLE customers ADD COLUMN IF NOT EXISTS channel_id TEXT; -- the channel they last ordered from (fallback when DMs are closed)
-- Price paid, frozen when the order is sealed, so re-importing the GW sheet never changes archived documents.
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,2);
ALTER TABLE store_lines ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,2);
UPDATE order_items i SET unit_price = p.price FROM orders o, batches b, products p
  WHERE i.unit_price IS NULL AND o.id = i.order_id AND b.id = o.batch_id AND b.status = 'submitted' AND p.id = i.product_id;
UPDATE store_lines s SET unit_price = p.price FROM batches b, products p
  WHERE s.unit_price IS NULL AND b.id = s.batch_id AND b.status = 'submitted' AND p.id = s.product_id;
CREATE TABLE IF NOT EXISTS login_failures (
  id SERIAL PRIMARY KEY,
  ip TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_failures_at ON login_failures (at);
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS order_id INTEGER;  -- which customer's order the DM is about (shows "DM failed" there)
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS tone TEXT;   -- 'out' | 'back' | 'shipped' | 'arrived' (sets the DM colour)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_notified_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS arrived_notified_at TIMESTAMPTZ;

-- Every confirmed /order, for the "5 per day" limit.
CREATE TABLE IF NOT EXISTS order_log (
  id         SERIAL PRIMARY KEY,
  discord_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_log_user ON order_log (discord_id, created_at);

-- v4: the bot runs on Vercel (no long-running process), so short-lived state lives here.
-- A /order waiting on Confirm/Deny (or on the "what's your name?" pop-up).
CREATE TABLE IF NOT EXISTS pending_requests (
  id         TEXT PRIMARY KEY,
  discord_id TEXT NOT NULL,
  data       JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
-- Last /order per person, for the 10-second cooldown.
CREATE TABLE IF NOT EXISTS rate_limits (
  discord_id    TEXT PRIMARY KEY,
  last_order_at TIMESTAMPTZ NOT NULL
);

-- Supabase exposes the public schema through its REST API. Turning on RLS with no policies
-- blocks that path entirely; our app connects as the database owner, which bypasses RLS.
ALTER TABLE products      ENABLE ROW LEVEL SECURITY;
ALTER TABLE batches       ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders        ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items   ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_lines   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers     ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox        ENABLE ROW LEVEL SECURITY;
ALTER TABLE bot_heartbeat ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_log     ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limits   ENABLE ROW LEVEL SECURITY;

-- v5: activity log — who did what, from the website (staff, by the name they logged in with) or Discord (customers).
CREATE TABLE IF NOT EXISTS activity (
  id     BIGSERIAL PRIMARY KEY,
  at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor  TEXT NOT NULL,
  source TEXT NOT NULL,          -- 'site' or 'discord'
  action TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_at ON activity (at DESC);
ALTER TABLE activity ENABLE ROW LEVEL SECURITY;
