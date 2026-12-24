import type { OrderStatus } from '../orders/order.state';

export interface EtaOrder {
  status: OrderStatus | string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRadians = (degrees: number) => degrees * Math.PI / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function computeEtaSeconds(order: EtaOrder, riderLat?: number | null, riderLng?: number | null): number {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return 0;
  const speedMetersPerSecond = 25_000 / 3_600;
  const routeDistance = haversineMeters(order.restaurant_lat, order.restaurant_lng, order.delivery_lat, order.delivery_lng);
  let seconds: number;
  if (riderLat != null && riderLng != null) {
    const toRestaurant = haversineMeters(riderLat, riderLng, order.restaurant_lat, order.restaurant_lng);
    if (order.status === 'PICKED_UP') seconds = haversineMeters(riderLat, riderLng, order.delivery_lat, order.delivery_lng) / speedMetersPerSecond;
    else seconds = (toRestaurant + routeDistance) / speedMetersPerSecond + (order.status === 'PLACED' || order.status === 'ACCEPTED' ? 300 : 180);
  } else {
    const statusBuffer: Record<string, number> = { PLACED: 900, ACCEPTED: 600, READY: 300 };
    seconds = routeDistance / speedMetersPerSecond + (statusBuffer[order.status] ?? 0);
  }
  return Math.max(30, Math.min(86_400, Math.ceil(seconds)));
}
