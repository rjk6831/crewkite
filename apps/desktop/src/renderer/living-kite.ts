import type { ChatFamily } from '@crewkite/contracts';
import {
  AMBER,
  CORAL,
  CROSS,
  GOOGLE_HALF,
  GROK_HALF,
  INDIGO,
  type Point,
  TEAL,
} from './kite-geometry.ts';

const SLICE_ORDER = ['google', 'xai', 'openai', 'anthropic', 'local'] as const;

const WHOLE: Record<ChatFamily, readonly Point[]> = {
  google: INDIGO,
  xai: INDIGO,
  openai: TEAL,
  anthropic: CORAL,
  local: AMBER,
};

export type KiteFill = 'full' | 'unread' | 'limited';

export type KiteSlice = {
  id: ChatFamily;
  points: readonly Point[];
  fill: KiteFill;
  /** Share of the limit still left, from 0 to 1. Null when the fill is not a limit. */
  share: number | null;
  /** Unit step toward the cross for the entrance. Null when motion is reduced. */
  settle: readonly [number, number] | null;
};

export type KiteMark = {
  ariaHidden: true;
  reduced: boolean;
  hairline: boolean;
  slices: KiteSlice[];
};

function shareOf(percent: number): number {
  const clamped = Math.min(100, Math.max(0, percent));
  return clamped / 100;
}

function settle(points: readonly Point[], reduced: boolean): readonly [number, number] | null {
  if (reduced) return null;
  const origin = points.reduce<Point>(
    (sum, point) => [sum[0] + point[0], sum[1] + point[1]],
    [0, 0],
  );
  const from: Point = [origin[0] / points.length, origin[1] / points.length];
  const dx = CROSS[0] - from[0];
  const dy = CROSS[1] - from[1];
  const length = Math.hypot(dx, dy) || 1;
  return [dx / length, dy / length];
}

/**
 * The logo kite. A slice exists only while its provider is connected. Google and Grok share the
 * blue triangle, and it splits only when both are connected. A missing reading is its own fill.
 */
export function livingKite(input: {
  connected: readonly ChatFamily[];
  /** Tightest percent left. Null is a connected provider with no current reading. */
  remaining: Partial<Record<ChatFamily, number | null>>;
  reducedMotion: boolean;
}): KiteMark {
  const connected = new Set(input.connected);
  const split = connected.has('google') && connected.has('xai');
  const slices: KiteSlice[] = [];
  for (const id of SLICE_ORDER) {
    if (!connected.has(id)) continue;
    const points =
      id === 'google' && split ? GOOGLE_HALF : id === 'xai' && split ? GROK_HALF : WHOLE[id];
    const reported = input.remaining[id];
    const metered = id !== 'local';
    const fill: KiteFill = !metered ? 'full' : typeof reported === 'number' ? 'limited' : 'unread';
    slices.push({
      id,
      points,
      fill,
      share: fill === 'limited' && typeof reported === 'number' ? shareOf(reported) : null,
      settle: settle(points, input.reducedMotion),
    });
  }
  return {
    ariaHidden: true,
    reduced: input.reducedMotion,
    hairline: split,
    slices,
  };
}
