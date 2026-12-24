import { Redis } from 'ioredis';
import { env } from '../config/env.js';

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  lazyConnect: false
});

export async function publishOrderEvent(orderId: string, event: Record<string, unknown>) {
  try {
    await redis.publish(\`order:\${orderId}\`, JSON.stringify(event));
  } catch (error) {
    // Business transactions must not be reported as failed after commit just because Pub/Sub is unavailable.
    console.error('Failed to publish order event', { orderId, type: event.type, error });
  }
}

export async function publishRiderLocation(riderId: string, event: Record<string, unknown>) {
  try {
    await redis.publish(\`rider-location:\${riderId}\`, JSON.stringify(event));
  } catch (error) {
    console.error('Failed to publish rider location', { riderId, error });
  }
}