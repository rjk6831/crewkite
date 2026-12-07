import type { WorkspaceState } from '@crewkite/contracts';
import { useEffect, useState } from 'react';
import { BRAND_GAP, CROSS, INDIGO_MID, KITE, WIDTH } from './kite-geometry.ts';
import { livingKite } from './living-kite.ts';
import { familyModel } from './settings/preferences.ts';
import { useCatalog, useClock } from './settings/use-catalog.ts';
import type { ThreadSource } from './thread/commands.ts';
import { type RailFamily, railFamilies } from './usage-presentation.ts';
import './living-kite.css';

const path = (points: readonly (readonly [number, number])[]) =>
  `M${points.map((point) => point.join(' ')).join(' ')}Z`;

function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () =>
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const apply = () => setReduced(media.matches);
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, []);
  return reduced;
}

function tightestLeft(row: RailFamily): number | null {
  const values = row.bars.flatMap((bar) => (bar.percent === null ? [] : [bar.percent]));
  if (values.length === 0) return null;
  return Math.min(...values);
}

const onRail = (row: RailFamily) => !row.needsConnect && !row.unavailable && !row.setUp;

/** The logo kite. It is decorative. The rail names each provider. */
export function BrandKite({
  source,
  header,
}: {
  source: ThreadSource | undefined;
  header: WorkspaceState | null | undefined;
}) {
  const { catalog } = useCatalog(source, header ?? null);
  const now = useClock(null, 30_000);
  const rows = railFamilies(catalog, now, {
    modelFor: (entry) => familyModel(entry),
    hardware: header?.localHardware,
    localSetup: header?.localSetup ?? null,
  });
  const reduced = useReducedMotion();
  const present = rows.filter(onRail);
  const mark = livingKite({
    connected: present.map((row) => row.family),
    remaining: Object.fromEntries(present.map((row) => [row.family, tightestLeft(row)])),
    reducedMotion: reduced,
  });
  const ids = mark.slices.map((slice) => slice.id).join(',');
  const [placed, setPlaced] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const next = new Set(ids.split(',').filter((id) => id.length > 0));
    if (reduced) {
      setPlaced(next);
      return;
    }
    const frame = requestAnimationFrame(() => setPlaced(next));
    return () => cancelAnimationFrame(frame);
  }, [ids, reduced]);
  const hairlineIn = mark.hairline && (reduced || (placed.has('google') && placed.has('xai')));
  return (
    <svg className="living-kite" viewBox={`0 0 ${WIDTH} 100`} aria-hidden="true" focusable="false">
      <path className="living-kite-outline" d={path(KITE)} />
      {mark.slices.map((slice) => (
        <path
          key={slice.id}
          className={`living-kite-slice family-${slice.id} is-${slice.fill}${placed.has(slice.id) ? ' is-in' : ''}`}
          d={path(slice.points)}
          style={{
            ['--kite-share' as string]: slice.share ?? 0,
            ['--kite-nx' as string]: slice.settle?.[0] ?? 0,
            ['--kite-ny' as string]: slice.settle?.[1] ?? 0,
          }}
        />
      ))}
      {mark.hairline && (
        <line
          className={hairlineIn ? 'living-kite-hairline is-in' : 'living-kite-hairline'}
          x1={INDIGO_MID[0]}
          y1={INDIGO_MID[1]}
          x2={CROSS[0]}
          y2={CROSS[1]}
          strokeWidth={BRAND_GAP}
        />
      )}
    </svg>
  );
}
