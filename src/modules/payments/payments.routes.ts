import type { FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import { pool } from '../../db/pool';
import { AppError } from '../../utils/errors';
import { broadcastOrderSnapshot } from '../tracking/tracking.hub';

const webhookSchema = z.object({ id: z.string().min(1), type: z.string().min(1), data: z.object({ order_id: z.uuid(), amount: z.number().finite().nonnegative() }) });

export async function paymentsRoutes(app: FastifyInstance): Promise<void> {
  // This parser is scoped to this plugin and preserves the exact bytes signed by the sender.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const rawBody = typeof body === 'string' ? body : body.toString('utf8');
    (request as typeof request & { rawBody?: string }).rawBody = rawBody;
    try { done(null, JSON.parse(rawBody)); }
    catch { done(new AppError(400, 'INVALID_WEBHOOK_BODY', 'Webhook body must be valid JSON')); }
  });

  app.post('/webhook', { preValidation: async (request) => {
    const signature = request.headers['x-signature'];
    const match = typeof signature === 'string' ? /^t=(\d+),v1=([a-fA-F0-9]+)$/.exec(signature) : null;
    if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing or malformed');
    const timestamp = Number(match[1]);
    if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) {
      throw new AppError(401, 'WEBHOOK_EXPIRED', 'Webhook signature timestamp is outside the allowed window');
    }
    const rawBody = (request as typeof request & { rawBody?: string }).rawBody;
    if (rawBody === undefined) throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is invalid');
    const expected = createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET).update(`${match[1]}.${rawBody}`).digest();
    const actual = Buffer.from(match[2], 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is invalid');
    }
  }, schema: {
    tags: ['payments'], summary: 'Receive a signed payment provider event',
    headers: { type: 'object', required: ['X-Signature'], properties: { 'X-Signature': { type: 'string', description: 't=<unix seconds>,v1=<hex HMAC-SHA256>' } } },
    response: { 200: { type: 'object', properties: { received: { type: 'boolean' }, duplicate: { type: 'boolean' }, order_id: { type: 'string' }, status: { type: 'string' } } } },
  } }, async (request, reply) => {
    const rawBody = (request as typeof request & { rawBody: string }).rawBody;
    const event = webhookSchema.parse(request.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Lock first to provide a clean 404 for unknown orders (payment_events has an FK).
      const orderResult = await client.query<{ id: string; status: string }>('SELECT id, status FROM orders WHERE id = $1 FOR UPDATE', [event.data.order_id]);
      const order = orderResult.rows[0];
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
      const inserted = await client.query<{ event_id: string }>(
        `INSERT INTO payment_events (event_id, order_id, event_type, amount, payload)
         VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
        [event.id, event.data.order_id, event.type, event.data.amount, rawBody]);
      if (inserted.rowCount === 0) {
        await client.query('COMMIT');
        return reply.send({ received: true, duplicate: true });
      }
      if (event.type !== 'payment.succeeded') {
        await client.query('COMMIT');
        return reply.send({ received: true });
      }

      const status = order.status === 'PLACED' ? 'ACCEPTED' : order.status;
      await client.query('UPDATE orders SET payment_status = \'SUCCEEDED\', status = $2, accepted_at = CASE WHEN $2 = \'ACCEPTED\' AND status = \'PLACED\' THEN NOW() ELSE accepted_at END, updated_at = NOW() WHERE id = $1', [order.id, status]);
      await client.query("INSERT INTO order_events (order_id, event_type, metadata) VALUES ($1, 'PAYMENT_SUCCEEDED', $2::jsonb)", [order.id, JSON.stringify({ event_id: event.id, amount: event.data.amount })]);
      if (order.status === 'PLACED') {
        await client.query("INSERT INTO order_events (order_id, event_type, metadata) VALUES ($1, 'STATUS_ACCEPTED', $2::jsonb)", [order.id, JSON.stringify({ source: 'payment_webhook' })]);
      }
      await client.query('COMMIT');
      if (order.status === 'PLACED') await broadcastOrderSnapshot(order.id);
      return reply.send({ received: true, order_id: order.id, status });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  });
}
