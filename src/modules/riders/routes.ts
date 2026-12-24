import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { transaction, query } from '../../db/index.js';
import { authenticate } from '../../lib/auth.js';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { publishOrderEvent, redis } from '../../redis/index.js';
import { ingestRiderLocation } from './location.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { env } from '../../config/env.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  speedMps: z.number().min(0).max(80).optional(),
  heading: z.number().min(0).max(360).optional()
}).transform(v => ({ lat: v.lat ?? v.latitude, lng: v.lng ?? v.longitude, speedMps: v.speedMps, heading: v.heading }))
  .refine(v => v.lat !== undefined && v.lng !== undefined, 'lat and lng are required');

export async function registerRiderRoutes(app: FastifyInstance) {
  app.post('/api/riders/:id/location', {
    preHandler: [authenticate],
    schema: {
      tags: ['Riders'], summary: 'Ingest a rider location ping',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, speedMps: { type: 'number' }, heading: { type: 'number' } } }
    }
  }, async request => {
    const { id } = request.params as { id: string };
    if (request.user.role !== 'rider' || request.user.sub !== id) throw forbidden('A rider can only submit their own location');
    const parsed = locationSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid location payload', parsed.error.flatten());
    const { lat, lng, speedMps, heading } = parsed.data;
    return ingestRiderLocation(id, { lat: lat!, lng: lng!, speedMps, heading });
  });

  app.get('/api/riders/:id/offers', {
    preHandler: [authenticate],
    schema: { tags: ['Riders'], summary: 'List pending dispatch offers for a rider', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } }
  }, async request => {
    const { id } = request.params as { id: string };
    if (request.user.role !== 'rider' || request.user.sub !== id) throw forbidden('A rider can only view their own offers');
    const offers = await query<{ id: string; order_id: string }>(
      `SELECT id, order_id FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
       ORDER BY created_at ASC`, [id]
    );
    return { offers: offers.rows.map(offer => ({ offer_id: offer.id, order_id: offer.order_id })) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: [authenticate],
    schema: { tags: ['Riders'], summary: 'Accept a dispatch offer before its expiry', params: { type: 'object', required: ['id', 'offerId'], properties: { id: { type: 'string', format: 'uuid' }, offerId: { type: 'string', format: 'uuid' } } } }
  }, async request => {
    const { id, offerId } = request.params as { id: string; offerId: string };
    if (request.user.role !== 'rider' || request.user.sub !== id) throw forbidden('A rider can only accept their own offers');
    const offerLookup = await query<{ order_id: string }>('SELECT order_id FROM dispatch_offers WHERE id = $1 AND rider_id = $2', [offerId, id]);
    if (!offerLookup.rowCount) throw notFound('Offer not found');
    const orderId = offerLookup.rows[0]!.order_id;

    const result = await transaction(async client => {
      const orderResult = await client.query<{ id: string; status: string; rider_id: string | null }>(
        'SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]
      );
      if (!orderResult.rowCount) return { error: 'ORDER_NOT_FOUND' as const };
      const order = orderResult.rows[0]!;
      const offerResult = await client.query<{ status: string; is_expired: boolean }>(
        'SELECT status, expires_at <= now() AS is_expired FROM dispatch_offers WHERE id = $1 AND order_id = $2 AND rider_id = $3 FOR UPDATE',
        [offerId, orderId, id]
      );
      if (!offerResult.rowCount) return { error: 'OFFER_NOT_FOUND' as const };
      const offer = offerResult.rows[0]!;
      if (offer.status === 'ACCEPTED' && order.rider_id === id) return { accepted: true, alreadyAccepted: true };
      if (offer.status !== 'PENDING') return { error: 'OFFER_NOT_PENDING' as const };
      if (offer.is_expired) {
        await client.query("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1", [offerId]);
        return { error: 'OFFER_EXPIRED' as const };
      }
      if (order.status !== 'READY' || order.rider_id) {
        await client.query("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1", [offerId]);
        return { error: 'ORDER_ALREADY_ASSIGNED' as const };
      }
      const rider = await client.query<{ capacity: number; is_online: boolean; location_fresh: boolean }>(
        `SELECT capacity, is_online,
          (location_updated_at > now() - ($2::int * interval '1 second')) AS location_fresh
         FROM riders WHERE id = $1 FOR UPDATE`, [id, env.LOCATION_STALE_SECONDS]
      );
      if (!rider.rowCount) return { error: 'RIDER_NOT_FOUND' as const };
      if (!rider.rows[0]!.is_online || !rider.rows[0]!.location_fresh) {
        await client.query('UPDATE riders SET is_online = FALSE WHERE id = $1', [id]);
        await client.query("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1", [offerId]);
        return { error: 'RIDER_OFFLINE' as const };
      }
      const loadResult = await client.query<{ load: string }>(
        `SELECT (
          (SELECT count(*) FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')) +
          (SELECT count(*) FROM dispatch_offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now())
        )::text AS load`, [id]
      );
      // The pending offer being accepted already consumes one reserved slot.
      if (Number(loadResult.rows[0]?.load ?? 0) > rider.rows[0]!.capacity) {
        await client.query("UPDATE dispatch_offers SET status = 'DECLINED', responded_at = now() WHERE id = $1", [offerId]);
        return { error: 'RIDER_AT_CAPACITY' as const };
      }
      await client.query("UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId]);
      const updated = await client.query(
        `UPDATE orders SET rider_id = $2, updated_at = now()
         WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING id`, [orderId, id]
      );
      if (!updated.rowCount) return { error: 'ORDER_ALREADY_ASSIGNED' as const };
      await client.query(
        'INSERT INTO order_events (order_id, actor_id, event_type, payload) VALUES ($1, $2, $3, $4::jsonb)',
        [orderId, id, 'RIDER_ACCEPTED_OFFER', JSON.stringify({ offerId, riderId: id })]
      );
      return { accepted: true, alreadyAccepted: false };
    });

    if ('error' in result) {
      if (result.error === 'RIDER_OFFLINE') await redis.call('ZREM', 'riders:geo', id);
      if (result.error === 'OFFER_EXPIRED' || result.error === 'ORDER_ALREADY_ASSIGNED' || result.error === 'RIDER_OFFLINE' || result.error === 'RIDER_AT_CAPACITY') await enqueueDispatch(orderId);
      const errorCode = (result as { error: string }).error;
      const messages: Record<string, string> = {
        ORDER_NOT_FOUND: 'Order not found', OFFER_NOT_FOUND: 'Offer not found', OFFER_NOT_PENDING: 'Offer is no longer pending',
        OFFER_EXPIRED: 'Offer expired; late acceptance is rejected', ORDER_ALREADY_ASSIGNED: 'Order is no longer available',
        RIDER_NOT_FOUND: 'Rider not found', RIDER_AT_CAPACITY: 'Rider has no remaining capacity',
        RIDER_OFFLINE: 'Rider is offline or its location ping is stale'
      };
      if (errorCode === 'ORDER_NOT_FOUND' || errorCode === 'OFFER_NOT_FOUND' || errorCode === 'RIDER_NOT_FOUND') throw notFound(messages[errorCode] ?? 'Resource not found');
      throw conflict(messages[errorCode] ?? 'Offer could not be accepted');
    }
    await publishOrderEvent(orderId, { type: 'dispatch.offer_accepted', orderId, offerId, riderId: id, at: new Date().toISOString() });
    return { offer: { offer_id: offerId, order_id: orderId, status: 'ACCEPTED' }, alreadyAccepted: result.alreadyAccepted };
  });
}
