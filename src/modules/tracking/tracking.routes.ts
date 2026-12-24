import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { AppError } from '../../utils/errors';
import { buildTrackingSnapshot, subscribeOrder } from './tracking.hub';

const orderIdSchema = z.uuid();

export async function trackingRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/track', { schema: {
    tags: ['tracking'], summary: 'Subscribe to live order tracking', security: [{ bearerAuth: [] }],
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
  } }, async (request, reply) => {
    const orderId = orderIdSchema.parse((request.params as { id: string }).id);
    const queryToken = (request.query as { token?: unknown }).token;
    const authHeader = request.headers.authorization;
    if (!authHeader && typeof queryToken === 'string' && queryToken.length > 0) request.headers.authorization = `Bearer ${queryToken}`;
    await app.authenticate(request, reply);

    const result = await pool.query<{ customer_id: string; restaurant_id: string; assigned_rider_id: string | null }>(
      'SELECT customer_id, restaurant_id, assigned_rider_id FROM orders WHERE id = $1', [orderId]);
    const order = result.rows[0];
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const user = request.user;
    if (user.role !== 'admin' && user.sub !== order.customer_id && user.sub !== order.restaurant_id && user.sub !== order.assigned_rider_id) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
    }

    const snapshot = await buildTrackingSnapshot(orderId);
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders?.();
    const writeSnapshot = (data: unknown) => reply.raw.write(`event: tracking\ndata: ${JSON.stringify(data)}\n\n`);
    const unsubscribe = subscribeOrder(orderId, writeSnapshot);
    let closed = false;
    const heartbeat = setInterval(() => { if (!closed) reply.raw.write(': keep-alive\n\n'); }, 15_000);
    request.raw.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });
    writeSnapshot(snapshot);
  });
}
