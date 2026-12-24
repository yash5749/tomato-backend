import { env } from '../../config/env.js';
import { query } from '../../db/index.js';
import { redis, publishRiderLocation } from '../../redis/index.js';
import { enqueueLocationPersistence } from './location-queue.js';
import { incrementCounter } from '../../lib/metrics.js';

export interface RiderLocationInput {
  lat: number;
  lng: number;
  speedMps?: number;
  heading?: number;
}

export async function ingestRiderLocation(riderId: string, location: RiderLocationInput) {
  const observedAtMs = Date.now();
  const key = \`riders:location:\${riderId}\`;
  const pipeline = redis.pipeline();
  pipeline.geoadd('riders:geo', String(location.lng), String(location.lat), riderId);
  pipeline.hset(
    key,
    'lat', String(location.lat),
    'lng', String(location.lng),
    'speedMps', location.speedMps === undefined ? '' : String(location.speedMps),
    'heading', location.heading === undefined ? '' : String(location.heading),
    'observedAtMs', String(observedAtMs)
  );
  pipeline.expire(key, env.LOCATION_STALE_SECONDS * 3);
  const results = await pipeline.exec();
  const pipelineError = results?.find((result: [Error | null, unknown]) => result[0] !== null)?.[0];
  if (pipelineError) throw pipelineError;

  // Persist the online transition immediately, but keep steady-state pings off
  // PostgreSQL. The 60-second presence lease expires at the same offline threshold.
  const presenceKey = \`riders:presence:\${riderId}\`;
  const becameOnline = await redis.set(presenceKey, String(observedAtMs), 'EX', env.LOCATION_STALE_SECONDS, 'NX');
  if (becameOnline === 'OK') {
    try {
      await query(
        \`UPDATE riders SET latitude = $2, longitude = $3, speed_mps = $4, heading = $5,
          location_updated_at = to_timestamp($6::double precision / 1000.0), is_online = TRUE
         WHERE id = $1\`,
        [riderId, location.lat, location.lng, location.speedMps ?? null, location.heading ?? null, observedAtMs]
      );
      // A stale persistence worker can remove a GEO member while this transition
      // is being committed; re-add the just-accepted live point after the DB update.
      await redis.geoadd('riders:geo', String(location.lng), String(location.lat), riderId);
    } catch (error) {
      await redis.del(presenceKey);
      throw error;
    }
  } else {
    await redis.expire(presenceKey, env.LOCATION_STALE_SECONDS);
  }

  // Only one persistence job per rider per configured interval. Every ping still
  // refreshes Redis GEO and the latest snapshot immediately.
  const shouldPersist = await redis.set(
    \`riders:location:persist-scheduled:\${riderId}\`,
    '1',
    'EX',
    env.LOCATION_PERSIST_INTERVAL_SECONDS,
    'NX'
  );
  if (shouldPersist === 'OK') {
    try {
      await enqueueLocationPersistence(riderId);
    } catch (error) {
      await redis.del(\`riders:location:persist-scheduled:\${riderId}\`);
      console.error('Failed to enqueue rider location persistence', { riderId, error });
    }
  }

  const event = {
    type: 'rider.location',
    riderId,
    lat: location.lat,
    lng: location.lng,
    speedMps: location.speedMps ?? null,
    heading: location.heading ?? null,
    observedAt: new Date(observedAtMs).toISOString(),
    observedAtMs
  };
  await publishRiderLocation(riderId, event);
  incrementCounter('tomato_rider_location_ingest_total');
  return { accepted: true, observedAt: event.observedAt };
}