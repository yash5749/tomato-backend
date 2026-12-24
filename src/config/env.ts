import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16).default('whsec_aiopen_r2_test'),
  EVAL_ENABLED: z.string().default('false').transform(v => v.toLowerCase() === 'true'),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  LOCATION_STALE_SECONDS: z.coerce.number().int().positive().default(60),
  LOCATION_PERSIST_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(60).default(15),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20)
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
