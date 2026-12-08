import { type CSSProperties, createElement } from 'react';
import { type KiteMark, LAUNCH } from './living-kite.ts';

const path = (points: readonly (readonly [number, number])[]) =>
  `M${points.map((point) => point.join(' ')).join(' ')}Z`;

/** The decorative kite. Assistive tech skips it because the rail names each provider. */
export function LivingKiteSvg({ mark, reduced }: { mark: KiteMark; reduced: boolean }) {
  const shift = (slice: KiteMark['slices'][number]) => {
    const distance = LAUNCH.offset * mark.height;
    return `translate(${slice.outward[0] * distance}px, ${slice.outward[1] * distance}px)`;
  };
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
        'data-order': String(slice.order),
        'data-tone': slice.tone,
        d: path(slice.points),
        style: reduced ? undefined : { transform: shift(slice) },
      }),
    ),
    createElement('path', {
      className: 'living-kite-tail',
      d: mark.tail,
      strokeWidth: Math.max(1, mark.height * 0.0407),
      style: reduced ? { opacity: 1 } : { opacity: 0 },
    }),
  );
}
