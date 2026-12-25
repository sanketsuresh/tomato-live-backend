import Fastify, { type FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import authPlugin from './plugins/auth';
import { authRoutes } from './modules/auth/auth.routes';
import { evalRoutes } from './modules/eval/eval.routes';
import { ordersRoutes } from './modules/orders/orders.routes';
import { paymentsRoutes } from './modules/payments/payments.routes';
import { ridersRoutes } from './modules/riders/riders.routes';
import { trackingRoutes } from './modules/tracking/tracking.routes';
import { supportRoutes } from './modules/support/support.routes';
import { metricsRoutes } from './modules/metrics/metrics.routes';
import { demoRoutes } from './modules/demo/demo.routes';
import { registerErrorHandler } from './utils/errors';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });
  registerErrorHandler(app);
  app.setNotFoundHandler((request, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` } }));
  await app.register(cors, { origin: true });
  await app.register(rateLimit, {
    global: true,
    max: 3000,
    timeWindow: '1 minute',
    allowList: (request) => {
      const path = (request.raw.url ?? request.url).split('?', 1)[0];
      if (request.method === 'GET' && (path === '/health' || path === '/docs' || path.startsWith('/docs/'))) return true;
      if (request.method === 'POST' && (path === '/api/eval/actors' || path === '/api/payments/webhook')) return true;
      return request.method === 'POST' && /^\/api\/riders\/[^/]+\/location$/.test(path);
    },
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests. Please slow down.' },
    }),
  });
  await app.register(swagger, { openapi: {
    info: { title: 'Tomato Live Dispatch API', version: '1.0.0' },
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(authPlugin);
  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));
  app.get('/', async (_request, reply) => reply.redirect('/docs', 302));
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(evalRoutes, { prefix: '/api/eval' });
  await app.register(ordersRoutes, { prefix: '/api/orders' });
  await app.register(paymentsRoutes, { prefix: '/api/payments' });
  await app.register(ridersRoutes, { prefix: '/api/riders' });
  await app.register(trackingRoutes, { prefix: '/api/orders' });
  await app.register(supportRoutes, { prefix: '/api/support' });
  await app.register(metricsRoutes, { prefix: '/api/metrics' });
  await app.register(demoRoutes, { prefix: '/api/demo' });
  const liveHtml = await readFile(path.join(process.cwd(), 'public', 'live.html'), 'utf8');
  app.get('/live', async (_request, reply) => reply.type('text/html; charset=utf-8').send(liveHtml));
  return app;
}
