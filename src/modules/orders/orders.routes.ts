import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../../db/pool';
import type { ActorRole } from '../../plugins/auth';
import { AppError } from '../../utils/errors';
import { assertTransition, formatOrder, ORDER_STATUSES, type OrderRow, type OrderStatus } from './order.state';
import { broadcastOrderSnapshot } from '../tracking/tracking.hub';

const itemSchema = z.object({ name: z.string().min(1), quantity: z.number().int().positive(), price: z.number().finite().nonnegative() });
const createSchema = z.object({
  restaurant_id: z.uuid(), items: z.array(itemSchema).min(1),
  delivery_lat: z.number().finite().min(-90).max(90).optional(),
  delivery_lng: z.number().finite().min(-180).max(180).optional(),
  total: z.number().finite().nonnegative().optional(),
}).refine((body) => (body.delivery_lat === undefined) === (body.delivery_lng === undefined), {
  message: 'delivery_lat and delivery_lng must be provided together',
});
const statusSchema = z.object({ status: z.enum(ORDER_STATUSES) });
const idSchema = z.uuid();
const orderSelect = `SELECT id, status, total, payment_status, customer_id, restaurant_id, assigned_rider_id,
  items, restaurant_lat, restaurant_lng, delivery_lat, delivery_lng, created_at, updated_at,
  accepted_at, ready_at, picked_up_at, delivered_at FROM orders`;

function canTransition(role: ActorRole, next: OrderStatus): boolean {
  if (next === 'ACCEPTED' || next === 'READY') return role === 'restaurant' || role === 'admin';
  if (next === 'PICKED_UP' || next === 'DELIVERED') return role === 'rider' || role === 'admin';
  if (next === 'CANCELLED') return role === 'customer' || role === 'restaurant' || role === 'admin';
  return false;
}

export async function ordersRoutes(app: FastifyInstance): Promise<void> {
  app.post('/', { preHandler: [app.authenticate, app.requireRole('customer', 'admin')], schema: {
    tags: ['orders'], summary: 'Create an order', security: [{ bearerAuth: [] }],
    headers: { type: 'object', required: ['Idempotency-Key'], properties: { 'Idempotency-Key': { type: 'string' } } },
  } }, async (request, reply) => {
    const keyHeader = request.headers['idempotency-key'];
    const key = typeof keyHeader === 'string' ? keyHeader.trim() : '';
    if (!key) throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    if (key.length > 255) throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be at most 255 characters');
    const body = createSchema.parse(request.body);
    const actor = request.user;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize requests sharing a key and actor so duplicate orders are never created concurrently.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [actor.sub, key]);
      const previous = await client.query<{ response_status: number; response_body: OrderRow }>(
        'SELECT response_status, response_body FROM idempotency_keys WHERE key = $1 AND actor_id = $2', [key, actor.sub]);
      if (previous.rows[0]) {
        await client.query('COMMIT');
        return reply.status(previous.rows[0].response_status).send(previous.rows[0].response_body);
      }

      const restaurantResult = await client.query<{ lat: number | null; lng: number | null }>(
        "SELECT lat, lng FROM actors WHERE id = $1 AND role = 'restaurant'", [body.restaurant_id]);
      const restaurant = restaurantResult.rows[0];
      if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant was not found');
      const deliveryLat = body.delivery_lat ?? restaurant.lat;
      const deliveryLng = body.delivery_lng ?? restaurant.lng;
      if (deliveryLat === null || deliveryLat === undefined || deliveryLng === null || deliveryLng === undefined) {
        throw new AppError(400, 'DELIVERY_LOCATION_REQUIRED', 'Delivery coordinates are required when the restaurant has no location');
      }
      const total = body.total ?? body.items.reduce((sum, item) => sum + item.quantity * item.price, 0);
      const id = randomUUID();
      const inserted = await client.query<OrderRow>(
        `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total, items,
          delivery_lat, delivery_lng, restaurant_lat, restaurant_lng)
         VALUES ($1,$2,$3,'PLACED','PENDING',$4,$5::jsonb,$6,$7,$8,$9)
         RETURNING id, status, total, payment_status, customer_id, restaurant_id, assigned_rider_id,
          items, restaurant_lat, restaurant_lng, delivery_lat, delivery_lng, created_at, updated_at,
          accepted_at, ready_at, picked_up_at, delivered_at`,
        [id, actor.sub, body.restaurant_id, total, JSON.stringify(body.items), deliveryLat, deliveryLng, restaurant.lat ?? deliveryLat, restaurant.lng ?? deliveryLng]);
      const order = formatOrder(inserted.rows[0]);
      await client.query("INSERT INTO order_events (order_id, event_type, actor_id) VALUES ($1, 'ORDER_CREATED', $2)", [id, actor.sub]);
      await client.query(
        `INSERT INTO idempotency_keys (key, actor_id, request_hash, response_status, response_body)
         VALUES ($1,$2,NULL,201,$3::jsonb) ON CONFLICT (key, actor_id) DO NOTHING`, [key, actor.sub, JSON.stringify(order)]);
      const saved = await client.query<{ response_status: number; response_body: unknown }>(
        'SELECT response_status, response_body FROM idempotency_keys WHERE key = $1 AND actor_id = $2', [key, actor.sub]);
      await client.query('COMMIT');
      return reply.status(saved.rows[0]?.response_status ?? 201).send(saved.rows[0]?.response_body ?? order);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  });

  app.get('/:id', { preHandler: [app.authenticate], schema: {
    tags: ['orders'], summary: 'Get an order', security: [{ bearerAuth: [] }], params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
  } }, async (request) => {
    const id = idSchema.parse((request.params as { id: string }).id);
    const result = await pool.query<OrderRow>(`${orderSelect} WHERE id = $1`, [id]);
    const row = result.rows[0];
    if (!row) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const user = request.user;
    if (user.role !== 'admin' && user.sub !== row.customer_id && user.sub !== row.restaurant_id && user.sub !== row.assigned_rider_id) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
    }
    return formatOrder(row);
  });

  app.post('/:id/status', { preHandler: [app.authenticate], schema: {
    tags: ['orders'], summary: 'Change an order status', security: [{ bearerAuth: [] }],
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
    body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ORDER_STATUSES } } },
  } }, async (request) => {
    const id = idSchema.parse((request.params as { id: string }).id);
    const { status: nextStatus } = statusSchema.parse(request.body);
    const user = request.user;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<OrderRow>(`${orderSelect} WHERE id = $1 FOR UPDATE`, [id]);
      const row = result.rows[0];
      if (!row) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
      if (!canTransition(user.role, nextStatus)) throw new AppError(403, 'FORBIDDEN', 'Your role cannot perform this status transition');
      if (user.role === 'restaurant' && row.restaurant_id !== user.sub) throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      if (user.role === 'customer' && row.customer_id !== user.sub) throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      if (user.role === 'rider' && row.assigned_rider_id !== user.sub) throw new AppError(403, 'FORBIDDEN', 'You are not assigned to this order');
      assertTransition(row.status, nextStatus, row.payment_status);

      const timestampColumn: Partial<Record<OrderStatus, string>> = {
        ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at',
      };
      const timestamp = timestampColumn[nextStatus];
      const updated = await client.query<OrderRow>(
        `UPDATE orders SET status = $2, updated_at = NOW()${timestamp ? `, ${timestamp} = NOW()` : ''}
         WHERE id = $1 RETURNING id, status, total, payment_status, customer_id, restaurant_id, assigned_rider_id,
          items, restaurant_lat, restaurant_lng, delivery_lat, delivery_lng, created_at, updated_at,
          accepted_at, ready_at, picked_up_at, delivered_at`, [id, nextStatus]);
      if (nextStatus === 'READY') {
        await client.query("INSERT INTO dispatch_jobs (order_id, status, run_after) VALUES ($1, 'PENDING', NOW())", [id]);
      }
      if (nextStatus === 'DELIVERED' || (nextStatus === 'CANCELLED' && row.assigned_rider_id && row.status !== 'PICKED_UP')) {
        if (row.assigned_rider_id) await client.query('UPDATE actors SET active_orders = GREATEST(active_orders - 1, 0) WHERE id = $1', [row.assigned_rider_id]);
        await client.query('DELETE FROM active_order_assignments WHERE order_id = $1', [id]);
      }
      await client.query('INSERT INTO order_events (order_id, event_type, actor_id) VALUES ($1,$2,$3)', [id, `STATUS_${nextStatus}`, user.sub]);
      await client.query('COMMIT');
      await broadcastOrderSnapshot(id);
      return formatOrder(updated.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  });
}
