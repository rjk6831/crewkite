import {
  type ChatThread,
  type CommandResult,
  DEFAULT_LANDING_POLICY,
  type Landing,
  type LandingEvent,
  type LandingPause,
  type LandingPolicy,
  type LandingRead,
  landingReaches,
} from '@crewkite/contracts';

// ?preview=1 answers the landing commands from memory. With &state=landing the project merges on
// its own and the demo thread waits on GitHub. With &state=landing-held its change is held, and an
// organization set rules on the computer.

const repo = { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' };
const MERGES: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'merge',
  repository: repo,
  allow: ['src/**', 'test/**'],
  hold: ['src/billing'],
  checks: ['pnpm verify'],
  sites: [],
  scanner: { path: '/usr/local/bin/scan-change', sha256: 'e'.repeat(64) },
};
const ORGANIZATION: LandingRead['organization'] = {
  rules: {
    version: 1,
    organization: 'Acme Security',
    landing: {
      level: 'merge',
      repositories: ['crew-kite/*'],
      hold: ['src/auth', 'infra'],
      sites: ['registry.npmjs.org'],
      dependencies: 'known',
      nightPass: false,
      hooks: { merge: { path: '/usr/local/bin/acme-may-merge', sha256: 'c'.repeat(64) } },
      limits: { perDay: 10, spotCheck: 20 },
    },
    log: { url: 'https://logs.acme.example/crewkite', required: true },
  },
  digest: 'd'.repeat(64),
  problem: null,
};
const COMMIT = '9d3c7a1e5f2b8460c1d7e3a9b5f0c2d4e6a8b1f3';
const pull = (number: number) => ({
  repo,
  number,
  url: `https://github.com/crew-kite/demo-shop/pull/${number}`,
});

export function landingPreview(
  named: string | null,
  ids: { taskId: string; projectId: string },
  at: string,
) {
  const shown = named === 'landing' || named === 'landing-held';
  const time = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000).toISOString();
  let policy = shown ? MERGES : { ...DEFAULT_LANDING_POLICY, repository: repo };
  let paused: LandingPause | null = null;
  const base = (serial: string, title: string, minutes: number): Landing => ({
    id: `lnd_0${serial.repeat(25)}`,
    ...ids,
    title,
    policy: MERGES,
    policyDigest: 'a'.repeat(64),
    startedBy: 'thread',
    state: 'landed',
    step: 'after',
    startedAt: time(minutes),
    updatedAt: time(minutes + 6),
    until: time(minutes + 60),
    repairs: 0,
    fixes: 0,
    updates: 0,
    line: null,
    branch: 'feat/add-netminor-with-tests-7k2m4p',
    onto: 'b'.repeat(40),
    commit: COMMIT,
    pr: pull(41),
    mergeCommit: 'c'.repeat(40),
    run: null,
    reason: null,
    ending: null,
    findings: [],
    undo: null,
    back: null,
    streak: null,
    files: null,
    behind: null,
    scan: { commit: COMMIT, tree: 'd'.repeat(40), result: 'passed' },
    picked: false,
  });
  const running: Landing = {
    ...base('3', 'Add netMinor with tests', -8),
    state: 'waiting',
    step: 'checks',
    pr: pull(43),
    mergeCommit: null,
  };
  const held: Landing = {
    ...base('2', 'Round refunds to the minor unit', -30),
    state: 'held',
    step: 'gate',
    branch: null,
    commit: null,
    pr: null,
    mergeCommit: null,
    reason: 'test/refund.test.mjs: 2 lines of an existing test changed. 1 more reason.',
    findings: [
      {
        rule: 'tests',
        path: 'test/refund.test.mjs',
        detail: '2 lines of an existing test changed.',
      },
      {
        rule: 'path',
        path: 'src/billing/refund.mjs',
        detail: 'The project holds this path for you.',
      },
    ],
  };
  const events = (landing: Landing): LandingEvent[] => {
    const lines: [LandingEvent['state'], string, LandingEvent['facts']?][] = [
      [
        'checking',
        'The thread finished. It may go as far as a merge.',
        [
          { name: 'request', value: `2 messages with the fingerprint ${'1b'.repeat(32)}` },
          { name: 'rules', value: `merge, fingerprint ${'7e'.repeat(32)}` },
          { name: 'yes', value: 'You confirmed the rules in the CrewKite window' },
        ],
      ],
    ];
    if (landing.state === 'held')
      lines.push(['held', `Landing is held for you. ${landing.reason}`]);
    else {
      lines.push(
        [
          'checking',
          'Read 2 files and 48 lines. The rules let the change through, and the checks run on its exact commit.',
          [
            { name: 'base', value: 'b'.repeat(40) },
            { name: 'models', value: 'OpenAI gpt-6-codex as builder, 2 turns' },
            {
              name: 'review',
              value: `Anthropic claude-opus-5-6 left nothing open in trn_${'0'.repeat(26)}`,
            },
          ],
        ],
        [
          'publishing',
          `The checks passed on 9d3c7a1, and it is on ${landing.branch}.`,
          [
            { name: 'commit', value: '9d3c7a1'.padEnd(40, '0') },
            { name: 'checks', value: 'pnpm test passed' },
            { name: 'sandbox', value: "They ran in CrewKite's sandbox, which reached no site" },
          ],
        ],
        ['publishing', `Pushed 9d3c7a1 to ${landing.branch} on origin.`],
        ['waiting', `Opened pull request #${landing.pr?.number}.`],
      );
      if (landing.mergeCommit)
        lines.push(
          ['waiting', 'GitHub merged pull request #41 as ccccccc. The checks on main come next.'],
          ['landed', 'Merged pull request #41 into main at ccccccc. No person reviewed it.'],
        );
    }
    return lines.map(([state, text, facts], index) => ({
      at: new Date(Date.parse(landing.startedAt) + index * 50_000).toISOString(),
      state,
      text,
      ...(facts ? { facts } : {}),
    }));
  };
  let unconfirmed =
    named === 'landing-held'
      ? 'Nothing lands here until you save these rules in the CrewKite window, under Settings > Project > Landing. One approval then covers every merge inside them, until CrewKite quits or they change outside the window.'
      : null;
  let landings: Landing[] = !shown
    ? []
    : [
        ...(named === 'landing' ? [running] : []),
        held,
        base('1', 'Total an order in one place', -95),
      ];
  const answer = (): CommandResult => ({
    outcome: 'applied',
    data: {
      kind: 'landing',
      projectId: ids.projectId,
      policy,
      updatedAt: shown ? time(-200) : null,
      paused,
      unconfirmed,
      repository: repo,
      remoteMoved: null,
      organization: named === 'landing-held' ? ORGANIZATION : null,
      logWaits:
        named === 'landing-held'
          ? '3 lines of the record did not reach logs.acme.example yet. It answered 503. CrewKite goes on trying.'
          : null,
      landings: landings.map((landing) => ({ landing, events: events(landing) })),
    } satisfies LandingRead & { kind: 'landing' },
  });
  const shows = (landing: Landing): ChatThread['landing'] => ({
    id: landing.id,
    state: landing.state,
    level: landing.policy.level,
    at: landing.updatedAt,
    reason: landing.reason,
    commit: landing.commit,
    url: landing.pr?.url ?? null,
  });
  return {
    thread: shown ? { landing: shows(landings[0]) } : null,
    command(
      name: string,
      payload: Record<string, unknown>,
      patch: (thread: Partial<ChatThread>) => void,
    ): CommandResult | null {
      switch (name) {
        case 'ReadLanding':
          return answer();
        case 'SetLandingPolicy':
          policy = payload.policy as LandingPolicy;
          if (landingReaches(policy.level, 'merge') && payload.confirm !== 'explicit')
            return {
              outcome: 'blocked',
              reason: 'landing-not-confirmed',
              next: 'Confirm it to save.',
            };
          unconfirmed = null;
          return answer();
        case 'PauseLanding':
          paused = {
            scope: (payload.projectId as string | null) ?? 'all',
            at,
            by: 'person',
            reason: 'You paused landing.',
          };
          return answer();
        case 'ResumeLanding':
          paused = null;
          return answer();
        case 'StartLanding':
        case 'StopLanding': {
          const stop = name === 'StopLanding';
          const [first, ...rest] = landings;
          if (!first)
            return { outcome: 'blocked', reason: 'landing-off', next: 'Set a level first.' };
          const next: Landing = {
            ...first,
            state: stop ? 'stopped' : 'checking',
            reason: stop ? 'You stopped it.' : null,
          };
          landings = [next, ...rest];
          patch({ landing: shows(next) });
          return answer();
        }
        case 'ReadLandingRecord':
          return {
            outcome: 'applied',
            data: {
              kind: 'landing-record',
              projectId: ids.projectId,
              lines: landings.length * 6,
              unsigned: 0,
              newest: 'f'.repeat(64),
              broken: null,
              pulls: landings.flatMap(({ id, pr }) =>
                pr
                  ? [{ landingId: id, number: pr.number, url: pr.url, says: 'same' as const }]
                  : [],
              ),
            },
          };
        case 'UndoLanding':
          landings = landings.map((landing) =>
            landing.id === payload.landingId
              ? { ...landing, undo: { branch: 'revert/total-an-order', url: pull(44).url } }
              : landing,
          );
          return answer();
        default:
          return null;
      }
    },
  };
}
