import { Queue } from 'bullmq';
import { redis } from '../../redis/index.js';

export interface DispatchJob { orderId: string }
export interface ExpireOfferJob { offerId: string; orderId: string }

export const dispatchQueue = new Queue<DispatchJob>('tomato-dispatch', { connection: redis });
export const offerExpiryQueue = new Queue<ExpireOfferJob>('tomato-offer-expiry', { connection: redis });

export async function enqueueDispatch(orderId: string, delay = 0) {
  await dispatchQueue.add('dispatch-order', { orderId }, {
    delay,
    jobId: `dispatch-${orderId}-${Math.floor((Date.now() + delay) / 10_000)}`,
    attempts: 5,
    backoff: { type: 'exponential', delay: 500 },
    removeOnComplete: true,
    removeOnFail: 5000
  });
}
