import { randomUUID } from 'node:crypto';
import { pool } from '../../db/pool';
import { findNearestOnlineRiders } from '../../db/redis';
import { haversineMeters } from '../tracking/eta';
import { calculateSurgeStats } from '../metrics/surge';

interface DispatchJob { id: number; order_id: string; attempt: number }
interface DispatchOrder { status: string; assigned_rider_id: string | null; restaurant_lat: number; restaurant_lng: number }
interface EligibleRider {
  id: string; active_orders: number; capacity: number;
  existing_restaurant_lat: number | null; existing_restaurant_lng: number | null;
}

let dispatchTimer: NodeJS.Timeout | undefined;
let expiryTimer: NodeJS.Timeout | undefined;
let dispatchRunning = false;
let expiryRunning = false;
const activeTasks = new Set<Promise<void>>();

async function processJob(job: DispatchJob): Promise<void> {
  const orderResult = await pool.query<DispatchOrder>(
    'SELECT status, assigned_rider_id, restaurant_lat, restaurant_lng FROM orders WHERE id = $1', [job.order_id]);
  const order = orderResult.rows[0];
  if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
    await pool.query("UPDATE dispatch_jobs SET status = 'DONE', locked_at = NULL WHERE id = $1", [job.id]);
    return;
  }

  const [previousResult, eligibleResult] = await Promise.all([
    pool.query<{ rider_id: string }>('SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1', [job.order_id]),
    pool.query<EligibleRider>(
      `SELECT a.id, a.active_orders, a.capacity,
              existing.restaurant_lat AS existing_restaurant_lat,
              existing.restaurant_lng AS existing_restaurant_lng
       FROM actors a
       LEFT JOIN LATERAL (
         SELECT o.restaurant_lat, o.restaurant_lng FROM orders o
         WHERE o.assigned_rider_id = a.id AND o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
         ORDER BY o.created_at ASC LIMIT 1
       ) existing ON true
       WHERE a.role = 'rider' AND a.active_orders < a.capacity AND a.is_online = true
         AND a.last_seen_at >= NOW() - INTERVAL '60 seconds'
         AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = $1 AND d.rider_id = a.id AND d.status = 'PENDING')`,
      [job.order_id]),
  ]);
  const surgeCounts = await pool.query<{ demand: number; supply: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM orders WHERE status IN ('PLACED','ACCEPTED','READY') AND assigned_rider_id IS NULL) AS demand,
       (SELECT COUNT(*)::int FROM actors WHERE role = 'rider' AND is_online = true
          AND last_seen_at >= NOW() - INTERVAL '60 seconds' AND active_orders < capacity) AS supply`,
  );
  const surgeMultiplier = calculateSurgeStats(surgeCounts.rows[0].demand, surgeCounts.rows[0].supply).surge_multiplier;
  const previous = new Set(previousResult.rows.map((row) => row.rider_id));
  const eligible = new Map(eligibleResult.rows.map((rider) => [rider.id, rider]));
  let candidate: { riderId: string; distanceMeters: number; batched: boolean; score: number } | undefined;

  const rank = (nearby: Awaited<ReturnType<typeof findNearestOnlineRiders>>, allowPreviouslyOffered: boolean) => nearby
    .flatMap((rider) => {
      const match = eligible.get(rider.riderId);
      if (!match || (!allowPreviouslyOffered && previous.has(rider.riderId))) return [];
      const batchingDistance = match.active_orders === 1 && match.existing_restaurant_lat != null && match.existing_restaurant_lng != null
        ? haversineMeters(order.restaurant_lat, order.restaurant_lng, match.existing_restaurant_lat, match.existing_restaurant_lng)
        : Number.POSITIVE_INFINITY;
      const batched = match.active_orders === 1 && batchingDistance <= 1_500;
      const batchingFactor = surgeMultiplier >= 1.25 ? 0.70 : 0.75;
      return [{ riderId: rider.riderId, distanceMeters: rider.distanceMeters, batched, score: rider.distanceMeters * (batched ? batchingFactor : 1) }];
    })
    .sort((a, b) => a.score - b.score || a.distanceMeters - b.distanceMeters);

  const radii = surgeMultiplier >= 1.5 ? [7_500, 10_000, 50_000] : [5_000, 15_000, 50_000];
  for (const radius of radii) {
    const nearby = await findNearestOnlineRiders(order.restaurant_lat, order.restaurant_lng, radius, 1000);
    candidate = rank(nearby, false)[0];
    if (candidate) break;
  }
  if (!candidate) {
    for (const radius of radii) {
      const nearby = await findNearestOnlineRiders(order.restaurant_lat, order.restaurant_lng, radius, 1000);
      candidate = rank(nearby, true)[0];
      if (candidate) break;
    }
  }

  if (!candidate) {
    await pool.query("UPDATE dispatch_jobs SET status = 'PENDING', attempt = attempt + 1, run_after = NOW() + INTERVAL '3 seconds', locked_at = NULL WHERE id = $1", [job.id]);
    return;
  }

  const offerId = randomUUID();
  await pool.query(
    `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_meters, offered_at, expires_at)
     VALUES ($1,$2,$3,'PENDING',$4,NOW(),NOW() + INTERVAL '30 seconds')`,
    [offerId, job.order_id, candidate.riderId, candidate.distanceMeters]);
  await pool.query(
    "INSERT INTO order_events (order_id, event_type, metadata) VALUES ($1, 'OFFER_CREATED', $2::jsonb)",
    [job.order_id, JSON.stringify({ rider_id: candidate.riderId, offer_id: offerId, distance_meters: candidate.distanceMeters, batched: candidate.batched, surge_multiplier: surgeMultiplier })]);
  await pool.query("UPDATE dispatch_jobs SET status = 'DONE', locked_at = NULL WHERE id = $1", [job.id]);
}

export async function runDispatchTick(): Promise<void> {
  if (dispatchRunning) return;
  dispatchRunning = true;
  try {
    const client = await pool.connect();
    let jobs: DispatchJob[];
    try {
      await client.query('BEGIN');
      const claimed = await client.query<DispatchJob>(
        "SELECT * FROM dispatch_jobs WHERE status = 'PENDING' AND run_after <= NOW() ORDER BY id ASC LIMIT 25 FOR UPDATE SKIP LOCKED");
      jobs = claimed.rows;
      if (jobs.length) {
        await client.query("UPDATE dispatch_jobs SET status = 'PROCESSING', locked_at = NOW() WHERE id = ANY($1::bigint[])", [jobs.map((job) => job.id)]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }

    for (const job of jobs) {
      try { await processJob(job); }
      catch (error) {
        console.error('Dispatch job failed', { jobId: job.id, error });
        await pool.query("UPDATE dispatch_jobs SET status = 'PENDING', attempt = attempt + 1, run_after = NOW() + INTERVAL '3 seconds', locked_at = NULL WHERE id = $1", [job.id]).catch(() => undefined);
      }
    }
  } catch (error) {
    console.error('Dispatch tick failed', error);
  } finally { dispatchRunning = false; }
}

export async function runOfferExpirySweep(): Promise<void> {
  if (expiryRunning) return;
  expiryRunning = true;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const expired = await client.query<{ id: string; order_id: string; rider_id: string }>(
        "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE status = 'PENDING' AND expires_at <= NOW() RETURNING id, order_id, rider_id");
      for (const offer of expired.rows) {
        const orderResult = await client.query<{ id: string }>(
          "SELECT id FROM orders WHERE id = $1 AND status = 'READY' AND assigned_rider_id IS NULL FOR UPDATE", [offer.order_id]);
        if (!orderResult.rows[0]) continue;
        await client.query("INSERT INTO dispatch_jobs (order_id, status, run_after) VALUES ($1, 'PENDING', NOW())", [offer.order_id]);
        await client.query(
          "INSERT INTO order_events (order_id, event_type, metadata) VALUES ($1, 'OFFER_EXPIRED', $2::jsonb)",
          [offer.order_id, JSON.stringify({ rider_id: offer.rider_id, offer_id: offer.id })]);
      }
      await client.query("UPDATE actors SET is_online = false WHERE role = 'rider' AND is_online = true AND last_seen_at < NOW() - INTERVAL '60 seconds'");
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    console.error('Offer expiry sweep failed', error);
  } finally { expiryRunning = false; }
}

export function startDispatchWorker(): void {
  if (dispatchTimer || expiryTimer) return;
  dispatchTimer = setInterval(() => {
    const task = runDispatchTick();
    activeTasks.add(task);
    void task.finally(() => activeTasks.delete(task));
  }, 300);
  expiryTimer = setInterval(() => {
    const task = runOfferExpirySweep();
    activeTasks.add(task);
    void task.finally(() => activeTasks.delete(task));
  }, 1000);
  dispatchTimer.unref();
  expiryTimer.unref();
}

export async function stopDispatchWorker(): Promise<void> {
  if (dispatchTimer) clearInterval(dispatchTimer);
  if (expiryTimer) clearInterval(expiryTimer);
  dispatchTimer = undefined;
  expiryTimer = undefined;
  await Promise.allSettled([...activeTasks]);
}
