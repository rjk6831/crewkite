import { type CSSProperties, createElement } from 'react';
import type { KiteMark } from './living-kite.ts';

const path = (points: readonly (readonly [number, number])[]) =>
  `M${points.map((point) => point.join(' ')).join(' ')}Z`;

/** The decorative kite. Assistive tech skips it because the rail names each provider. */
export function LivingKiteSvg({ mark }: { mark: KiteMark }) {
  return createElement(
    'svg',
    {
      className: 'living-kite',
      viewBox: `0 0 ${mark.width} ${mark.height}`,
      width: mark.width,
      height: mark.height,
      style: { '--kite-size': `${mark.height}px` } as CSSProperties,
      'aria-hidden': 'true',
      focusable: 'false',
    },
    mark.slices.map((slice) =>
      createElement('path', {
        key: slice.id,
        className: `living-kite-slice family-${slice.id} is-${slice.role}${slice.tone === 'lit' ? ' is-lit' : ''}`,
        'data-id': slice.id,
        'data-order': String(slice.order),
        'data-tone': slice.tone,
        d: path(slice.points),
      }),
    ),
  );
}
