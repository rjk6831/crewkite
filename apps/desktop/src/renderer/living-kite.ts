import type { ChatFamily } from '@crewkite/contracts';
import { AMBER, CORAL, CROSS, INDIGO, indigoHalves, type Point, TEAL } from './kite-geometry.ts';

/**
 * The main wordmark keeps 5.1px of background between the solid indigo and amber
 * tiles. BRAND_GAP is 3.23 percent of the kite height, so on the 50px sidebar logo
 * that gutter is 0.73 CSS px. A 2 CSS px gap still rasterizes as one empty pixel
 * on the diagonal, which reads as a hairline. The split uses 3 CSS px so the
 * sidebar shows through as a band: 3 device px at 1x and 6 at 2x. The kite box
 * is 49.1 percent of the logo.
 */
export const WORDMARK_TILE_GAP_SRC = 5.1;
export const WORDMARK_SRC_HEIGHT = 348;
export const LOGO_CSS_PX = 50;
export const KITE_BOX_RATIO = 0.491;
export const TILE_GAP_CSS = (WORDMARK_TILE_GAP_SRC * LOGO_CSS_PX) / WORDMARK_SRC_HEIGHT;
export const SPLIT_GAP_CSS = 3;
export const KITE_BOX_CSS = LOGO_CSS_PX * KITE_BOX_RATIO;
export const SPLIT_GAP = (SPLIT_GAP_CSS * 100) / KITE_BOX_CSS;

/** G, O, A, L. The launch staggers in this order. */
export const KITE_ORDER = ['g', 'o', 'a', 'l'] as const;
export type KiteRole = (typeof KITE_ORDER)[number];
export type KiteTone = 'muted' | 'lit';

export type KiteSlice = {
  id: ChatFamily;
  role: KiteRole;
  /** Stagger step in GOAL order. Both indigo halves share the G step. */
  order: number;
  points: readonly Point[];
  tone: KiteTone;
  /** Unit step away from the cross for the launch glide. */
  apart: readonly [number, number];
};

export type KiteMark = {
  ariaHidden: true;
  reduced: boolean;
  split: boolean;
  slices: KiteSlice[];
};

const TILES: readonly { id: ChatFamily; role: KiteRole; points: readonly Point[] }[] = [
  { id: 'google', role: 'g', points: INDIGO },
  { id: 'openai', role: 'o', points: TEAL },
  { id: 'anthropic', role: 'a', points: CORAL },
  { id: 'local', role: 'l', points: AMBER },
];

function apart(points: readonly Point[]): readonly [number, number] {
  const origin = points.reduce<Point>(
    (sum, point) => [sum[0] + point[0], sum[1] + point[1]],
    [0, 0],
  );
  const from: Point = [origin[0] / points.length, origin[1] / points.length];
  const dx = from[0] - CROSS[0];
  const dy = from[1] - CROSS[1];
  const length = Math.hypot(dx, dy) || 1;
  return [Number((dx / length).toFixed(4)), Number((dy / length).toFixed(4))];
}

/** Connected and not emptied. A missing reading is connected, not a limit. */
function lit(
  connected: ReadonlySet<ChatFamily>,
  remaining: Partial<Record<ChatFamily, number | null>>,
  id: ChatFamily,
) {
  if (!connected.has(id)) return false;
  const left = remaining[id];
  return typeof left !== 'number' || left > 0;
}

/**
 * The logo kite. All four brand slices are always drawn. A slice is lit while its provider is
 * connected and still has allowance, and muted otherwise. Google and Grok share the indigo slice
 * until both are connected, and then it opens by the wordmark's tile gap.
 */
export function livingKite(input: {
  connected: readonly ChatFamily[];
  /** Tightest percent left. Null is a connected provider with no current reading. */
  remaining: Partial<Record<ChatFamily, number | null>>;
  reducedMotion: boolean;
}): KiteMark {
  const connected = new Set(input.connected);
  const split = connected.has('google') && connected.has('xai');
  const halves = split ? indigoHalves(SPLIT_GAP) : null;
  const tiles = TILES.flatMap((tile) => {
    if (tile.role !== 'g' || !halves) return [tile];
    return [
      { id: 'google' as const, role: 'g' as const, points: halves.google },
      { id: 'xai' as const, role: 'g' as const, points: halves.grok },
    ];
  });
  const slices: KiteSlice[] = tiles.map((tile) => {
    const on =
      tile.role === 'g' && !split
        ? lit(connected, input.remaining, 'google') || lit(connected, input.remaining, 'xai')
        : lit(connected, input.remaining, tile.id);
    return {
      id: tile.id,
      role: tile.role,
      order: KITE_ORDER.indexOf(tile.role),
      points: tile.points,
      tone: on ? 'lit' : 'muted',
      apart: apart(tile.points),
    };
  });
  return { ariaHidden: true, reduced: input.reducedMotion, split, slices };
}
