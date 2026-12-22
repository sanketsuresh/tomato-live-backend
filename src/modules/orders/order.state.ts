import { AppError } from '../../utils/errors';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = typeof ORDER_STATUSES[number];

export const LEGAL_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function assertTransition(currentStatus: string, nextStatus: OrderStatus, paymentStatus: string): void {
  if (!ORDER_STATUSES.includes(currentStatus as OrderStatus)
    || !LEGAL_TRANSITIONS[currentStatus as OrderStatus].includes(nextStatus)
    || (currentStatus === 'PLACED' && nextStatus === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED')) {
    throw new AppError(409, 'INVALID_TRANSITION', `Order cannot transition from ${currentStatus} to ${nextStatus}`);
  }
}

export interface OrderRow {
  id: string; status: OrderStatus; total: string | number; payment_status: string;
  customer_id: string; restaurant_id: string; assigned_rider_id: string | null; items: unknown;
  restaurant_lat: number; restaurant_lng: number; delivery_lat: number; delivery_lng: number;
  created_at: Date | string; updated_at: Date | string; accepted_at: Date | string | null;
  ready_at: Date | string | null; picked_up_at: Date | string | null; delivered_at: Date | string | null;
}

export function formatOrder(row: OrderRow) {
  return {
    id: row.id, status: row.status, total: Number(row.total), payment_status: row.payment_status,
    customer_id: row.customer_id, restaurant_id: row.restaurant_id, assigned_rider_id: row.assigned_rider_id,
    items: row.items, restaurant_lat: row.restaurant_lat, restaurant_lng: row.restaurant_lng,
    delivery_lat: row.delivery_lat, delivery_lng: row.delivery_lng, created_at: row.created_at,
    updated_at: row.updated_at, accepted_at: row.accepted_at, ready_at: row.ready_at,
    picked_up_at: row.picked_up_at, delivered_at: row.delivered_at,
  };
}
