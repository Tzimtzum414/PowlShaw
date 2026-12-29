// The local clock is independent of the optional quote request. While idle keep
// the last quotation paired with the minute it actually represents.
export function clockNeedsQuote(input: {
  now: number;
  lastActivity: number;
  lastRequest: number | null;
  conserve: boolean;
  visible: boolean;
  online: boolean;
}) {
  const { now, lastRequest, lastActivity, conserve, visible, online } = input;
  if (!visible || !online) return false;
  if (lastRequest === null || now < lastRequest) return true;
  if (Math.floor(lastRequest / 60_000) === Math.floor(now / 60_000)) return false;
  if (!conserve) return true;
  // Don't re-fetch on every scroll or keep a foreground tab polling overnight.
  return now - lastActivity < 120_000 && now - lastRequest >= 45_000;
}
