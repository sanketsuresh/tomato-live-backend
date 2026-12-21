CREATE TABLE IF NOT EXISTS actors (
  id UUID PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email TEXT UNIQUE, password_hash TEXT, name TEXT, capacity INT DEFAULT 2, active_orders INT DEFAULT 0,
  lat DOUBLE PRECISION, lng DOUBLE PRECISION, is_online BOOLEAN DEFAULT false,
  last_seen_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY, customer_id UUID REFERENCES actors(id), restaurant_id UUID REFERENCES actors(id),
  assigned_rider_id UUID REFERENCES actors(id), status TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'PENDING',
  total NUMERIC(10,2) NOT NULL, items JSONB NOT NULL, delivery_lat DOUBLE PRECISION NOT NULL, delivery_lng DOUBLE PRECISION NOT NULL,
  restaurant_lat DOUBLE PRECISION NOT NULL, restaurant_lng DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(), accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ, picked_up_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL, actor_id UUID NOT NULL, request_hash TEXT, response_status INT NOT NULL,
  response_body JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (key, actor_id)
);
CREATE TABLE IF NOT EXISTS payment_events (
  event_id TEXT PRIMARY KEY, order_id UUID REFERENCES orders(id), event_type TEXT NOT NULL,
  amount NUMERIC(10,2), payload JSONB NOT NULL, processed_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id BIGSERIAL PRIMARY KEY, order_id UUID NOT NULL REFERENCES orders(id), status TEXT NOT NULL DEFAULT 'PENDING',
  attempt INT NOT NULL DEFAULT 0, run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(), locked_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS dispatch_offers (
  id UUID PRIMARY KEY, order_id UUID NOT NULL REFERENCES orders(id), rider_id UUID NOT NULL REFERENCES actors(id),
  status TEXT NOT NULL DEFAULT 'PENDING', distance_meters DOUBLE PRECISION, offered_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL, responded_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS active_order_assignments (
  order_id UUID PRIMARY KEY REFERENCES orders(id), rider_id UUID NOT NULL REFERENCES actors(id), assigned_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS order_events (
  id BIGSERIAL PRIMARY KEY, order_id UUID NOT NULL REFERENCES orders(id), event_type TEXT NOT NULL,
  actor_id UUID, metadata JSONB DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ DEFAULT NOW()
);
