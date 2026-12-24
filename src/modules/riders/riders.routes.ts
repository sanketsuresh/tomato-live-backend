import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { recordRiderLocation } from '../../db/redis';
import { AppError } from '../../utils/errors';
import { broadcastOrderSnapshot } from '../tracking/tracking.hub';

const uuidSchema = z.uuid();
const locationSchema = z.object({ lat: z.number().finite().min(-90).max(90), lng: z.number().finite().min(-180).max(180) });

async function authorizeRider(appUser: { sub: string; role: string }, riderId: string): Promise<void> {
  if (appUser.role !== 'admin' && (appUser.role !== 'rider' || appUser.sub !== riderId)) {
    throw new AppError(403, 'FORBIDDEN', 'You can only access your own rider resources');
  }
}

export async function ridersRoutes(app: FastifyInstance): Promise<void> {
  app.post('/:id/location', { preHandler: [app.authenticate], schema: {
    tags: ['riders'], summary: 'Update a rider location', security: [{ bearerAuth: [] }],
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
    body: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
    response: { 200: { type: 'object', properties: { ok: { type: 'boolean' }, rider_id: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' }, online: { type: 'boolean' } } } },
  } }, async (request) => {
    const id = uuidSchema.parse((request.params as { id: string }).id);
    await authorizeRider(request.user, id);
    const { lat, lng } = locationSchema.parse(request.body);
    await recordRiderLocation(id, lat, lng);
    const result = await pool.query(
      "UPDATE actors SET lat = $2, lng = $3, is_online = true, last_seen_at = NOW() WHERE id = $1 AND role = 'rider'",
      [id, lat, lng],
    );
    if (result.rowCount === 0) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider was not found');
    const activeOrders = await pool.query<{ id: string }>(
      "SELECT id FROM orders WHERE assigned_rider_id = $1 AND status NOT IN ('DELIVERED', 'CANCELLED')", [id]);
    await Promise.all(activeOrders.rows.map((order) => broadcastOrderSnapshot(order.id)));
    return { ok: true, rider_id: id, lat, lng, online: true };
  });

  app.get('/:id/offers', { preHandler: [app.authenticate], schema: {
    tags: ['riders'], summary: 'List active offers for a rider', security: [{ bearerAuth: [] }],
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
    response: { 200: { type: 'object', required: ['offers'], properties: { offers: { type: 'array', items: { type: 'object', required: ['offer_id', 'order_id'], properties: { offer_id: { type: 'string' }, order_id: { type: 'string' } } } } } } },
  } }, async (request) => {
    const id = uuidSchema.parse((request.params as { id: string }).id);
    await authorizeRider(request.user, id);
    const result = await pool.query<{ id: string; order_id: string }>(
      "SELECT id, order_id FROM dispatch_offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW() ORDER BY offered_at ASC", [id]);
    return { offers: result.rows.map((row) => ({ offer_id: row.id, order_id: row.order_id })) };
  });

  app.post('/:id/offers/:offerId/accept', { preHandler: [app.authenticate], schema: {
    tags: ['riders'], summary: 'Accept a dispatch offer', security: [{ bearerAuth: [] }],
    params: { type: 'object', required: ['id', 'offerId'], properties: { id: { type: 'string', format: 'uuid' }, offerId: { type: 'string', format: 'uuid' } } },
    response: { 200: { type: 'object', properties: { accepted: { type: 'boolean' }, order_id: { type: 'string' }, offer_id: { type: 'string' }, rider_id: { type: 'string' } } } },
  } }, async (request) => {
    const params = request.params as { id: string; offerId: string };
    const riderId = uuidSchema.parse(params.id);
    const offerId = uuidSchema.parse(params.offerId);
    await authorizeRider(request.user, riderId);
    const client = await pool.connect();
    let expired = false;
    try {
      await client.query('BEGIN');
      const offerResult = await client.query<{ id: string; order_id: string; rider_id: string; status: string; expired: boolean }>(
        'SELECT id, order_id, rider_id, status, expires_at <= NOW() AS expired FROM dispatch_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE', [offerId, riderId]);
      const offer = offerResult.rows[0];
      if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer was not found');
      if (offer.status !== 'PENDING') throw new AppError(409, 'OFFER_NOT_PENDING', 'Offer is no longer pending');
      if (offer.expired) {
        await client.query("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1", [offerId]);
        await client.query('COMMIT');
        expired = true;
      } else {
        const riderResult = await client.query<{ capacity: number; active_orders: number }>(
          "SELECT capacity, active_orders FROM actors WHERE id = $1 AND role = 'rider' FOR UPDATE", [riderId]);
        const rider = riderResult.rows[0];
        if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider was not found');
        if (rider.active_orders >= rider.capacity) throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider has reached max capacity');

        const orderResult = await client.query<{ id: string; status: string; assigned_rider_id: string | null }>(
          'SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [offer.order_id]);
        const order = orderResult.rows[0];
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
        if (order.status !== 'READY') throw new AppError(409, 'ORDER_NOT_READY', 'Order is not ready for dispatch');
        if (order.assigned_rider_id !== null) throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order already assigned to another rider');

        await client.query('INSERT INTO active_order_assignments (order_id, rider_id) VALUES ($1, $2)', [order.id, riderId]);
        await client.query('UPDATE orders SET assigned_rider_id = $1, updated_at = NOW() WHERE id = $2', [riderId, order.id]);
        await client.query('UPDATE actors SET active_orders = active_orders + 1 WHERE id = $1', [riderId]);
        await client.query("UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1", [offerId]);
        await client.query("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW() WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'", [order.id, offerId]);
        await client.query("INSERT INTO order_events (order_id, event_type, actor_id, metadata) VALUES ($1, 'RIDER_ASSIGNED', $2, $3::jsonb)", [order.id, riderId, JSON.stringify({ rider_id: riderId, offer_id: offerId })]);
        await client.query('COMMIT');
        await broadcastOrderSnapshot(order.id);
        return { accepted: true, order_id: order.id, offer_id: offerId, rider_id: riderId };
      }
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    if (expired) throw new AppError(409, 'OFFER_EXPIRED', 'Offer timed out');
    throw new AppError(500, 'INTERNAL_ERROR', 'Offer acceptance failed');
  });
}
