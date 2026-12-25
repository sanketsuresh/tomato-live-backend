import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool';
import { calculateSurgeStats } from './surge';

interface OpsCounts {
  online_riders: number;
  available_riders: number;
  active_orders: number;
  ready_unassigned_orders: number;
  surge_demand_orders: number;
  pending_dispatch_jobs: number;
  active_assignments: number;
}

export async function metricsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/ops', { schema: {
    tags: ['ops'], summary: 'Read dispatch operations metrics',
    response: { 200: { type: 'object', properties: {
      online_riders: { type: 'integer' }, available_riders: { type: 'integer' }, active_orders: { type: 'integer' },
      ready_unassigned_orders: { type: 'integer' }, surge_demand_orders: { type: 'integer' },
      pending_dispatch_jobs: { type: 'integer' }, active_assignments: { type: 'integer' }, demand_supply_ratio: { type: 'number' },
      surge_multiplier: { type: 'number' }, rate_limit_enabled: { type: 'boolean' }, batching_enabled: { type: 'boolean' }, timestamp: { type: 'string' },
    } } },
  } }, async () => {
    const result = await pool.query<OpsCounts>(
      `SELECT
         COUNT(*) FILTER (WHERE role = 'rider' AND is_online = true AND last_seen_at >= NOW() - INTERVAL '60 seconds')::int AS online_riders,
         (SELECT COUNT(*)::int FROM actors WHERE role = 'rider' AND is_online = true
           AND last_seen_at >= NOW() - INTERVAL '60 seconds' AND active_orders < capacity) AS available_riders,
         (SELECT COUNT(*)::int FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP')) AS active_orders,
         (SELECT COUNT(*)::int FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL) AS ready_unassigned_orders,
         (SELECT COUNT(*)::int FROM orders WHERE status IN ('PLACED','ACCEPTED','READY') AND assigned_rider_id IS NULL) AS surge_demand_orders,
         (SELECT COUNT(*)::int FROM dispatch_jobs WHERE status = 'PENDING') AS pending_dispatch_jobs,
         (SELECT COUNT(*)::int FROM active_order_assignments) AS active_assignments
       FROM actors`,
    );
    const counts = result.rows[0];
    const surge = calculateSurgeStats(counts.surge_demand_orders, counts.available_riders);
    return { ...counts, ...surge, rate_limit_enabled: true, batching_enabled: true, timestamp: new Date().toISOString() };
  });
}
