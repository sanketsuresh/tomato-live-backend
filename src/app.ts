import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import authPlugin from './plugins/auth';
import { authRoutes } from './modules/auth/auth.routes';
import { evalRoutes } from './modules/eval/eval.routes';
import { registerErrorHandler } from './utils/errors';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });
  registerErrorHandler(app);
  await app.register(cors, { origin: true });
  await app.register(swagger, { openapi: { info: { title: 'Tomato Live Dispatch API', version: '1.0.0' } } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(authPlugin);
  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(evalRoutes, { prefix: '/api/eval' });
  return app;
}
