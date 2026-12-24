import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { env } from './config/env.js';
import { redis } from './redis/index.js';
import { pool } from './db/index.js';
import { AppError } from './lib/errors.js';
import { registerHttpMetrics, renderMetrics } from './lib/metrics.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerSupportRoutes } from './modules/support/routes.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerRestaurantRoutes } from './modules/restaurants/routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: env.NODE_ENV === 'production' ? 'info' : 'debug' },
    trustProxy: true,
    bodyLimit: 1_048_576
  });

  registerHttpMetrics(app);

  // Capture exact JSON bytes so HMAC signatures are checked against the provider's raw body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const rawBody = typeof body === 'string' ? body : body.toString('utf8');
    request.rawBody = rawBody;
    try { done(null, JSON.parse(rawBody)); }
    catch (error) { done(error as Error); }
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(rateLimit, {
    max: 5000,
    timeWindow: '1 minute',
    redis,
    nameSpace: 'tomato:ratelimit:',
    // Runs on Fastify's onRequest hook, before route JWT preHandlers. Hash the
    // bearer token so high-frequency rider pings are not rate-limited by shared NAT IPs.
    keyGenerator: request => {
      const authorization = request.headers.authorization;
      return authorization ? createHash('sha256').update(authorization).digest('hex') : request.ip;
    },
    errorResponseBuilder: request => ({ error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded', details: null, requestId: request.id } })
  });
  await app.register(jwt, { secret: env.JWT_SECRET, sign: { expiresIn: '12h' } });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order orchestration, dispatch, payments and live rider tracking.' },
      servers: [{ url: '/' }],
      tags: [
        { name: 'Orders' }, { name: 'Restaurants' }, { name: 'Riders' }, { name: 'Tracking' }, { name: 'Payments' },
        { name: 'AI Support' }, { name: 'Evaluation hooks' }
      ],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, details: error.details ?? null, requestId: request.id } });
    }
    const pgCode = (error as { code?: string }).code;
    if (pgCode === '23505') {
      return reply.code(409).send({ error: { code: 'CONFLICT', message: 'A resource with the same unique key already exists', requestId: request.id } });
    }
    if ((error as { validation?: unknown }).validation) {
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: error instanceof Error ? error.message : 'Validation failed', details: null, requestId: request.id } });
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: { code: 'REQUEST_ERROR', message: error instanceof Error ? error.message : 'Request failed', details: null, requestId: request.id } });
    }
    request.log.error({ err: error }, 'Unhandled request error');
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred', requestId: request.id } });
  });

  app.setNotFoundHandler((request, reply) => reply.code(404).send({
    error: { code: 'NOT_FOUND', message: 'Route not found', details: null, requestId: request.id }
  }));

  app.get('/health', async () => ({ status: 'ok', service: 'tomato-live-api' }));
  app.get('/metrics', async (_request, reply) => reply.type('text/plain; version=0.0.4; charset=utf-8').send(await renderMetrics()));
  app.get('/ready', async (_request, reply) => {
    try {
      await Promise.all([redis.ping(), pool.query('SELECT 1')]);
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'not_ready' });
    }
  });

  await app.register(registerOrderRoutes);
  await app.register(registerRiderRoutes);
  await app.register(registerRestaurantRoutes);
  await app.register(registerTrackingRoutes);
  await app.register(registerPaymentRoutes);
  await app.register(registerSupportRoutes);
  await app.register(registerEvalRoutes);
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });

  return app;
}