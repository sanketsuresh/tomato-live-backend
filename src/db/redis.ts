import Redis from 'ioredis';
import { env } from '../config/env';

let redis: Redis | undefined;

/** Best effort GEO seed for local evaluation; Redis is wired fully in a later dispatch milestone. */
export async function seedActorGeo(id: string, lat: number, lng: number): Promise<void> {
  try {
    redis ??= new Redis(env.REDIS_URL, { lazyConnect: true, connectTimeout: 500, maxRetriesPerRequest: 0, retryStrategy: () => null });
    if (redis.status === 'wait') await redis.connect();
    await redis.geoadd('actors:geo', lng, lat, id);
  } catch {
    // PostgreSQL is the source of truth on Day 1; an unavailable Redis must not fail actor setup.
  }
}
