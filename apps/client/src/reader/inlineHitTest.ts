/// <reference types="vite/client" />
/// <reference types="vitest/importMeta" />

export interface InlineCandidate {
  readonly element: HTMLElement;
  readonly refId: string | null;
}

export type InlineHit =
  | ({ readonly kind: "exact" } & InlineCandidate)
  /** A single expanded target, without a competing marker to rank. */
  | ({ readonly kind: "nearby" } & InlineCandidate)
  | ({ readonly kind: "closest" } & InlineCandidate)
  /** Offer these references to the picker. Only activate the user's choice. */
  | { readonly kind: "ambiguous"; readonly candidates: readonly InlineCandidate[] };

const clearLead = 8;
const targetRadius = 44 / 2;

const references =
  "[data-inline-ref-id], .inline-note-anchor, .inline-note-trigger, .reader-internal-link, .reader-inline-bubble";
const excluded =
  '[hidden], [inert], [aria-hidden="true"], [disabled], [aria-disabled="true"], .reader-orig-hidden, .inline-note-control, ' +
  "[data-turn-copy], [data-page-copy], .reader-turn-copy, .reader-page-copy, [data-turn-clone], [data-page-clone], .reader-turn-clone, .reader-page-clone";

/** A note or link can use a real image as its label. Leave activation to the reference. */
export function readerImageTarget(target: Element) {
  const image = target.closest<HTMLElement>("[data-reader-image]");
  if (!image || target.closest(references) || target.closest(excluded)) return null;
  return image;
}

function candidate(element: HTMLElement): InlineCandidate {
  const control = (element as HTMLLabelElement).control;
  return {
    element,
    refId:
      element.dataset?.inlineRefId ??
      control?.dataset.inlineRefId ??
      control?.dataset.noteId ??
      element.dataset?.noteId ??
      (element.id || null),
  };
}

function visibleAt(element: HTMLElement, x: number, y: number): boolean | "geometry" {
  if (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false)
    return false;
  const doc = element.ownerDocument;
  if (!doc?.elementFromPoint) return "geometry";
  const top = doc.elementFromPoint(x, y);
  return !!top && (top === element || element.contains(top));
}

/** Choose a real line fragment, including for taps just outside the ink. */
export function inlineAnchorRect(element: HTMLElement, point?: { x: number; y: number }) {
  let best: DOMRect | undefined;
  let distance = Infinity;
  for (const rect of element.getClientRects()) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (!point) return rect;
    const dx = Math.max(0, rect.left - point.x, point.x - rect.right);
    const dy = Math.max(0, rect.top - point.y, point.y - rect.bottom);
    if (!dx && !dy) return rect;
    if (dx * dx + dy * dy < distance) {
      distance = dx * dx + dy * dy;
      best = rect;
    }
  }
  return best;
}

interface HitDistance {
  element: HTMLElement;
  distance: number;
}

function rankedHit(matches: HitDistance[], kind: "exact" | "closest"): InlineHit | null {
  // A stable sort keeps equally distant markers in reading order.
  matches.sort((a, b) => a.distance - b.distance);
  const best = matches[0];
  if (!best) return null;
  const first = candidate(best.element);
  if (matches.length === 1) return { kind: kind === "exact" ? "exact" : "nearby", ...first };

  // Square corners remain tappable even when every center is over 22px away.
  const candidates = [first];
  const seen = new Set<string>();
  if (first.refId) seen.add(first.refId);
  for (const { element, distance } of matches) {
    if (element === best.element) continue;
    if (distance - best.distance >= clearLead) break;
    if (best.distance <= targetRadius && distance > targetRadius) break;
    const item = candidate(element);
    if (item.refId) {
      if (seen.has(item.refId)) continue;
      seen.add(item.refId);
    }
    candidates.push(item);
  }
  return candidates.length === 1 ? { kind, ...first } : { kind: "ambiguous", candidates };
}

/** Use rendered fragments even for generated labels and non-BMP text. */
export function resolveInlineHit(
  container: HTMLElement,
  clientX: number,
  clientY: number,
  coarsePointer: boolean,
): InlineHit | null {
  const view = container.ownerDocument?.defaultView;
  const visual = view?.visualViewport;
  const left = visual?.offsetLeft ?? 0;
  const top = visual?.offsetTop ?? 0;
  const right = left + (visual?.width ?? view?.innerWidth ?? Infinity);
  const bottom = top + (visual?.height ?? view?.innerHeight ?? Infinity);
  if (!(clientX >= left && clientX < right && clientY >= top && clientY < bottom)) return null;

  const exact: HitDistance[] = [];
  const nearby: HitDistance[] = [];
  for (const element of container.querySelectorAll<HTMLElement>(references)) {
    if (element.isConnected === false || element.closest(excluded)) continue;
    let distance = Infinity;
    for (const rect of element.getClientRects()) {
      const { width, height } = rect;
      if (
        width <= 0 ||
        height <= 0 ||
        rect.right <= left ||
        rect.left >= right ||
        rect.bottom <= top ||
        rect.top >= bottom
      )
        continue;
      const dx = Math.max(rect.left - clientX, clientX - rect.right, 0);
      const dy = Math.max(rect.top - clientY, clientY - rect.bottom, 0);
      if (!dx && !dy) {
        const visible = visibleAt(element, clientX, clientY);
        if (visible === true) return { kind: "exact", ...candidate(element) };
        // Without native stacking information, coincident boxes have equal claims.
        if (visible === "geometry") {
          exact.push({ element, distance: 0 });
          break;
        }
        continue;
      }
      if (
        exact.length ||
        !coarsePointer ||
        dx > Math.max(0, (44 - width) / 2) ||
        dy > Math.max(0, (44 - height) / 2)
      )
        continue;
      // Test occlusion on the ink, never in the empty padding of a near miss.
      const x = (Math.max(left, rect.left) + Math.min(right, rect.right)) / 2;
      const y = (Math.max(top, rect.top) + Math.min(bottom, rect.bottom)) / 2;
      if (visibleAt(element, x, y))
        distance = Math.min(
          distance,
          Math.hypot(clientX - rect.left - width / 2, clientY - rect.top - height / 2),
        );
    }
    if (distance < Infinity) nearby.push({ element, distance });
  }
  return exact.length ? rankedHit(exact, "exact") : rankedHit(nearby, "closest");
}

if (import.meta.vitest && import.meta.env.DEV) {
  const { it, expect } = import.meta.vitest;
  const box = (left: number, top = 20) => ({
    left,
    top,
    right: left + 10,
    bottom: top + 10,
    width: 10,
    height: 10,
  });
  const marker = (id: string, ...fragments: ReturnType<typeof box>[]) =>
    ({
      dataset: { inlineRefId: id },
      textContent: id,
      closest: () => null,
      getClientRects: () => fragments,
    }) as unknown as HTMLElement;
  const host = (...elements: HTMLElement[]) =>
    ({ querySelectorAll: () => elements }) as unknown as HTMLElement;
  const a = marker("A", box(10));
  const b = marker("B", box(28));
  const pair = host(a, b);

  it("selects either exact marker even inside its neighbor's padding", () => {
    expect(resolveInlineHit(pair, 19, 25, true)).toEqual({ kind: "exact", element: a, refId: "A" });
    expect(resolveInlineHit(pair, 29, 25, true)).toEqual({ kind: "exact", element: b, refId: "B" });
  });

  it("keeps overlapping boxes ambiguous only when stacking cannot resolve them", () => {
    const back = marker("A", box(10));
    const front = marker("B", box(10));
    const row = host(back, front);
    expect(resolveInlineHit(row, 15, 25, true)?.kind).toBe("ambiguous");
    const ownerDocument = { elementFromPoint: () => front };
    Object.assign(back, { ownerDocument, contains: () => false });
    Object.assign(front, { ownerDocument });
    expect(resolveInlineHit(row, 15, 25, true)).toMatchObject({ kind: "exact", element: front });
  });

  it("offers only distinct competing references, nearest first and stable on ties", () => {
    const row = host(a, b, marker("B", box(29)), marker("C", box(40)));
    const ids = (x: number) => {
      const hit = resolveInlineHit(row, x, 25, true);
      return hit?.kind === "ambiguous" && hit.candidates.map((item) => item.refId);
    };
    expect(ids(24)).toEqual(["A", "B"]);
    expect(ids(25)).toEqual(["B", "A"]);
  });

  it("chooses an 8px lead or the sole center within the target radius", () => {
    const row = host(a, marker("B", box(30)));
    expect(resolveInlineHit(row, 21, 25, true)).toMatchObject({ kind: "closest", element: a });
    expect(resolveInlineHit(pair, 22, 45, true)).toMatchObject({ kind: "closest", element: a });
  });

  it("keeps the full coarse square and rejects fine or out-of-range near misses", () => {
    const single = host(a);
    expect(resolveInlineHit(single, 37, 47, true)).toMatchObject({ kind: "nearby", element: a });
    expect(resolveInlineHit(single, 37.01, 25, true)).toBeNull();
    expect(resolveInlineHit(single, 37, 25, false)).toBeNull();
    expect(resolveInlineHit(pair, 80, 25, true)).toBeNull();
  });

  it("uses real line boxes for a non-BMP label without bridging the gap", () => {
    const last = box(90, 80);
    const label = marker("𠀀", box(10), last);
    expect(resolveInlineHit(host(label), 95, 85, true)?.kind).toBe("exact");
    expect(resolveInlineHit(host(label), 55, 55, true)).toBeNull();
    expect(inlineAnchorRect(label, { x: 95, y: 85 })).toBe(last);
  });
}
