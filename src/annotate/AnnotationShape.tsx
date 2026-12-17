// SPDX-License-Identifier: GPL-3.0-or-later
// Annotation geometry drawn as SVG in page points: the live preview while a
// tool drags, and an annotation following a move or resize until the page
// re-renders with the new revision. Mirrors the engine's appearances closely
// enough to show what will land; the page bitmap is the real result.
import type { Annotation, Point, Quad, Rect } from "../lib/api/types";
import { arrowHead, mapPoint, quadPolygon } from "./geometry";
import { colorCss } from "./tools";
import { DEFAULT_STYLES } from "./tools";

const points = (list: readonly Point[]) => list.map((p) => `${round(p.x)},${round(p.y)}`).join(" ");

function round(value: number) {
  return Math.round(value * 100) / 100;
}

export interface ShapeProps {
  annotation: Pick<
    Annotation,
    "subtype" | "rect" | "color" | "opacity" | "strokeWidth" | "quads" | "inkPaths" | "line" | "lineEndings" | "contents" | "fontSize"
  >;
  /** Where the annotation is drawn; its points stretch from annotation.rect. */
  to?: Rect;
  /** Image for a stamp being placed. */
  image?: string;
}

function midpoint(p: Point, q: Point): Point {
  return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
}

function squiggle([tl, , bl, br]: Quad, width: number) {
  const length = Math.hypot(br.x - bl.x, br.y - bl.y);
  const n = Math.max(2, Math.min(400, Math.ceil(length / 2)));
  const height = Math.max(1, Math.hypot(tl.x - bl.x, tl.y - bl.y));
  const wave = Math.max(width * 2, 2) / height;
  const path: Point[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const w = i % 2 === 0 ? 0 : wave;
    path.push({
      x: bl.x + (br.x - bl.x) * t + (tl.x - bl.x) * w,
      y: bl.y + (br.y - bl.y) * t + (tl.y - bl.y) * w,
    });
  }
  return path;
}

export function AnnotationShape({ annotation: a, to, image }: ShapeProps) {
  const target = to ?? a.rect;
  const map = (p: Point) => mapPoint(p, a.rect, target);
  const color = colorCss(a.color ?? DEFAULT_STYLES.note.color);
  const width = a.strokeWidth ?? 1;
  const common = {
    stroke: color,
    strokeWidth: width,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    fill: "none",
  };
  const opacity = a.opacity ?? 1;
  const quads = (a.quads ?? []).map((quad) => quad.map(map) as Quad);
  switch (a.subtype) {
    case "Highlight":
      return (
        <g opacity={opacity} style={{ mixBlendMode: "multiply" }}>
          {quads.map((quad, i) => (
            <polygon key={i} points={points(quadPolygon(quad))} fill={color} />
          ))}
        </g>
      );
    case "Underline":
      return (
        <g opacity={opacity}>
          {quads.map((q, i) => (
            <polyline key={i} points={points([q[2], q[3]])} {...common} />
          ))}
        </g>
      );
    case "StrikeOut":
      return (
        <g opacity={opacity}>
          {quads.map((q, i) => (
            <polyline key={i} points={points([midpoint(q[0], q[2]), midpoint(q[1], q[3])])} {...common} />
          ))}
        </g>
      );
    case "Squiggly":
      return (
        <g opacity={opacity}>
          {quads.map((q, i) => (
            <polyline key={i} points={points(squiggle(q, width))} {...common} />
          ))}
        </g>
      );
    case "Ink":
      return (
        <g opacity={opacity}>
          {(a.inkPaths ?? []).map((path, i) => (
            <polyline key={i} points={points(path.map(map))} {...common} />
          ))}
        </g>
      );
    case "Square": {
      const inset = Math.min(width, target.width, target.height) / 2;
      return (
        <rect
          x={target.x + inset}
          y={target.y + inset}
          width={Math.max(0, target.width - 2 * inset)}
          height={Math.max(0, target.height - 2 * inset)}
          opacity={opacity}
          {...common}
        />
      );
    }
    case "Circle": {
      const inset = Math.min(width, target.width, target.height) / 2;
      return (
        <ellipse
          cx={target.x + target.width / 2}
          cy={target.y + target.height / 2}
          rx={Math.max(0, target.width / 2 - inset)}
          ry={Math.max(0, target.height / 2 - inset)}
          opacity={opacity}
          {...common}
        />
      );
    }
    case "Line": {
      if (!a.line) return null;
      const [p, q] = a.line.map(map) as [Point, Point];
      const endings = a.lineEndings ?? ["None", "None"];
      return (
        <g opacity={opacity}>
          <polyline points={points([p, q])} {...common} />
          {endings[0] !== "None" && <polyline points={points([arrowHead(p, q, width)[0], p, arrowHead(p, q, width)[1]])} {...common} />}
          {endings[1] !== "None" && <polyline points={points([arrowHead(q, p, width)[0], q, arrowHead(q, p, width)[1]])} {...common} />}
        </g>
      );
    }
    case "FreeText": {
      const size = a.fontSize ?? 12;
      const lines = (a.contents ?? "").split(/\r?\n/);
      return (
        <text
          x={target.x + 2}
          y={target.y + size}
          fontSize={size}
          fill={color}
          style={{ fontFamily: 'Arial, "Liberation Sans", Helvetica, sans-serif', whiteSpace: "pre" }}
        >
          {lines.map((line, i) => (
            <tspan key={i} x={target.x + 2} dy={i === 0 ? 0 : size * 1.2}>
              {line}
            </tspan>
          ))}
        </text>
      );
    }
    case "Text":
      return (
        <g opacity={opacity}>
          <rect
            x={target.x + target.width * 0.03}
            y={target.y + target.height * 0.03}
            width={target.width * 0.94}
            height={target.height * 0.94}
            fill={color}
          />
          <polyline
            points={points([
              { x: target.x + target.width * 0.18, y: target.y + target.height * 0.3 },
              { x: target.x + target.width * 0.82, y: target.y + target.height * 0.3 },
            ])}
            stroke="white"
            strokeWidth={target.width * 0.04}
          />
        </g>
      );
    case "Stamp":
      if (image) {
        return (
          <image href={image} x={target.x} y={target.y} width={target.width} height={target.height} preserveAspectRatio="none" />
        );
      }
      return null;
    default:
      return null;
  }
}
