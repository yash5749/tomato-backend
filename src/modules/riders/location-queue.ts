import { Queue } from 'bullmq';
import { redis } from '../../redis/index.js';

export interface PersistRiderLocationJob { riderId: string }

export const locationPersistenceQueue = new Queue<PersistRiderLocationJob>(
  'tomato-location-persistence',
  { connection: redis }
);

export async function enqueueLocationPersistence(riderId: string) {
  await locationPersistenceQueue.add('persist-latest-location', { riderId }, {
    // A short time bucket coalesces redundant jobs without permanently suppressing later pings.
    jobId: `location-${riderId}-${Math.floor(Date.now() / 10_000)}`,
    attempts: 8,
    backoff: { type: 'exponential', delay: 500 },
    removeOnComplete: true,
    removeOnFail: 1000
  });
}
