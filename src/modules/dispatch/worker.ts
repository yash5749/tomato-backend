import { Worker } from 'bullmq';
import { redis } from '../../redis/index.js';
import { dispatchOrder, expireOffer } from './service.js';
import type { DispatchJob, ExpireOfferJob } from './queue.js';

export const dispatchWorker = new Worker<DispatchJob>('tomato-dispatch', async job => {
  return dispatchOrder(job.data.orderId);
}, { connection: redis, concurrency: 20 });

export const offerExpiryWorker = new Worker<ExpireOfferJob>('tomato-offer-expiry', async job => {
  return expireOffer(job.data.offerId, job.data.orderId);
}, { connection: redis, concurrency: 30 });

dispatchWorker.on('failed', (job, error) => console.error('Dispatch job failed', job?.id, error));
offerExpiryWorker.on('failed', (job, error) => console.error('Offer expiry job failed', job?.id, error));
