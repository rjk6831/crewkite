import type { WorkspaceState } from '@crewkite/contracts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type KiteSlice, LAUNCH, livingKite } from './living-kite.ts';
import { LivingKiteSvg } from './living-kite-svg.ts';
import { familyModel } from './settings/preferences.ts';
import { useCatalog, useClock } from './settings/use-catalog.ts';
import type { ThreadSource } from './thread/commands.ts';
import { railConnected, railFamilies, tightest } from './usage-presentation.ts';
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

function readToken(name: string) {
  if (typeof getComputedStyle !== 'function') return '';
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function readEase() {
  return readToken('--motion-kite-ease') || LAUNCH.ease;
}

function readNumber(name: string, fallback: number) {
  const value = Number.parseFloat(readToken(name));
  return Number.isFinite(value) ? value : fallback;
}

function readMs(name: string, fallback: number) {
  const raw = readToken(name);
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) return fallback;
  // Computed time values may come back in seconds, so 700ms can be read as 0.7s.
  return raw.endsWith('ms') ? value : value * 1000;
}

/** Where a slice starts its glide: pushed out from the cross by the launch offset. */
function startOffset(slice: KiteSlice, height: number) {
  const distance = LAUNCH.offset * height;
  return `translate(${slice.outward[0] * distance}px, ${slice.outward[1] * distance}px)`;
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
    remaining: Object.fromEntries(present.map((row) => [row.family, tightest(row)])),
    height: KITE_HEIGHT,
    dpr,
  });
  const root = useRef<HTMLSpanElement>(null);
  const played = useRef(false);
  const tones = useRef(new Map<string, string>());
  const latest = useRef(mark);
  latest.current = mark;
  const signature = mark.slices.map((slice) => `${slice.id}:${slice.tone}`).join(',');
  // A layout effect starts the glide before the first paint, so the assembled kite never shows
  // for a frame before it launches.
  useLayoutEffect(() => {
    const host = root.current;
    played.current = false;
    if (!host || reduced) return;
    let frame = 0;
    let armed = false;
    const play = () => {
      if (document.hidden || played.current) return;
      played.current = true;
      const ease = readEase();
      const glide = readMs('--motion-kite', LAUNCH.glideMs);
      const stagger = readMs('--motion-stagger', LAUNCH.staggerMs);
      const state = readMs('--motion-state', LAUNCH.stateMs);
      const muted = readNumber('--kite-muted', LAUNCH.muted);
      const litOpacity = readNumber('--kite-lit', LAUNCH.lit);
      tones.current = new Map();
      for (const slice of host.querySelectorAll<SVGPathElement>('.living-kite-slice')) {
        const order = Number(slice.dataset.order ?? 0);
        const shape = latest.current.slices.find((item) => item.id === slice.dataset.id);
        tones.current.set(slice.dataset.id ?? '', slice.dataset.tone ?? '');
        if (shape) {
          slice.animate(
            [{ transform: startOffset(shape, latest.current.height) }, { transform: 'none' }],
            { duration: glide, delay: order * stagger, easing: ease, fill: 'both' },
          );
        }
        if (slice.dataset.tone === 'lit') {
          // The brighten starts as the glide settles and is finished by 1100ms for the last slice.
          slice.animate([{ opacity: muted }, { opacity: litOpacity }], {
            duration: state,
            delay: order * stagger + glide - stagger,
            easing: 'ease-out',
            fill: 'both',
          });
        }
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
  // A slice whose tone changed after the entrance fades to its new opacity. A slice that
  // appears later sits in place at its token opacity.
  useEffect(() => {
    const host = root.current;
    if (!host || reduced || !played.current || signature.length === 0) return;
    const state = readMs('--motion-state', LAUNCH.stateMs);
    const muted = readNumber('--kite-muted', LAUNCH.muted);
    const litOpacity = readNumber('--kite-lit', LAUNCH.lit);
    for (const slice of host.querySelectorAll<SVGPathElement>('.living-kite-slice')) {
      const id = slice.dataset.id ?? '';
      const tone = slice.dataset.tone ?? '';
      const before = tones.current.get(id);
      tones.current.set(id, tone);
      if (before === undefined || before === tone) continue;
      const lit = tone === 'lit';
      slice.animate(
        [{ opacity: lit ? muted : litOpacity }, { opacity: lit ? litOpacity : muted }],
        { duration: state, easing: 'ease-out', fill: 'both' },
      );
    }
  }, [signature, reduced]);
  return (
    <span ref={root} className="brand-logo">
      <WordmarkSvg tailVisible={reduced} />
      <span className="living-kite-host" style={{ left: KITE_AT[0], top: KITE_AT[1] }}>
        <LivingKiteSvg mark={mark} />
      </span>
    </span>
  );
}
