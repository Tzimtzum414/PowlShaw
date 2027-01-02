import type { CSSProperties, MouseEventHandler } from "react";
import { noteMarkerNumber, type NoteMarkerInput } from "./noteMarkerLexicon";

export interface NoteMarkerProps {
  readonly marker?: NoteMarkerInput;
  /** Verified source label, e.g. the alt label of a note image. */
  readonly trustedMarker?: string | number | null | undefined;
  readonly variant?: "inline" | "endnote";
  /** An anchor between two UTF-16 positions need not reserve any inline space. */
  readonly zeroWidth?: boolean;
  readonly "aria-label"?: string;
  /** Omit inside an existing label or button so only the host handles activation. */
  readonly onClick?: MouseEventHandler<HTMLButtonElement>;
}

// Single-stroke sans digits. SVG <text> would add characters to Range.toString()
// and to the reader's UTF-16 text stream, even when hidden from accessibility APIs.
const digitPaths = [
  "M3 0C-.7 0-.7 10 3 10S6.7 0 3 0Z",
  "M1 2 3 0V10M1 10H5",
  "M.5 2.5C.5-.9 5.5-.9 5.5 2.4Q5.5 4 3.6 6L.5 10H5.5",
  "M.5 1.2C2.1-.9 5.4-.2 5.4 2.3Q5.4 4.8 2.6 4.8C7.7 4.8 5.9 12.6 .4 9",
  "M4.5 10V0L0 7H6",
  "M5.3 0H1L.6 4.7C7.4 1.9 7.1 12.8 .3 9.1",
  "M5.1 .5C1-1.8-1.7 9.8 2.9 10C6.7 10.2 6.6 4 3.2 4Q1.6 4 .7 5.7",
  "M.3 0H5.7L1.7 10",
  "M3 4.7C-.3 4.7-.3 0 3 0S6.3 4.7 3 4.7C-.7 4.7-.7 10 3 10S6.7 4.7 3 4.7Z",
  "M.9 9.5C5 11.8 7.7 .2 3.1 0C-.7-.2-.6 6 2.8 6Q4.4 6 5.3 4.3",
] as const;

function MarkerGlyph({ digits, side }: { digits: string; side: number }) {
  const center = side / 2;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="100%"
      height="100%"
      viewBox={`0 0 ${side} ${side}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {digits ? (
        <>
          <circle
            cx={center}
            cy={center}
            r={center - 1}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {Array.from(digits, (digit, position) => {
            const x = center - 3 + (position - (digits.length - 1) / 2) * 7.5;
            return (
              <path
                key={position}
                transform={`translate(${x} ${center - 5})`}
                d={digitPaths[Number(digit)]}
              />
            );
          })}
        </>
      ) : (
        <path d="M2.5 1.5h7l4 4v9h-11z M9.5 1.5v4h4 M5 8h6 M5 11h4" />
      )}
    </svg>
  );
}

const hitArea: CSSProperties = {
  position: "absolute",
  left: "50%",
  top: "50%",
  transform: "translate(-50%, -50%)",
  width: 44,
  height: 44,
  background: "transparent",
};

/** The caller retains the original text run and owns its selection coordinates. */
export function NoteMarker({
  marker,
  trustedMarker,
  variant = "inline",
  zeroWidth = false,
  "aria-label": ariaLabel,
  onClick,
}: NoteMarkerProps) {
  const number = noteMarkerNumber(marker, trustedMarker);
  const digits = number === null ? "" : String(number);
  const label = ariaLabel ?? (digits ? `注释 ${digits}` : "注释");
  const inline = variant === "inline";
  // Keep digit height stable when the circle has to accommodate two or three digits.
  const side = digits.length === 3 ? 28 : digits.length === 2 ? 22 : 16;
  const size = `max(${side * 0.75}px, ${(side * 0.78) / 16}em)`;
  const glyph = <MarkerGlyph digits={digits} side={side} />;
  const badge: CSSProperties = {
    position: "absolute",
    top: inline ? "-0.36em" : "50%",
    left: "50%",
    transform: "translate(-50%, -50%)",
    width: size,
    height: size,
    color: "inherit",
    font: "inherit",
    lineHeight: 0,
  };
  return (
    <span
      data-note-marker="true"
      data-ps-skip="true"
      style={{
        display: "inline-block",
        position: "relative",
        width: zeroWidth ? 0 : size,
        height: inline ? 0 : size,
        lineHeight: 0,
        verticalAlign: inline ? "0.33em" : "middle",
        color: "var(--reader-note-ink, var(--accent-vermilion-ink))",
        fontFamily: "var(--font-ui, system-ui), sans-serif",
        userSelect: "none",
        WebkitUserSelect: "none",
      }}
    >
      {onClick ? (
        <button
          type="button"
          aria-label={label}
          onClick={onClick}
          style={{
            ...badge,
            minWidth: 0,
            minHeight: 0,
            margin: 0,
            padding: 0,
            border: 0,
            background: "transparent",
            overflow: "visible",
            cursor: "pointer",
            touchAction: "manipulation",
            outlineOffset: 2,
          }}
        >
          {glyph}
          <span aria-hidden="true" style={hitArea} />
        </button>
      ) : (
        <span role="img" aria-label={label} style={badge}>
          {glyph}
        </span>
      )}
    </span>
  );
}
