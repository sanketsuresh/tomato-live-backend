import fp from 'fastify-plugin';
import jwt from '@fastify/jwt';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env';
import { AppError } from '../utils/errors';

export type ActorRole = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface AuthUser { sub: string; role: ActorRole }

declare module 'fastify' {
  interface FastifyRequest { user: AuthUser }
  interface FastifyInstance {
    authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void>;
    requireRole(...roles: ActorRole[]): (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT { user: AuthUser; payload: AuthUser }
}

export function hashPassword(password: string): string {
  const salt = require('node:crypto').randomBytes(16).toString('hex');
  const hash = require('node:crypto').scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
export function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const actual = require('node:crypto').scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export default fp(async (app) => {
  await app.register(jwt, { secret: env.JWT_SECRET });
  app.decorate('authenticate', async (request: FastifyRequest) => {
    try { await request.jwtVerify(); }
    catch { throw new AppError(401, 'UNAUTHORIZED', 'A valid bearer token is required'); }
  });
  app.decorate('requireRole', (...roles: ActorRole[]) => async (request: FastifyRequest) => {
    if (!roles.includes(request.user.role)) throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  });
});
