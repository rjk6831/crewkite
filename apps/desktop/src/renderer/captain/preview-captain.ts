import {
  CAPTAIN_OFF,
  type CaptainBoard,
  type CaptainSettings,
  type CaptainSuggestion,
  type CaptainThread,
  type CaptainTurn,
  type CommandResult,
  type Snapshot,
  type Task,
} from '@crewkite/contracts';

// Captain in the browser preview. A `state` query parameter that starts with `captain-` turns it
// on over four projects: captain-empty before the first question, captain-answer with an answer and
// its suggestions, captain-running while it answers, captain-limit stopped on its provider's limit,
// captain-held under the share left for threads, and captain-moved, whose message is refused once
// because the thread moved on. Every other state answers as a fresh install does, with Captain off.

// Minted after the demo's own records, since a project page lists them in the order of their IDs.
const mint = (prefix: string, n: number) => `${prefix}_7${String(n).padStart(25, '0')}`;
const SELECTION = { family: 'anthropic', model: 'large-2', effort: 'medium' } as const;

/** `minutes` is how long ago the thread moved, and `reset` how long until its limit resets. */
type Row = Pick<CaptainThread, 'title' | 'state' | 'line'> &
  Partial<Pick<CaptainThread, 'plan'>> & { project: number; minutes: number; reset?: number };

const PROJECTS = ['demo-shop', 'billing-api', 'docs-site', 'mobile-app'];
const ROWS: Row[] = [
  {
    project: 1,
    title: 'Retry failed invoice emails',
    state: 'waiting',
    line: 'A turn waits for your permission.',
    minutes: 4,
  },
  {
    project: 0,
    title: 'Add discount codes to checkout',
    state: 'waiting',
    line: 'A plan of 4 slices waits for Run plan.',
    plan: { done: 0, total: 4 },
    minutes: 22,
  },
  {
    project: 3,
    title: 'Offline cart sync',
    state: 'limit',
    line: "Stopped on OpenAI's usage limit. It starts again at the reset.",
    plan: { done: 2, total: 5 },
    reset: 135,
    minutes: 48,
  },
  {
    project: 1,
    title: 'Move webhooks to the new queue',
    state: 'failed',
    line: 'The last turn failed. The checks did not pass: 2 tests failed.',
    minutes: 95,
  },
  {
    project: 0,
    title: 'Add netMinor(subtotalMinor, discountMinor)',
    state: 'running',
    line: 'Google is working.',
    minutes: 1,
  },
  {
    project: 2,
    title: 'Rewrite the install guide',
    state: 'quiet',
    line: 'Accepted on docs/install-guide.',
    minutes: 190,
  },
  {
    project: 3,
    title: 'Upgrade the date picker',
    state: 'quiet',
    line: 'The last turn finished.',
    minutes: 260,
  },
];

const ANSWER = `Two threads wait on you, and one of them holds up the rest of its project.

- **Retry failed invoice emails** in billing-api needs a permission. It is the only running work there.
- **Add discount codes to checkout** in demo-shop has a plan of 4 slices ready to run.

**Offline cart sync** stopped with 2 of 5 slices done and starts again on its own at the reset. **Move webhooks to the new queue** failed on two tests that read the old queue name.`;

export function captainPreview(
  named: string | null,
  now: string,
  state: Pick<Snapshot, 'projects' | 'tasks'>,
  changed: (turnId: string | null) => void,
) {
  const view = named?.startsWith('captain-') ? named.slice('captain-'.length) : null;
  const at = (minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();
  const first = state.tasks[0] as Task;
  let settings: CaptainSettings = view
    ? { ...CAPTAIN_OFF, on: true, selection: SELECTION }
    : CAPTAIN_OFF;
  if (view)
    for (const [index, name] of PROJECTS.entries())
      if (index > 0) state.projects.push({ id: mint('prj', index), name, revision: 0 });
  const projectId = (index: number) => state.projects[index]?.id ?? first.projectId;
  const threads = ROWS.map(
    ({ project, minutes, reset, ...row }, index): CaptainThread => ({
      plan: null,
      ...row,
      taskId: row.state === 'running' ? first.id : mint('tsk', index + 1),
      projectId: projectId(project),
      resetsAt: reset ? at(reset) : null,
      at: at(-minutes),
    }),
  );
  if (view)
    for (const { taskId, projectId, title } of threads)
      if (taskId !== first.id) state.tasks.push({ ...first, id: taskId, projectId, title });
  const board = (): CaptainBoard => {
    const hidden = new Set(settings.hidden);
    return {
      projects: state.projects
        .filter(({ id }) => !hidden.has(id))
        .map(({ id, name }) => ({ projectId: id, name })),
      threads: threads.filter((thread) => !hidden.has(thread.projectId)),
      omitted: { threads: 0, projects: 0 },
    };
  };
  const suggestions = (): CaptainSuggestion[] => [
    {
      kind: 'message',
      taskId: mint('tsk', 4),
      title: 'Move webhooks to the new queue',
      text: 'The two failing tests still read the old queue name. Point them at the new queue, then run the checks again.',
      seen: null,
      why: 'Both failures come from one renamed setting, so this is a short fix.',
      state: 'open',
    },
    {
      kind: 'start',
      projectId: projectId(2),
      title: 'Document discount codes',
      text: 'Write a short guide for discount codes: how to create one, how it applies at checkout, and what happens when it expires.',
      why: 'The checkout plan adds discount codes, and docs-site has no page for them.',
      state: 'open',
    },
    {
      kind: 'open',
      taskId: mint('tsk', 1),
      title: 'Retry failed invoice emails',
      why: 'It waits for a permission that only you can give.',
      state: 'open',
    },
  ];
  const turn = (id: number, question: string, rest: Partial<CaptainTurn>): CaptainTurn => ({
    id: mint('cpt', id),
    question,
    selection: settings.selection ?? SELECTION,
    projects: board().projects.map(({ projectId }) => projectId),
    state: 'done',
    startedAt: at(-3),
    endedAt: at(-2),
    answer: '',
    note: null,
    resetsAt: null,
    suggestions: [],
    sent: { threads: threads.length, bytes: 9216 },
    ...rest,
  });
  const answered = turn(1, 'What needs me first, and why?', {
    answer: ANSWER,
    suggestions: suggestions(),
  });
  let turns: CaptainTurn[] =
    {
      answer: [answered],
      moved: [answered],
      running: [
        turn(1, 'What can run while I am away?', { state: 'running', endedAt: null, sent: null }),
      ],
      limit: [
        turn(1, 'Where does everything stand?', {
          state: 'limit',
          note: 'Anthropic reached its usage limit. Captain stays on the model you picked and spends no credits.',
          resetsAt: at(135),
        }),
      ],
    }[view ?? ''] ?? [];
  let refuse = view === 'moved';
  const done = (turnId: string | null): CommandResult => {
    changed(turnId);
    return { outcome: 'applied', data: { kind: 'captain-changed', turnId } };
  };
  const patch = (turnId: string, index: number, next: Partial<CaptainSuggestion>) => {
    turns = turns.map((one) =>
      one.id === turnId
        ? {
            ...one,
            suggestions: one.suggestions.map((value, place) =>
              place === index ? ({ ...value, ...next } as CaptainSuggestion) : value,
            ),
          }
        : one,
    );
  };
  function command(name: string, payload: Record<string, unknown>): CommandResult | null {
    switch (name) {
      case 'ReadCaptainSettings':
        return { outcome: 'applied', data: { kind: 'captain-settings', settings } };
      case 'ReadCaptain':
        return {
          outcome: 'applied',
          data: {
            kind: 'captain',
            settings,
            board: settings.on ? board() : null,
            turns: structuredClone(turns),
            unsent: turns
              .filter(({ projects }) => projects.some((id) => settings.hidden.includes(id)))
              .map(({ id }) => id),
            hold:
              view === 'held'
                ? 'Anthropic is at 8% left and Captain leaves the last 10% to your threads. Wait for the reset, or pick another model.'
                : null,
          },
        };
      case 'SetCaptain': {
        const { project, ...rest } = payload as Partial<CaptainSettings> & {
          project?: { projectId: string; hidden: boolean };
        };
        const others = settings.hidden.filter((id) => id !== project?.projectId);
        settings = {
          ...settings,
          ...rest,
          hidden: project ? (project.hidden ? [...others, project.projectId] : others) : others,
        };
        return done(null);
      }
      case 'AskCaptain': {
        const id = turns.length + 1;
        const question = String(payload.text);
        turns = [...turns, turn(id, question, { state: 'running', endedAt: null, sent: null })];
        window.setTimeout(() => {
          turns = turns.map((one) =>
            one.id === mint('cpt', id) && one.state === 'running'
              ? turn(id, question, { answer: ANSWER, suggestions: suggestions() })
              : one,
          );
          changed(mint('cpt', id));
        }, 1500);
        return done(mint('cpt', id));
      }
      case 'StopCaptain':
        turns = turns.map((one) =>
          one.id === payload.turnId
            ? { ...one, state: 'stopped', endedAt: at(0), note: 'You stopped this answer.' }
            : one,
        );
        return done(String(payload.turnId));
      case 'AnswerCaptainSuggestion': {
        const { turnId, index, answer } = payload as {
          turnId: string;
          index: number;
          answer: { kind: string; text?: string; anyway?: boolean };
        };
        if (answer.kind === 'send' && refuse && !answer.anyway) {
          refuse = false;
          return {
            outcome: 'blocked',
            reason: 'captain-thread-moved',
            next: 'This thread has a newer message than Captain read. Open it first, or send anyway.',
          };
        }
        patch(turnId, index, {
          state: answer.kind === 'dismiss' ? 'dismissed' : 'used',
          ...(answer.text ? { text: answer.text } : {}),
        });
        return done(turnId);
      }
      case 'ClearCaptain':
        turns = [];
        return done(null);
      default:
        return null;
    }
  }
  return { command };
}
