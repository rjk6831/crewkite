// Kite corners and the divider crossing, measured from the wordmark and scaled to a height of
// 100. The spine leans left and the right corner sits lower than the left one. The context gauge
// and the living logo read this one table.
export type Point = readonly [number, number];

export const TOP: Point = [55.23, 0];
export const RIGHT: Point = [80.73, 55.34];
export const BOTTOM: Point = [25.45, 100];
export const LEFT: Point = [0, 34.59];
export const CROSS: Point = [41.22, 45.21];
export const KITE = [TOP, RIGHT, BOTTOM, LEFT] as const;
export const WIDTH = RIGHT[0];
// The wordmark separates its tiles with a gap 3.23% of the kite's height.
export const BRAND_GAP = 3.23;

export const INDIGO = [LEFT, TOP, CROSS] as const;
export const AMBER = [TOP, RIGHT, CROSS] as const;
export const CORAL = [RIGHT, BOTTOM, CROSS] as const;
export const TEAL = [BOTTOM, LEFT, CROSS] as const;

/** The point that splits the blue slice from LEFT-TOP into the two G halves. */
export const INDIGO_MID: Point = [(LEFT[0] + TOP[0]) / 2, (LEFT[1] + TOP[1]) / 2];
export const GOOGLE_HALF = [LEFT, INDIGO_MID, CROSS] as const;
export const GROK_HALF = [INDIGO_MID, TOP, CROSS] as const;

/** Pull every edge of a slice inward by `distance`, so neighboring slices open a gutter. */
export function insetPolygon(points: readonly Point[], distance: number): Point[] {
  const n = points.length;
  if (n < 3 || distance <= 0) return points.map((point) => [point[0], point[1]]);
  let area = 0;
  for (let index = 0; index < n; index += 1) {
    const next = points[(index + 1) % n];
    area += points[index][0] * next[1] - next[0] * points[index][1];
  }
  const turn = area >= 0 ? 1 : -1;
  const edges = points.map((start, index) => {
    const end = points[(index + 1) % n];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const length = Math.hypot(dx, dy) || 1;
    const nx = (-dy / length) * turn;
    const ny = (dx / length) * turn;
    return {
      ox: start[0] + nx * distance,
      oy: start[1] + ny * distance,
      dx,
      dy,
    };
  });
  return edges.map((edge, index) => {
    const next = edges[(index + 1) % n];
    const det = edge.dx * next.dy - edge.dy * next.dx;
    if (Math.abs(det) < 1e-6) return [edge.ox, edge.oy] as Point;
    const t = ((next.ox - edge.ox) * next.dy - (next.oy - edge.oy) * next.dx) / det;
    return [edge.ox + edge.dx * t, edge.oy + edge.dy * t] as Point;
  });
}

/** The string under the kite, in the same height-100 space as the slices. It meets the bottom tip. */
export const TAIL = 'M25.45 100 C33 124 31 150 12 168 C2 178 -6 184 -10 190';
