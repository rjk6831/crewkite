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
