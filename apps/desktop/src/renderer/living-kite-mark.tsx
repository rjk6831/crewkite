import type { WorkspaceState } from '@crewkite/contracts';
import { useEffect, useRef, useState } from 'react';
import { LAUNCH, launchArmed, livingKite } from './living-kite.ts';
import { LivingKiteSvg } from './living-kite-svg.ts';
import { familyModel } from './settings/preferences.ts';
import { useCatalog, useClock } from './settings/use-catalog.ts';
import type { ThreadSource } from './thread/commands.ts';
import { type RailFamily, railConnected, railFamilies } from './usage-presentation.ts';
import { KITE_AT, WordmarkSvg } from './wordmark.ts';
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

function readEase() {
  if (typeof getComputedStyle !== 'function') return LAUNCH.ease;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--motion-kite-ease')
    .trim();
  return value || LAUNCH.ease;
}

function readMs(name: string, fallback: number) {
  if (typeof getComputedStyle !== 'function') return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) return fallback;
  // Computed time values come back in seconds, so 700ms is read as 0.7s.
  return raw.endsWith('ms') ? value : value * 1000;
}

/** The logo kite is 24px tall in the sidebar, the master's proportion to the letters. */
const KITE_HEIGHT = 24;

/** The wordmark with the live kite on it. It is decorative. The rail names each provider. */
export function BrandLogo({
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
  const dpr = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const mark = livingKite({
    connected: present.map((row) => row.family),
    remaining: Object.fromEntries(present.map((row) => [row.family, tightestLeft(row)])),
    reducedMotion: reduced,
    height: KITE_HEIGHT,
    dpr,
  });
  const root = useRef<HTMLSpanElement>(null);
  const played = useRef(false);
  const signature = mark.slices.map((slice) => `${slice.id}:${slice.tone}`).join(',');
  useEffect(() => {
    const host = root.current;
    played.current = false;
    if (!host || reduced) return;
    let frame = 0;
    let armed = false;
    const play = () => {
      if (!launchArmed(!document.hidden, true) || played.current) return;
      played.current = true;
      const ease = readEase();
      const glide = readMs('--motion-kite', LAUNCH.glideMs);
      const stagger = readMs('--motion-stagger', LAUNCH.staggerMs);
      const state = readMs('--motion-state', LAUNCH.stateMs);
      for (const slice of host.querySelectorAll<SVGPathElement>('.living-kite-slice')) {
        const order = Number(slice.dataset.order ?? 0);
        const from = slice.style.transform;
        slice.animate([{ transform: from }, { transform: 'translate(0px, 0px)' }], {
          duration: glide,
          delay: order * stagger,
          easing: ease,
          fill: 'both',
        });
        if (slice.dataset.tone === 'lit') {
          // The brighten starts as the glide settles and is finished by 1100ms for the last slice.
          slice.animate([{ opacity: 0.6 }, { opacity: 1 }], {
            duration: state,
            delay: order * stagger + glide - stagger,
            easing: 'ease-out',
            fill: 'both',
          });
        }
        slice.style.transform = '';
      }
      const tail = host.querySelector<SVGPathElement>('.living-kite-tail');
      // The tail stays invisible until the last slice starts, then fades in with that slice.
      const hold = 3 * stagger;
      const total = hold + glide;
      tail?.animate(
        [
          { opacity: 0, offset: 0, easing: 'linear' },
          { opacity: 0, offset: hold / total, easing: 'ease-out' },
          { opacity: 1, offset: 1 },
        ],
        { duration: total, fill: 'both' },
      );
    };
    const schedule = () => {
      if (armed || document.hidden) return;
      armed = true;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(play);
      });
    };
    schedule();
    const onShow = () => {
      if (!document.hidden) schedule();
    };
    document.addEventListener('visibilitychange', onShow);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [reduced]);
  // A provider that connects after the entrance brightens in place.
  useEffect(() => {
    const host = root.current;
    if (!host || reduced || !played.current || signature.length === 0) return;
    const state = readMs('--motion-state', LAUNCH.stateMs);
    for (const slice of host.querySelectorAll<SVGPathElement>('.living-kite-slice')) {
      const lit = slice.dataset.tone === 'lit';
      const running = slice.getAnimations().some((animation) => animation.playState === 'running');
      if (running) continue;
      slice.animate([{ opacity: lit ? 0.6 : 1 }, { opacity: lit ? 1 : 0.6 }], {
        duration: state,
        easing: 'ease-out',
        fill: 'both',
      });
    }
  }, [signature, reduced]);
  return (
    <span ref={root} className="brand-logo">
      <WordmarkSvg tailVisible={reduced} />
      <span className="living-kite-host" style={{ left: KITE_AT[0], top: KITE_AT[1] }}>
        <LivingKiteSvg mark={mark} reduced={reduced} />
      </span>
    </span>
  );
}
