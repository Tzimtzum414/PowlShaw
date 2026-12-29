import { it, expect } from "vitest";
import { clockNeedsQuote } from "../apps/web/src/lib/ui/literary-clock-schedule";
const start = {
  now: 0,
  lastActivity: 0,
  lastRequest: null,
  visible: true,
  conserve: true,
  online: true,
};
it("stops idle quote lookups and resumes once without catching up", () => {
  let lastRequest: number | null = null;
  let requests = 0;
  for (let i = 0; i < 1440; i++) {
    const now = i * 60000;
    if (clockNeedsQuote({ ...start, now, lastRequest })) {
      requests++;
      lastRequest = now;
    }
  }
  expect(requests).toBe(2);
  const now = 1440 * 60000;
  expect(clockNeedsQuote({ ...start, now, lastRequest, lastActivity: now })).toBe(true);
  expect(clockNeedsQuote({ ...start, now, lastRequest: now, lastActivity: now })).toBe(false);
  expect(clockNeedsQuote({ ...start, now, lastRequest, conserve: false })).toBe(true);
});
it("respects visibility, offline status and minute boundaries", () => {
  expect(clockNeedsQuote({ ...start, visible: false })).toBe(false);
  expect(clockNeedsQuote({ ...start, online: false })).toBe(false);
  expect(clockNeedsQuote({ ...start, lastRequest: 59999, now: 60000 })).toBe(false);
  expect(clockNeedsQuote({ ...start, lastRequest: 59999, now: 60000, conserve: false })).toBe(true);
});
