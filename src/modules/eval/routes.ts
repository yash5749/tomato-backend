import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { transaction } from '../../db/index.js';
import { env } from '../../config/env.js';
import { redis } from '../../redis/index.js';
import { AppError } from '../../lib/errors.js';
import type { Role } from '../../lib/auth.js';

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(10_000),
  restaurants: z.number().int().min(0).max(100),
  customers: z.number().int().min(0).max(10_000),
  near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  rider_capacity: z.number().int().min(1).max(20).default(2)
});

export async function registerEvalRoutes(app: FastifyInstance) {
  app.post('/api/eval/actors', {
    schema: {
      tags: ['Evaluation hooks'], summary: 'Create deterministic evaluation actors (disabled unless EVAL_ENABLED=true)',
      body: { type: 'object', required: ['riders', 'restaurants', 'customers', 'near'], properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: { type: 'object' }, rider_capacity: { type: 'integer' } } }
    }
  }, async (request, reply) => {
    if (!env.EVAL_ENABLED) throw new AppError(404, 'NOT_FOUND', 'Evaluation hooks are disabled');
    const parsed = actorsSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid actor payload', parsed.error.flatten());
    const body = parsed.data;

    const riderCoordinates = Array.from({ length: body.riders }, (_, i) => {
      // Spread test riders around the supplied center so nearest-first ordering is exercised.
      const ring = 1 + Math.floor(i / 8);
      const angle = (i % 8) * Math.PI / 4;
      return {
        lat: body.near.lat + Math.cos(angle) * ring * 0.0005,
        lng: body.near.lng + Math.sin(angle) * ring * 0.0005
      };
    });

    // Bulk inserts keep evaluation actor setup from becoming 2N database round trips.
    // Generate IDs before insertion so rider IDs remain aligned with coordinates;
    // SQL RETURNING row order is not a contractual ordering guarantee.
    const generatedRiderIds = riderCoordinates.map(() => randomUUID());
    const actorRows = await transaction(async client => {
      await client.query(
        \`INSERT INTO users (id, role, latitude, longitude)
         SELECT inputs.id, 'rider', inputs.lat, inputs.lng
         FROM unnest($1::uuid[], $2::double precision[], $3::double precision[])
           AS inputs(id, lat, lng)\`,
        [generatedRiderIds, riderCoordinates.map(point => point.lat), riderCoordinates.map(point => point.lng)]
      );
      const riderIds = generatedRiderIds;
      if (riderIds.length) {
        await client.query(
          \`INSERT INTO riders (id, capacity, is_online, latitude, longitude, location_updated_at)
           SELECT inputs.id, $2, TRUE, inputs.lat, inputs.lng, now()
           FROM unnest($1::uuid[], $3::double precision[], $4::double precision[])
             AS inputs(id, lat, lng)\`,
          [riderIds, body.rider_capacity, riderCoordinates.map(point => point.lat), riderCoordinates.map(point => point.lng)]
        );
      }

      const restaurantsResult = await client.query<{ id: string }>(
        \`INSERT INTO users (role, latitude, longitude)
         SELECT 'restaurant', $1, $2 FROM generate_series(1, $3) RETURNING id\`,
        [body.near.lat, body.near.lng, body.restaurants]
      );
      const customersResult = await client.query<{ id: string }>(
        \`INSERT INTO users (role)
         SELECT 'customer' FROM generate_series(1, $1) RETURNING id\`,
        [body.customers]
      );
      return {
        riderIds,
        restaurantIds: restaurantsResult.rows.map(row => row.id),
        customerIds: customersResult.rows.map(row => row.id)
      };
    });

    const riders = actorRows.riderIds.map((id, index) => ({
      id,
      token: app.jwt.sign({ sub: id, role: 'rider' as Role }, { expiresIn: '12h' }),
      capacity: body.rider_capacity
    }));
    const restaurants = actorRows.restaurantIds.map(id => ({
      id, token: app.jwt.sign({ sub: id, role: 'restaurant' as Role }, { expiresIn: '12h' })
    }));
    const customers = actorRows.customerIds.map(id => ({
      id, token: app.jwt.sign({ sub: id, role: 'customer' as Role }, { expiresIn: '12h' })
    }));

    const observedAtMs = Date.now();
    const redisPipeline = redis.pipeline();
    for (let i = 0; i < riders.length; i++) {
      const rider = riders[i]!;
      const point = riderCoordinates[i]!;
      redisPipeline.geoadd('riders:geo', String(point.lng), String(point.lat), rider.id);
      const locationKey = \`riders:location:\${rider.id}\`;
      redisPipeline.hset(
        locationKey,
        'lat', String(point.lat), 'lng', String(point.lng),
        'speedMps', '', 'heading', '', 'observedAtMs', String(observedAtMs)
      );
      redisPipeline.expire(locationKey, env.LOCATION_STALE_SECONDS * 3);
      redisPipeline.set(\`riders:presence:\${rider.id}\`, String(observedAtMs), 'EX', env.LOCATION_STALE_SECONDS);
    }
    const redisResults = await redisPipeline.exec();
    const redisError = redisResults?.find((result: [Error | null, unknown]) => result[0] !== null)?.[0];
    if (redisError) throw redisError;

    return reply.code(201).send({ riders, restaurants, customers });
  });
}