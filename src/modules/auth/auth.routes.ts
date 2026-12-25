import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { AppError } from '../../utils/errors';
import { hashPassword, verifyPassword, type ActorRole } from '../../plugins/auth';

const registerRoles = ['customer', 'restaurant', 'rider'] as const;
const registerSchema = z.object({ email: z.email(), password: z.string().min(8), name: z.string().min(1), role: z.enum(registerRoles), lat: z.number().optional(), lng: z.number().optional(), capacity: z.number().int().positive().optional() });
const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/register', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const body = registerSchema.parse(request.body);
    const id = randomUUID();
    try {
      await pool.query('INSERT INTO actors (id, role, email, password_hash, name, lat, lng, capacity) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [id, body.role, body.email.toLowerCase(), hashPassword(body.password), body.name, body.lat ?? null, body.lng ?? null, body.capacity ?? 2]);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      throw error;
    }
    const token = app.jwt.sign({ sub: id, role: body.role });
    return reply.status(201).send({ id, role: body.role, token });
  });
  app.post('/login', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request) => {
    const body = loginSchema.parse(request.body);
    const result = await pool.query<{ id: string; role: ActorRole; password_hash: string }>('SELECT id, role, password_hash FROM actors WHERE email = $1', [body.email.toLowerCase()]);
    const actor = result.rows[0];
    if (!actor || !actor.password_hash || !verifyPassword(body.password, actor.password_hash)) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    return { id: actor.id, role: actor.role, token: app.jwt.sign({ sub: actor.id, role: actor.role }) };
  });
}
