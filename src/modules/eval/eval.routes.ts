import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { env } from '../../config/env';
import { recordRiderLocation } from '../../db/redis';

const schema = z.object({ riders: z.number().int().min(0).max(100), restaurants: z.number().int().min(0).max(100), customers: z.number().int().min(0).max(100), near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }), rider_capacity: z.number().int().positive().default(2) });
const jitter = (center: number, meters: number, latitude: number) => center + (Math.random() * 2 - 1) * meters / (latitude ? 111_000 : 111_000 * Math.max(0.1, Math.cos(center * Math.PI / 180)));

export async function evalRoutes(app: FastifyInstance): Promise<void> {
  app.post('/actors', async (request, reply) => {
    if (!env.ENABLE_EVAL_ACTORS) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    const body = schema.parse(request.body);
    const output = { riders: [] as Array<{ id: string; token: string; capacity: number }>, restaurants: [] as Array<{ id: string; token: string }>, customers: [] as Array<{ id: string; token: string }> };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const role of ['rider', 'restaurant', 'customer'] as const) {
        const count = body[`${role}s` as 'riders' | 'restaurants' | 'customers'];
        for (let i = 0; i < count; i++) {
          const id = randomUUID();
          const capacity = role === 'rider' ? body.rider_capacity : 2;
          const lat = jitter(body.near.lat, 100 + Math.random() * 400, 1);
          const lng = jitter(body.near.lng, 100 + Math.random() * 400, 0);
          await client.query('INSERT INTO actors (id, role, email, name, capacity, lat, lng, is_online, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $8 THEN NOW() ELSE NULL END)', [id, role, `eval-${id}@tomato.local`, `Eval ${role}`, capacity, lat, lng, role === 'rider']);
          if (role === 'rider') await recordRiderLocation(id, lat, lng);
          const token = app.jwt.sign({ sub: id, role });
          if (role === 'rider') output.riders.push({ id, token, capacity });
          else if (role === 'restaurant') output.restaurants.push({ id, token });
          else output.customers.push({ id, token });
        }
      }
      await client.query('COMMIT');
      return output;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  });
}
