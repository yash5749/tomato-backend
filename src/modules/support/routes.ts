import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query } from '../../db/index.js';
import { authenticate } from '../../lib/auth.js';
import { AppError, forbidden, notFound } from '../../lib/errors.js';
import { haversineKm, estimateEtaMinutes } from '../../lib/geo.js';

const askSchema = z.object({ question: z.string().trim().min(3).max(1000), orderId: z.string().uuid().optional() });

type SupportEvent = { event_type: string; created_at: Date };

type SupportOrder = {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null; status: string;
  payment_status: string; created_at: Date; accepted_at: Date | null; ready_at: Date | null;
  picked_up_at: Date | null; delivery_latitude: number; delivery_longitude: number;
};

// These are the agent's only data tools. Each tool reads authoritative order/location records.
async function getOrderTool(orderId: string) {
  const result = await query<SupportOrder>('SELECT * FROM orders WHERE id = $1', [orderId]);
  return result.rows[0] ?? null;
}

async function getOrderEventsTool(orderId: string) {
  const result = await query<SupportEvent>(
    'SELECT event_type, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at ASC', [orderId]
  );
  return result.rows;
}

async function getRiderLocationTool(riderId: string) {
  const result = await query<{
    id: string; latitude: number | null; longitude: number | null; speed_mps: number | null;
    location_updated_at: Date | null;
  }>('SELECT id, latitude, longitude, speed_mps, location_updated_at FROM riders WHERE id = $1', [riderId]);
  return result.rows[0] ?? null;
}


async function findLatestActorOrderTool(user: { sub: string; role: string }) {
  const column = user.role === 'customer' ? 'customer_id' : user.role === 'restaurant' ? 'restaurant_id' : user.role === 'rider' ? 'rider_id' : null;
  if (!column) return null;
  const result = await query<{ id: string }>(
    `SELECT id FROM orders WHERE ${column} = $1 AND status <> 'CANCELLED' ORDER BY created_at DESC LIMIT 1`,
    [user.sub]
  );
  return result.rows[0]?.id ?? null;
}

function classifyDelay(order: SupportOrder, events: SupportEvent[], rider: Awaited<ReturnType<typeof getRiderLocationTool>>, now = Date.now()) {
  const eventTime = (name: string, fallback?: Date | null) => {
    const match = [...events].reverse().find(event => event.event_type === name);
    return match ? new Date(match.created_at).getTime() : (fallback ? new Date(fallback).getTime() : new Date(order.created_at).getTime());
  };
  const minutesSince = (timestamp: number) => (now - timestamp) / 60_000;
  if (order.payment_status !== 'PAID') return { code: 'PAYMENT_PENDING', label: 'Payment has not been confirmed', confidence: 'high' };
  if (order.status === 'PLACED' && minutesSince(eventTime('ORDER_PLACED', order.created_at)) > 5) return { code: 'RESTAURANT_ACCEPTANCE', label: 'Waiting for restaurant acceptance', confidence: 'high' };
  if (order.status === 'ACCEPTED' && minutesSince(eventTime('ORDER_ACCEPTED', order.accepted_at)) > 20) {
    return { code: 'RESTAURANT_PREPARATION', label: 'Restaurant preparation is taking longer than the 20-minute operating threshold', confidence: 'medium' };
  }
  if (order.status === 'READY' && !order.rider_id && minutesSince(eventTime('ORDER_READY', order.ready_at)) > 3) return { code: 'DISPATCH_SEARCH', label: 'Searching for an available rider', confidence: 'high' };
  if (order.status === 'READY' && order.rider_id) return { code: 'RIDER_TO_PICKUP', label: 'Rider has accepted; waiting for pickup', confidence: 'medium' };
  if (order.status === 'PICKED_UP' && (!rider?.location_updated_at || minutesSince(new Date(rider.location_updated_at).getTime()) > 1)) {
    return { code: 'RIDER_LOCATION_STALE', label: 'The rider location has not refreshed within the last minute', confidence: 'high' };
  }
  if (order.status === 'PICKED_UP') return { code: 'LAST_MILE_DELIVERY', label: 'Order is with the rider and moving to the delivery address', confidence: 'low' };
  return { code: 'NO_DELAY_SIGNAL', label: 'No delay condition is currently indicated by the order data', confidence: 'medium' };
}

export async function registerSupportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', {
    preHandler: [authenticate],
    schema: {
      tags: ['AI Support'], summary: 'Answer order questions using grounded order and rider tools',
      body: { type: 'object', required: ['question'], properties: { question: { type: 'string' }, orderId: { type: 'string', format: 'uuid' } } }
    }
  }, async request => {
    const parsed = askSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid support question', parsed.error.flatten());
    const explicitOrderId = parsed.data.orderId ?? parsed.data.question.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i)?.[0];
    // Resolve an omitted ID through the authenticated actor's latest order, not from guessed conversation text.
    const orderId = explicitOrderId ?? await findLatestActorOrderTool(request.user);
    if (!orderId) throw new AppError(400, 'ORDER_ID_REQUIRED', 'No order could be resolved for this account; provide orderId');

    // Tool 1: authoritative order lookup. Never infer status from the user's wording.
    const order = await getOrderTool(orderId);
    if (!order) throw notFound('Order not found');
    const user = request.user;
    const canRead = user.role === 'admin' ||
      (user.role === 'customer' && order.customer_id === user.sub) ||
      (user.role === 'restaurant' && order.restaurant_id === user.sub) ||
      (user.role === 'rider' && order.rider_id === user.sub);
    if (!canRead) throw forbidden('You cannot ask support about this order');

    // Tool 2: latest rider location; Tool 3: a rule-based delay classifier over stored timestamps.
    const orderEvents = await getOrderEventsTool(orderId);
    const rider = order.rider_id ? await getRiderLocationTool(order.rider_id) : null;
    const delay = classifyDelay(order, orderEvents, rider);
    let tracking: { riderId: string; distanceToDropoffKm: number; etaMinutes: number; locationAgeSeconds: number | null } | null = null;
    if (rider?.latitude !== null && rider?.latitude !== undefined && rider.longitude !== null && rider.longitude !== undefined) {
      const distanceKm = haversineKm(Number(rider.latitude), Number(rider.longitude), Number(order.delivery_latitude), Number(order.delivery_longitude));
      const locationAgeSeconds = rider.location_updated_at ? Math.floor((Date.now() - new Date(rider.location_updated_at).getTime()) / 1000) : null;
      tracking = {
        riderId: rider.id,
        distanceToDropoffKm: Number(distanceKm.toFixed(2)),
        etaMinutes: estimateEtaMinutes(distanceKm, rider.speed_mps),
        locationAgeSeconds
      };
    }

    const question = parsed.data.question.toLowerCase();
    const asksWhyLate = /late|delay|why|reason|slow|waiting/.test(question);
    const asksWhere = /where|location|track|status|arrive|eta/.test(question);
    const statusFacts: Record<string, string> = {
      PLACED: order.payment_status === 'PAID' ? 'The order has been placed and is waiting for the restaurant to accept it.' : 'The order is placed, but payment has not yet been confirmed.',
      ACCEPTED: 'The restaurant accepted the order and is preparing it.',
      READY: order.rider_id ? 'The food is marked ready and a rider has accepted the delivery.' : 'The food is marked ready and the system is finding an available rider.',
      PICKED_UP: 'The rider picked up the order and is on the way to the delivery address.',
      DELIVERED: 'The order is marked delivered.',
      CANCELLED: 'The order is cancelled.'
    };
    const answerParts = [statusFacts[order.status] ?? 'The order status is unavailable.'];
    if (asksWhere && tracking) answerParts.push(`The latest rider location is ${tracking.distanceToDropoffKm} km from the delivery address; estimated arrival is about ${tracking.etaMinutes} minutes based on the latest ping.`);
    if (asksWhere && order.rider_id && !tracking) answerParts.push('A rider is assigned, but no usable location ping is available yet.');
    if (asksWhyLate) answerParts.push(`Current delay assessment: ${delay.label}.`);

    return {
      answer: answerParts.join(' '),
      order: { id: order.id, status: order.status, paymentStatus: order.payment_status },
      tracking,
      delayReason: delay,
      toolsUsed: [...(!explicitOrderId ? ['find_latest_order_for_actor'] : []), 'get_order', 'get_order_events', ...(order.rider_id ? ['get_rider_location'] : []), 'classify_delay_from_order_events'],
      grounded: true,
      resolvedFromLatestOrder: !explicitOrderId
    };
  });
}
