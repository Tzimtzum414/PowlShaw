// Optional work only. Never use this gate for authorization, revocation, writes or user actions.
const MINUTE = 60_000;
const HINT_LIFETIME = 12 * 60 * MINUTE;
let retryAt = 0;
let nextIntentAt = 0;

export function noteBackgroundFailure(response?: Response, now = Date.now()) {
  const value = response?.headers.get("retry-after")?.trim();
  const retry = value && /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value ?? "");
  const cooldown = response?.status === 429 || response?.status === 503 ? 5 * MINUTE : MINUTE;
  retryAt = Math.max(retryAt, now + cooldown, Number.isFinite(retry) ? retry : 0);
}

export function canRefreshInBackground(now = Date.now()): boolean {
  return (
    now >= retryAt &&
    (typeof document === "undefined" || !document.hidden) &&
    (typeof navigator === "undefined" || navigator.onLine !== false)
  );
}

export function constrainedNetwork() {
  const connection =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
          .connection;
  return Boolean(connection?.saveData || /^(slow-2g|2g|3g)$/.test(connection?.effectiveType ?? ""));
}

// An expiring public hint piggybacks on the HTML response. No quota probes or cookies.
// A missing, conflicting or stale signal keeps the conservative policy in effect.
export function hasNavigationBudget(now = Date.now()): boolean {
  if (typeof performance === "undefined" || !performance.getEntriesByType) return false;
  const entry = performance.getEntriesByType("navigation")[0] as
    PerformanceNavigationTiming | undefined;
  const hints = entry?.serverTiming?.filter((metric) => metric.name === "ps-nav");
  if (hints?.length !== 1) return false;
  const until = Number(hints[0]?.description);
  return Number.isSafeInteger(until) && until > now && until <= now + HINT_LIFETIME;
}

export function allowIntentPrefetch(now = Date.now()) {
  if (
    now < nextIntentAt ||
    !canRefreshInBackground(now) ||
    constrainedNetwork() ||
    !hasNavigationBudget(now)
  )
    return false;
  nextIntentAt = now + 3000;
  return true;
}
