import type { GraphGap } from '@crewkite/contracts';
import {
  type GraphLayout,
  type GraphStep,
  type PlacedStep,
  wrapStepDetail,
} from './graph-chart.ts';

type PreviewStep = Omit<GraphStep<string>, 'perSlice'>;

type Preview = {
  rows: readonly (readonly PreviewStep[])[];
  loop?: { from: string; to: string; label: string };
};

/** Each row leads to the next. Steps in the same row run in parallel. */
const PREVIEWS: Record<GraphGap, Preview> = {
  'stage-gates': {
    rows: [
      [
        {
          id: 'first-stage',
          title: 'Stage 1',
          short: 'Stage 1',
          kind: 'turn',
          detail: 'The builder takes the first fixed stage. This example has two stages.',
        },
      ],
      [
        {
          id: 'first-gate',
          title: 'Stage 1 checks',
          short: 'Stage 1 checks',
          kind: 'check',
          detail: 'The checks assigned to the first stage must pass before Stage 2 starts.',
        },
      ],
      [
        {
          id: 'second-stage',
          title: 'Stage 2',
          short: 'Stage 2',
          kind: 'turn',
          detail: 'The builder takes the next fixed stage.',
        },
      ],
      [
        {
          id: 'second-gate',
          title: 'Stage 2 checks',
          short: 'Stage 2 checks',
          kind: 'check',
          detail: 'The checks assigned to the final stage must pass to complete the pipeline.',
        },
      ],
    ],
  },
  'parallel-reviewers': {
    rows: [
      [
        {
          id: 'build',
          title: 'Build',
          short: 'Build',
          kind: 'turn',
          detail: 'The builder prepares one slice for review.',
        },
      ],
      [
        {
          id: 'security',
          title: 'Security review',
          short: 'Security review',
          kind: 'turn',
          detail: 'One reviewer reads the slice for security findings.',
        },
        {
          id: 'style',
          title: 'Style review',
          short: 'Style review',
          kind: 'turn',
          detail: 'One reviewer checks the same slice for style at the same time.',
        },
        {
          id: 'tests',
          title: 'Test review',
          short: 'Test review',
          kind: 'turn',
          detail: 'One reviewer reads the same slice for test gaps at the same time.',
        },
      ],
      [
        {
          id: 'report',
          title: 'Merge findings',
          short: 'Merge findings',
          kind: 'effect',
          detail: 'The three reviews come together in one report.',
        },
      ],
    ],
  },
  'feature-list': {
    rows: [
      [
        {
          id: 'features',
          title: 'Record features',
          short: 'Features',
          kind: 'effect',
          detail:
            'The saved loop defines the feature list. The controller records each attempt and its verification.',
        },
      ],
      [
        {
          id: 'next',
          title: 'Choose a feature',
          short: 'Next feature',
          kind: 'effect',
          detail:
            'Take the next feature without a verified candidate. A dependency waits for acceptance at project HEAD.',
        },
      ],
      [
        {
          id: 'work',
          title: 'Build one feature',
          short: 'Build',
          kind: 'turn',
          detail: 'The builder works on that feature in an isolated copy.',
        },
      ],
      [
        {
          id: 'checks',
          title: 'Check the feature',
          short: 'Checks',
          kind: 'check',
          detail:
            "Run the feature's declared checks on the slice and on what merged into the thread copy.",
        },
      ],
      [
        {
          id: 'progress',
          title: 'Record progress',
          short: 'Progress',
          kind: 'effect',
          detail:
            'The candidate is verified only when its declared checks pass on the merged tree.',
        },
      ],
    ],
    loop: { from: 'progress', to: 'next', label: 'Next loop run' },
  },
};

/** A catalog pattern drawn from its intended shape, with no run state or turn estimate. */
export function catalogPreview(gap: GraphGap, size: GraphLayout['size']): GraphLayout<string> {
  const { rows, loop } = PREVIEWS[gap];
  const full = size === 'full';
  const pad = 16;
  const gapAlong = full ? 30 : 28;
  const lanes = Math.max(...rows.map((row) => row.length));
  const w = full ? (lanes === 1 ? 320 : 180) : 112;
  const h = 48;
  const crossSize = full ? w : h;
  const crossGap = 12;
  const cross = lanes * crossSize + (lanes - 1) * crossGap;
  let along = pad;
  const placed = rows.map((row) => {
    const wrapped = row.map((step) =>
      full ? wrapStepDetail(step.detail, Math.floor(w / 7) - 3) : [],
    );
    const height = full ? 42 + 16 * Math.max(...wrapped.map((lines) => lines.length)) : h;
    const offset = pad + ((lanes - row.length) * (crossSize + crossGap)) / 2;
    const steps = row.map((step, index): PlacedStep<string> => {
      const across = offset + index * (crossSize + crossGap);
      return {
        ...step,
        perSlice: false,
        x: full ? across : along,
        y: full ? along : across,
        w,
        h: height,
        lines: wrapped[index] ?? [],
        countLine: false,
      };
    });
    along += (full ? height : w) + gapAlong;
    return steps;
  });
  const edges = placed.slice(1).flatMap((row, index) =>
    (placed[index] ?? []).flatMap((from) =>
      row.map((to): GraphLayout<string>['edges'][number] => {
        const x1 = from.x + from.w / 2;
        const y1 = from.y + from.h / 2;
        const x2 = to.x + to.w / 2;
        const y2 = to.y + to.h / 2;
        const middle = full ? to.y - gapAlong / 2 : to.x - gapAlong / 2;
        const path = full
          ? `M${x1} ${from.y + from.h} C${x1} ${middle} ${x2} ${middle} ${x2} ${to.y - 2}`
          : `M${from.x + from.w} ${y1} C${middle} ${y1} ${middle} ${y2} ${to.x - 2} ${y2}`;
        return { from: from.id, to: to.id, label: null, path, labelAt: null, back: false };
      }),
    ),
  );
  const steps = placed.flat();
  if (loop) {
    const from = steps.find((step) => step.id === loop.from);
    const to = steps.find((step) => step.id === loop.to);
    if (from && to) {
      const out = pad + cross + 35;
      const x1 = from.x + from.w / 2;
      const y1 = from.y + from.h / 2;
      const x2 = to.x + to.w / 2;
      const y2 = to.y + to.h / 2;
      const path = full
        ? `M${from.x + from.w} ${y1} C${out} ${y1} ${out} ${y2} ${to.x + to.w + 2} ${y2}`
        : `M${x1} ${from.y + from.h} C${x1} ${out} ${x2} ${out} ${x2} ${to.y + to.h + 2}`;
      edges.push({
        ...loop,
        path,
        labelAt: full ? { x: out - 4, y: (y1 + y2) / 2 } : null,
        back: true,
      });
    }
  }
  const length = along - gapAlong + pad;
  const breadth = cross + 2 * pad + (loop ? (full ? 128 : 26) : 0);
  return {
    size,
    width: full ? breadth : length,
    height: full ? length : breadth,
    steps,
    edges,
    group: null,
  };
}
