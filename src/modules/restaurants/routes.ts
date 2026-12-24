import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query } from '../../db/index.js';
import { authenticate } from '../../lib/auth.js';
import { AppError, forbidden, notFound } from '../../lib/errors.js';

const locationSchema = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

export async function registerRestaurantRoutes(app: FastifyInstance) {
  app.post('/api/restaurants/:id/location', {
    preHandler: [authenticate],
    schema: {
      tags: ['Restaurants'], summary: 'Set a restaurant dispatch origin',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' } } }
    }
  }, async request => {
    const { id } = request.params as { id: string };
    if (request.user.role !== 'restaurant' || request.user.sub !== id) throw forbidden('A restaurant can only update its own dispatch origin');
    const parsed = locationSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant location', parsed.error.flatten());
    const result = await query(
      'UPDATE users SET latitude = $2, longitude = $3 WHERE id = $1 AND role = $4 RETURNING id',
      [id, parsed.data.lat, parsed.data.lng, 'restaurant']
    );
    if (!result.rowCount) throw notFound('Restaurant not found');
    return { updated: true };
  });
}
