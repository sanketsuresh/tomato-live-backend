import { createHmac, randomUUID } from 'node:crypto';

const baseUrl = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const riderCount = Math.max(1, Number.parseInt(process.env.SIM_RIDERS ?? process.env.RIDERS ?? '100', 10));
const orderCount = Math.max(1, Number.parseInt(process.env.SIM_ORDERS ?? process.env.ORDERS ?? '300', 10));
const webhookSecret = process.env.WEBHOOK_SECRET ?? process.env.PAYMENT_WEBHOOK_SECRET;
const center = { lat: 12.9716, lng: 77.5946 };
const maxConcurrent = 10;
let nextRequestAt = 0;
let rateLimit429Count = 0;
const totals = { orders_created: 0, paid: 0, ready: 0, offered: 0, assigned: 0, delivered: 0, double_assignment_orders: 0 };

interface Actor { id: string; token: string; capacity?: number }
interface Order { id: string; total: number; status: string; delivery_lat: number; delivery_lng: number }
interface Offer { offer_id: string; order_id: string }

async function limitedFetch(url: string, init?: RequestInit): Promise<Response> {
  const waitMs = Math.max(0, nextRequestAt - Date.now());
  if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
  nextRequestAt = Math.max(Date.now(), nextRequestAt) + 30;
  const response = await fetch(url, init);
  if (response.status === 429) rateLimit429Count++;
  return response;
}

async function mapLimit<T, R>(values: T[], concurrency: number, worker: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await worker(values[index], index);
    }
  }));
  return results;
}

async function jsonRequest<T>(url: string, init: RequestInit): Promise<T> {
  const response = await limitedFetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${url} returned ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

async function main(): Promise<void> {
  if (!webhookSecret) throw new Error('Set WEBHOOK_SECRET or PAYMENT_WEBHOOK_SECRET in the environment before running the simulator.');
  const startedAt = Date.now();
  const actorResponse = await jsonRequest<{ riders: Actor[]; restaurants: Actor[]; customers: Actor[] }>(`${baseUrl}/api/eval/actors`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: riderCount, restaurants: 5, customers: 20, near: center, rider_capacity: 2 }),
  });
  const riders = actorResponse.riders;
  const restaurants = actorResponse.restaurants;
  const customers = actorResponse.customers;
  if (riders.length !== riderCount || restaurants.length !== 5 || customers.length !== 20) throw new Error('Eval hook returned unexpected actor counts');

  let pingCursor = 0;
  let pingBusy = false;
  const pingTimer = setInterval(() => {
    if (pingBusy || riders.length === 0) return;
    pingBusy = true;
    const batch = riders.slice(pingCursor, pingCursor + maxConcurrent);
    pingCursor = (pingCursor + batch.length) % riders.length;
    void Promise.all(batch.map(async (rider) => {
      const lat = center.lat + (Math.random() - 0.5) * 0.004;
      const lng = center.lng + (Math.random() - 0.5) * 0.004;
      try {
        const response = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat, lng }),
        });
        if (response.status === 429) rateLimit429Count++;
        if (!response.ok) console.warn(`Location ping returned ${response.status}`);
      } catch (error) { console.warn('Location ping failed', error); }
    })).finally(() => { pingBusy = false; });
  }, 5_000);

  const orders = await mapLimit(Array.from({ length: orderCount }), maxConcurrent, async (_unused, index): Promise<Order> => {
    const restaurant = restaurants[index % restaurants.length];
    const customer = customers[index % customers.length];
    const key = `sim-${randomUUID()}`;
    const order = await jsonRequest<Order>(`${baseUrl}/api/orders`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${customer.token}`, 'idempotency-key': key },
      body: JSON.stringify({ restaurant_id: restaurant.id, items: [{ name: 'Simulator meal', quantity: 1, price: 250 }], delivery_lat: 12.975 + Math.random() * 0.02, delivery_lng: 77.585 + Math.random() * 0.02 }),
    });
    totals.orders_created++;
    const payload = JSON.stringify({ id: `sim_evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', webhookSecret).update(`${timestamp}.${payload}`).digest('hex');
    const webhook = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${timestamp},v1=${signature}` }, body: payload,
    });
    if (webhook.status === 429) rateLimit429Count++;
    if (!webhook.ok) throw new Error(`Payment webhook returned ${webhook.status}: ${await webhook.text()}`);
    totals.paid++;
    const ready = await jsonRequest<Order>(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    if (ready.status === 'READY') totals.ready++;
    return { ...order, status: ready.status, delivery_lat: ready.delivery_lat, delivery_lng: ready.delivery_lng };
  });

  const assigned = new Map<string, string>();
  const successfulAssignments = new Map<string, number>();
  const delivered = new Set<string>();
  const seenOffers = new Set<string>();
  const deadline = Date.now() + 300_000;
  try {
    while (assigned.size < orders.length && Date.now() < deadline) {
      const snapshots = await mapLimit(riders, maxConcurrent, async (rider) => ({
        rider,
        result: await jsonRequest<{ offers: Offer[] }>(`${baseUrl}/api/riders/${rider.id}/offers`, { headers: { authorization: `Bearer ${rider.token}` } }),
      }));
      const candidates = snapshots.flatMap(({ rider, result }) => result.offers
        .filter((offer) => orders.some((order) => order.id === offer.order_id) && !seenOffers.has(offer.offer_id))
        .map((offer) => ({ rider, offer })));
      const responses = await mapLimit(candidates, maxConcurrent, async ({ rider, offer }) => {
        seenOffers.add(offer.offer_id);
        totals.offered = seenOffers.size;
        const response = await limitedFetch(`${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST', headers: { authorization: `Bearer ${rider.token}` },
        });
        const body = await response.json().catch(() => ({})) as { order_id?: string; rider_id?: string };
        if (response.status !== 200) return { status: response.status, orderId: body.order_id ?? offer.order_id, riderId: body.rider_id ?? rider.id, delivered: false };
        const acceptedOrder = orders.find((order) => order.id === offer.order_id);
        if (!acceptedOrder) return { status: response.status, orderId: offer.order_id, riderId: rider.id, delivered: false };
        const pickup = await jsonRequest<Order>(`${baseUrl}/api/orders/${offer.order_id}/status`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` }, body: JSON.stringify({ status: 'PICKED_UP' }),
        });
        const locationResponse = await limitedFetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat: acceptedOrder.delivery_lat, lng: acceptedOrder.delivery_lng }),
        });
        if (!locationResponse.ok) throw new Error(`Delivery location ping returned ${locationResponse.status}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
        const delivery = await jsonRequest<Order>(`${baseUrl}/api/orders/${offer.order_id}/status`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` }, body: JSON.stringify({ status: 'DELIVERED' }),
        });
        return { status: response.status, orderId: delivery.id ?? pickup.id ?? offer.order_id, riderId: rider.id, delivered: delivery.status === 'DELIVERED' };
      });
      for (const result of responses) if (result.status === 200) {
        assigned.set(result.orderId, result.riderId);
        successfulAssignments.set(result.orderId, (successfulAssignments.get(result.orderId) ?? 0) + 1);
        if (result.delivered) delivered.add(result.orderId);
        totals.assigned = assigned.size;
        totals.delivered = delivered.size;
      }
      if (assigned.size < orders.length) await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  } finally { clearInterval(pingTimer); }

  const doubleAssigned = [...successfulAssignments.values()].filter((count) => count > 1).length;
  totals.double_assignment_orders = doubleAssigned;
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  console.log(JSON.stringify({
    ...totals,
    rate_limit_429_count: rateLimit429Count,
    elapsed_seconds: Number(elapsedSeconds.toFixed(2)),
    throughput_orders_per_minute: Number((orders.length / elapsedSeconds * 60).toFixed(2)),
  }, null, 2));
  if (assigned.size !== orders.length || delivered.size !== orders.length || rateLimit429Count !== 0 || doubleAssigned !== 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  console.log(JSON.stringify({ ...totals, rate_limit_429_count: rateLimit429Count }, null, 2));
  process.exitCode = 1;
});
