import type { FastifyInstance } from 'fastify';
import { query } from '../../db/index.js';
import { authenticate } from '../../lib/auth.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { haversineKm, estimateEtaMinutes } from '../../lib/geo.js';
import { redis } from '../../redis/index.js';
import { subscribeChannel } from '../../redis/subscriptions.js';
import { incrementGauge } from '../../lib/metrics.js';

interface TrackOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: string;
  payment_status: string;
  delivery_latitude: number;
  delivery_longitude: number;
}

interface CachedLocation {
  lat?: string;
  lng?: string;
  speedMps?: string;
  heading?: string;
  observedAtMs?: string;
}

async function snapshot(orderId: string, order: TrackOrder) {
  if (!order.rider_id) {
    return { type: 'tracking.snapshot', orderId, status: order.status, rider: null, etaMinutes: null };
  }

  const cached = await redis.hgetall(`riders:location:${order.rider_id}`) as CachedLocation;
  let lat = cached.lat ? Number(cached.lat) : null;
  let lng = cached.lng ? Number(cached.lng) : null;
  let speedMps = cached.speedMps ? Number(cached.speedMps) : null;
  let heading = cached.heading ? Number(cached.heading) : null;
  let observedAtMs = cached.observedAtMs ? Number(cached.observedAtMs) : null;

  // Redis is the live location read model. PostgreSQL is a durable fallback
  // during cache warm-up or a Redis recovery event.
  if (lat === null || lng === null || observedAtMs === null) {
    const riderResult = await query<{
      id: string; latitude: number | null; longitude: number | null; speed_mps: number | null;
      heading: number | null; location_updated_at: Date | null;
    }>('SELECT id, latitude, longitude, speed_mps, heading, location_updated_at FROM riders WHERE id = $1', [order.rider_id]);
    const rider = riderResult.rows[0];
    if (!rider || rider.latitude === null || rider.longitude === null || !rider.location_updated_at) {
      return { type: 'tracking.snapshot', orderId, status: order.status, rider: { id: order.rider_id, locationAvailable: false }, etaMinutes: null };
    }
    lat = Number(rider.latitude);
    lng = Number(rider.longitude);
    speedMps = rider.speed_mps === null ? null : Number(rider.speed_mps);
    heading = rider.heading === null ? null : Number(rider.heading);
    observedAtMs = new Date(rider.location_updated_at).getTime();
  }

  const distanceKm = haversineKm(lat, lng, Number(order.delivery_latitude), Number(order.delivery_longitude));
  const ageSeconds = Math.max(0, Math.floor((Date.now() - observedAtMs) / 1000));
  return {
    type: 'tracking.snapshot', orderId, status: order.status,
    rider: { id: order.rider_id, lat, lng, speedMps, heading, locationAgeSeconds: ageSeconds },
    distanceKm: Number(distanceKm.toFixed(2)), etaMinutes: estimateEtaMinutes(distanceKm, speedMps)
  };
}

export async function registerTrackingRoutes(app: FastifyInstance) {
  app.get('/api/orders/:id/track', {
    preHandler: [authenticate],
    schema: {
      tags: ['Tracking'], summary: 'Subscribe to live order status and rider location (Server-Sent Events)',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      produces: ['text/event-stream']
    }
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await query<TrackOrder>(
      'SELECT id, customer_id, restaurant_id, rider_id, status, payment_status, delivery_latitude, delivery_longitude FROM orders WHERE id = $1', [id]
    );
    if (!result.rowCount) throw notFound('Order not found');
    const order = result.rows[0]!;
    const user = request.user;
    const canRead = user.role === 'admin' ||
      (user.role === 'customer' && order.customer_id === user.sub) ||
      (user.role === 'restaurant' && order.restaurant_id === user.sub) ||
      (user.role === 'rider' && order.rider_id === user.sub);
    if (!canRead) throw forbidden('You cannot track this order');

    const raw = reply.raw;
    const bufferedMessages: string[] = [];
    const unsubscribe: Array<() => void> = [];
    const attachedRiders = new Set<string>();
    let streamReady = false;
    let closed = false;
    let currentStatus = order.status;

    const send = (event: Record<string, unknown>) => {
      const message = JSON.stringify(event);
      if (streamReady && !raw.writableEnded) raw.write(`event: update\ndata: ${message}\n\n`);
      else bufferedMessages.push(message);
    };

    const attachRiderLocation = async (riderId: string) => {
      if (attachedRiders.has(riderId) || closed) return;
      attachedRiders.add(riderId);
      try {
        const stop = await subscribeChannel(`rider-location:${riderId}`, message => {
          try {
            const location = JSON.parse(message) as {
              type?: string; riderId?: string; lat?: number; lng?: number;
              speedMps?: number | null; heading?: number | null; observedAt?: string;
            };
            if (location.type !== 'rider.location' || location.lat === undefined || location.lng === undefined) return;
            const distanceKm = haversineKm(
              location.lat, location.lng,
              Number(order.delivery_latitude), Number(order.delivery_longitude)
            );
            send({
              type: 'tracking.location', orderId: id, status: currentStatus,
              rider: {
                id: riderId, lat: location.lat, lng: location.lng,
                speedMps: location.speedMps ?? null, heading: location.heading ?? null
              },
              distanceKm: Number(distanceKm.toFixed(2)),
              etaMinutes: estimateEtaMinutes(distanceKm, location.speedMps ?? null),
              observedAt: location.observedAt ?? new Date().toISOString()
            });
          } catch (error) {
            request.log.warn({ err: error, riderId }, 'Invalid rider location event');
          }
        });
        if (closed) stop();
        else unsubscribe.push(stop);
      } catch (error) {
        request.log.error({ err: error, riderId }, 'Could not subscribe to rider location');
      }
    };

    const stopOrder = await subscribeChannel(`order:${id}`, message => {
      try {
        const event = JSON.parse(message) as { type?: string; status?: string; riderId?: string };
        if (event.type === 'order.status' && event.status) currentStatus = event.status;
        if (event.type === 'dispatch.offer_accepted' && event.riderId) void attachRiderLocation(event.riderId);
        send(event as Record<string, unknown>);
      } catch (error) {
        request.log.warn({ err: error, orderId: id }, 'Invalid order event');
      }
    });
    unsubscribe.push(stopOrder);

    // Re-read after SUBSCRIBE to close the gap between authorization and subscription.
    // Events arriving while the snapshot is built are buffered and flushed afterward.
    const freshOrderResult = await query<TrackOrder>(
      'SELECT id, customer_id, restaurant_id, rider_id, status, payment_status, delivery_latitude, delivery_longitude FROM orders WHERE id = $1', [id]
    );
    const freshOrder = freshOrderResult.rows[0]!;
    currentStatus = freshOrder.status;
    if (freshOrder.rider_id) await attachRiderLocation(freshOrder.rider_id);
    const initialSnapshot = await snapshot(id, freshOrder);

    reply.hijack();
    incrementGauge('tomato_sse_connections', 1);
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    raw.write(`event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`);
    streamReady = true;
    for (const message of bufferedMessages.splice(0)) raw.write(`event: update\ndata: ${message}\n\n`);

    const heartbeat = setInterval(() => {
      if (!raw.writableEnded) raw.write(`: heartbeat ${Date.now()}\n\n`);
    }, 20_000);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      incrementGauge('tomato_sse_connections', -1);
      clearInterval(heartbeat);
      for (const stop of unsubscribe.splice(0)) stop();
    };
    raw.on('close', cleanup);
    raw.on('error', cleanup);
  });
}
