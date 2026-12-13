import type { AgentEvent, ChatFamily, ChatRole } from '@crewkite/contracts';
import { type ChatScriptStep, createScriptedChatAdapter } from '@crewkite/testkit/chat-adapter';
import type { Task } from './manifest.ts';
import { git, repositoryOf } from './workspace.ts';

// The scripted side of the harness runs the whole pipeline without a provider. A plan says what a
// turn does for a task: which files it writes and what it reports. It proves the mechanics and
// says nothing about any model.

export type ScriptedTurn = {
  steps: ChatScriptStep[];
  /** Reported as the turn's own token count. Absent means the scripted client reports none. */
  tokens?: { in: number; out: number };
};
/** The account a scripted turn runs on: a provider, and its first sign-in (1) or second account (2). */
export type ScriptedRoute = { family: ChatFamily; account: 1 | 2 };
export type ScriptedPlan = (
  task: Task,
  role: ChatRole,
  route: ScriptedRoute,
  checks?: string[],
) => ScriptedTurn;

const statsFor = (
  turnId: string,
  tokens: { in: number; out: number },
  turnMs: number,
): AgentEvent => ({
  type: 'turn.stats',
  turnId,
  stats: {
    tokensIn: tokens.in,
    tokensOut: tokens.out,
    tokensPerSecond: null,
    firstTokenMs: null,
    turnMs,
    contextUsed: null,
    contextCapacity: null,
    summaries: 0,
  },
});

// The controller puts a valid doneWhen example in its orchestrator brief.
function roleChecks(brief: string): string[] {
  const id = /"doneWhen":\s*\["([A-Za-z0-9:._-]+)"\]/.exec(brief)?.[1];
  return id ? [id] : [];
}

/** One adapter for the controller. It looks up the task the runner is working on for each turn. */
export function scriptedAdapter(
  family: ChatFamily,
  plan: ScriptedPlan,
  current: () => Task | null,
) {
  return {
    family,
    // A second account runs only when its adapter says it takes a subscription connection.
    connectionModes: ['subscription'] as const,
    startTurn(
      request: Parameters<ReturnType<typeof createScriptedChatAdapter>['startTurn']>[0] & {
        connection?: { connectionId: string; billingMode: string };
      },
      emit: (event: AgentEvent) => void,
    ) {
      const task = current();
      const turn: ScriptedTurn = task
        ? plan(
            task,
            request.role,
            {
              family,
              account: request.connection?.billingMode === 'subscription' ? 2 : 1,
            },
            roleChecks(request.systemContext),
          )
        : { steps: [{ kind: 'text', itemId: 'reply', chunks: ['No task is running.'] }] };
      const inner = createScriptedChatAdapter({ family, turns: [turn.steps] });
      return inner.startTurn(request, (event) => {
        // The stats event comes just before the turn ends, as a client that reports usage sends it.
        if (event.type === 'turn.completed' && turn.tokens)
          emit(statsFor(event.turnId, turn.tokens, 1));
        emit(event);
      });
    },
  };
}

/**
 * A plan that writes the solution commit's files, so every task in a manifest can be pushed through
 * the full path and come out passing. Deleted files are not replayed. It answers any review with no
 * findings.
 */
export function oraclePlan(self: string): ScriptedPlan {
  return (task, role, _route, checks) => {
    if (role === 'orchestrator') {
      const plan = {
        planId: 'p1',
        goal: task.title,
        slices: [
          {
            id: 1,
            title: task.title,
            brief: task.text,
            files: [],
            depends: [],
            difficulty: task.difficulty,
            readOnly: false,
            doneWhen: checks ?? [],
          },
        ],
      };
      return {
        steps: [
          {
            kind: 'text',
            itemId: 'plan',
            chunks: [`\`\`\`json plan\n${JSON.stringify(plan)}\n\`\`\``],
          },
        ],
      };
    }
    if (role !== 'assistant')
      return { steps: [{ kind: 'text', itemId: 'review', chunks: ['No findings.\nFindings: 0'] }] };
    if (!task.solution)
      return { steps: [{ kind: 'text', itemId: 'reply', chunks: ['No solution is recorded.'] }] };
    const repository = repositoryOf(task, self);
    const changed = git(repository, [
      'diff',
      '--name-only',
      '-z',
      '--diff-filter=AM',
      task.base,
      task.solution,
    ])
      .toString('utf8')
      .split('\0')
      .filter((path) => path !== '' && !task.hidden.includes(path));
    return {
      steps: [
        ...changed.map(
          (path, index): ChatScriptStep => ({
            kind: 'tool',
            callId: `write-${index}`,
            toolKind: 'edit',
            title: `Write ${path}`,
            write: {
              path,
              content: git(repository, ['show', `${task.solution}:${path}`]).toString('utf8'),
            },
          }),
        ),
        { kind: 'text', itemId: 'reply', chunks: ['Done.'] },
      ],
    };
  };
}
