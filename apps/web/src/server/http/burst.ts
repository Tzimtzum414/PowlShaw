import { clientIpFromHeaders, hashIp } from "../auth/tokens";

// Best-effort per-instance protection for hot reads and external calls. Avoid
// charging Turso a write for every public request. Never key by URL or raw UA.
export function burstLimit(limit: number, windowMs = 60_000) {
  const take = keyedBurstLimit(limit, windowMs);
  return (headers: Headers, now = Date.now()) => take(hashIp(clientIpFromHeaders(headers)), now);
}

/** Only use a server-verified identity as the key. */
export function keyedBurstLimit(limit: number, windowMs = 60_000) {
  const buckets = new Map<string, { until: number; count: number }>();
  return (key: string, now = Date.now()): number => {
    const bucket = buckets.get(key);
    if (bucket && bucket.until > now) {
      if (bucket.count >= limit) return Math.ceil((bucket.until - now) / 1000);
      bucket.count++;
    } else {
      buckets.delete(key);
      if (buckets.size >= 1024) buckets.delete(buckets.keys().next().value!);
      buckets.set(key, { until: now + windowMs, count: 1 });
    }
    return 0;
  };
}
