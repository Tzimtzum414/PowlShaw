export interface InlineCandidate {
  readonly element: HTMLElement;
  readonly refId: string | null;
}

export type InlineHit =
  | ({ kind: "exact" | "nearby" } & InlineCandidate)
  | { kind: "ambiguous"; candidates: readonly InlineCandidate[] };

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

function visibleAt(element: HTMLElement, x: number, y: number) {
  if (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false)
    return false;
  const doc = element.ownerDocument;
  if (!doc?.elementFromPoint) return true;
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

/** No hit boxes are inserted into the text or allowed to steal native clicks. */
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

  const nearby: { element: HTMLElement; distance: number }[] = [];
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
        if (visibleAt(element, clientX, clientY)) return { kind: "exact", ...candidate(element) };
        continue;
      }
      if (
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
  nearby.sort((a, b) => a.distance - b.distance);
  const [first, second] = nearby;
  if (!first) return null;
  if (!second || second.distance - first.distance >= 8)
    return { kind: "nearby", ...candidate(first.element) };
  return { kind: "ambiguous", candidates: nearby.map(({ element }) => candidate(element)) };
}
