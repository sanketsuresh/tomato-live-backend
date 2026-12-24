import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import authPlugin from './plugins/auth';
import { authRoutes } from './modules/auth/auth.routes';
import { evalRoutes } from './modules/eval/eval.routes';
import { ordersRoutes } from './modules/orders/orders.routes';
import { paymentsRoutes } from './modules/payments/payments.routes';
import { ridersRoutes } from './modules/riders/riders.routes';
import { trackingRoutes } from './modules/tracking/tracking.routes';
import { supportRoutes } from './modules/support/support.routes';
import { registerErrorHandler } from './utils/errors';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });
  registerErrorHandler(app);
  app.setNotFoundHandler((request, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` } }));
  await app.register(cors, { origin: true });
  await app.register(swagger, { openapi: {
    info: { title: 'Tomato Live Dispatch API', version: '1.0.0' },
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(authPlugin);
  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(evalRoutes, { prefix: '/api/eval' });
  await app.register(ordersRoutes, { prefix: '/api/orders' });
  await app.register(paymentsRoutes, { prefix: '/api/payments' });
  await app.register(ridersRoutes, { prefix: '/api/riders' });
  await app.register(trackingRoutes, { prefix: '/api/orders' });
  await app.register(supportRoutes, { prefix: '/api/support' });
  return app;
}
