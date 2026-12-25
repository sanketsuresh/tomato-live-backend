import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebhookSignature } from '../src/modules/payments/signature';

const enabled = process.env.RUN_INTEGRATION_TESTS === 'true';
const integration = enabled ? describe : describe.skip;

integration('dispatch database races', () => {
  let app: Awaited<ReturnType<typeof import('../src/app.js').buildApp>>;
  let pool: typeof import('../src/db/pool.js').pool;
  let customerId: string;
  let restaurantId: string;
  let riderIds: string[];
  let customerToken: string;
  let restaurantToken: string;
  let riderTokens: string[];
  const createdOrderIds: string[] = [];
  const createdActorIds: string[] = [];

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'race-test-jwt-secret';
    process.env.PAYMENT_WEBHOOK_SECRET ??= 'race-test-webhook-secret';
    const appModule = await import('../src/app.js');
    const poolModule = await import('../src/db/pool.js');
    app = await appModule.buildApp();
    await app.ready();
    pool = poolModule.pool;
    const suffix = randomUUID();
    customerId = randomUUID();
    restaurantId = randomUUID();
    riderIds = [randomUUID(), randomUUID(), randomUUID()];
    createdActorIds.push(customerId, restaurantId, ...riderIds);
    await pool.query(
      `INSERT INTO actors (id, role, email, password_hash, name, capacity, active_orders, lat, lng, is_online, last_seen_at)
       VALUES ($1, 'customer', $2, 'test', 'Race customer', 2, 0, 12.9716, 77.5946, false, NULL),
              ($3, 'restaurant', $4, 'test', 'Race restaurant', 2, 0, 12.9716, 77.5946, false, NULL),
              ($5, 'rider', $6, 'test', 'Race rider 1', 2, 0, 12.9716, 77.5946, true, NOW()),
              ($7, 'rider', $8, 'test', 'Race rider 2', 2, 0, 12.9716, 77.5946, true, NOW()),
              ($9, 'rider', $10, 'test', 'Race rider 3', 2, 0, 12.9716, 77.5946, true, NOW())`,
      [customerId, `race-customer-${suffix}@test.local`, restaurantId, `race-restaurant-${suffix}@test.local`, riderIds[0], `race-rider-1-${suffix}@test.local`, riderIds[1], `race-rider-2-${suffix}@test.local`, riderIds[2], `race-rider-3-${suffix}@test.local`]);
    customerToken = app.jwt.sign({ sub: customerId, role: 'customer' });
    restaurantToken = app.jwt.sign({ sub: restaurantId, role: 'restaurant' });
    riderTokens = riderIds.map((id) => app.jwt.sign({ sub: id, role: 'rider' }));
  }, 30_000);

  afterAll(async () => {
    if (pool && customerId) {
      await pool.query('DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)', [customerId]);
      await pool.query('DELETE FROM dispatch_offers WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)', [customerId]);
      await pool.query('DELETE FROM dispatch_jobs WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)', [customerId]);
      await pool.query('DELETE FROM active_order_assignments WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)', [customerId]);
      await pool.query('DELETE FROM payment_events WHERE order_id IN (SELECT id FROM orders WHERE customer_id = $1)', [customerId]);
      await pool.query('DELETE FROM idempotency_keys WHERE actor_id = $1', [customerId]);
      await pool.query('DELETE FROM orders WHERE customer_id = $1', [customerId]);
      await pool.query('DELETE FROM actors WHERE id = ANY($1::uuid[])', [createdActorIds]);
    }
    if (app) await app.close();
    if (pool) await pool.end();
  }, 30_000);

  async function createOrder(key = randomUUID()): Promise<any> {
    const response = await app.inject({ method: 'POST', url: '/api/orders', headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': key }, payload: { restaurant_id: restaurantId, items: [{ name: 'Test meal', quantity: 1, price: 100 }], delivery_lat: 12.98, delivery_lng: 77.6 } });
    expect(response.statusCode).toBe(201);
    const order = response.json();
    createdOrderIds.push(order.id);
    return order;
  }

  async function payOrder(orderId: string, eventId = randomUUID()): Promise<void> {
    const body = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount: 100 } });
    const timestamp = Math.floor(Date.now() / 1000);
    const response = await app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', 'x-signature': createWebhookSignature(timestamp, body, process.env.PAYMENT_WEBHOOK_SECRET!) }, payload: body });
    expect(response.statusCode).toBe(200);
  }

  async function readyOrder(): Promise<any> {
    const order = await createOrder();
    await payOrder(order.id);
    const ready = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/status`, headers: { authorization: `Bearer ${restaurantToken}` }, payload: { status: 'READY' } });
    expect(ready.statusCode).toBe(200);
    return order;
  }

  async function createOffer(orderId: string, riderId: string, expires = 'NOW() + INTERVAL \'30 seconds\''): Promise<string> {
    const offerId = randomUUID();
    await pool.query(`INSERT INTO dispatch_offers (id, order_id, rider_id, status, expires_at) VALUES ($1,$2,$3,'PENDING',${expires})`, [offerId, orderId, riderId]);
    return offerId;
  }

  it('returns the same order on an Idempotency-Key replay', async () => {
    const key = randomUUID();
    const first = await createOrder(key);
    const replay = await app.inject({ method: 'POST', url: '/api/orders', headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': key }, payload: { restaurant_id: restaurantId, items: [{ name: 'Test meal', quantity: 1, price: 100 }], delivery_lat: 12.98, delivery_lng: 77.6 } });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().id).toBe(first.id);
  });

  it('blocks unpaid acceptance, rejects forged webhooks, and deduplicates payment replay', async () => {
    const order = await createOrder();
    const illegal = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/status`, headers: { authorization: `Bearer ${restaurantToken}` }, payload: { status: 'ACCEPTED' } });
    expect(illegal.statusCode).toBe(409);
    const body = JSON.stringify({ id: 'evt-race-forged', type: 'payment.succeeded', data: { order_id: order.id, amount: 100 } });
    const forged = await app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` }, payload: body });
    expect(forged.statusCode).toBe(401);
    const eventId = randomUUID();
    await payOrder(order.id, eventId);
    const replayBody = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: 100 } });
    const ts = Math.floor(Date.now() / 1000);
    const replay = await app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', 'x-signature': createWebhookSignature(ts, replayBody, process.env.PAYMENT_WEBHOOK_SECRET!) }, payload: replayBody });
    expect(replay.json().duplicate).toBe(true);
  });

  it('allows exactly one of five parallel accepts and persists one assignment', async () => {
    const order = await readyOrder();
    const offerId = await createOffer(order.id, riderIds[0]);
    const results = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/api/riders/${riderIds[0]}/offers/${offerId}/accept`, headers: { authorization: `Bearer ${riderTokens[0]}` } })));
    expect(results.filter((result) => result.statusCode === 200)).toHaveLength(1);
    expect(results.filter((result) => result.statusCode === 409)).toHaveLength(4);
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM active_order_assignments WHERE order_id = $1', [order.id]);
    expect(count.rows[0].count).toBe(1);
  });

  it('marks late offers expired before returning 409', async () => {
    const order = await readyOrder();
    const offerId = await createOffer(order.id, riderIds[1], "NOW() - INTERVAL '1 second'");
    const response = await app.inject({ method: 'POST', url: `/api/riders/${riderIds[1]}/offers/${offerId}/accept`, headers: { authorization: `Bearer ${riderTokens[1]}` } });
    expect(response.statusCode).toBe(409);
    const offer = await pool.query('SELECT status FROM dispatch_offers WHERE id = $1', [offerId]);
    expect(offer.rows[0].status).toBe('EXPIRED');
  });

  it('enforces capacity two on the third accept', async () => {
    const orders = await Promise.all([readyOrder(), readyOrder(), readyOrder()]);
    const offers = await Promise.all(orders.map((order) => createOffer(order.id, riderIds[2])));
    const accept = (index: number) => app.inject({ method: 'POST', url: `/api/riders/${riderIds[2]}/offers/${offers[index]}/accept`, headers: { authorization: `Bearer ${riderTokens[2]}` } });
    expect((await accept(0)).statusCode).toBe(200);
    expect((await accept(1)).statusCode).toBe(200);
    const third = await accept(2);
    expect(third.statusCode).toBe(409);
    expect(third.json().error.code).toBe('RIDER_AT_CAPACITY');
  });
});
