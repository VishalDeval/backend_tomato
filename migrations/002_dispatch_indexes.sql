CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer
  ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE INDEX IF NOT EXISTS waiting_by_restaurant
  ON orders (restaurant_id, updated_at, id)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE INDEX IF NOT EXISTS active_by_rider
  ON orders (rider_id, created_at, id)
  WHERE status IN ('READY', 'PICKED_UP');

CREATE INDEX IF NOT EXISTS offer_history
  ON offers (order_id, rider_id);
