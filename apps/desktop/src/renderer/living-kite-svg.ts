import { type CSSProperties, createElement } from 'react';
import { BRAND_GAP, CROSS, INDIGO_MID, KITE, WIDTH } from './kite-geometry.ts';
import type { KiteMark } from './living-kite.ts';

const path = (points: readonly (readonly [number, number])[]) =>
  `M${points.map((point) => point.join(' ')).join(' ')}Z`;

/** The decorative kite drawing. Assistive tech skips it because the rail names each provider. */
export function LivingKiteSvg({ mark, placed }: { mark: KiteMark; placed: ReadonlySet<string> }) {
  const hairlineIn = mark.hairline && (mark.reduced || (placed.has('google') && placed.has('xai')));
  return createElement(
    'svg',
    {
      className: 'living-kite',
      viewBox: `0 0 ${WIDTH} 100`,
      'aria-hidden': 'true',
      focusable: 'false',
    },
    createElement('path', { className: 'living-kite-outline', d: path(KITE) }),
    mark.slices.map((slice) =>
      createElement('path', {
        key: slice.id,
        className: `living-kite-slice family-${slice.id} is-${slice.fill}${placed.has(slice.id) ? ' is-in' : ''}`,
        d: path(slice.points),
        style: {
          '--kite-share': slice.share ?? 0,
          '--kite-nx': slice.settle?.[0] ?? 0,
          '--kite-ny': slice.settle?.[1] ?? 0,
        } as CSSProperties,
      }),
    ),
    mark.hairline
      ? createElement('line', {
          className: hairlineIn ? 'living-kite-hairline is-in' : 'living-kite-hairline',
          x1: INDIGO_MID[0],
          y1: INDIGO_MID[1],
          x2: CROSS[0],
          y2: CROSS[1],
          strokeWidth: BRAND_GAP,
        })
      : null,
  );
}
