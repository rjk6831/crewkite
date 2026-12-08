import { type CSSProperties, createElement } from 'react';
import { WIDTH } from './kite-geometry.ts';
import type { KiteMark } from './living-kite.ts';

const path = (points: readonly (readonly [number, number])[]) =>
  `M${points.map((point) => point.join(' ')).join(' ')}Z`;

/** The decorative kite drawing. Assistive tech skips it because the rail names each provider. */
export function LivingKiteSvg({
  mark,
  assembled,
  settled,
}: {
  mark: KiteMark;
  assembled: boolean;
  settled: boolean;
}) {
  const placed = mark.reduced || assembled;
  return createElement(
    'svg',
    {
      className: settled || mark.reduced ? 'living-kite is-settled' : 'living-kite',
      viewBox: `0 0 ${WIDTH} 100`,
      preserveAspectRatio: 'xMidYMid meet',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    mark.slices.map((slice) =>
      createElement('path', {
        key: slice.id,
        className: `living-kite-slice family-${slice.id} is-${slice.role}${placed ? ' is-in' : ''}${placed && slice.tone === 'lit' ? ' is-lit' : ''}`,
        d: path(slice.points),
        style: {
          '--kite-nx': slice.apart[0],
          '--kite-ny': slice.apart[1],
          '--kite-order': slice.order,
        } as CSSProperties,
      }),
    ),
  );
}
