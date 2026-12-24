import { Redis } from 'ioredis';
import { env } from '../config/env.js';

type MessageHandler = (message: string) => void;

// One Redis Pub/Sub connection per API process, regardless of the number of SSE clients.
const subscriber = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  lazyConnect: false
});

const handlers = new Map<string, Set<MessageHandler>>();
const pendingSubscriptions = new Map<string, Promise<void>>();

subscriber.on('message', (channel: string, message: string) => {
  for (const handler of handlers.get(channel) ?? []) {
    try {
      handler(message);
    } catch (error) {
      console.error('Redis subscription handler failed', { channel, error });
    }
  }
});

subscriber.on('error', (error: Error) => {
  console.error('Shared Redis subscriber error', error);
});

export async function subscribeChannel(channel: string, handler: MessageHandler): Promise<() => void> {
  let channelHandlers = handlers.get(channel);
  if (!channelHandlers) {
    channelHandlers = new Set<MessageHandler>();
    handlers.set(channel, channelHandlers);
  }
  channelHandlers.add(handler);

  if (!pendingSubscriptions.has(channel)) {
    const subscription = subscriber.subscribe(channel).then(() => undefined).catch((error: Error) => {
      handlers.delete(channel);
      pendingSubscriptions.delete(channel);
      throw error;
    });
    pendingSubscriptions.set(channel, subscription);
  }

  try {
    await pendingSubscriptions.get(channel);
  } catch (error) {
    channelHandlers.delete(handler);
    throw error;
  }

  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const current = handlers.get(channel);
    current?.delete(handler);
    if (current && current.size === 0) {
      handlers.delete(channel);
      pendingSubscriptions.delete(channel);
      void subscriber.unsubscribe(channel).catch((error: Error) => {
        console.error('Failed to unsubscribe Redis channel', { channel, error });
      });
    }
  };
}

export async function closeSharedSubscriber() {
  handlers.clear();
  pendingSubscriptions.clear();
  await subscriber.quit();
}