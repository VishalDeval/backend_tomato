import { redis } from '../../config/redis.js';
import { logger } from '../../config/logger.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_SEEN_KEY = 'riders:seen';
export const STALE_RIDER_MS = 60_000;

export async function updateRiderLocation(riderId, lat, lng, nowMs = Date.now()) {
  const pipeline = redis.multi();
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.zadd(RIDERS_SEEN_KEY, nowMs, riderId);
  const results = await pipeline.exec();
  for (const [error] of results) if (error) throw error;
}

export async function getRiderLocation(riderId) {
  const [[err, seen], [geoErr, res]] = await redis.multi()
    .zscore(RIDERS_SEEN_KEY, riderId).geopos(RIDERS_GEO_KEY, riderId).exec();
  if (err || geoErr) throw err || geoErr;
  if (Number(seen) <= Date.now() - STALE_RIDER_MS) return null;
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

  const scores = await redis.zmscore(RIDERS_SEEN_KEY, ...ids);

  const fresh = [];
  for (let i = 0; i < results.length; i++) {
    const [riderId, distStr] = results[i];
    const score = Number(scores[i]);
    if (Number.isFinite(score) && score > cutoff) {
      fresh.push({ riderId, distanceKm: Number(distStr) });
    }
  }
  return fresh;
}

export async function sweepStaleRiders(nowMs = Date.now()) {
  const cutoff = nowMs - STALE_RIDER_MS;
  // A concurrent ping must never be removed between the cutoff check and deletion.
  const count = await redis.eval(`
    local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
    for _, id in ipairs(ids) do
      redis.call('ZREM', KEYS[1], id)
      redis.call('ZREM', KEYS[2], id)
    end
    return #ids
  `, 2, RIDERS_SEEN_KEY, RIDERS_GEO_KEY, cutoff);
  if (count) logger.debug({ count }, 'Swept stale riders from geo store');
  return count;
}
