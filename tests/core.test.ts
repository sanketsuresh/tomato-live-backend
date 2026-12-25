import { describe, expect, it } from 'vitest';
import { AppError } from '../src/utils/errors';
import { assertTransition } from '../src/modules/orders/order.state';
import { computeEtaSeconds, haversineMeters } from '../src/modules/tracking/eta';
import { createWebhookSignature, verifyWebhookSignature } from '../src/modules/payments/signature';

describe('core delivery logic', () => {
  it('enforces payment before PLACED -> ACCEPTED', () => {
    expect(() => assertTransition('PLACED', 'ACCEPTED', 'PENDING')).toThrowError(AppError);
    expect(() => assertTransition('PLACED', 'ACCEPTED', 'PENDING')).toThrow(/cannot transition/);
    expect(() => assertTransition('PLACED', 'ACCEPTED', 'SUCCEEDED')).not.toThrow();
  });

  it('computes Haversine distance and a non-zero active ETA', () => {
    const distance = haversineMeters(12.9716, 77.5946, 12.9816, 77.5946);
    expect(distance).toBeGreaterThan(1_000);
    expect(distance).toBeLessThan(1_200);
    expect(computeEtaSeconds({ status: 'READY', restaurant_lat: 12.9716, restaurant_lng: 77.5946, delivery_lat: 12.9816, delivery_lng: 77.5946 })).toBeGreaterThanOrEqual(30);
    expect(computeEtaSeconds({ status: 'DELIVERED', restaurant_lat: 12.9716, restaurant_lng: 77.5946, delivery_lat: 12.9816, delivery_lng: 77.5946 })).toBe(0);
  });

  it('generates, accepts, and rejects webhook signatures', () => {
    const secret = 'test-webhook-secret';
    const body = '{ "id":"evt_1", "type":"payment.succeeded" }';
    const timestamp = 1_900_000_000;
    const signed = createWebhookSignature(timestamp, body, secret);
    expect(() => verifyWebhookSignature(signed, body, secret, timestamp)).not.toThrow();
    expect(() => verifyWebhookSignature(signed, `${body} `, secret, timestamp)).toThrowError(AppError);
    expect(() => verifyWebhookSignature(signed, body, secret, timestamp + 301)).toThrow(/outside the allowed window/);
    expect(() => verifyWebhookSignature(undefined, body, secret, timestamp)).toThrow(/missing or malformed/);
  });
});
