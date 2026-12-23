import { redis } from '../../config/redis.js';
import { logger } from '../../config/logger.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_SEEN_KEY = 'riders:seen';
export const STALE_RIDER_MS = 60_000;

export async function updateRiderLocation(riderId, lat, lng, nowMs = Date.now()) {
  const pipeline = redis.pipeline();
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.zadd(RIDERS_SEEN_KEY, nowMs, riderId);
  await pipeline.exec();
}

export async function getRiderLocation(riderId) {
  const res = await redis.geopos(RIDERS_GEO_KEY, riderId);
  const pos = res?.[0];
  if (!pos) return null;
  return { lng: Number(pos[0]), lat: Number(pos[1]) };
}

export async function nearestRiders(lat, lng, radiusKm = 10, nowMs = Date.now()) {
  const results = await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST'
  );

  if (!results || results.length === 0) return [];

  const cutoff = nowMs - STALE_RIDER_MS;
  const ids = results.map(([id]) => id);

  const pipeline = redis.pipeline();
  for (const id of ids) {
    pipeline.zscore(RIDERS_SEEN_KEY, id);
  }
  const scores = await pipeline.exec();

  const fresh = [];
  for (let i = 0; i < results.length; i++) {
    const [riderId, distStr] = results[i];
    const score = Number(scores[i]?.[1]);
    if (Number.isFinite(score) && score >= cutoff) {
      fresh.push({ riderId, distanceKm: Number(distStr) });
    }
  }
  return fresh;
}

export async function sweepStaleRiders(nowMs = Date.now()) {
  const cutoff = nowMs - STALE_RIDER_MS;
  const staleIds = await redis.zrangebyscore(RIDERS_SEEN_KEY, '-inf', cutoff);
  if (staleIds.length === 0) return 0;

  const pipeline = redis.pipeline();
  pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
  pipeline.zrem(RIDERS_SEEN_KEY, ...staleIds);
  await pipeline.exec();

  logger.debug({ count: staleIds.length }, 'Swept stale riders from geo store');
  return staleIds.length;
}
