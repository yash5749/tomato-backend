import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { pool, query } from './db/index.js';
import { redis } from './redis/index.js';
import { dispatchWorker, offerExpiryWorker } from './modules/dispatch/worker.js';
import { dispatchQueue, offerExpiryQueue, enqueueDispatch } from './modules/dispatch/queue.js';
import { locationPersistenceQueue, enqueueLocationPersistence } from './modules/riders/location-queue.js';
import { locationPersistenceWorker } from './modules/riders/location-worker.js';

await redis.ping();

async function waitForSchema() {
  for (let attempt = 1; attempt <= 60; attempt++) {
    try {
      const result = await pool.query<{ ready: boolean }>("SELECT (to_regclass('public.riders') IS NOT NULL AND to_regclass('public.orders') IS NOT NULL AND to_regclass('public.dispatch_offers') IS NOT NULL) AS ready");
      if (result.rows[0]?.ready) return;
    } catch {
      // The API service applies migrations before accepting traffic.
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Database schema did not become available within 60 seconds');
}

await waitForSchema();

// Warm the Redis GEO index and live snapshot after a Redis restart. PostgreSQL
// remains the durable fallback; new pings refresh Redis immediately.
const onlineRiders = await query<{
  id: string; latitude: number; longitude: number; speed_mps: number | null;
  heading: number | null; location_updated_at: Date;
}>(
  `SELECT id, latitude, longitude, speed_mps, heading, location_updated_at FROM riders
   WHERE is_online = TRUE AND location_updated_at > now() - ($1::int * interval '1 second')
     AND latitude IS NOT NULL AND longitude IS NOT NULL`,
  [env.LOCATION_STALE_SECONDS]
);
if (onlineRiders.rowCount) {
  const pipeline = redis.pipeline();
  for (const rider of onlineRiders.rows) {
    const observedAtMs = new Date(rider.location_updated_at).getTime();
    pipeline.geoadd('riders:geo', String(rider.longitude), String(rider.latitude), rider.id);
    pipeline.hset(
      `riders:location:${rider.id}`,
      'lat', String(rider.latitude),
      'lng', String(rider.longitude),
      'speedMps', rider.speed_mps === null ? '' : String(rider.speed_mps),
      'heading', rider.heading === null ? '' : String(rider.heading),
      'observedAtMs', String(observedAtMs)
    );
    pipeline.expire(`riders:location:${rider.id}`, env.LOCATION_STALE_SECONDS * 3);
    pipeline.set(`riders:presence:${rider.id}`, String(observedAtMs), 'EX', env.LOCATION_STALE_SECONDS);
  }
  await pipeline.exec();
}

// Recover READY orders after a worker restart. Queue delivery is at-least-once;
// dispatch correctness is enforced by PostgreSQL locks and constraints.
const recoverable = await query<{ id: string }>("SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL");
for (const order of recoverable.rows) await enqueueDispatch(order.id);

const lockOwner = randomUUID();
let sweepInFlight = false;
async function runMaintenance() {
  if (sweepInFlight) return;
  sweepInFlight = true;
  const lockKey = 'tomato:maintenance:sweeper-lock';
  let leaseRenewal: NodeJS.Timeout | undefined;
  try {
    const locked = await redis.set(lockKey, lockOwner, 'PX', 60_000, 'NX');
    if (locked !== 'OK') return;
    leaseRenewal = setInterval(() => {
      void redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], 60000) else return 0 end",
        1, lockKey, lockOwner
      ).catch((error: unknown) => console.error('Could not renew maintenance lease', error));
    }, 20_000);

    // Persist any Redis snapshot whose first queued job was delayed or lost.
    const staleRows = await query<{ id: string; location_updated_at: Date | null }>(
      `SELECT id, location_updated_at FROM riders
       WHERE is_online = TRUE
         AND (location_updated_at IS NULL OR location_updated_at < now() - ($1::int * interval '1 second'))
       ORDER BY location_updated_at ASC NULLS FIRST LIMIT 1000`,
      [env.LOCATION_STALE_SECONDS]
    );

    for (const rider of staleRows.rows) {
      const latest = await redis.hgetall(`riders:location:${rider.id}`);
      const observedAtMs = Number(latest.observedAtMs ?? 0);
      if (observedAtMs && Date.now() - observedAtMs <= env.LOCATION_STALE_SECONDS * 1000) {
        const scheduled = await redis.set(
          `riders:location:persist-scheduled:${rider.id}`, '1',
          'EX', env.LOCATION_PERSIST_INTERVAL_SECONDS, 'NX'
        );
        if (scheduled === 'OK') await enqueueLocationPersistence(rider.id);
        continue;
      }

      const offline = await query<{ id: string }>(
        `UPDATE riders SET is_online = FALSE
         WHERE id = $1 AND is_online = TRUE
           AND (location_updated_at IS NULL OR location_updated_at < now() - ($2::int * interval '1 second'))
         RETURNING id`,
        [rider.id, env.LOCATION_STALE_SECONDS]
      );
      if (!offline.rowCount) continue;
      await redis.call('ZREM', 'riders:geo', rider.id);
      await redis.del(`riders:presence:${rider.id}`);
      const expired = await query<{ order_id: string }>(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now()
         WHERE rider_id = $1 AND status = 'PENDING' RETURNING order_id`, [rider.id]
      );
      for (const offer of expired.rows) await enqueueDispatch(offer.order_id);
    }

    const overdue = await query<{ id: string; order_id: string }>(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now()
       WHERE id IN (
         SELECT id FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at <= now()
         ORDER BY expires_at ASC LIMIT 1000
       ) RETURNING id, order_id`
    );
    for (const offer of overdue.rows) await enqueueDispatch(offer.order_id);

    const waitingOrders = await query<{ id: string }>(
      `SELECT o.id FROM orders o
       WHERE o.status = 'READY' AND o.rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers d
           WHERE d.order_id = o.id AND d.status = 'PENDING' AND d.expires_at > now()
         )
       ORDER BY o.ready_at ASC NULLS LAST LIMIT 500`
    );
    for (const order of waitingOrders.rows) await enqueueDispatch(order.id, 15_000);
  } catch (error) {
    console.error('Maintenance sweep failed', error);
  } finally {
    if (leaseRenewal) clearInterval(leaseRenewal);
    try {
      await redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1, lockKey, lockOwner
      );
    } catch (error) {
      console.error('Could not release maintenance lease', error);
    }
    sweepInFlight = false;
  }
}

const maintenanceTimer = setInterval(() => void runMaintenance(), 10_000);
maintenanceTimer.unref();

console.info('Tomato Live workers started', {
  dispatchConcurrency: 20,
  offerExpiryConcurrency: 30,
  locationPersistenceConcurrency: 50,
  restoredOnlineRiders: onlineRiders.rowCount
});

async function shutdown(signal: string) {
  console.info('Shutting down workers', signal);
  clearInterval(maintenanceTimer);
  await Promise.all([
    dispatchWorker.close(), offerExpiryWorker.close(), locationPersistenceWorker.close(),
    dispatchQueue.close(), offerExpiryQueue.close(), locationPersistenceQueue.close()
  ]);
  await Promise.all([redis.quit(), pool.end()]);
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
