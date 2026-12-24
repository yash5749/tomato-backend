import type { PoolClient } from 'pg';
import { env } from '../../config/env.js';
import { query, transaction } from '../../db/index.js';
import { redis } from '../../redis/index.js';
import { publishOrderEvent } from '../../redis/index.js';
import { haversineKm } from '../../lib/geo.js';
import { enqueueDispatch, offerExpiryQueue } from './queue.js';
import { incrementCounter } from '../../lib/metrics.js';

interface DispatchOrder { id: string; status: string; rider_id: string | null; dispatch_latitude: number; dispatch_longitude: number }
interface RiderCandidate { id: string; capacity: number; latitude: number; longitude: number; distanceKm: number }

async function nearbyRiders(lat: number, lng: number): Promise<RiderCandidate[]> {
  // Redis GEO is the live location read model. WITHCOORD avoids ranking riders
  // against PostgreSQL snapshots that may be up to one persistence interval old.
  const geo = await redis.call(
    'GEOSEARCH', 'riders:geo', 'FROMLONLAT', String(lng), String(lat),
    'BYRADIUS', String(env.DISPATCH_RADIUS_KM), 'km', 'ASC', 'WITHDIST', 'WITHCOORD'
  ) as Array<[string, string, [string, string]]>;
  if (!geo.length) return [];
  const ids = geo.map(row => row[0]);
  const riders = await query<{ id: string; capacity: number }>(
    `SELECT id, capacity FROM riders
     WHERE id = ANY($1::uuid[]) AND is_online = TRUE
       AND location_updated_at > now() - ($2::int * interval '1 second')`,
    [ids, env.LOCATION_STALE_SECONDS]
  );
  const eligible = new Map(riders.rows.map(rider => [rider.id, rider]));
  return geo
    .filter(([id]) => eligible.has(id))
    .map(([id, distance, coordinates]) => ({
      id,
      capacity: eligible.get(id)!.capacity,
      longitude: Number(coordinates[0]),
      latitude: Number(coordinates[1]),
      distanceKm: Number(distance)
    }))
    .filter(rider => rider.distanceKm <= env.DISPATCH_RADIUS_KM)
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

async function countReservedSlots(client: PoolClient, riderId: string): Promise<number> {
  const result = await client.query<{ load: string }>(
    `SELECT (
       (SELECT count(*) FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')) +
       (SELECT count(*) FROM dispatch_offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now())
     )::text AS load`, [riderId]
  );
  return Number(result.rows[0]?.load ?? 0);
}

export async function dispatchOrder(orderId: string) {
  const preflight = await query<DispatchOrder>('SELECT id, status, rider_id, dispatch_latitude, dispatch_longitude FROM orders WHERE id = $1', [orderId]);
  if (!preflight.rowCount || preflight.rows[0]!.status !== 'READY' || preflight.rows[0]!.rider_id) return { dispatched: false, reason: 'order_not_dispatchable' };

  const candidates = await nearbyRiders(Number(preflight.rows[0]!.dispatch_latitude), Number(preflight.rows[0]!.dispatch_longitude));
  const outcome = await transaction(async client => {
    // Per-order advisory lock serializes all dispatch attempts for this order across worker processes.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [orderId]);
    const lockedOrder = await client.query<DispatchOrder>('SELECT id, status, rider_id, dispatch_latitude, dispatch_longitude FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!lockedOrder.rowCount || lockedOrder.rows[0]!.status !== 'READY' || lockedOrder.rows[0]!.rider_id) {
      return { offerId: null as string | null, riderId: null as string | null, reason: 'order_not_dispatchable' };
    }
    const pending = await client.query('SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = $2 AND expires_at > now()', [orderId, 'PENDING']);
    if (pending.rowCount) return { offerId: null, riderId: null, reason: 'offer_already_pending' };

    // Do not send a timed-out offer straight back to the same rider while another
    // nearby rider has not yet had a chance. Cycle only after the current pool
    // has all been tried.
    const history = await client.query<{ rider_id: string }>('SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1', [orderId]);
    const previouslyOffered = new Set(history.rows.map(row => row.rider_id));
    const freshCandidates = candidates.filter(candidate => !previouslyOffered.has(candidate.id));
    const candidatePool = [...freshCandidates, ...candidates.filter(candidate => previouslyOffered.has(candidate.id))];
    const candidateIds = candidatePool.map(candidate => candidate.id);
    const candidateById = new Map(candidatePool.map(candidate => [candidate.id, candidate]));

    // Pre-filter full/offline riders in one indexed query. The selected rider is
    // still locked and re-counted below; this query is only a contention reducer,
    // never the final capacity guarantee.
    const eligible = candidateIds.length ? await client.query<{ id: string }>(
      `WITH ordered_candidates AS (
         SELECT id, ordinality
         FROM unnest($1::uuid[]) WITH ORDINALITY AS candidate(id, ordinality)
       )
       SELECT r.id
       FROM ordered_candidates c
       JOIN riders r ON r.id = c.id
       WHERE r.is_online = TRUE
         AND r.location_updated_at > now() - ($2::int * interval '1 second')
         AND (
           (SELECT count(*) FROM orders o
            WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))
           +
           (SELECT count(*) FROM dispatch_offers d
            WHERE d.rider_id = r.id AND d.status = 'PENDING' AND d.expires_at > now())
         ) < r.capacity
       ORDER BY c.ordinality`,
      [candidateIds, env.LOCATION_STALE_SECONDS]
    ) : { rows: [] as Array<{ id: string }> };

    for (const candidate of eligible.rows) {
      // The rider row is the serialization point for capacity reservations across different orders.
      const lockedRider = await client.query<{ id: string; capacity: number; is_online: boolean; latitude: number; longitude: number }>(
        `SELECT id, capacity, is_online, latitude, longitude FROM riders
         WHERE id = $1 AND is_online = TRUE AND location_updated_at > now() - ($2::int * interval '1 second')
         FOR UPDATE`, [candidate.id, env.LOCATION_STALE_SECONDS]
      );
      if (!lockedRider.rowCount || !lockedRider.rows[0]!.is_online) continue;
      const currentRider = lockedRider.rows[0]!;
      const currentLocation = candidateById.get(candidate.id);
      if (!currentLocation) continue;
      const currentDistance = haversineKm(Number(lockedOrder.rows[0]!.dispatch_latitude), Number(lockedOrder.rows[0]!.dispatch_longitude), currentLocation.latitude, currentLocation.longitude);
      if (currentDistance > env.DISPATCH_RADIUS_KM) continue;
      const load = await countReservedSlots(client, candidate.id);
      if (load >= currentRider.capacity) continue;

      const inserted = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, now() + ($3::int * interval '1 second')) RETURNING id, expires_at`,
        [orderId, candidate.id, env.OFFER_TTL_SECONDS]
      );
      const expiresAt = inserted.rows[0]!.expires_at;
      await client.query(
        'INSERT INTO order_events (order_id, event_type, payload) VALUES ($1, $2, $3::jsonb)',
        [orderId, 'RIDER_OFFERED', JSON.stringify({ riderId: candidate.id, offerId: inserted.rows[0]!.id, expiresAt })]
      );
      return { offerId: inserted.rows[0]!.id, riderId: candidate.id, reason: 'offer_created' };
    }
    return { offerId: null, riderId: null, reason: 'no_available_rider' };
  });

  if (outcome.offerId && outcome.riderId) {
    await offerExpiryQueue.add('expire-offer', { offerId: outcome.offerId, orderId }, {
      delay: env.OFFER_TTL_SECONDS * 1000,
      jobId: `expire-${outcome.offerId}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 500 },
      removeOnComplete: 1000,
      removeOnFail: 5000
    });
    incrementCounter('tomato_dispatch_offer_created_total');
    await publishOrderEvent(orderId, { type: 'dispatch.offer_created', orderId, offerId: outcome.offerId, expiresInSeconds: env.OFFER_TTL_SECONDS });
  } else if (outcome.reason === 'no_available_rider') {
    incrementCounter('tomato_dispatch_no_available_rider_total');
    // Re-check periodically; no HTTP request waits for rider availability.
    await enqueueDispatch(orderId, 15_000);
  }
  return { dispatched: Boolean(outcome.offerId), ...outcome };
}

export async function expireOffer(offerId: string, orderId: string) {
  const result = await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [orderId]);
    const order = await client.query<{ status: string; rider_id: string | null }>('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const offer = await client.query<{ status: string; is_expired: boolean }>('SELECT status, expires_at <= now() AS is_expired FROM dispatch_offers WHERE id = $1 AND order_id = $2 FOR UPDATE', [offerId, orderId]);
    if (!offer.rowCount || offer.rows[0]!.status !== 'PENDING') return { expired: false, redispatch: false };
    if (!offer.rows[0]!.is_expired) return { expired: false, redispatch: false };
    await client.query("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1", [offerId]);
    await client.query(
      'INSERT INTO order_events (order_id, event_type, payload) VALUES ($1, $2, $3::jsonb)',
      [orderId, 'RIDER_OFFER_EXPIRED', JSON.stringify({ offerId })]
    );
    return { expired: true, redispatch: Boolean(order.rowCount && order.rows[0]!.status === 'READY' && !order.rows[0]!.rider_id) };
  });
  if (result.redispatch) await enqueueDispatch(orderId);
  if (result.expired) await publishOrderEvent(orderId, { type: 'dispatch.offer_expired', orderId, offerId });
  return result;
}
