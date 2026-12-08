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

function motionMs(name: string, fallback: number) {
  if (typeof getComputedStyle !== 'function') return fallback;
  const value = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue(name),
  );
  return Number.isFinite(value) ? value : fallback;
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
  const [assembled, setAssembled] = useState(
    () =>
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (reduced) {
      setAssembled(true);
      setSettled(true);
      return;
    }
    setAssembled(false);
    setSettled(false);
    let timer = 0;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        setAssembled(true);
        // The glide plus the last GOAL step. Later connections fade with no stagger.
        timer = window.setTimeout(
          () => setSettled(true),
          motionMs('--motion-kite', 700) + motionMs('--motion-stagger', 80) * 3,
        );
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [reduced]);
  return <LivingKiteSvg mark={mark} assembled={assembled} settled={reduced || settled} />;
}
