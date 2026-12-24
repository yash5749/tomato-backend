import { Worker } from 'bullmq';
import { query } from '../../db/index.js';
import { env } from '../../config/env.js';
import { redis } from '../../redis/index.js';
import type { PersistRiderLocationJob } from './location-queue.js';

interface LocationSnapshot {
  lat: string;
  lng: string;
  speedMps: string;
  heading: string;
  observedAtMs: string;
}

export const locationPersistenceWorker = new Worker<PersistRiderLocationJob>(
  'tomato-location-persistence',
  async job => {
    const rawSnapshot = await redis.hgetall('riders:location:' + job.data.riderId);
    const snapshot = rawSnapshot as unknown as LocationSnapshot;
    if (!snapshot.observedAtMs || !snapshot.lat || !snapshot.lng) return { persisted: false, reason: 'snapshot_missing' };

    const observedAtMs = Number(snapshot.observedAtMs);
    if (!Number.isFinite(observedAtMs)) return { persisted: false, reason: 'invalid_timestamp' };
    const isFresh = Date.now() - observedAtMs <= env.LOCATION_STALE_SECONDS * 1000;
    if (!isFresh) {
      // Compare-and-delete prevents a delayed stale job from removing a rider
      // who pinged again after this worker read the old snapshot.
      const expired = await redis.eval(
        `if redis.call('HGET', KEYS[1], 'observedAtMs') == ARGV[1] then
           redis.call('ZREM', KEYS[2], ARGV[2])
           redis.call('DEL', KEYS[3])
           return 1
         end
         return 0`,
        3,
        'riders:location:' + job.data.riderId,
        'riders:geo',
        'riders:presence:' + job.data.riderId,
        String(observedAtMs),
        job.data.riderId
      );
      if (Number(expired) === 1) {
        // A ping racing between the Redis compare-and-delete and this SQL
        // statement advances location_updated_at; the predicate protects it.
        await query(
          `UPDATE riders SET is_online = FALSE
           WHERE id = $1
             AND (location_updated_at IS NULL OR location_updated_at <= to_timestamp($2::double precision / 1000.0))`,
          [job.data.riderId, observedAtMs]
        );
      }
      return { persisted: false, isFresh: false, riderExpired: Number(expired) === 1 };
    }

    const result = await query(
      `UPDATE riders
       SET latitude = $2,
           longitude = $3,
           speed_mps = $4,
           heading = $5,
           location_updated_at = to_timestamp($6::double precision / 1000.0),
           is_online = TRUE
       WHERE id = $1
         AND (location_updated_at IS NULL OR location_updated_at <= to_timestamp($6::double precision / 1000.0))`,
      [
        job.data.riderId,
        Number(snapshot.lat),
        Number(snapshot.lng),
        snapshot.speedMps ? Number(snapshot.speedMps) : null,
        snapshot.heading ? Number(snapshot.heading) : null,
        observedAtMs
      ]
    );
    return { persisted: Boolean(result.rowCount), isFresh: true };
  },
  { connection: redis, concurrency: 50, limiter: { max: 500, duration: 1000 } }
);

locationPersistenceWorker.on('failed', (job, error) => {
  console.error('Rider location persistence failed', job?.data.riderId, error);
});