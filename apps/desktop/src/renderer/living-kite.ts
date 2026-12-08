import type { ChatFamily } from '@crewkite/contracts';
import {
  AMBER,
  BRAND_GAP,
  CORAL,
  CROSS,
  GOOGLE_HALF,
  GROK_HALF,
  INDIGO,
  insetPolygon,
  type Point,
  TEAL,
} from './kite-geometry.ts';

/** G, O, A, L. The launch staggers in this order. */
export const KITE_ORDER = ['g', 'o', 'a', 'l'] as const;
export type KiteRole = (typeof KITE_ORDER)[number];
export type KiteTone = 'muted' | 'lit';

/** The entrance. The curve's second control sits past 1, so the glide overshoots and settles. */
export const LAUNCH = {
  offset: 0.35,
  staggerMs: 80,
  glideMs: 700,
  stateMs: 240,
  ease: 'cubic-bezier(0.34, 1.36, 0.64, 1)',
  order: KITE_ORDER,
};

/** True only once the window is visible and the first paint has been requested. */
export function launchArmed(visible: boolean, painted: boolean) {
  return visible && painted;
}

export function easeOvershoots(ease: string) {
  return (ease.match(/-?\d+(?:\.\d+)?/g) ?? []).some((value) => Number(value) > 1);
}

/**
 * Gutter in CSS pixels. Sidebar sizes stay at 1px. Taller kites use 3.23% of the height,
 * and the gutter never drops under 1px.
 */
export function gutterCss(heightPx: number) {
  return Math.max(1, (heightPx * BRAND_GAP) / 100);
}

const TILES: readonly { id: ChatFamily; role: KiteRole; points: readonly Point[] }[] = [
  { id: 'google', role: 'g', points: INDIGO },
  { id: 'openai', role: 'o', points: TEAL },
  { id: 'anthropic', role: 'a', points: CORAL },
  { id: 'local', role: 'l', points: AMBER },
];

const TAIL: readonly Point[] = [
  [25.45, 100],
  [33, 124],
  [31, 150],
  [12, 168],
  [2, 178],
  [-6, 184],
  [-10, 190],
];

export type KiteSlice = {
  id: ChatFamily;
  role: KiteRole;
  order: number;
  points: readonly Point[];
  tone: KiteTone;
  /** Unit bisector pointing away from the cross. */
  outward: readonly [number, number];
};

export type KiteMark = {
  ariaHidden: true;
  reduced: boolean;
  split: boolean;
  height: number;
  width: number;
  gutter: number;
  slices: KiteSlice[];
  tail: string;
};

function lit(
  connected: ReadonlySet<ChatFamily>,
  remaining: Partial<Record<ChatFamily, number | null>>,
  id: ChatFamily,
) {
  if (!connected.has(id)) return false;
  const left = remaining[id];
  return typeof left !== 'number' || left > 0;
}

function outward(points: readonly Point[]): readonly [number, number] {
  const center = points.reduce<Point>(
    (sum, point) => [sum[0] + point[0], sum[1] + point[1]],
    [0, 0],
  );
  const dx = center[0] / points.length - CROSS[0];
  const dy = center[1] / points.length - CROSS[1];
  const length = Math.hypot(dx, dy) || 1;
  return [dx / length, dy / length];
}

/**
 * The logo kite in CSS pixels, snapped to the device grid. Every slice is inset by half the
 * gutter, including the two indigo halves when Google and Grok are both connected.
 */
export function livingKite(input: {
  connected: readonly ChatFamily[];
  remaining: Partial<Record<ChatFamily, number | null>>;
  reducedMotion: boolean;
  height: number;
  dpr?: number;
}): KiteMark {
  const height = input.height > 0 ? input.height : 24;
  const dpr = input.dpr && input.dpr > 0 ? input.dpr : 1;
  const scale = height / 100;
  const gutter = gutterCss(height);
  const snap = (value: number) => Math.round(value * dpr) / dpr;
  const toPx = (point: Point): Point => [snap(point[0] * scale), snap(point[1] * scale)];
  const connected = new Set(input.connected);
  const split = connected.has('google') && connected.has('xai');
  const tiles = TILES.flatMap((tile) => {
    if (tile.role !== 'g' || !split) return [tile];
    return [
      { id: 'google' as const, role: 'g' as const, points: GOOGLE_HALF },
      { id: 'xai' as const, role: 'g' as const, points: GROK_HALF },
    ];
  });
  const slices: KiteSlice[] = tiles.map((tile) => {
    const px = tile.points.map(toPx);
    const shrunk = insetPolygon(px, gutter / 2).map(
      (point) => [snap(point[0]), snap(point[1])] as Point,
    );
    const on =
      tile.role === 'g' && !split
        ? lit(connected, input.remaining, 'google') || lit(connected, input.remaining, 'xai')
        : lit(connected, input.remaining, tile.id);
    return {
      id: tile.id,
      role: tile.role,
      order: KITE_ORDER.indexOf(tile.role),
      points: shrunk,
      tone: on ? 'lit' : 'muted',
      outward: outward(tile.points),
    };
  });
  const tailPx = TAIL.map(toPx);
  const [start, ...rest] = tailPx;
  const tail = `M${start[0]} ${start[1]} C${rest.map((point) => point.join(' ')).join(' ')}`;
  return {
    ariaHidden: true,
    reduced: input.reducedMotion,
    split,
    height,
    width: snap(scale * 80.73),
    gutter,
    slices,
    tail,
  };
}
