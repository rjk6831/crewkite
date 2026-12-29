import type { CommandResult, Line, LineChange, LineDone, Task } from '@crewkite/contracts';

const MINUTE = 60_000;

/**
 * ?preview=1&state=line shows three projects with a line: one with a change at most stations, one
 * that is paused and one that is idle. Everything in it is made up.
 */
export function linePreview(state: string | null, task: Task, days: number): CommandResult {
  const at = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();
  const pull = (number: number) => `https://github.com/crew-kite/demo-shop/pull/${number}`;
  let serial = 0;
  const taskId = () => `tsk_01J${String(++serial).padStart(23, '0')}`;
  const change = (
    station: LineChange['station'],
    title: string,
    minutes: number,
    line: string,
    patch: Partial<LineChange> = {},
  ): LineChange => ({
    taskId: taskId(),
    title,
    station,
    state: 'moving',
    line,
    since: at(minutes),
    fixes: 0,
    url: null,
    ...patch,
  });
  const done = (
    title: string,
    minutes: number,
    line: string,
    number: number,
    patch: Partial<LineDone> = {},
  ): LineDone => ({
    taskId: taskId(),
    title,
    at: at(minutes),
    line,
    fixes: 0,
    url: pull(number),
    takenBack: false,
    ...patch,
  });
  const merged = (number: number, commit: string) =>
    `Merged pull request #${number} into main at ${commit}. No person reviewed it.`;
  const scale = days === 1 ? 1 : days === 7 ? 4 : 15;
  const lines: Line[] = [
    {
      projectId: task.projectId,
      name: 'demo-shop',
      level: 'merge',
      paused: null,
      unconfirmed: null,
      changes: [
        change(
          'checks',
          'Refund a cancelled order',
          52,
          'src/billing/refund.ts: The rules keep src/billing for you.',
          { state: 'waiting' },
        ),
        change(
          'merge',
          'Group small orders into one parcel',
          25,
          'Every gate let it through, and it was picked for a spot check. Read pull request #50, then press Try again to merge it.',
          { state: 'waiting', url: pull(50) },
        ),
        change(
          'watch',
          'Cache the price list',
          3,
          'GitHub merged pull request #47 as 5d1f0c2. The checks on main come next.',
          {
            url: pull(47),
          },
        ),
        change(
          'merge',
          'Show tax on the receipt',
          6,
          'It is the turn of this change to merge. It waits for the checks GitHub requires.',
          {
            url: pull(48),
            fixes: 1,
          },
        ),
        change(
          'queue',
          'Round each total once',
          11,
          'In line to merge. Another change of this project goes first.',
          {
            url: pull(49),
          },
        ),
        change(
          'fix',
          'Retry a failed invoice',
          4,
          'pnpm test failed. Repair 1 of 2: a fix, then a review.',
          {
            fixes: 1,
          },
        ),
        change('review', 'Add rate limits to the public API', 2, 'Anthropic is working.'),
        change('build', 'Move the audit log to its own table', 14, 'The plan is running.'),
      ],
      moreChanges: 0,
      done: [
        done('Sort orders by date', 75, merged(46, '9ab31e4'), 46),
        done(
          'Load images later',
          190,
          'smoke failed on main after the merge at 27c80fd. Pull request #45 took the change back. The checks on main pass again.',
          44,
          { takenBack: true },
        ),
        done('Name the empty cart', 260, merged(43, '27c80fd'), 43),
      ],
      numbers: {
        entered: 9 * scale,
        landed: 6 * scale,
        firstTime: 5 * scale,
        repaired: scale,
        takenBack: 1,
        held: 1,
        picked: 2,
        unread: 1,
        stopped: 0,
        medianMs: 47 * MINUTE,
        turns: 31 * scale,
        tokensIn: 2_140_000 * scale,
        tokensOut: 187_000 * scale,
        tokensInTurns: 31 * scale,
        tokensOutTurns: 31 * scale,
        spend: null,
      },
    },
    {
      projectId: 'prj_01J00000000000000000000001',
      name: 'billing',
      level: 'pull-request',
      paused: {
        scope: 'prj_01J00000000000000000000001',
        at: at(400),
        by: 'landing',
        reason: 'Three changes in a row did not pass. The last: pnpm test failed.',
      },
      unconfirmed: null,
      changes: [
        change(
          'build',
          'Group invoices by month',
          380,
          'The last turn failed. The client exited.',
          {
            state: 'waiting',
          },
        ),
      ],
      moreChanges: 0,
      done: [],
      numbers: {
        entered: 3,
        landed: 0,
        firstTime: 0,
        repaired: 0,
        takenBack: 0,
        held: 2,
        picked: 0,
        unread: 0,
        stopped: 1,
        medianMs: null,
        turns: 12,
        tokensIn: 610_000,
        tokensOut: 52_000,
        tokensInTurns: 9,
        tokensOutTurns: 9,
        spend: {
          reported: { amountMicros: 4_310_000, currency: 'USD' },
          estimated: null,
          unreportedTurns: 0,
        },
      },
    },
    {
      projectId: 'prj_01J00000000000000000000002',
      name: 'docs-site',
      level: 'deploy',
      paused: null,
      unconfirmed: null,
      changes: [],
      moreChanges: 0,
      done: [],
      numbers: {
        entered: 0,
        landed: 0,
        firstTime: 0,
        repaired: 0,
        takenBack: 0,
        held: 0,
        picked: 0,
        unread: 0,
        stopped: 0,
        medianMs: null,
        turns: 0,
        tokensIn: null,
        tokensOut: null,
        tokensInTurns: 0,
        tokensOutTurns: 0,
        spend: null,
      },
    },
  ];
  return {
    outcome: 'applied',
    data: {
      kind: 'assembly-line',
      since: at(days * 24 * 60),
      lines: state === 'line' ? lines : [],
      moreLines: 0,
    },
  };
}
