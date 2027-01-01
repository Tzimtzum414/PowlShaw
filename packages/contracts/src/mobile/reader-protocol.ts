import { z } from "zod";
import type { ComicLocator } from "./comic-layout.ts";
import type { MarkColor } from "./extra-dim.ts";
import type { TextLocator } from "./text-locator.ts";

export interface ReaderEnvelope<T> {
  readonly protocol: 1;
  readonly sessionId: string;
  readonly generation: number;
  readonly seq: number;
  readonly ackSeq?: number;
  readonly appearanceRevision?: number;
  readonly payload: T;
}

export interface ReaderInlineNote {
  readonly id: string;
  readonly label: string;
  readonly body: string;
  readonly kind?: ReaderAnnotationKind;
  readonly targetChapterIndex?: number | null;
  readonly targetParagraphIndex?: number | null;
  readonly targetOffsetUtf16?: number | null;
  readonly startUtf16?: number;
  readonly endUtf16?: number;
  readonly seriesKey?: string | null;
  readonly truncated?: boolean;
}

export type ReaderAnnotationKind =
  | "footnote"
  | "endnote"
  | "citation"
  | "glossary"
  | "annotation"
  | "index"
  | "cross_reference"
  | "reference";
export type ReaderPreviewKind = "definition" | "excerpt" | "image" | "candidates" | "unavailable";

/** Legacy navigation kinds may survive as originalKind on in-place previews. */
export type ReaderNavigationKind =
  | "toc"
  | "nav"
  | "chapter_nav"
  | "internal_link"
  | "backlink"
  | "page_reference"
  | "index_reference";

export type ReaderInlineAnchor =
  | {
      readonly type: "text";
      readonly startUtf16: number;
      readonly endUtf16: number;
      readonly label: string;
    }
  | {
      readonly type: "image";
      readonly occurrence: number;
      readonly offsetUtf16?: number;
      readonly label: string;
    }
  | {
      readonly type: "point";
      readonly offsetUtf16: number;
      readonly occurrence?: number;
      readonly label: string;
    };

export type ReaderInternalTarget =
  | {
      readonly type: "chapter";
      readonly chapterKey: string;
      readonly chapterIndex: number;
    }
  | {
      readonly type: "text";
      readonly chapterKey: string;
      readonly chapterIndex: number;
      readonly paragraphIndex: number;
      readonly startUtf16: number;
      readonly endUtf16?: number;
      readonly exact?: string;
    }
  | {
      readonly type: "image";
      readonly chapterKey: string;
      readonly chapterIndex: number;
      readonly occurrence: number;
      readonly alt?: string;
      readonly caption?: string;
      readonly paragraphIndex?: number;
      readonly offsetUtf16?: number;
    }
  | {
      readonly type: "auxiliary";
      readonly documentKey: string;
      readonly fragment?: string | null;
    };

export interface ReaderInlineTargetCandidate {
  readonly id: string;
  readonly label: string;
  readonly target: ReaderInternalTarget;
  readonly previewKind: ReaderPreviewKind;
  readonly excerpt?: string;
  readonly printedPageLabel?: string;
  readonly imageOccurrence?: number;
  readonly hasHeimu?: boolean;
}

export interface ReaderInlineRefBase {
  readonly id: string;
  readonly anchor: ReaderInlineAnchor;
  readonly groupId?: string;
  readonly generation?: number;
  readonly semanticGeneration?: number;
}

/** Preview in place. A resolved target or originalKind never implies navigation. */
export interface ReaderAnnotationRef extends ReaderInlineRefBase {
  readonly channel: "annotation";
  readonly kind: ReaderAnnotationKind;
  readonly definitionId: string;
  readonly seriesKey?: string;
  readonly presentation?: "marker" | "term" | "phrase" | "icon";
  readonly target?: ReaderInternalTarget;
  readonly originalKind?: ReaderNavigationKind;
  readonly previewKind?: ReaderPreviewKind;
  readonly printedPageLabel?: string;
  readonly targetOccurrence?: number;
  readonly sourceRange?: { readonly startUtf16: number; readonly endUtf16: number };
  readonly candidates?: readonly ReaderInlineTargetCandidate[];
  readonly hasHeimu?: boolean;
}

/** New producers reserve this channel for TOC entries and explicit chapter/title links. */
export interface ReaderNavigationRef extends ReaderInlineRefBase {
  readonly channel: "navigation";
  readonly kind: ReaderNavigationKind;
  readonly target: ReaderInternalTarget;
}

export type ReaderInlineReference = ReaderAnnotationRef | ReaderNavigationRef;

export interface ReaderAnnotationBody {
  readonly id: string;
  readonly body: string;
  readonly runs?: readonly PureFootnoteRun[];
  readonly truncated?: boolean;
  readonly target?: ReaderInternalTarget;
  readonly kind?: ReaderAnnotationKind;
  readonly previewKind?: ReaderPreviewKind;
  readonly printedPageLabel?: string;
  readonly sourceRange?: { readonly startUtf16: number; readonly endUtf16: number };
  readonly candidates?: readonly ReaderInlineTargetCandidate[];
  readonly image?: {
    readonly occurrence: number;
    readonly alt?: string;
    readonly caption?: string;
  };
  readonly hasHeimu?: boolean;
}

/** Printed labels (including Roman numerals and ranges) are never reader page numbers.
 * An unresolved label can still be displayed without inventing a destination.
 */
export interface ReaderIndexPageRef {
  readonly printedPageLabel: string;
  readonly definitionId?: string;
  readonly previewKind?: ReaderPreviewKind;
  readonly target?: ReaderInternalTarget;
  readonly candidates?: readonly ReaderInlineTargetCandidate[];
  readonly hasHeimu?: boolean;
}

/** Back-of-book entries are previews. A see-also entry can have no page references. */
export interface ReaderIndexEntry {
  /** Identifies an entry within a publication, even when terms repeat. */
  readonly id: string;
  readonly paragraphIndex?: number;
  readonly term: string;
  /** In source order. Repeated labels can refer to distinct previews. */
  readonly pages: readonly ReaderIndexPageRef[];
  readonly subentries?: readonly ReaderIndexEntry[];
  readonly seeAlso?: readonly string[];
}

export type ChapterTitleSource =
  "heading" | "toc" | "document_title" | "opening" | "generated" | "filename" | "legacy";

export type ChapterTitleDisplay = "existing_heading" | "synthetic_toc" | "none";

export interface ChapterTitleMetadata {
  readonly navigationTitle: string;
  readonly source: ChapterTitleSource;
  readonly display: ChapterTitleDisplay;
  readonly headingParagraphIndex?: number | null;
  readonly headingLevel?: 1 | 2 | 3 | 4 | 5 | 6 | null;
  readonly independentTitle?: string | null;
}

// Footnotes cross the port as literal text runs. No markup or resource fields.
export const pureFootnoteRunSchema = z.union([
  z.strictObject({ type: z.literal("break") }),
  z.strictObject({
    type: z.enum(["text", "em", "strong", "sup", "sub"]),
    text: z.string().refine((text) => !/<\/?[a-z!][^>]*>/iu.test(text)),
  }),
]);
export type PureFootnoteRun = z.infer<typeof pureFootnoteRunSchema>;

export type ReaderPosition = { spineItemId: string; locator: TextLocator } | ComicLocator;
export type ReaderCommand =
  | { type: "open"; bookId: string; contentRevision: number; position?: ReaderPosition }
  | { type: "navigate"; position: ReaderPosition }
  | { type: "turn"; direction: "previous" | "next" }
  | { type: "layout"; fontSize: number; lineHeight: number; paper: string; columns: 1 | 2 }
  | {
      type: "marks";
      marks: readonly {
        id: string;
        locator: TextLocator;
        color: MarkColor;
        style: "highlight" | "underline" | "wavy";
      }[];
    }
  | {
      type: "annotations";
      annotations: readonly { id: string; paragraphIndex: number; locator?: TextLocator }[];
    }
  | { type: "suspend" }
  | { type: "resume" }
  | { type: "destroy" };

export type ReaderEvent =
  | { type: "ready" }
  | { type: "opened" }
  | { type: "layoutApplied" }
  | { type: "position"; position: ReaderPosition }
  | { type: "selection"; locator: TextLocator; text: string }
  | { type: "footnoteTap"; runs: readonly PureFootnoteRun[] }
  | { type: "imageTap"; assetHandle: string }
  | { type: "intent"; intent: "showControls" | "back" | "showAnnotations" }
  | { type: "externalLink"; url: string }
  | { type: "error"; code: string };

/** The renderer accepts only increasing commands in its current generation. */
export function isNewerLayout(
  current: Pick<
    ReaderEnvelope<ReaderCommand>,
    "sessionId" | "generation" | "seq" | "appearanceRevision"
  >,
  next: ReaderEnvelope<ReaderCommand>,
): boolean {
  return (
    next.payload.type === "layout" &&
    next.sessionId === current.sessionId &&
    next.generation === current.generation &&
    next.seq > current.seq &&
    next.appearanceRevision !== undefined &&
    next.appearanceRevision >= (current.appearanceRevision ?? 0)
  );
}

/** Compare against the latest sent layout, never apply appearance from a reply. */
export function isCurrentLayoutAck(
  sent: ReaderEnvelope<ReaderCommand>,
  reply: ReaderEnvelope<ReaderEvent>,
): boolean {
  return (
    sent.payload.type === "layout" &&
    reply.payload.type === "layoutApplied" &&
    sent.sessionId === reply.sessionId &&
    sent.generation === reply.generation &&
    sent.appearanceRevision !== undefined &&
    sent.appearanceRevision === reply.appearanceRevision &&
    sent.seq === reply.ackSeq
  );
}

export function opticalFontSize(baseSize: number, opticalScale: number): number {
  return Math.round(baseSize * opticalScale * 10) / 10;
}
