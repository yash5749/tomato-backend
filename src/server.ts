import { buildApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/index.js';
import { redis } from './redis/index.js';
import { closeSharedSubscriber } from './redis/subscriptions.js';

const app = await buildApp();
await redis.ping();
await pool.query('SELECT 1');

await app.listen({ host: env.HOST, port: env.PORT });
app.log.info({ port: env.PORT }, 'Tomato Live API started');

async function shutdown(signal: string) {
  app.log.info({ signal }, 'Shutting down API');
  await app.close();
  await closeSharedSubscriber();
  await Promise.all([redis.quit(), pool.end()]);
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
