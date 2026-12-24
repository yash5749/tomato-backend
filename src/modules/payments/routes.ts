import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { transaction, query } from '../../db/index.js';
import { env } from '../../config/env.js';
import { verifyWebhookSignature } from './signature.js';
import { AppError, conflict, notFound, unauthorized } from '../../lib/errors.js';
import { publishOrderEvent } from '../../redis/index.js';

const webhookSchema = z.object({
  id: z.string().min(1).max(160),
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: z.string().uuid(), amount: z.number().finite().nonnegative() })
});

export async function registerPaymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    config: { rawBody: true },
    schema: {
      tags: ['Payments'], summary: 'Verify and process a mock payment success webhook',
      headers: { type: 'object', required: ['x-signature'], properties: { 'x-signature': { type: 'string' } } },
      body: { type: 'object', required: ['id', 'type', 'data'], properties: { id: { type: 'string' }, type: { const: 'payment.succeeded' }, data: { type: 'object' } } }
    }
  }, async request => {
    const rawBody = request.rawBody;
    if (!rawBody || !verifyWebhookSignature(typeof request.headers['x-signature'] === 'string' ? request.headers['x-signature'] : undefined, rawBody, env.PAYMENT_WEBHOOK_SECRET)) throw unauthorized('Invalid or expired payment signature');
    const parsed = webhookSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid payment webhook payload', parsed.error.flatten());
    const event = parsed.data;
    const amountCents = Math.round(event.data.amount * 100);

    const outcome = await transaction(async client => {
      const existing = await client.query('SELECT id FROM payment_events WHERE id = $1', [event.id]);
      if (existing.rowCount) return { error: 'REPLAYED' as const };
      const orderResult = await client.query<{ id: string; status: string; payment_status: string; total_cents: number | string }>(
        'SELECT id, status, payment_status, total_cents FROM orders WHERE id = $1 FOR UPDATE', [event.data.order_id]
      );
      if (!orderResult.rowCount) return { error: 'ORDER_NOT_FOUND' as const };
      const order = orderResult.rows[0]!;
      if (amountCents !== Number(order.total_cents)) return { error: 'AMOUNT_MISMATCH' as const };
      if (order.status === 'CANCELLED') return { error: 'ORDER_CANCELLED' as const };
      await client.query(
        'INSERT INTO payment_events (id, order_id, event_type, amount_cents) VALUES ($1, $2, $3, $4)',
        [event.id, event.data.order_id, event.type, amountCents]
      );
      if (order.payment_status !== 'PAID') {
        await client.query("UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1", [event.data.order_id]);
        await client.query(
          'INSERT INTO order_events (order_id, event_type, payload) VALUES ($1, $2, $3::jsonb)',
          [event.data.order_id, 'PAYMENT_SUCCEEDED', JSON.stringify({ eventId: event.id, amount: event.data.amount })]
        );
      }
      return { paid: true, alreadyPaid: order.payment_status === 'PAID' };
    });

    if ('error' in outcome) {
      if (outcome.error === 'ORDER_NOT_FOUND') throw notFound('Order not found');
      if (outcome.error === 'REPLAYED') throw conflict('Webhook replay rejected');
      if (outcome.error === 'AMOUNT_MISMATCH') throw conflict('Webhook amount does not match the order total');
      throw conflict('Cancelled orders cannot be paid');
    }
    await publishOrderEvent(event.data.order_id, { type: 'payment.succeeded', orderId: event.data.order_id, paymentStatus: 'PAID' });
    return { received: true, processed: !outcome.alreadyPaid };
  });
}
