import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { replaceFile } from '@crewkite/client/node';
import {
  type ChatCatalogRead,
  type ChatThreadRead,
  type ChatTurn,
  CLI_EXIT,
  type Connection,
  type ConnectionsRead,
  connectionRole,
  TaskIdSchema,
} from '@crewkite/contracts';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import { crewkiteHome } from '../settings.ts';
import { type Connect, failure, type Io, terminalText, UsageError } from './scripting.ts';

// `crewkite acceptance`. The live checks that sprints 1 and 2 could not run on scripted peers,
// one after the other. The command prints the steps and waits while I sign in or click. Then it
// reads status through the reads the CLI already makes (ReadConnections, ReadChatCatalog and
// ReadChatThread), suggests a verdict and records mine. It sends no command that changes
// anything, starts no turn, signs in to nothing and opens no credential store. The catalog read
// can refresh a stale model list, as the desktop's does. docs/live-acceptance.md holds the
// same checks in full.

export const acceptanceHelp = `Usage: crewkite acceptance [list] [--home path]
       crewkite acceptance run [--only id[,id...]] [--home path]

Walks the live acceptance checks, the ones that need your own accounts and your own clicks, in the
order docs/live-acceptance.md gives. run prints each check's steps, waits while you do them, reads
status from the controller and records pass, fail or skipped with the evidence in
<home>/acceptance/<date>.json. It starts no turn, sends no prompt and signs in to nothing. The
catalog read can refresh a stale model list, as the desktop does. A check already recorded as
pass or fail today is left alone. --only runs the ones you name again. list shows the checks and
today's verdicts.

Exit status: 0 when the walk finished, whatever verdicts you recorded. A check that records fail
does not change it. 1 when the command itself failed. 2 when the walk stopped
early because you typed q or the input ended, and for a usage error.
`;

type Verdict = 'pass' | 'fail' | 'skipped';
type Snapshot = {
  connections: ConnectionsRead;
  catalog: ChatCatalogRead;
  thread: ChatThreadRead | null;
};
type Reading = { suggest: 'pass' | 'fail' | null; lines: string[] };

export type Check = {
  id: string;
  title: string;
  /** Printed before the check and answered with `yes`. Only the first check carries one. */
  warning?: string;
  /** What to look for, and what each verdict looks like. */
  look: string;
  pass: string;
  fail: string;
  /** Each move is a group of steps. The reads run before the first move and after each one. */
  moves: string[][];
  /** Asks for the thread the reads follow. */
  thread?: boolean;
  /** Reads nothing from the controller. */
  noReads?: boolean;
  judge: (snapshots: Snapshot[]) => Reading;
};

type Result = {
  id: string;
  title: string;
  verdict: Verdict;
  suggested: 'pass' | 'fail' | null;
  recordedAt: string;
  platform: string;
  evidence: string[];
  note: string | null;
};

const FAMILIES = ['openai', 'anthropic'] as const;
const familyLabel = { openai: 'OpenAI', anthropic: 'Anthropic' } as const;

const own = (snapshot: Snapshot, family: string) =>
  snapshot.catalog.families.find((entry) => entry.family === family);
const signedIn = (snapshot: Snapshot, family: string) => own(snapshot, family)?.connected === true;
const accountTwo = (snapshot: Snapshot, family: string) =>
  snapshot.connections.connections.find(
    (connection) => connection.family === family && connection.billingMode === 'subscription',
  );
const subscriptionReady = (connection: Connection | undefined) =>
  connection?.readiness === 'ready' && connection.observedMode === 'subscription';
const word = (value: boolean) => (value ? 'yes' : 'no');

type Route = 'account 1' | 'account 2' | 'api' | 'unknown';

/**
 * Which route a turn ran on: the family's first sign-in, its second account or an API key. A turn
 * whose connection the read no longer lists is unknown, and no check settles on it.
 */
function routeOf(turn: ChatTurn, read: ConnectionsRead): Route {
  if (!turn.connectionId) return 'account 1';
  const found = read.connections.find(
    (connection) => connection.connectionId === turn.connectionId,
  );
  if (!found) return 'unknown';
  return found.billingMode === 'api' ? 'api' : 'account 2';
}

const providerTurns = (snapshot: Snapshot) =>
  (snapshot.thread?.turns ?? []).filter(
    (turn) =>
      !turn.removedAt &&
      (turn.selection.family === 'openai' || turn.selection.family === 'anthropic'),
  );

/** One line per provider and role with the count on each route. */
function routeLines(snapshot: Snapshot, turns: ChatTurn[]): string[] {
  const rows = new Map<string, Map<string, number>>();
  for (const turn of turns) {
    const role = turn.role === 'assistant' ? 'builder' : turn.role;
    const key = `${turn.selection.family} ${role}`;
    const counts = rows.get(key) ?? new Map<string, number>();
    const route = routeOf(turn, snapshot.connections);
    counts.set(route, (counts.get(route) ?? 0) + 1);
    rows.set(key, counts);
  }
  return [...rows].map(
    ([key, counts]) =>
      `${key}: ${[...counts].map(([route, count]) => `${count} on ${route}`).join(', ')}`,
  );
}

const noThread: Reading = {
  suggest: null,
  lines: ['No thread was given, so no turn was read. Record what you saw in the thread.'],
};

export const CHECKS: readonly Check[] = [
  {
    id: 'console-sign-out',
    title: 'An Anthropic API sign-in leaves subscription sign-ins alone',
    warning:
      'This check can sign out every Anthropic subscription sign-in on this computer, yours included. Run it only on a throwaway user profile or a spare computer, with a throwaway Anthropic account. Never run it on the account you work from.',
    look: 'Whether the client offers a sign-in choice that needs no API key on the first attempt in an API connection, and whether the first sign-in still reads signed in afterwards.',
    pass: 'No choice without an API key is offered on the first attempt, and the first sign-in reads signed in at the end.',
    fail: 'That choice is offered on the first attempt, or the first sign-in reads signed out after the API sign-in.',
    moves: [
      [
        'Sign in the first Anthropic account on this profile with a throwaway subscription account, then connect Anthropic in CrewKite.',
      ],
      [
        'Run: crewkite connections add anthropic --label throwaway',
        'Run the sign-in line it prints in a terminal. Read the choices the client offers and write them down. Pick nothing yet.',
      ],
      [
        'If a choice that needs no API key is on the list, pick it, finish the sign-in and run crewkite connections check <id>.',
        'If none is offered, press Ctrl-C and leave this step empty.',
      ],
    ],
    judge(snapshots) {
      const baseline = snapshots[1];
      const end = snapshots.at(-1) as Snapshot;
      if (!baseline || !signedIn(baseline, 'anthropic'))
        return {
          suggest: null,
          lines: [
            'The first Anthropic sign-in did not read signed in before the API sign-in, so these reads prove nothing.',
          ],
        };
      const api = end.connections.connections.find(
        (connection) => connection.family === 'anthropic' && connection.billingMode === 'api',
      );
      const lines = [
        `API connection: ${api ? `${api.readiness}, the client reports ${api.observedMode ?? 'nothing'}` : 'none'}.`,
      ];
      if (!signedIn(end, 'anthropic'))
        return {
          suggest: 'fail',
          lines: [
            ...lines,
            'The first sign-in read signed in before the API sign-in and reads signed out now.',
          ],
        };
      return {
        suggest: null,
        lines: [
          ...lines,
          'The first sign-in still reads signed in. Whether the client offered the choice is yours to say.',
        ],
      };
    },
  },
  {
    id: 'anthropic-folder-sign-in',
    title: 'Anthropic account 2 signs in and out without touching account 1',
    look: 'Account 1 keeps reading signed in while account 2 signs in, signs out and signs in again. On macOS the client keeps each folder in the system credential store. On Linux it keeps a file.',
    pass: 'Account 1 reads signed in at every read, account 2 reads ready, then signed out, then ready.',
    fail: 'Account 1 reads signed out at any read.',
    moves: [
      [
        'Run: crewkite connections add --subscription anthropic --confirm',
        'Run the sign-in line it prints, choose an Anthropic subscription account, then run crewkite connections check <id>.',
      ],
      [
        'Run: crewkite connections forget <id> --confirm. It signs out account 2 in its own folder.',
      ],
      ['Add account 2 again and sign it in, so the checks after this one have it.'],
    ],
    judge(snapshots) {
      const [start, signedInTwo, signedOut, again] = snapshots;
      if (!start || !signedIn(start, 'anthropic'))
        return {
          suggest: null,
          lines: ['Account 1 did not read signed in at the start, so these reads prove nothing.'],
        };
      const held = snapshots.every((snapshot) => signedIn(snapshot, 'anthropic'));
      const moved = [
        subscriptionReady(accountTwo(signedInTwo as Snapshot, 'anthropic')),
        !subscriptionReady(accountTwo(signedOut as Snapshot, 'anthropic')),
        subscriptionReady(accountTwo(again as Snapshot, 'anthropic')),
      ];
      return {
        suggest: held ? (moved.every(Boolean) ? 'pass' : null) : 'fail',
        lines: [
          `Account 1 read signed in at all four reads: ${word(held)}.`,
          `Account 2 ready after sign-in: ${word(moved[0] as boolean)}.`,
          `Account 2 not ready after sign-out: ${word(moved[1] as boolean)}.`,
          `Account 2 ready after signing in again: ${word(moved[2] as boolean)}.`,
        ],
      };
    },
  },
  {
    id: 'openai-second-account',
    title: 'OpenAI account 2 signs in as a second identity',
    look: 'Whether the sign-in in account 2 folder ends with a ready subscription account, and what the provider says when it refuses, in its own words.',
    pass: 'Account 2 reads ready with a subscription sign-in, or the provider refuses and CrewKite shows its words as they are.',
    fail: 'The sign-in ends with no account and no words from the provider, or with words CrewKite changed.',
    moves: [
      [
        'Run: crewkite connections add --subscription openai --confirm, or choose Add a second account on the OpenAI card.',
        'Sign in with the subscription method as a different identity from account 1, then run crewkite connections check <id>.',
        'If the provider refuses, paste its words into the note and leave out any email address. A per-device account limit is one such refusal.',
      ],
    ],
    judge(snapshots) {
      const end = snapshots.at(-1) as Snapshot;
      const connection = accountTwo(end, 'openai');
      if (!connection)
        return { suggest: null, lines: ['No OpenAI second account exists after the sign-in.'] };
      // A ready account at the first read may be an old sign-in, so only a change counts.
      const start = accountTwo(snapshots[0] as Snapshot, 'openai');
      const moved =
        !subscriptionReady(start) ||
        start?.observedAt !== connection.observedAt ||
        start?.proofGeneration !== connection.proofGeneration;
      return {
        suggest: subscriptionReady(connection) && moved ? 'pass' : null,
        lines: [
          `Account 2: ${connection.readiness}, the client reports ${connection.observedMode ?? 'nothing'}.`,
          moved
            ? 'It was not ready at the first read, or its sign-in proof moved.'
            : 'Nothing moved since the first read.',
        ],
      };
    },
  },
  {
    id: 'identity-fields',
    title: 'Each client reports an identity for a subscription sign-in',
    look: 'Whether each second account carries an identity the duplicate check can compare. The record keeps only whether one was reported and whether it looks like an email address.',
    pass: 'Every second account that exists reports an identity.',
    fail: 'A second account is ready and reports none.',
    moves: [['With both second accounts signed in and checked, press Enter. Nothing else to do.']],
    judge(snapshots) {
      const end = snapshots.at(-1) as Snapshot;
      const rows = FAMILIES.map((family) => ({ family, connection: accountTwo(end, family) }));
      const lines = rows.map(({ family, connection }) =>
        !connection
          ? `${familyLabel[family]}: no second account.`
          : !subscriptionReady(connection)
            ? `${familyLabel[family]}: not ready yet, so it is not judged.`
            : connection.identity
              ? `${familyLabel[family]}: identity reported, ${/^\S+@\S+\.\S+$/.test(connection.identity) ? 'an email address' : 'not an email address'}.`
              : `${familyLabel[family]}: no identity reported.`,
      );
      const present = rows.filter(({ connection }) => subscriptionReady(connection));
      return {
        suggest: !present.length
          ? null
          : present.every(({ connection }) => connection?.identity)
            ? 'pass'
            : 'fail',
        lines,
      };
    },
  },
  {
    id: 'anthropic-window-sets',
    title: 'Two Anthropic accounts on the same plan report the same windows',
    look: "The window IDs each account's usage read carries. Both accounts need a reading first.",
    pass: 'Both accounts report the same set of windows.',
    fail: 'The sets differ. The two lists go in the evidence so I can fix the rail.',
    moves: [
      [
        'Let both Anthropic accounts read their usage. The rail reads them on its own, and crewkite usage refresh --family anthropic asks again for account 1.',
        'Press Enter once both show a percent.',
      ],
    ],
    judge(snapshots) {
      const end = snapshots.at(-1) as Snapshot;
      const connection = accountTwo(end, 'anthropic');
      const second =
        end.connections.usage
          ?.find((row) => row.connectionId === connection?.connectionId)
          ?.windows.map((window) => window.windowId) ?? [];
      const first = own(end, 'anthropic')?.remaining.map((window) => window.windowId) ?? [];
      const lines = [
        `Account 1 windows: ${first.length ? first.join(', ') : 'none read'}.`,
        `Account 2 windows: ${second.length ? second.join(', ') : 'none read'}.`,
      ];
      if (!first.length || !second.length) return { suggest: null, lines };
      return {
        suggest: [...first].sort().join() === [...second].sort().join() ? 'pass' : 'fail',
        lines,
      };
    },
  },
  {
    id: 'roles-across-restart',
    title: 'Builder on account 1 and reviewer on account 2, across a restart',
    look: 'The route each turn ran on, before and after the controller restarts. Use a disposable repository with two accounts on each provider.',
    pass: 'Each builder turn ran on account 1, each reviewer turn on account 2, no turn on an API key, and every turn keeps its route after the restart.',
    fail: 'A turn ran on the other account or on an API key, or a route changed across the restart.',
    thread: true,
    moves: [
      [
        'Run: crewkite thread use-account <task-id> 1 --confirm, then send a message so a builder turn runs.',
      ],
      [
        'Run: crewkite thread use-account <task-id> 2 --confirm, then run a reviewer turn from the thread in the desktop. The reviewer runs on the other provider, since the builder keeps its account.',
      ],
      ['Quit CrewKite and its controller, start it again and press Enter.'],
    ],
    judge(snapshots) {
      const last = snapshots.at(-1) as Snapshot;
      if (!last.thread) return noThread;
      const before = snapshots.at(-2) as Snapshot;
      const turns = providerTurns(last);
      const builders = turns.filter((turn) => turn.role === 'assistant');
      const reviewers = turns.filter((turn) => turn.role === 'reviewer');
      const known = (turn: ChatTurn) =>
        !['api', 'unknown'].includes(routeOf(turn, last.connections));
      const wrong = [
        ...builders.filter(
          (turn) => known(turn) && routeOf(turn, last.connections) !== 'account 1',
        ),
        ...reviewers.filter(
          (turn) => known(turn) && routeOf(turn, last.connections) !== 'account 2',
        ),
      ];
      const api = turns.filter((turn) => routeOf(turn, last.connections) === 'api');
      const unknown = turns.filter((turn) => routeOf(turn, last.connections) === 'unknown');
      const kept = providerTurns(before).every((turn) => {
        const again = turns.find((other) => other.id === turn.id);
        return again && routeOf(again, last.connections) === routeOf(turn, before.connections);
      });
      return {
        suggest:
          wrong.length || api.length || !kept
            ? 'fail'
            : builders.length && reviewers.length && !unknown.length
              ? 'pass'
              : null,
        lines: [
          ...routeLines(last, turns),
          `Builder turns: ${builders.length}. Reviewer turns: ${reviewers.length}. On the wrong account: ${wrong.length}. On an API key: ${api.length}. On a connection no longer listed: ${unknown.length}.`,
          `Every route kept across the restart: ${word(kept)}.`,
        ],
      };
    },
  },
  {
    id: 'plan-lanes-both-accounts',
    title: 'Plan lanes on both accounts of a provider',
    look: 'The route of each slice turn. Use a disposable repository.',
    pass: 'One provider has slice turns on account 1 and on account 2, and no slice turn ran on an API key.',
    fail: 'A lane ran on the account I did not choose for it, or on an API key.',
    thread: true,
    moves: [
      [
        'On the plan card, put one lane on set 1 and another on set 2 before Run. Both lanes need the same provider.',
        'Run the plan and wait for it to end.',
      ],
    ],
    judge(snapshots) {
      const last = snapshots.at(-1) as Snapshot;
      if (!last.thread) return noThread;
      const { plan, accountSet = 1, accountSetAt } = last.thread.thread;
      // Slice numbers start over on each plan.
      const planner = last.thread.turns.find((turn) => turn.id === plan?.orchestratorTurnId);
      const turns = providerTurns(last).filter(
        (turn) => planner && turn.slice && turn.sequence > planner.sequence,
      );
      const sliceOf = (turn: ChatTurn) => plan?.slices.find((slice) => slice.id === turn.slice);
      const chosen = (turn: ChatTurn) => {
        const slice = sliceOf(turn);
        if (!slice) return;
        // A role assignment takes precedence even on a lane with its own set (ADR 0077).
        const family = turn.selection.family;
        const slots = last.connections.assignments.filter((row) => row.family === family);
        if (slots.some((row) => row.role === connectionRole(turn.role))) return;
        if (slice.accountSet) return slice.accountSet;
        // The current thread route cannot prove an earlier set or a hand assignment.
        if (accountSetAt && Date.parse(accountSetAt) > Date.parse(turn.startedAt)) return;
        const held = slots.find((row) => row.role === 'thread')?.connectionId;
        const expected = accountSet === 2 ? accountTwo(last, family)?.connectionId : undefined;
        return held === expected ? accountSet : undefined;
      };
      const route = (turn: ChatTurn) => routeOf(turn, last.connections);
      const api = turns.filter((turn) => route(turn) === 'api');
      const unknown = turns.filter((turn) => route(turn) === 'unknown');
      const unset = turns.filter((turn) => chosen(turn) === undefined);
      const wrong = turns.filter((turn) => {
        const set = chosen(turn);
        if (set === undefined || ['api', 'unknown'].includes(route(turn))) return false;
        // A provider with one account lends it to both sets.
        const account = set === 2 && accountTwo(last, turn.selection.family) ? 2 : 1;
        return route(turn) !== `account ${account}`;
      });
      const both = FAMILIES.filter((family) => {
        const routes = new Set(turns.filter((turn) => turn.selection.family === family).map(route));
        return routes.has('account 1') && routes.has('account 2');
      });
      return {
        suggest:
          wrong.length || api.length
            ? 'fail'
            : plan?.phase === 'finished' && both.length && !unset.length && !unknown.length
              ? 'pass'
              : null,
        lines: [
          ...(plan?.phase === 'running' || plan?.phase === 'proposed'
            ? ['Wait for the plan to finish, then read again.']
            : []),
          ...turns.map((turn) => {
            const set = chosen(turn);
            const choice =
              set === undefined
                ? 'set unknown'
                : `set ${set}${sliceOf(turn)?.accountSet ? ' chosen' : ' inherited'}`;
            return `${turn.selection.family} slice ${turn.slice}: ${choice}, ran on ${route(turn)}.`;
          }),
          `Slice turns on the wrong account: ${wrong.length}. On an API key: ${api.length}. Providers with slice turns on both accounts: ${both.length ? both.join(', ') : 'none'}.`,
        ],
      };
    },
  },
  {
    id: 'api-budget-stop',
    title: 'An API connection stops at its budget',
    look: "The connection's reported spend against its budget, and the refusal the next send gets.",
    pass: 'Reported spend reaches the budget and the next send is refused. The send prints that the connection reached its monthly budget, and with --json the reason is budget-reached.',
    fail: 'The spend never reads as reported, or the send goes out past the budget.',
    moves: [
      [
        'Use a real API key with little credit. Run: crewkite connections budget <id> 0.50',
        'Assign the connection to a thread with crewkite thread use-api <task-id> <id> --confirm and send turns until a send is refused. The send prints that the connection reached its monthly budget.',
      ],
    ],
    judge(snapshots) {
      const end = snapshots.at(-1) as Snapshot;
      const rows =
        end.connections.budgets?.connections.filter((row) => row.usdMicros !== null) ?? [];
      if (!rows.length) return { suggest: null, lines: ['No API connection holds a budget.'] };
      const lines = rows.map((row) => {
        const spent = row.spend?.reported;
        return `${row.connectionId}: budget ${(row.usdMicros as number) / 1e6} USD, reported spend ${spent ? `${spent.amountMicros / 1e6} ${spent.currency}` : 'none'}, ${row.spend?.unreportedTurns ?? 0} unreported turns.`;
      });
      const reached = rows.some(
        (row) =>
          row.spend?.reported?.currency === 'USD' &&
          row.spend.reported.amountMicros >= (row.usdMicros as number),
      );
      return {
        // The reads show spend and never the refusal, so the verdict stays mine.
        suggest: null,
        lines: [
          ...lines,
          reached
            ? 'Reported spend reached a budget. The refusal itself is yours to confirm.'
            : 'No budget has reported spend at or past it yet.',
        ],
      };
    },
  },
  {
    id: 'sign-out-then-run',
    title: 'Account 1 runs after account 2 signs out',
    look: 'A turn on account 1 right after account 2 is forgotten. Run it on macOS and again on Linux. The record keeps the platform.',
    pass: 'The second accounts disappear before the turn. It finishes on account 1 of a provider whose second account was removed.',
    fail: 'A second account remains, or the turn fails, stops, or runs on another route.',
    thread: true,
    moves: [
      [
        'Run: crewkite connections forget <id> --confirm for each second account. It signs each out.',
      ],
      [
        'Use a thread with no API connection assigned, or run: crewkite thread use-api <task-id> --off. On set 1, send one short message and wait for the reply.',
      ],
    ],
    judge(snapshots) {
      const last = snapshots.at(-1) as Snapshot;
      if (!last.thread) return noThread;
      const [start, after] = snapshots as [Snapshot, Snapshot, Snapshot];
      const present = FAMILIES.filter((family) => accountTwo(start, family));
      const remaining = FAMILIES.filter((family) => accountTwo(after, family));
      const known = new Set(providerTurns(after).map((turn) => turn.id));
      const added = providerTurns(last).filter((turn) => !known.has(turn.id));
      const ended = added.filter((turn) => turn.endedAt);
      const fine = ended.every(
        (turn) =>
          turn.state === 'done' && !turn.failure && routeOf(turn, last.connections) === 'account 1',
      );
      const left = FAMILIES.filter((family) => accountTwo(last, family));
      const recovered = present.some((family) =>
        ended.some((turn) => turn.selection.family === family),
      );
      const failed = remaining.length > 0 || left.length > 0 || !fine;
      return {
        suggest: failed ? 'fail' : recovered && added.length === ended.length ? 'pass' : null,
        lines: [
          `Second accounts before removal: ${present.join(', ') || 'none'}.`,
          `Second accounts before the turn: ${remaining.join(', ') || 'none'}.`,
          `New turns that ended: ${ended.length}.`,
          ...ended.map(
            (turn) =>
              `${turn.selection.family}: ${turn.state}, ${routeOf(turn, last.connections)}.`,
          ),
          `Second accounts still listed: ${left.length ? left.join(', ') : 'none'}.`,
        ],
      };
    },
  },
  {
    id: 'bench-live',
    title: 'The bench comparison on live runs',
    look: 'The run files from one subscription alone and from Local. Nothing here is read from the controller.',
    pass: 'Each run file exists, names its configuration and holds real figures.',
    fail: 'A run file is missing, or it holds scripted numbers.',
    noReads: true,
    moves: [
      [
        'Run the live pass docs/bench.md describes, for one subscription alone and for Local. Put the run file paths in the note.',
      ],
    ],
    judge: () => ({ suggest: null, lines: ['Nothing is read for this check.'] }),
  },
];

type Lines = Iterator<string> | AsyncIterator<string>;
export type AcceptanceDeps = {
  /** Answers, one per line. Defaults to standard input. */
  lines?: Lines;
  now?: () => Date;
  platform?: string;
};

const dayOf = (date: Date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, at) => String(part).padStart(at === 0 ? 4 : 2, '0'))
    .join('-');

const VERDICTS: readonly string[] = ['pass', 'fail', 'skipped'];

/** The day's recorded results. A file that is not ours is refused, so it is never overwritten. */
function loadDay(path: string): Result[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(text) as { results?: Result[] };
  if (
    !Array.isArray(parsed.results) ||
    !parsed.results.every(
      (row) =>
        typeof row?.id === 'string' &&
        VERDICTS.includes(row.verdict) &&
        Array.isArray(row.evidence),
    )
  )
    throw new Error(`${path} is not an acceptance record. Move it aside and run again.`);
  return parsed.results;
}

export async function runAcceptanceCommand(
  args: string[],
  io: Io,
  connect: Connect,
  deps: AcceptanceDeps = {},
): Promise<number> {
  const now = deps.now ?? (() => new Date());
  const platform = deps.platform ?? process.platform;
  let reader: ReturnType<typeof createInterface> | undefined;
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        home: { type: 'string' },
        only: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    const [action = 'list', ...extra] = positionals;
    if (values.help) {
      await io.out(acceptanceHelp);
      return 0;
    }
    if (extra.length > 0) throw new UsageError('Too many arguments.');
    if (action !== 'list' && action !== 'run')
      throw new UsageError(`Unknown acceptance command: ${action}.`);
    const only = values.only?.split(',').map((id) => id.trim());
    const unknown = only?.find((id) => !CHECKS.some((check) => check.id === id));
    if (unknown !== undefined)
      throw new UsageError(
        `No check is named ${terminalText(unknown)}. crewkite acceptance list shows them.`,
      );
    if (only && action === 'list') throw new UsageError('--only belongs to run.');

    const home = crewkiteHome(values.home);
    const date = dayOf(now());
    const file = join(home, 'acceptance', `${date}.json`);
    const results = loadDay(file);
    const verdictOf = (id: string) => results.find((row) => row.id === id)?.verdict;

    if (action === 'list') {
      await io.out(
        CHECKS.map(
          (check, at) =>
            `${String(at + 1).padStart(2)}. ${check.id}  ${verdictOf(check.id) ?? 'not run today'}\n    ${check.title}\n`,
        ).join(''),
      );
      return 0;
    }

    reader = deps.lines ? undefined : createInterface({ input: process.stdin });
    const lines: Lines =
      deps.lines ?? (reader as ReturnType<typeof createInterface>)[Symbol.asyncIterator]();
    // Null when the input ended. Whatever was recorded so far stays in the file.
    const ask = async (prompt: string): Promise<string | null> => {
      await io.out(prompt);
      const next = await lines.next();
      if (next.done) {
        await io.out('\n');
        return null;
      }
      return next.value.trim();
    };
    // One read of the controller, on its own connection so a restart between reads is fine.
    const read = async (taskId: string | null): Promise<Snapshot> => {
      const client = await connect(home);
      try {
        return {
          connections: await client.readConnections(taskId ?? undefined),
          catalog: await client.readCatalog(),
          thread: taskId ? await client.readThread(taskId) : null,
        };
      } finally {
        client.transport.close();
      }
    };
    // A failed read does not end the walk: the controller may be restarting, so I can try again.
    const snapshot = async (taskId: string | null): Promise<Snapshot | 'skip' | 'stop'> => {
      for (;;) {
        try {
          return await read(taskId);
        } catch (error) {
          await io.out(
            `The read failed: ${terminalText(error instanceof Error ? error.message : 'unknown error')}\n`,
          );
          const answer = await ask('Enter to read again, s to skip this check, q to stop: ');
          if (answer === null || answer.charAt(0).toLowerCase() === 'q') return 'stop';
          if (answer.charAt(0).toLowerCase() === 's') return 'skip';
        }
      }
    };
    const save = (result: Result) => {
      const at = results.findIndex((row) => row.id === result.id);
      if (at < 0) results.push(result);
      else results[at] = result;
      results.sort(
        (a, b) =>
          CHECKS.findIndex((check) => check.id === a.id) -
          CHECKS.findIndex((check) => check.id === b.id),
      );
      mkdirSync(join(home, 'acceptance'), { recursive: true, mode: 0o700 });
      replaceFile(
        file,
        `${JSON.stringify({ version: 1, date, crewkite: CREWKITE_VERSION, results }, null, 2)}\n`,
      );
    };

    const stopped = async () => {
      await io.out('Stopped. Run it again to start from the first check not recorded.\n');
      return CLI_EXIT.notDone;
    };
    const wanted = CHECKS.filter((check) => !only || only.includes(check.id));
    const left = only
      ? wanted
      : wanted.filter((check) => !['pass', 'fail'].includes(verdictOf(check.id) ?? ''));
    if (left.length < wanted.length)
      await io.out(
        `Already recorded today and left alone: ${wanted
          .filter((check) => !left.includes(check))
          .map((check) => `${check.id} (${verdictOf(check.id)})`)
          .join(', ')}.\n`,
      );

    for (const check of left) {
      const number = CHECKS.indexOf(check) + 1;
      await io.out(
        `\nCheck ${number} of ${CHECKS.length}: ${check.title}\n${check.warning ? `\nWARNING. ${check.warning}\n` : ''}\nLook for: ${check.look}\nPass: ${check.pass}\nFail: ${check.fail}\n\n`,
      );
      const record = async (
        verdict: Verdict,
        evidence: string[],
        suggested: 'pass' | 'fail' | null,
        note: string | null,
      ) => {
        save({
          id: check.id,
          title: check.title,
          verdict,
          suggested,
          recordedAt: now().toISOString(),
          platform,
          evidence,
          note: note || null,
        });
        await io.out(`Recorded ${check.id}: ${verdict}.\n`);
      };
      const skip = () => record('skipped', ['Skipped.'], null, null);

      const begin = await ask(
        check.warning
          ? 'Type yes to begin, s to skip this check, q to stop: '
          : 'Enter to begin, s to skip this check, q to stop: ',
      );
      if (begin === null || begin.toLowerCase() === 'q') return await stopped();
      if (begin.toLowerCase() === 's') {
        await skip();
        continue;
      }
      if (check.warning && begin.toLowerCase() !== 'yes') {
        await io.out('That was not yes, so this check is skipped.\n');
        await skip();
        continue;
      }

      let taskId: string | null = null;
      if (check.thread) {
        const given = await ask(
          'Thread ID on a disposable repository, such as tsk_... (Enter for none): ',
        );
        if (given === null) return await stopped();
        if (given && !TaskIdSchema.safeParse(given).success)
          await io.out('That is not a thread ID, so no thread is read.\n');
        else taskId = given || null;
      }
      const snapshots: Snapshot[] = [];
      let skipped = false;
      if (!check.noReads) {
        const first = await snapshot(taskId);
        if (first === 'stop') return await stopped();
        if (first === 'skip') skipped = true;
        else snapshots.push(first);
      }
      for (const [at, move] of check.moves.entries()) {
        if (skipped) break;
        await io.out(
          `Step ${at + 1} of ${check.moves.length}\n${move.map((line) => `  ${terminalText(line)}`).join('\n')}\n`,
        );
        const done = await ask('Enter when done, s to skip this check, q to stop: ');
        if (done === null || done.toLowerCase() === 'q') return await stopped();
        if (done.toLowerCase() === 's') {
          skipped = true;
          break;
        }
        if (!check.noReads) {
          const next = await snapshot(taskId);
          if (next === 'stop') return await stopped();
          if (next === 'skip') skipped = true;
          else snapshots.push(next);
        }
      }
      if (skipped) {
        await skip();
        continue;
      }

      let reading = check.judge(snapshots);
      const evidence = () =>
        io.out(`Evidence\n${reading.lines.map((line) => `  ${terminalText(line)}`).join('\n')}\n`);
      await evidence();
      let verdict: Verdict | null = null;
      while (!verdict) {
        const refresh = !reading.suggest && check.id === 'plan-lanes-both-accounts' && taskId;
        const answer = await ask(
          reading.suggest
            ? `Record p for pass, f for fail, s to skip. Enter takes ${reading.suggest}: `
            : refresh
              ? 'The reads cannot settle this one. Type r to read again, p for pass, f for fail, s to skip: '
              : 'The reads cannot settle this one. Record p for pass, f for fail, s to skip: ',
        );
        if (answer === null) return await stopped();
        const letter = (answer || (reading.suggest ?? '')).charAt(0).toLowerCase();
        if (letter === 'r' && refresh) {
          const next = await snapshot(refresh);
          if (next === 'stop') return await stopped();
          if (next === 'skip') {
            verdict = 'skipped';
            break;
          }
          snapshots[snapshots.length - 1] = next;
          reading = check.judge(snapshots);
          await evidence();
          continue;
        }
        verdict =
          letter === 'p' ? 'pass' : letter === 'f' ? 'fail' : letter === 's' ? 'skipped' : null;
      }
      const note = await ask("Note in one line, such as the provider's words (Enter for none): ");
      if (note === null) return await stopped();
      await record(verdict, reading.lines, reading.suggest, note);
    }

    await io.out(
      `\n${CHECKS.map((check) => `${(verdictOf(check.id) ?? 'not run').padEnd(8)} ${check.id}`).join('\n')}\nRecord: ${file}\n`,
    );
    return 0;
  } catch (error) {
    return failure(error, io, false);
  } finally {
    reader?.close();
  }
}
