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
// its own and the demo thread waits on GitHub. With &state=landing-held its change is held.

const repo = { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' };
const MERGES: LandingPolicy = {
  ...DEFAULT_LANDING_POLICY,
  level: 'merge',
  repository: repo,
  allow: ['src/**', 'test/**'],
  hold: ['src/billing'],
  checks: ['pnpm verify'],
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
    updates: 0,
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
    const lines: [LandingEvent['state'], string][] = [
      ['checking', 'The thread finished. It may go as far as a merge.'],
    ];
    if (landing.state === 'held')
      lines.push(['held', `Landing is held for you. ${landing.reason}`]);
    else {
      lines.push(
        [
          'checking',
          'Read 2 files and 48 lines. The rules let the change through, and the checks run on its exact commit.',
        ],
        ['publishing', `The checks passed on 9d3c7a1, and it is on ${landing.branch}.`],
        ['publishing', `Pushed 9d3c7a1 to ${landing.branch} on origin.`],
        ['waiting', `Opened pull request #${landing.pr?.number}.`],
      );
      if (landing.mergeCommit)
        lines.push(
          ['waiting', 'GitHub merged pull request #41 as ccccccc. The checks on main come next.'],
          ['landed', 'Merged pull request #41 into main at ccccccc. No person reviewed it.'],
        );
    }
    return lines.map(([state, text], index) => ({
      at: new Date(Date.parse(landing.startedAt) + index * 50_000).toISOString(),
      state,
      text,
    }));
  };
  let unconfirmed =
    named === 'landing-held'
      ? 'Nothing lands here until you save these rules in the CrewKite window, under Settings > Project > Landing. CrewKite asks once each time it starts, and when they change outside the window.'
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
