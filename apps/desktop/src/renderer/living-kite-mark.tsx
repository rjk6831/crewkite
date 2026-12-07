import type { WorkspaceState } from '@crewkite/contracts';
import { useEffect, useState } from 'react';
import { livingKite } from './living-kite.ts';
import { LivingKiteSvg } from './living-kite-svg.ts';
import { familyModel } from './settings/preferences.ts';
import { useCatalog, useClock } from './settings/use-catalog.ts';
import type { ThreadSource } from './thread/commands.ts';
import { type RailFamily, railConnected, railFamilies } from './usage-presentation.ts';
import './living-kite.css';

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
  const present = rows.filter(railConnected);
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
  return <LivingKiteSvg mark={mark} placed={placed} />;
}
