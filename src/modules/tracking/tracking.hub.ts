import { EventEmitter } from 'node:events';
import { pool } from '../../db/pool';
import { AppError } from '../../utils/errors';
import { computeEtaSeconds } from './eta';

const hub = new EventEmitter();
hub.setMaxListeners(0);

export interface TrackingSnapshot {
  order_id: string;
  status: string;
  payment_status: string;
  assigned_rider_id: string | null;
  rider_location: { lat: number; lng: number; last_seen_at: Date | string | null } | null;
  eta_seconds: number;
  updated_at: Date | string;
}

export function subscribeOrder(orderId: string, listener: (snapshot: TrackingSnapshot) => void): () => void {
  const eventName = `order:${orderId}`;
  hub.on(eventName, listener);
  return () => hub.off(eventName, listener);
}

export function publishOrderUpdate(orderId: string, payload: TrackingSnapshot): void {
  hub.emit(`order:${orderId}`, payload);
}

export async function buildTrackingSnapshot(orderId: string): Promise<TrackingSnapshot> {
  const result = await pool.query<{
    id: string; status: string; payment_status: string; assigned_rider_id: string | null;
    restaurant_lat: number; restaurant_lng: number; delivery_lat: number; delivery_lng: number;
    updated_at: Date | string; rider_lat: number | null; rider_lng: number | null; last_seen_at: Date | string | null;
  }>(`SELECT o.id, o.status, o.payment_status, o.assigned_rider_id, o.restaurant_lat, o.restaurant_lng,
      o.delivery_lat, o.delivery_lng, o.updated_at, a.lat AS rider_lat, a.lng AS rider_lng, a.last_seen_at
     FROM orders o LEFT JOIN actors a ON a.id = o.assigned_rider_id WHERE o.id = $1`, [orderId]);
  const order = result.rows[0];
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  const hasLocation = order.rider_lat != null && order.rider_lng != null;
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    assigned_rider_id: order.assigned_rider_id,
    rider_location: hasLocation ? { lat: order.rider_lat as number, lng: order.rider_lng as number, last_seen_at: order.last_seen_at } : null,
    eta_seconds: computeEtaSeconds(order, order.rider_lat, order.rider_lng),
    updated_at: order.updated_at,
  };
}

export async function broadcastOrderSnapshot(orderId: string): Promise<void> {
  try { publishOrderUpdate(orderId, await buildTrackingSnapshot(orderId)); }
  catch { /* Tracking subscribers are best effort and cannot fail an order operation. */ }
}
