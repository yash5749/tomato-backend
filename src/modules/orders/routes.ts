import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { query, transaction } from '../../db/index.js';
import { authenticate, type AuthUser } from '../../lib/auth.js';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { publishOrderEvent } from '../../redis/index.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { canTransition } from './state-machine.js';

const itemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  quantity: z.number().int().min(1).max(50),
  unitPrice: z.number().finite().nonnegative().max(100_000).optional(),
  unit_price: z.number().finite().nonnegative().max(100_000).optional()
}).refine(v => v.unitPrice !== undefined || v.unit_price !== undefined, 'unitPrice is required');

const createOrderSchema = z.object({
  restaurantId: z.string().uuid().optional(),
  restaurant_id: z.string().uuid().optional(),
  items: z.array(itemSchema).min(1).max(50),
  deliveryAddress: z.object({ address: z.string().trim().min(5).max(300), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
  delivery_address: z.object({ address: z.string().trim().min(5).max(300), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional()
}).transform(v => ({
  restaurantId: v.restaurantId ?? v.restaurant_id,
  items: v.items.map(i => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice ?? i.unit_price! })),
  deliveryAddress: v.deliveryAddress ?? v.delivery_address
})).refine(v => Boolean(v.restaurantId), 'restaurantId is required').refine(v => Boolean(v.deliveryAddress), 'deliveryAddress is required');

const statusSchema = z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) });

type OrderRow = {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: string; payment_status: string; items: unknown; total_cents: number | string;
  delivery_address: string; delivery_latitude: number; delivery_longitude: number; dispatch_latitude: number; dispatch_longitude: number;
  created_at: Date; updated_at: Date;
};

function serializeOrder(order: OrderRow) {
  return {
    id: order.id,
    status: order.status,
    total: Number((Number(order.total_cents) / 100).toFixed(2)),
    paymentStatus: order.payment_status,
    items: order.items,
    restaurantId: order.restaurant_id,
    riderId: order.rider_id,
    deliveryAddress: {
      address: order.delivery_address,
      lat: Number(order.delivery_latitude),
      lng: Number(order.delivery_longitude)
    },
    createdAt: order.created_at,
    updatedAt: order.updated_at
  };
}

async function assertCanRead(user: AuthUser, order: OrderRow) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.sub) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.sub) return;
  if (user.role === 'rider' && order.rider_id === user.sub) return;
  throw forbidden('You cannot access this order');
}

export async function registerOrderRoutes(app: FastifyInstance) {
  app.post('/api/orders', {
    preHandler: [authenticate],
    schema: {
      tags: ['Orders'], summary: 'Create an idempotent order',
      headers: { type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 128 } } },
      body: { type: 'object', required: ['items'], properties: { restaurantId: { type: 'string', format: 'uuid' }, items: { type: 'array', items: { type: 'object' } }, deliveryAddress: { type: 'object' } } }
    }
  }, async (request, reply) => {
    const user = request.user;
    if (user.role !== 'customer') throw forbidden('Only customers can place orders');
    const parsed = createOrderSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order payload', parsed.error.flatten());
    const idempotencyKey = String(request.headers['idempotency-key'] ?? '').trim();
    if (idempotencyKey.length < 1 || idempotencyKey.length > 128) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key must contain 1 to 128 characters');
    }
    const payload = parsed.data;
    const restaurant = await query<{ id: string; latitude: number | null; longitude: number | null }>('SELECT id, latitude, longitude FROM users WHERE id = $1 AND role = $2', [payload.restaurantId, 'restaurant']);
    if (!restaurant.rowCount) throw notFound('Restaurant not found');
    if (restaurant.rows[0]!.latitude === null || restaurant.rows[0]!.longitude === null) {
      throw conflict('Restaurant dispatch location has not been configured');
    }
    const restaurantLocation = { lat: Number(restaurant.rows[0]!.latitude), lng: Number(restaurant.rows[0]!.longitude) };

    const normalizedItems = payload.items.map(item => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice.toFixed(2)),
      lineTotal: Number((item.unitPrice * item.quantity).toFixed(2))
    }));
    const totalCents = normalizedItems.reduce((sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity, 0);
    const requestHash = createHash('sha256').update(JSON.stringify({
      restaurantId: payload.restaurantId,
      items: normalizedItems,
      deliveryAddress: payload.deliveryAddress
    })).digest('hex');

    const result = await transaction(async client => {
      const existing = await client.query<OrderRow & { request_hash: string }>(
        'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2 FOR UPDATE',
        [user.sub, idempotencyKey]
      );
      if (existing.rowCount) {
        const prior = existing.rows[0]!;
        if (prior.request_hash !== requestHash) throw conflict('Idempotency-Key was already used with a different payload');
        return { order: prior, created: false };
      }
      const inserted = await client.query<OrderRow>(
        `INSERT INTO orders (customer_id, restaurant_id, items, total_cents, delivery_address,
          delivery_latitude, delivery_longitude, dispatch_latitude, dispatch_longitude, idempotency_key, request_hash)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
        [user.sub, payload.restaurantId!, JSON.stringify(normalizedItems), totalCents,
          payload.deliveryAddress!.address, payload.deliveryAddress!.lat, payload.deliveryAddress!.lng,
          restaurantLocation.lat, restaurantLocation.lng, idempotencyKey, requestHash]
      );
      if (!inserted.rowCount) {
        const raced = await client.query<OrderRow & { request_hash: string }>(
          'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2 FOR UPDATE',
          [user.sub, idempotencyKey]
        );
        const prior = raced.rows[0]!;
        if (prior.request_hash !== requestHash) throw conflict('Idempotency-Key was already used with a different payload');
        return { order: prior, created: false };
      }
      const order = inserted.rows[0]!;
      await client.query(
        'INSERT INTO order_events (order_id, actor_id, event_type, payload) VALUES ($1, $2, $3, $4::jsonb)',
        [order.id, user.sub, 'ORDER_PLACED', JSON.stringify({ paymentStatus: 'PENDING' })]
      );
      return { order, created: true };
    });

    const serialized = serializeOrder(result.order);
    return reply.code(result.created ? 201 : 200).send({ ...serialized, order: serialized, idempotentReplay: !result.created });
  });

  app.get('/api/orders/:id', {
    preHandler: [authenticate],
    schema: { tags: ['Orders'], summary: 'Get order details', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } }
  }, async request => {
    const { id } = request.params as { id: string };
    const found = await query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
    if (!found.rowCount) throw notFound('Order not found');
    await assertCanRead(request.user, found.rows[0]!);
    const serialized = serializeOrder(found.rows[0]!);
    return { ...serialized, order: serialized };
  });

  app.post('/api/orders/:id/status', {
    preHandler: [authenticate],
    schema: {
      tags: ['Orders'], summary: 'Advance an order through its legal state machine',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } } }
    }
  }, async request => {
    const { id } = request.params as { id: string };
    const parsed = statusSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid status', parsed.error.flatten());
    const nextStatus = parsed.data.status;
    const user = request.user;

    const order = await transaction(async client => {
      const selected = await client.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
      if (!selected.rowCount) throw notFound('Order not found');
      const current = selected.rows[0]!;
      if (!canTransition(current.status, nextStatus)) {
        throw conflict(`Illegal order transition: ${current.status} -> ${nextStatus}`);
      }

      if (nextStatus === 'ACCEPTED') {
        if (user.role !== 'restaurant' || current.restaurant_id !== user.sub) throw forbidden('Only this order\'s restaurant can accept it');
        if (current.payment_status !== 'PAID') throw conflict('Order cannot be accepted before payment succeeds');
      } else if (nextStatus === 'READY') {
        if (user.role !== 'restaurant' || current.restaurant_id !== user.sub) throw forbidden('Only this order\'s restaurant can mark it ready');
        if (current.payment_status !== 'PAID') throw conflict('Unpaid order cannot be marked ready');
      } else if (nextStatus === 'PICKED_UP' || nextStatus === 'DELIVERED') {
        if (user.role !== 'rider' || current.rider_id !== user.sub) throw forbidden('Only the assigned rider can update this order');
      } else if (nextStatus === 'CANCELLED') {
        const customerCanCancel = user.role === 'customer' && current.customer_id === user.sub && ['PLACED', 'ACCEPTED'].includes(current.status);
        const restaurantCanCancel = user.role === 'restaurant' && current.restaurant_id === user.sub && ['PLACED', 'ACCEPTED', 'READY'].includes(current.status);
        const adminCanCancel = user.role === 'admin' && ['PLACED', 'ACCEPTED', 'READY'].includes(current.status);
        if (!customerCanCancel && !restaurantCanCancel && !adminCanCancel) throw forbidden('You cannot cancel this order at its current stage');
        if (current.status === 'READY' && current.rider_id) throw conflict('A rider has already accepted this order; cancellation requires operations intervention');
      }

      const timestampColumn: Record<string, string> = {
        ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at',
        DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at'
      };
      const stamp = timestampColumn[nextStatus];
      const updated = await client.query<OrderRow>(
        `UPDATE orders SET status = $2, updated_at = now()${stamp ? `, ${stamp} = now()` : ''}
         WHERE id = $1 RETURNING *`, [id, nextStatus]
      );
      await client.query(
        'INSERT INTO order_events (order_id, actor_id, event_type, payload) VALUES ($1, $2, $3, $4::jsonb)',
        [id, user.sub, `ORDER_${nextStatus}`, JSON.stringify({ from: current.status, to: nextStatus })]
      );
      if (nextStatus === 'CANCELLED') {
        await client.query("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING'", [id]);
      }
      return updated.rows[0]!;
    });

    await publishOrderEvent(id, { type: 'order.status', orderId: id, status: order.status, at: new Date().toISOString() });
    if (nextStatus === 'READY') await enqueueDispatch(id);
    const serialized = serializeOrder(order);
    return { ...serialized, order: serialized };
  });
}
