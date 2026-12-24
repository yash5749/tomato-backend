CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  email TEXT UNIQUE,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS riders (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity > 0),
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  heading DOUBLE PRECISION,
  location_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS riders_online_idx ON riders (is_online, location_updated_at DESC);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES users(id),
  restaurant_id UUID NOT NULL REFERENCES users(id),
  rider_id UUID REFERENCES riders(id),
  status TEXT NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED', 'REFUNDED')),
  items JSONB NOT NULL,
  total_cents BIGINT NOT NULL CHECK (total_cents >= 0),
  delivery_address TEXT NOT NULL,
  delivery_latitude DOUBLE PRECISION NOT NULL,
  delivery_longitude DOUBLE PRECISION NOT NULL,
  dispatch_latitude DOUBLE PRECISION NOT NULL,
  dispatch_longitude DOUBLE PRECISION NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  UNIQUE (customer_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS orders_restaurant_status_idx ON orders (restaurant_id, status, created_at);
CREATE INDEX IF NOT EXISTS orders_customer_created_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders (rider_id, status) WHERE rider_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED', 'DECLINED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order ON dispatch_offers(order_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS pending_offers_rider_idx ON dispatch_offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS offers_order_idx ON dispatch_offers(order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  event_type TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_events (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES users(id),
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_created_idx ON order_events(order_id, created_at);


ALTER TABLE users ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;
ALTER TABLE users ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatch_latitude DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatch_longitude DOUBLE PRECISION;
UPDATE orders SET dispatch_latitude = delivery_latitude WHERE dispatch_latitude IS NULL;
UPDATE orders SET dispatch_longitude = delivery_longitude WHERE dispatch_longitude IS NULL;
ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;
ALTER TABLE payment_events ALTER COLUMN amount_cents TYPE BIGINT;
ALTER TABLE orders ALTER COLUMN dispatch_latitude SET NOT NULL;
ALTER TABLE orders ALTER COLUMN dispatch_longitude SET NOT NULL;

-- Partial indexes keep capacity checks and offline sweeps bounded as order history grows.
CREATE INDEX IF NOT EXISTS orders_rider_capacity_idx
  ON orders (rider_id) WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP');
CREATE INDEX IF NOT EXISTS offers_pending_capacity_idx
  ON dispatch_offers (rider_id, expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS riders_stale_location_idx
  ON riders (location_updated_at) WHERE is_online = TRUE;
