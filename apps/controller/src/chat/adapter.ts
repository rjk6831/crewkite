import type {
  AgentEvent,
  BillingMode,
  ChatAttachment,
  ChatCatalogEntry,
  ChatFailure,
  ChatFamily,
  ChatModelSelection,
  ChatOutputLimit,
  ChatPermissionPolicy,
  ChatRole,
  ChatSession,
  ChatToolKind,
  ChatTurnTokens,
  Spend,
} from '@crewkite/contracts';
import { LOW_ALLOWANCE_PERCENT } from '@crewkite/contracts';
import type { ThreadMcp } from './mcp-servers.ts';
import type { SandboxedCommand } from './sandboxed-command.ts';

// One interface for every provider behind the chat. The controller owns the thread, the
// scratch copy, permissions and the event log. An adapter owns one native process or
// connection for one turn and translates its protocol into AgentEvents.

export type ChatHistoryEntry = { role: 'user' | 'assistant'; text: string };

export type ChatTurnRequest = Readonly<{
  turnId: string;
  taskId: string;
  role: ChatRole;
  selection: ChatModelSelection;
  /**
   * The person turned Allow credit spending on for this family in Settings. An adapter may then
   * run past the included allowance on credits the provider reports usable, and on nothing else.
   */
  creditSpending?: boolean;
  /**
   * The connection the person assigned for this turn, which the controller admitted on its last
   * proof. The adapter runs it on the connection's own profile and reads the client's billing mode
   * there before it sends anything. A mode other than `billingMode` fails the turn unsent. A change
   * it sees after sending stops the turn and leaves its cost unreported, never free. Absent: the
   * family's own route.
   */
  connection?: Readonly<{
    connectionId: string;
    billingMode: BillingMode;
    profileId: string;
    proofGeneration: number;
  }>;
  /** The user's text for this turn. A handoff packet is prepended by the controller. */
  prompt: string;
  /** Optional observations of a Local builder's copy, tried in order of detail. */
  localSliceScope?: Readonly<{
    text: string;
    outline: string;
    paths?: readonly string[];
    retryEmpty?: boolean;
  }>;
  /** A Local orchestrator proposing a plan or answering a question in the thread. */
  localPlan?: Readonly<{
    checks: readonly string[];
    required: boolean;
    request: string;
  }>;
  /**
   * Files the person attached to this message, stored under the controller home. Each adapter
   * sends them in its client's own content blocks or names the path. Absent means none.
   */
  files?: readonly Readonly<{
    attachment: ChatAttachment;
    path: string;
    /**
     * The file came with an earlier message and travels with a handoff. Adapters name it by path
     * or link, and never refuse the turn over it.
     */
    earlier?: boolean;
    /** For an earlier file: a short quote of the message it came with. */
    came?: string;
  }>[];
  /** CrewKite's framing for the model: project, scratch rules, what to do with results. */
  systemContext: string;
  /** Transcript so far, oldest first. Adapters with a resumable native session may ignore it. */
  history: readonly ChatHistoryEntry[];
  /** Native session to resume when the provider supports it. Null on the first turn. */
  session: ChatSession | null;
  /**
   * False when the controller never resumes this turn's native session: a side question, a review
   * or opinion, the orchestrator and a plan slice. An adapter whose client keeps a saved session
   * list opens such a turn without saving it. Absent means the session may be resumed.
   */
  resumable?: boolean;
  /**
   * The thread's title, at most 80 characters: the person's first line until they rename the
   * thread. A client that lists saved sessions names a resumable one with it.
   */
  title?: string;
  /**
   * False when the controller decided this turn runs without the thread tools. The packet does not
   * name them, and the adapter starts no thread tools server and sends an empty MCP config.
   */
  threadTools?: boolean;
  /**
   * The person's own MCP servers this turn may start, with the policy each can reach. The
   * controller decides it per turn. An adapter starts exactly these and asks the controller's gate
   * about their calls. Absent means none.
   */
  mcp?: ThreadMcp;
  /** The scratch copy where edits land. Never the person's checkout. */
  scratch: Readonly<{ directory: string; base: string; projectName: string }>;
  /** Private per-turn working directory under the controller home, for logs and sockets. */
  work: Readonly<{ directory: string; home: string }>;
  permissionPolicy: ChatPermissionPolicy;
  /** Tool kinds already allowed for the whole thread. Answer these without asking. */
  permissionGrants?: readonly ChatToolKind[];
  /** Review and advice turns. The adapter offers no edit or command tool and declines any ask. */
  readOnly?: boolean;
  /**
   * The person is away and the thread lets commands run. The client runs them inside its sandbox
   * with no question, and nothing outside it. Set only for a family whose client has a sandbox.
   */
  confined?: boolean;
  /**
   * The client follows rules of CrewKite's in place of the person's. They refuse its shell, the web
   * and servers, and ask before each other step. Set while the person is away, for a family whose
   * client has no sandbox CrewKite uses and takes such rules.
   */
  nightRules?: true;
  /**
   * The person is away as this turn starts. What a client runs outside its sandbox by itself, such
   * as a project's own servers, stays off then, also after a yes.
   */
  away?: boolean;
  /**
   * Files of the copy that the client acts on by itself, such as a project's own hooks or settings,
   * which the person allowed as they are now. Absent means none may count. An edit of one of them
   * goes to the person under every policy.
   */
  projectFiles?: readonly string[];
  /**
   * Runs a command in CrewKite's sandbox. Set while the person is away, for a writing turn of a
   * thread that lets commands run on a family whose client has no sandbox of its own.
   */
  sandboxed?: SandboxedCommand;
  /**
   * A path with nothing there, set while the person is away. The adapter names it to Git as the
   * repository, so a `.git` a program made in the copy during the turn is not read.
   */
  noRepository?: string;
  /**
   * The client asks before every edit, so CrewKite reads where the path leads. Set while the person
   * is away, for a writing turn. A program of the night can leave a link in the copy, and an older
   * client takes such a path for one inside it.
   */
  asksEdits?: boolean;
  /**
   * On a turn that only reads: the project folder whose installed packages it may read without
   * asking, or null while the thread is not on Allow all. An adapter whose client asks before a
   * read calls it at each ask, so a policy changed during the turn counts. Absent means none.
   */
  dependencyRoot?: () => string | null;
  /**
   * The plan slice whose lane opened the turn. A Local slice that cannot fit fails, so the plan
   * can hand it on. Absent for every other turn.
   */
  slice?: number;
  /**
   * Whether the client may start subagents: the crew role's switch, or the family default when
   * the role has none. The adapter passes the client's own switch. Absent means the default.
   */
  subagents?: boolean;
  /**
   * CrewKite's own reading of the tightest window for this family and model when the turn
   * started, in percent left. Null or absent when there is no reading.
   */
  allowanceLeft?: number | null;
  /** One notice for the account that ran this turn, using its latest readings. */
  allowanceNotice?: (
    model: string,
    updates: ChatCatalogEntry['remaining'],
  ) => { level: 'info' | 'warning'; message: string } | null;
  /** Wall-clock budget for the whole turn, in milliseconds. */
  deadlineMs: number;
  /** Environment for the native client: HOME, PATH and what the profile already resolved. */
  environment: NodeJS.ProcessEnv;
  now?: () => number;
}>;

export type ChatTurnResult = Readonly<{
  stopReason: 'done' | 'stopped' | 'limit' | 'held' | 'error';
  failure: ChatFailure | null;
  /** Final assistant text for this turn, all text items joined with blank lines. */
  assistantText: string;
  /** Updated native session identity, or null when the provider has none. */
  session: ChatSession | null;
  usage: { usedTokens: number; capacityTokens: number | null } | null;
  /** Paths the adapter believes it changed in scratch. The controller recomputes the real diff. */
  changedPaths: readonly string[];
  /** Set when the reply stopped at the output limit. The stop reason stays done. */
  outputLimit?: ChatOutputLimit;
  /**
   * What the client reported, or the adapter estimated, for a turn on an API connection. Absent
   * leaves the turn counted as unreported.
   */
  spend?: Spend;
  /**
   * The tokens the client reported for the whole turn. Absent when it reported none, and for a
   * family whose client reports none (ADR 0069).
   */
  tokens?: ChatTurnTokens;
}>;

export type ChatTurnHandle = Readonly<{
  /**
   * Answer a permission.requested event. Unknown request IDs are ignored. `reply` tells the model
   * why the answer is no. An adapter whose client takes no words with an answer leaves it out.
   */
  respondPermission(requestId: string, choice: string, reply?: string): void;
  /** Interrupt the turn through the native protocol, then terminate the owned process. */
  stop(): void;
  /**
   * The thread's policy changed during the turn. The adapter answers later asks on its own by
   * `limitPolicy` of its launch policy and this one, so a change can only narrow what it answers.
   * The controller answers what a wider policy adds.
   */
  setPermissionPolicy?(policy: ChatPermissionPolicy, grants: readonly ChatToolKind[]): void;
  /** Process groups the controller must prove absent before the turn is quiescent. */
  readonly groups: readonly number[];
  readonly result: Promise<ChatTurnResult>;
}>;

export interface ChatAdapter {
  readonly family: ChatFamily;
  /**
   * The billing modes this adapter can run on a connection's own profile and prove before it
   * sends. A turn assigned to a connection in any other mode is refused. Absent: none.
   */
  readonly connectionModes?: readonly BillingMode[];
  /**
   * Start one turn. Emit events in order. Resolve `result` once the native process is
   * finished, whether it succeeded, was stopped or failed. Never throw after returning.
   * An edit ask can carry a live target check. Null means the adapter cannot verify the target.
   * Only the controller uses this check. It stays out of the event journal.
   */
  startTurn(
    request: ChatTurnRequest,
    emit: (event: AgentEvent, editTarget?: () => string | null) => void,
  ): ChatTurnHandle;
}

const POLICY_RANK: Record<ChatPermissionPolicy, number> = {
  ask: 0,
  'allow-edits': 1,
  'allow-all': 2,
};

export type PolicyLimit = Readonly<{
  policy: ChatPermissionPolicy;
  grants: readonly ChatToolKind[];
}>;

/** The narrower of two policies, with the grants both share. */
export function limitPolicy(launch: PolicyLimit, next: PolicyLimit): PolicyLimit {
  return {
    policy: POLICY_RANK[next.policy] < POLICY_RANK[launch.policy] ? next.policy : launch.policy,
    grants: launch.grants.filter((kind) => next.grants.includes(kind)),
  };
}

/** Build the failure the person sees. Every adapter uses this so copy stays consistent. */
/** The stop reason that goes with a failure. */
export const failedAs = ({ kind }: ChatFailure): 'limit' | 'held' | 'error' =>
  kind === 'usage-limit' ? 'limit' : kind === 'held' ? 'held' : 'error';

export function chatFailure(
  input: Partial<ChatFailure> & Pick<ChatFailure, 'stage' | 'kind' | 'message'>,
): ChatFailure {
  const nextAction =
    input.nextAction ??
    {
      'client-missing': 'Install or reconnect the provider client in Settings, then send again.',
      'client-exit':
        'Send again. If it repeats, open Settings for this provider and check its sign-in.',
      'signed-out': 'Sign in with the provider client, then send again.',
      'usage-limit': 'Continue on another provider, or wait for the reset.',
      held: 'Pick another provider, or send it again when you are back.',
      'model-unavailable': 'Pick another model in the composer and send again.',
      protocol: 'Send again. If it repeats, the client version may have changed; see the details.',
      timeout: 'Send again with a smaller request, or raise the turn limit in Settings.',
      stopped: 'Send a new message to continue.',
      internal: 'Send again. If it repeats, report the details.',
      'attachment-rejected': 'Try another provider for these files.',
      incomplete: 'Send Continue to let it finish, or narrow the request.',
      'completion-unknown':
        'Your files are kept. Review the changes, then send again. If it repeats, report the details.',
    }[input.kind];
  return {
    stage: input.stage,
    kind: input.kind,
    message: input.message,
    providerMessage: input.providerMessage ?? null,
    method: input.method ?? null,
    code: input.code ?? null,
    resetsAt: input.resetsAt ?? null,
    nextAction,
  };
}

/**
 * Whether a client's own early usage warning belongs in the thread: only when CrewKite's reading
 * of the family's tightest window is at or below LOW_ALLOWANCE_PERCENT, or when there is none.
 * Otherwise the adapter keeps it in the turn trace with the other client notes, since a client
 * warns well before the allowance is low.
 */
export function usageWarningShows(request: Pick<ChatTurnRequest, 'allowanceLeft'>): boolean {
  const left = request.allowanceLeft;
  return left === undefined || left === null || left <= LOW_ALLOWANCE_PERCENT;
}
