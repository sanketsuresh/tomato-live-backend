import Redis from 'ioredis';
import { pool } from './pool';
import { env } from '../config/env';

let redis: Redis | undefined;

function getRedis(): Redis {
  if (!redis || redis.status === 'end') {
    redis = new Redis(env.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 500,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    redis.on('error', (error: NodeJS.ErrnoException) => {
      console.warn('Redis connection warning', error.code ?? error.name);
    });
  }
  return redis;
}

async function withRedis<T>(operation: (client: Redis) => Promise<T>): Promise<T> {
  const client = getRedis();
  if (client.status === 'wait') await client.connect();
  return operation(client);
}

export interface NearbyRider { riderId: string; distanceMeters: number }

/** Best effort Redis GEO update. The API persists the same coordinates to PostgreSQL. */
export async function recordRiderLocation(riderId: string, lat: number, lng: number): Promise<void> {
  const now = Date.now();
  try {
    await withRedis(async (client) => {
      const pipeline = client.pipeline();
      pipeline.geoadd('riders:geo', lng, lat, riderId);
      pipeline.zadd('riders:last_seen', now, riderId);
      pipeline.set(`rider:last_seen:${riderId}`, String(now), 'EX', 60);
      await pipeline.exec();
    });
  } catch {
    // PostgreSQL holds the durable online location and is used when Redis is unavailable.
  }
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function postgresNearby(lat: number, lng: number, radiusMeters: number, limit: number): Promise<NearbyRider[]> {
  const result = await pool.query<{ id: string; lat: number; lng: number }>(
    `SELECT id, lat, lng FROM actors
     WHERE role = 'rider' AND is_online = true AND lat IS NOT NULL AND lng IS NOT NULL
       AND last_seen_at >= NOW() - INTERVAL '60 seconds'`,
  );
  return result.rows.map((row) => ({ riderId: row.id, distanceMeters: haversineMeters(lat, lng, row.lat, row.lng) }))
    .filter((rider) => rider.distanceMeters <= radiusMeters)
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .slice(0, limit);
}

export async function findNearestOnlineRiders(
  lat: number,
  lng: number,
  radiusMeters = 10_000,
  limit = 25,
): Promise<NearbyRider[]> {
  try {
    return await withRedis(async (client) => {
      const matches = await client.call(
        'GEOSEARCH', 'riders:geo', 'FROMLONLAT', String(lng), String(lat),
        'BYRADIUS', String(radiusMeters), 'm', 'ASC', 'WITHDIST', 'COUNT', String(limit),
      ) as Array<[string, string]>;
      if (matches.length === 0) return [];
      const pipeline = client.pipeline();
      for (const [riderId] of matches) pipeline.exists(`rider:last_seen:${riderId}`);
      const checks = await pipeline.exec();
      return matches.flatMap(([riderId, distance], index) => checks?.[index]?.[1] === 1
        ? [{ riderId, distanceMeters: Number(distance) }]
        : []);
    });
  } catch {
    return postgresNearby(lat, lng, radiusMeters, limit);
  }
}

/** Backward-compatible helper retained for callers from the Day 1 eval route. */
export const seedActorGeo = recordRiderLocation;
