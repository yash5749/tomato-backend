import test from 'node:test';
import assert from 'node:assert/strict';

// Set RUN_INTEGRATION_TESTS=1 with disposable PostgreSQL and Redis instances to execute this race test.
test('parallel dispatches never create two live offers for one order or exceed rider capacity', {
  skip: process.env.RUN_INTEGRATION_TESTS !== '1'
}, async () => {
  const { pool } = await import('../src/db/index.js');
  const { redis } = await import('../src/redis/index.js');
  const { dispatchOrder } = await import('../src/modules/dispatch/service.js');
  const { dispatchQueue, offerExpiryQueue } = await import('../src/modules/dispatch/queue.js');

  const createdUserIds: string[] = [];
  const createdOrderIds: string[] = [];
  const riderLat = 28.6139;
  const riderLng = 77.209;
  let riderId = '';
  try {
    const customerIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const user = await pool.query<{ id: string }>("INSERT INTO users (role) VALUES ('customer') RETURNING id");
      customerIds.push(user.rows[0]!.id);
      createdUserIds.push(user.rows[0]!.id);
    }
    const restaurant = await pool.query<{ id: string }>("INSERT INTO users (role, latitude, longitude) VALUES ('restaurant', $1, $2) RETURNING id", [riderLat, riderLng]);
    const restaurantId = restaurant.rows[0]!.id;
    createdUserIds.push(restaurantId);
    const rider = await pool.query<{ id: string }>(
      "INSERT INTO users (role, latitude, longitude) VALUES ('rider', $1, $2) RETURNING id", [riderLat, riderLng]
    );
    riderId = rider.rows[0]!.id;
    createdUserIds.push(riderId);
    await pool.query(
      `INSERT INTO riders (id, capacity, is_online, latitude, longitude, location_updated_at)
       VALUES ($1, 1, TRUE, $2, $3, now())`, [riderId, riderLat, riderLng]
    );
    await redis.call('GEOADD', 'riders:geo', String(riderLng), String(riderLat), riderId);

    for (let i = 0; i < 2; i++) {
      const order = await pool.query<{ id: string }>(
        `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, items, total_cents,
          delivery_address, delivery_latitude, delivery_longitude, dispatch_latitude, dispatch_longitude,
          idempotency_key, request_hash)
         VALUES ($1, $2, 'READY', 'PAID', '[]'::jsonb, 1000, 'Test address', $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [customerIds[i], restaurantId, riderLat + 0.01, riderLng + 0.01, riderLat, riderLng, `race-${Date.now()}-${i}`, `hash-${i}`]
      );
      createdOrderIds.push(order.rows[0]!.id);
    }

    await Promise.all([
      ...Array.from({ length: 8 }, () => dispatchOrder(createdOrderIds[0]!)),
      dispatchOrder(createdOrderIds[1]!)
    ]);

    const pendingForOrder = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()",
      [createdOrderIds[0]]
    );
    const pendingForRider = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM dispatch_offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()",
      [riderId]
    );
    const assignedForRider = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')",
      [riderId]
    );
    assert.ok(Number(pendingForOrder.rows[0]!.count) <= 1, 'an order can have at most one live offer');
    assert.ok(Number(pendingForRider.rows[0]!.count) + Number(assignedForRider.rows[0]!.count) <= 1, 'rider reserved load cannot exceed capacity');
  } finally {
    if (riderId) await redis.call('ZREM', 'riders:geo', riderId).catch(() => 0);
    if (createdOrderIds.length) await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]);
    if (createdUserIds.length) await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    await Promise.all([dispatchQueue.close(), offerExpiryQueue.close()]);
    await Promise.all([redis.quit(), pool.end()]);
  }
});
