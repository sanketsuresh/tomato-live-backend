import { pool } from '../../db/pool';
import { AppError } from '../../utils/errors';
import { computeEtaSeconds } from '../tracking/eta';

interface SupportOrder {
  id: string; status: string; payment_status: string; customer_id: string; restaurant_id: string;
  assigned_rider_id: string | null; total: string | number; items: unknown;
  restaurant_lat: number; restaurant_lng: number; delivery_lat: number; delivery_lng: number;
  created_at: Date | string; updated_at: Date | string; accepted_at: Date | string | null;
  ready_at: Date | string | null; picked_up_at: Date | string | null; delivered_at: Date | string | null;
  rider_name: string | null; rider_lat: number | null; rider_lng: number | null; rider_last_seen_at: Date | string | null;
}

async function loadOrder(orderId: string): Promise<SupportOrder> {
  const result = await pool.query<SupportOrder>(
    `SELECT o.id, o.status, o.payment_status, o.customer_id, o.restaurant_id, o.assigned_rider_id,
       o.total, o.items, o.restaurant_lat, o.restaurant_lng, o.delivery_lat, o.delivery_lng,
       o.created_at, o.updated_at, o.accepted_at, o.ready_at, o.picked_up_at, o.delivered_at,
       a.name AS rider_name, a.lat AS rider_lat, a.lng AS rider_lng, a.last_seen_at AS rider_last_seen_at
     FROM orders o LEFT JOIN actors a ON a.id = o.assigned_rider_id WHERE o.id = $1`, [orderId]);
  if (!result.rows[0]) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  return result.rows[0];
}

export async function get_order(orderId: string) {
  const order = await loadOrder(orderId);
  const riderLocation = order.rider_lat != null && order.rider_lng != null
    ? { lat: order.rider_lat, lng: order.rider_lng, last_seen_at: order.rider_last_seen_at }
    : null;
  return {
    order: {
      id: order.id, status: order.status, payment_status: order.payment_status, customer_id: order.customer_id,
      restaurant_id: order.restaurant_id, assigned_rider_id: order.assigned_rider_id, total: Number(order.total), items: order.items,
      restaurant_lat: order.restaurant_lat, restaurant_lng: order.restaurant_lng, delivery_lat: order.delivery_lat,
      delivery_lng: order.delivery_lng, created_at: order.created_at, updated_at: order.updated_at,
      accepted_at: order.accepted_at, ready_at: order.ready_at, picked_up_at: order.picked_up_at, delivered_at: order.delivered_at,
    },
    rider: order.assigned_rider_id ? { id: order.assigned_rider_id, name: order.rider_name, location: riderLocation } : null,
    eta_seconds: computeEtaSeconds(order, order.rider_lat, order.rider_lng),
  };
}

export async function get_order_events(orderId: string) {
  const exists = await pool.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
  if (!exists.rows[0]) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  const result = await pool.query(
    'SELECT id, event_type, actor_id, metadata, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at ASC, id ASC', [orderId]);
  return result.rows;
}

export type DelayReason = 'CANCELLED' | 'ON_TIME' | 'PAYMENT_PENDING' | 'KITCHEN_DELAY' | 'NO_RIDER_AVAILABLE' | 'DISPATCH_WAIT' | 'TRANSIT_DELAY';
export type DelaySeverity = 'LOW' | 'MEDIUM' | 'HIGH';

export async function classify_delay(orderId: string): Promise<{
  delay_reason: DelayReason; severity: DelaySeverity; explanation: string; metrics: Record<string, number | string | boolean | null>;
}> {
  const order = await loadOrder(orderId);
  const now = Date.now();
  const ageSeconds = Math.max(0, Math.floor((now - new Date(order.created_at).getTime()) / 1000));
  const events = await pool.query<{ event_type: string; created_at: Date | string }>(
    'SELECT event_type, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at ASC, id ASC', [orderId]);
  const expiredOffer = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM dispatch_offers WHERE order_id = $1 AND status = 'EXPIRED'", [orderId]);
  const offerCount = await pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM dispatch_offers WHERE order_id = $1', [orderId]);
  const metrics: Record<string, number | string | boolean | null> = {
    order_age_seconds: ageSeconds,
    ready_age_seconds: order.ready_at ? Math.max(0, Math.floor((now - new Date(order.ready_at).getTime()) / 1000)) : null,
    accepted_age_seconds: order.accepted_at ? Math.max(0, Math.floor((now - new Date(order.accepted_at).getTime()) / 1000)) : null,
    picked_up_age_seconds: order.picked_up_at ? Math.max(0, Math.floor((now - new Date(order.picked_up_at).getTime()) / 1000)) : null,
    offers_count: Number(offerCount.rows[0]?.count ?? 0),
    expired_offers_count: Number(expiredOffer.rows[0]?.count ?? 0),
    has_offer_created_event: events.rows.some((event) => event.event_type === 'OFFER_CREATED'),
  };
  const result = (delay_reason: DelayReason, severity: DelaySeverity, explanation: string) => ({ delay_reason, severity, explanation, metrics });

  if (order.status === 'CANCELLED') return result('CANCELLED', 'LOW', 'The order status is CANCELLED.');
  if (order.payment_status !== 'SUCCEEDED' && ageSeconds > 120) return result('PAYMENT_PENDING', 'HIGH', 'Payment is not SUCCEEDED and the order is older than 120 seconds.');
  if (order.status === 'ACCEPTED' && order.accepted_at && now - new Date(order.accepted_at).getTime() > 15 * 60_000) {
    return result('KITCHEN_DELAY', 'HIGH', 'The order has remained ACCEPTED for more than 15 minutes.');
  }
  if (order.status === 'READY' && !order.assigned_rider_id) {
    const offers = Number(offerCount.rows[0]?.count ?? 0);
    const expired = Number(expiredOffer.rows[0]?.count ?? 0);
    const readyAgeSeconds = order.ready_at ? Math.max(0, Math.floor((now - new Date(order.ready_at).getTime()) / 1000)) : 0;
    if (expired > 0 || (offers === 0 && readyAgeSeconds > 120)) return result('NO_RIDER_AVAILABLE', 'HIGH', 'The order is READY and unassigned after rider offers expired or no offers were created for over two minutes.');
    return result('DISPATCH_WAIT', 'MEDIUM', 'The order is READY and waiting for a rider to accept an offer.');
  }
  if (order.status === 'PICKED_UP' && order.picked_up_at && now - new Date(order.picked_up_at).getTime() > 30 * 60_000) {
    return result('TRANSIT_DELAY', 'HIGH', 'The order has remained PICKED_UP for more than 30 minutes.');
  }
  if (order.status === 'DELIVERED') return result('ON_TIME', 'LOW', 'The order is DELIVERED.');
  return result('ON_TIME', 'LOW', 'No configured delay threshold has been exceeded based on the current order timestamps and events.');
}
