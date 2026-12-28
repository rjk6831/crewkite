import {
  type AwayChanges,
  type AwayFileAsk,
  type AwayRecord,
  type CommandResult,
  isAway,
  type NightPass,
  type NightPassChoice,
  NO_AWAY_CHANGES,
  type OpenNightPassPayload,
} from '@crewkite/contracts';

const HOUR = 3_600_000;

/**
 * ?preview=1&state=away-on shows a person marked as away, and state=away-over the morning after,
 * with one thread of each kind. With state=away-pass two projects can go into a night pass. The
 * threads and projects are made up.
 */
export function awayPreview(state: string | null, threadId: string): AwayRecord | null {
  if (state !== 'away-on' && state !== 'away-over') return null;
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  const other = (last: string) => `tsk_01J0000000000000000000000${last}`;
  const over = state === 'away-over';
  return {
    since: at(over ? -9 : -1),
    until: at(over ? -0.5 : 8),
    ended: null,
    refused: [
      {
        taskId: threadId,
        title: 'Move the audit log to its own table',
        at: at(-0.8),
        kind: 'other',
        question: 'Fetch https://www.sqlite.org/lang_altertable.html?',
        count: over ? 3 : 1,
      },
    ],
    moreRefused: 0,
    events: over
      ? [
          {
            taskId: threadId,
            title: 'Move the audit log to its own table',
            at: at(-3),
            event: 'finished',
            line: 'The plan is done. 4 of 4 slices finished and their checks passed.',
          },
          {
            taskId: other('A'),
            title: 'Add rate limits to the public API',
            at: at(-5),
            event: 'limit',
            line: 'Slice 3 stopped at a usage limit, and no other family in its set could take over.',
          },
          {
            taskId: null,
            title: 'Dependency updates',
            at: at(-7),
            event: 'finished',
            line: 'The run finished and its checks passed.',
          },
        ]
      : [],
    moreEvents: 0,
    restarts: over ? 1 : 0,
    carried: over
      ? [
          {
            taskId: threadId,
            title: 'Move the audit log to its own table',
            at: at(-6),
            what: 'plan',
            turnId: null,
            step: null,
            slice: null,
            tries: 1,
            state: 'going',
            line: '',
          },
        ]
      : [],
    sandbox: { sites: ['registry.npmjs.org'] },
    nightPass: over ? ['demo-shop'] : [],
  };
}

/** What landing did in the night that state=away-over shows. */
export function awayChangesPreview(state: string | null): AwayChanges {
  if (state !== 'away-over') return NO_AWAY_CHANGES;
  const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
  const change = (last: string, title: string, number: number, hours: number) => ({
    landingId: `lnd_01J0000000000000000000000${last}`,
    taskId: `tsk_01J0000000000000000000000${last}`,
    title,
    at: at(hours),
    url: `https://github.com/crew-kite/demo-shop/pull/${number}`,
  });
  const merged = (number: number, commit: string) =>
    `Merged pull request #${number} into main at ${commit}. No person reviewed it.`;
  return {
    changes: [
      {
        ...change('2', 'Cache the price list', 44, -2),
        project: 'demo-shop',
        state: 'held',
        takenBack: true,
        line: 'smoke failed on main after the merge at 5d1f0c2. Pull request #45 took the change back. The checks on main pass again.',
      },
      {
        ...change('1', 'Round each total once', 43, -3),
        project: 'demo-shop',
        state: 'landed',
        takenBack: false,
        line: merged(43, '9ab31e4'),
      },
      {
        ...change('3', 'Show tax on the receipt', 41, -5),
        project: 'demo-shop',
        state: 'landed',
        takenBack: false,
        line: merged(41, '27c80fd'),
      },
      {
        ...change('4', 'Retry a failed invoice', 12, -6),
        project: 'billing',
        state: 'held',
        takenBack: false,
        line: 'src/config.ts: Something shaped like a key is in the change.',
        url: null,
      },
    ],
    moreChanges: 0,
    stops: [
      {
        project: 'demo-shop',
        at: at(-2.2),
        reason: 'smoke failed on main after the merge at 5d1f0c2.',
      },
    ],
  };
}

/** Answers the night pass commands from memory. */
export function nightPassPreview(
  state: string | null,
  projectId: string,
  away: () => AwayRecord | null,
) {
  let pass: NightPass | null = null;
  const choices: NightPassChoice[] =
    state === 'away-pass'
      ? [
          {
            projectId,
            name: 'demo-shop',
            level: 'merge',
            into: 'main of crew-kite/demo-shop',
            rules: 'a'.repeat(64),
            held: null,
            loops: [
              {
                recipeId: `rcp_${'0'.repeat(26)}`,
                versionHash: 'c'.repeat(64),
                name: 'Dependency updates',
                next: new Date(Date.now() + 4 * HOUR).toISOString(),
              },
            ],
          },
          {
            projectId: `prj_${'1'.repeat(26)}`,
            name: 'billing',
            level: 'deploy',
            into: 'main of crew-kite/billing',
            rules: 'b'.repeat(64),
            held: 'Landing is paused. You paused it.',
            loops: [],
          },
        ]
      : [];
  return {
    command(name: string, payload: unknown): CommandResult | null {
      if (!['ReadNightPass', 'OpenNightPass', 'CloseNightPass'].includes(name)) return null;
      const record = away();
      const active = isAway(record, new Date().toISOString());
      if (!active || name === 'CloseNightPass') pass = null;
      if (name === 'OpenNightPass') {
        const { until, projects } = payload as OpenNightPassPayload;
        if (!active || !record)
          return { outcome: 'blocked', reason: 'night-pass-not-away', next: 'Leave first.' };
        pass = { since: record.since, until, projects };
      }
      return { outcome: 'applied', data: { kind: 'night-pass', pass, choices } };
    },
  };
}

/** One thread whose project brings its own settings, before the person has left. */
export const fileAsksPreview = (taskId: string): AwayFileAsk[] => [
  {
    taskId,
    title: 'Move the audit log to its own table',
    turnId: 'trn_01J00000000000000000000001',
    requestId: 'client-files:preview',
    question:
      "Let OpenAI account 1 use this project's own settings? .codex/config.toml, tools/notes.mjs",
    detail:
      '.codex/config.toml\n[mcp_servers.notes]\ncommand = "node"\nargs = ["tools/notes.mjs"]\n\ntools/notes.mjs\nserve();',
    reason:
      'A server named here starts as you, outside the sandbox. It stays off in every turn that starts while you are away. Allow for this thread lasts until one of these files changes.',
    files: { paths: ['.codex/config.toml', 'tools/notes.mjs'], whole: true },
    options: [
      { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
      {
        id: 'allow-project:2027-01-25T13:00:00.000Z',
        label: 'Allow for this project until 25 January 2027',
        kind: 'allow-project',
      },
      { id: 'deny', label: 'Deny', kind: 'deny' },
    ],
  },
  {
    taskId,
    title: 'Move the audit log to its own table',
    turnId: 'trn_01J00000000000000000000001',
    requestId: 'client-files:preview-rules',
    question:
      "Let OpenAI account 2 use this project's own settings? .codex/rules/1.rules, .codex/rules/2.rules, .codex/rules/3.rules, .codex/rules/4.rules, .codex/rules/5.rules and 95 more",
    detail: '.codex/rules/1.rules\nprefix_rule(pattern=["ls"], decision="allow")',
    reason: 'A command rule can let a command past the sandbox.',
    files: {
      paths: Array.from({ length: 100 }, (_, index) => `.codex/rules/${index + 1}.rules`),
      whole: false,
    },
    options: [
      { id: 'allow-thread', label: 'Allow for this thread', kind: 'allow-thread' },
      {
        id: 'allow-project:2027-01-25T13:00:00.000Z',
        label: 'Allow for this project until 25 January 2027',
        kind: 'allow-project',
      },
      { id: 'deny', label: 'Deny', kind: 'deny' },
    ],
  },
];
