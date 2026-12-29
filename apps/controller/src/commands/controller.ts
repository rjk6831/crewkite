import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import {
  makePrivateFolder,
  openSyncNoFollow,
  ownedByUser,
  privateToUser,
} from '@crewkite/client/private-path';
import {
  type Artifact,
  ArtifactSchema,
  type Attempt,
  type BillingMode,
  type Candidate,
  type ChatCatalogRead,
  type ChatFamily,
  type ChatModelSelection,
  type ClientVersionStatus,
  type Command,
  type CommandResult,
  CommandResultSchema,
  CommandSchema,
  type Connection,
  canonicalJson,
  clientFixLine,
  type Event,
  isOpenAiLocalEndpoint,
  MAX_AWAY_ASKS,
  MAX_FRAME_BYTES,
  type ModelCatalogObservation,
  ModelCatalogObservationSchema,
  type Observation,
  ObservationSchema,
  type OrganizationRead,
  type Project,
  ProjectSchema,
  type Route,
  RouteSchema,
  type Run,
  type SetAwayPayload,
  type Task,
  TaskSchema,
  TimestampSchema,
  webhookUrl,
  XAI_TURNS_KEPT,
  type XaiSetup,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import { ArtifactFiles } from '../artifacts/index.ts';
import { Captain, captainCommand, captainMutations } from '../captain/service.ts';
import type { ChatAdapter, ChatTurnRequest } from '../chat/adapter.ts';
import { readAnalytics } from '../chat/analytics.ts';
import { Away, type HeldAtNight } from '../chat/away.ts';
import { buildChatCatalog } from '../chat/catalog.ts';
import { ChatClientRefused, type ChatClientResolvers, chatClient } from '../chat/clients.ts';
import {
  Connections,
  ConnectionsRefused,
  connectionMutations,
  connectionsCommand,
} from '../chat/connections.ts';
import { exportThread } from '../chat/export.ts';
import { McpRegistry } from '../chat/mcp-servers.ts';
import { ProjectNotes } from '../chat/project-notes.ts';
import { notesCommand, notesMutations } from '../chat/project-notes-command.ts';
import { readWritingRules } from '../chat/prompt.ts';
import { crewsCommand, crewsMutations, SavedCrews } from '../chat/saved-crews.ts';
import { deletePrompt, PromptsRefused, readPrompts, savePrompt } from '../chat/saved-prompts.ts';
import { chatScratchDirectory } from '../chat/scratch-folder.ts';
import { ChatService } from '../chat/service.ts';
import { ThreadToolsBroker, type ThreadToolsServer } from '../chat/thread-tools/broker.ts';
import { writingRulesExportCommand } from '../chat/writing-rules-export.ts';
import { TaskConversation } from '../conversation/conversation.ts';
import { DesignChecks, findingMutations, findingsCommand } from '../design/check.ts';
import type { PreviewHost } from '../design/screenshots.ts';
import { DesignSystems, designCommand, designMutations } from '../design/service.ts';
import { ConnectLog, fetchLine } from '../diagnostics/connect-log.ts';
import { appendControllerLog } from '../diagnostics/log.ts';
import { readDiagnostics } from '../diagnostics/read.ts';
import { logEvent } from '../diagnostics/timing.ts';
import { CandidateEvidence } from '../evidence/index.ts';
import type { prepareToolchain } from '../evidence/toolchain-definition.ts';
import { ToolchainVerification } from '../evidence/toolchain-verify.ts';
import { ExtensionHost } from '../extensions/host.ts';
import { RemoteEffects } from '../github/effects.ts';
import { policyCommand } from '../github/policy.ts';
import { DependencyPreparer, dependenciesCommand } from '../host/dependencies.ts';
import { readLaunchIdentity } from '../host/launch-identity.ts';
import type { GitIdentitySource } from '../host/publication.ts';
import { RuntimeSandbox, type Sandbox } from '../host/sandbox.ts';
import { inspectSourceDetails, projectRoot } from '../host/source.ts';
import { type GitState, gitProblem, gitState } from '../host/vcs-probe.ts';
import {
  defaultSchedule,
  groupAbsent,
  type OwnedCommand,
  type OwnedWorker,
  type Schedule,
} from '../host/worker.ts';
import { Organization } from '../landing/organization.ts';
import { LandingService, landingMutations } from '../landing/service.ts';
import { postThreadNotice, WebhookNotifier } from '../notices/webhook.ts';
import { anthropicChatAdapter } from '../providers/anthropic/chat.ts';
import {
  API_PROFILE_HAS_SUBSCRIPTION,
  guardConsoleSignIn,
  guardedApiLoginLine,
  SUBSCRIPTION_SIGNED_OUT,
  subscriptionsAfterApiSignIn,
} from '../providers/anthropic/console-guard.ts';
import { authStatusMode } from '../providers/anthropic/discovery.ts';
import { type AnthropicLiveModel, readAnthropicModels } from '../providers/anthropic/models.ts';
import type { NativeConnectionChecks } from '../providers/anthropic/native-connection.ts';
import {
  ANTHROPIC_SECOND_ACCOUNT,
  anthropicSubscriptionLoginLine,
  ownedClaudeConfigDir,
  prepareClaudeConfigDir,
  startNativeAuthStatus,
} from '../providers/anthropic/native-discovery.ts';
import {
  AnthropicConnectionUsage,
  type AnthropicUsageRefresh,
} from '../providers/anthropic/usage-refresh.ts';
import {
  fetchesClients,
  managedVersions,
  newestByVersion,
  offerClientFetch,
  readManagedRecord,
} from '../providers/client-versions.ts';
import { fileChangedSinceDigest } from '../providers/file-digest.ts';
import {
  type GoogleAgent,
  type GoogleAgentVerdict,
  type GoogleScan,
  googleAgentLine,
  googleAgentStatus,
  googleAgentStrike,
  recordGoogleAgent,
  scanGoogleAgents,
} from '../providers/google/acp/agents.ts';
import type { AcpSpawn, XaiClientIdentity } from '../providers/google/acp/client.ts';
import type { AcpInstallDependencies } from '../providers/google/acp/install.ts';
import type { GoogleAcpInstallation } from '../providers/google/acp/install-operation.ts';
import {
  ACP_EARNED_REVIEW,
  type AcpClient,
  type AcpProfileResolution,
  type AcpSetupProof,
  isAcpBundle,
  validateAcpClientIdentity,
  validateAcpSetupProof,
} from '../providers/google/acp/profile.ts';
import type {
  AcpDependencies,
  AcpQualifyRefusal,
  startGoogleAcpSetup,
} from '../providers/google/acp/writer.ts';
import { GoogleApi, type GoogleFetch, googleApiLogin } from '../providers/google/api.ts';
import {
  type GoogleGate,
  type GooglePromptCapabilities,
  googleChatAdapter,
} from '../providers/google/chat.ts';
import type { CapturedContext } from '../providers/google/native-extension/connector.ts';
import type {
  googleUsageObservations,
  startGoogleUsage,
} from '../providers/google/native-writer.ts';
import { googleBroke, heldGoogle } from '../providers/google/night-rules.ts';
import {
  type GoogleUsageClientResolution,
  resolveGoogleUsageClient,
} from '../providers/google/profile.ts';
import { type ProjectKeys, projectKeys } from '../providers/google/project-key.ts';
import { localChatAdapter } from '../providers/local/chat.ts';
import { connectLocalModel } from '../providers/local/chat-connect.ts';
import { connectOpenAiModel } from '../providers/local/openai-compat.ts';
import type { startLocalDiscovery, startLocalReplacement } from '../providers/local/replacement.ts';
import type { LocalInputHelper, startLocalSecretInput } from '../providers/local/secure-input.ts';
import {
  afterFetch,
  connectReadEnded,
  type FetchEnd,
  type FetchOptions,
  fetchNewerClient,
  type ManagedFamily,
  refuseManagedClient,
} from '../providers/managed-client.ts';
import { openAiChatAdapter } from '../providers/openai/chat.ts';
import { openAiCreditReading } from '../providers/openai/discovery.ts';
import {
  OPENAI_SECOND_ACCOUNT,
  openAiApiLoginLine,
  openAiSubscriptionLoginLine,
  startOpenAiAccountStep,
} from '../providers/openai/login.ts';
import {
  modelReadFailure,
  type OpenAiModelCatalogObservation,
  OpenAiModelCatalogObservationSchema,
  startOpenAiModelCatalogObservation,
} from '../providers/openai/model-catalog.ts';
import {
  nativeDiscoveryEnvironment,
  prepareCodexHome,
  type startNativeSession,
} from '../providers/openai/native-discovery.ts';
import type { ChatClientResolution, NativeProfileResolution } from '../providers/openai/profile.ts';
import type { startReplacement } from '../providers/openai/replacement.ts';
import type { XaiMeteredTurn, XaiPlanMiss, XaiPlanReading } from '../providers/xai/billing.ts';
import { xaiChatAdapter } from '../providers/xai/chat.ts';
import { connectXai } from '../providers/xai/connect.ts';
import { grokBroke, heldGrok } from '../providers/xai/night-rules.ts';
import {
  assertXaiIdentity,
  resolveXaiClient,
  resolveXaiLaunch,
  XaiProofBodySchema,
} from '../providers/xai/profile.ts';
import { XAI_WEEK_MS } from '../providers/xai/status.ts';
import { RecipeDescriptions } from '../recipes/describe.ts';
import { draftCommand } from '../recipes/draft.ts';
import { fanOut, type PlanEvent } from '../recipes/events.ts';
import { ResultRecorder } from '../recipes/results.ts';
import { RecipeRuns, runMutations, runsCommand } from '../recipes/run.ts';
import { Scheduler, schedulesCommand } from '../recipes/scheduler.ts';
import { Recipes, recipeMutations, recipesCommand } from '../recipes/service.ts';
import { RunTracker } from '../recipes/tracker.ts';
import { activityBodyChunks, taskActivityOutputPage, taskActivityPage } from '../store/activity.ts';
import { createIds, type IdPrefix } from '../store/ids.ts';
import { type LaunchIdentity, type LaunchIntent, Store } from '../store/index.ts';
import { assertSchemaCompatibility } from '../store/schema-compatibility.ts';
import { projectPage, taskPage } from '../store/workspace.ts';
import { TurnUsageLog } from '../usage/turn-usage.ts';
import { AcceptanceCommands } from './acceptance.ts';
import { CandidateCommands } from './candidates.ts';
import { CombinedCommands } from './combined.ts';
import { CombinedAssemblyCommands } from './combined-assembly.ts';
import { CombinedEvaluationCommands } from './combined-evaluation.ts';
import { EvaluationCommands } from './evaluation.ts';
import { recoverGoogleMetadata, recoverGoogleMetadataCommand } from './google-recovery.ts';
import { NativeEvidenceCommands } from './native-evidence.ts';
import { NativeLaunchCommands } from './native-launch.ts';
import { NativePlanCommands } from './native-plans.ts';
import { NativePrepareCommands } from './native-prepare.ts';
import { NativeRunCommands } from './native-runs.ts';
import { OpenAiConnectionCommands } from './openai-connection.ts';
import { ProjectCommands } from './projects.ts';
import { ProviderCommands } from './providers.ts';
import { RecoveryCommands } from './recovery.ts';
import { sameRequest } from './replay.ts';
import { RunCommands } from './runs.ts';
import {
  type AcpSetupCommand,
  ChatModelReadSchema,
  type FakeRuntime,
  type LocalOperationRuntime,
  type LocalSecretCell,
  type LocalWriterRuntime,
  migrations,
  type NativeReviewRuntime,
  type NativeRuntime,
  type OpenAiCreditReading,
  type PreparedVerification,
} from './schemas.ts';
import {
  type TaskOperationCommand,
  TaskOperations,
  taskOperationSummary,
} from './task-operations.ts';
import { UsageCommands } from './usage.ts';
import { WriterCommands } from './writers.ts';

export type { NativePilotAppointment } from './schemas.ts';

// The newest OpenAI model list the chat path read, and the record of the read that produced it.
const CHAT_MODEL_CATALOG = 'chat-model-catalog:openai';
const CHAT_MODEL_READ = 'chat-model-read:openai';
// A read after a turn is skipped while the family's reading is younger than this and was observed
// after that turn ended (ADR 0069).
const FRESH_READING_MS = 30_000;
// A Google setup or install command whose saved answer says that it has not ended yet.
const GOOGLE_PENDING = new Set([
  'acp-setup-pending',
  'google-install-pending',
  'google-install-stop-pending',
]);
/** The longest that work cut off by a restart waits for the providers' launch reads. */
const LAUNCH_READS_MS = 60_000;

type SandboxedCommand = Extract<
  Command,
  { command: 'SetAway' | 'SetLandingPolicy' | 'ResumeLanding' }
>;
const countsOnSandbox = (command: Command): command is SandboxedCommand =>
  ['SetAway', 'SetLandingPolicy', 'ResumeLanding'].includes(command.command);

// Commands whose contracts are fixed and whose handlers are not built yet. Each answers blocked
// before any receipt is written, so the same key runs for real once its handler lands. A handler
// that lands takes its name off this list.
/** What a plan does that can let work on the same files go on: it names its files or stops. */
const FREES_FILES: ReadonlySet<PlanEvent['kind']> = new Set<PlanEvent['kind']>([
  'plan-started',
  'plan-ended',
  'asked',
  'thread-deleted',
]);
const PENDING_COMMANDS: ReadonlySet<string> = new Set<Command['command']>([]);
const notAvailable = (): CommandResult => ({
  outcome: 'blocked',
  reason: 'not-available',
  next: 'This version cannot run this command yet. Nothing changed.',
});

export type ControllerOptions = {
  home: string;
  /** Holds project checks while nobody is there. Tests replace it. */
  sandbox?: Sandbox;
  now?: () => string;
  /**
   * The IANA zone that decides where a calendar month starts for API budgets. It is read once at
   * start, so after travel the month boundary follows the new zone at the next restart.
   */
  timeZone?: string;
  id?: (prefix: IdPrefix) => string;
  routes?: Route[];
  observations?: Observation[];
  workerPath?: string;
  /**
   * The Git identity for commits. A fixed one stands for every project. A function reads the
   * user's global config, for projects whose policy names it; the others read their own config.
   */
  identity?: GitIdentitySource;
  /**
   * HOME, PATH and the like for the git and gh a remote write runs. Without it they get the
   * person's own. Tests pass a temporary HOME and a PATH that holds no installed gh.
   */
  gitEnvironment?: Readonly<Record<string, string>>;
  scenarioForRoute?: (
    route: Route,
    generation: number,
  ) => Extract<import('@crewkite/contracts').FakeWorkerInput, { type: 'start' }>['scenario'];
  afterIntent?: (intent: LaunchIntent) => void;
  schedule?: Schedule;
  /** The timer recipe schedules wait on. Tests pass their own, so no other timer mixes in. */
  scheduleStarts?: Schedule;
  /** The timer a landing waits on between looks at its thread and at GitHub. */
  landingWaits?: Schedule;
  /** The rules of an organization on this computer. Tests pass their own. */
  organization?: () => OrganizationRead | null;
  /** Lets a report recipe run. Off in the app until a report thread refuses Accept. */
  reportRuns?: boolean;
  nativeProfile?: () => NativeProfileResolution;
  nativeProfiles?: () => NativeProfileResolution[];
  nativeSpawn?: Parameters<typeof startReplacement>[2]['spawn'];
  /** Test seam for the Grok process. Production leaves it unset. */
  xaiSpawn?: AcpSpawn;
  /** Test seam for finding grok. Production searches PATH and ~/.grok/bin. */
  xaiResolve?: () => ReturnType<typeof resolveXaiClient>;
  anthropicUsageReader?: Parameters<
    typeof import('../providers/anthropic/native-usage-reader.ts').startAnthropicUsageReader
  >[1];
  openAiUsageClient?: (options?: { cachedOnly?: boolean }) => NativeProfileResolution;
  openAiUsageSpawn?: Parameters<typeof startNativeSession>[1]['spawn'];
  googleApiFetch?: GoogleFetch;
  googleProjectKeys?: ProjectKeys;
  googleUsageClient?: () => GoogleUsageClientResolution;
  googleUsageSpawn?: Parameters<typeof startGoogleUsage>[0]['spawn'];
  googleAcp?: AcpDependencies & {
    resolve?: (proof: AcpSetupProof | null, agents: readonly GoogleAgent[]) => AcpProfileResolution;
    spawn?: Parameters<typeof startGoogleAcpSetup>[0]['spawn'];
    /**
     * Finds the signed Google agents on the device. Without it, a controller that may fetch
     * clients scans the device itself, and any other runs the 1.4.0 bundle alone.
     */
    scan?: () => Promise<GoogleScan>;
  };
  googleAcpInstall?: AcpInstallDependencies;
  registerGoogleAcp?: boolean;
  localInputHelper?: LocalInputHelper;
  localInput?: Parameters<typeof startLocalSecretInput>[2];
  /** True when the runtime at the endpoint answers without a token. Tests pass their own. */
  localProbe?: (
    endpoint: string,
  ) => Promise<boolean | 'token-required' | 'timeout' | 'unavailable' | 'open'>;
  /** The fetch for OpenAI-compatible Local endpoints. Tests pass a fake server's. */
  localFetch?: typeof fetch;
  /** The fetch for webhook posts. Tests pass their own. */
  webhookFetch?: typeof fetch;
  /** Where a dropped webhook post is logged. Tests pass their own. */
  webhookLog?: (line: string) => void;
  localDiscovery?: Omit<Parameters<typeof startLocalDiscovery>[2], 'lifecycle'>;
  localWriter?: Omit<Parameters<typeof startLocalReplacement>[2], 'lifecycle' | 'onSubmitted'>;
  prepareVerification?: typeof prepareToolchain;
  /** Whether the tool runs. Tests pass their own. The controller asks the computer once. */
  gitState?: () => GitState;
  /** Chat adapters by family. A family without one refuses new chat turns. */
  chatAdapters?: ReadonlyMap<ChatFamily, ChatAdapter>;
  /** The chat client per family, found by version range. Without one, the profiles stand in. */
  chatClients?: ChatClientResolvers;
  /**
   * CrewKite's own client copies: their folder and the one network access that fetches them.
   * Without it nothing is fetched. A test passes `host` so a fetch runs the same on any platform.
   */
  managedClients?: Pick<FetchOptions, 'root' | 'fetch' | 'host'>;
  /** Fixed Anthropic picker rows for a scripted setup, in place of reading the client. */
  anthropicModels?: readonly AnthropicLiveModel[];
  /** Digests of this boot and machine for a home. Tests pass their own. */
  launchIdentity?: (home: string) => LaunchIdentity;
  /**
   * The preview process and the browser capture for the screenshot check. Tests pass their own.
   * The declared previews always come from the store.
   */
  previews?: Omit<PreviewHost, 'declared'>;
};

/** The shortest gap between two plan reads after Grok turns (ADR 0082). */
const XAI_PLAN_INTERVAL_MS = 60_000;

export class Controller {
  readonly store!: Store;
  readonly home: string;
  /** Read once at startup. Each launch intent writes it in the intent's own transaction. */
  readonly launchIdentity!: LaunchIdentity;
  readonly now: () => string;
  readonly timeZone: string;
  readonly id: (prefix: IdPrefix) => string;

  artifacts!: ArtifactFiles;
  private readonly outputAbort = new AbortController();
  private readonly clientFetches = new Map<ManagedFamily, Promise<void>>();
  /** How the last fetch this run ended, so a card where no copy runs can say what it got. */
  private readonly clientFetchEnds = new Map<ManagedFamily, FetchEnd>();
  /**
   * OpenAI copies by digest whose thread a writer refused this run, with the sentence that says
   * why. Chat keeps running them. The writers wait for Check again.
   */
  readonly writerRefusals = new Map<string, string>();
  private readonly outputPreparations = new Map<string, Promise<Artifact>>();
  private readonly outputReads = new Set<Promise<CommandResult>>();
  evidence!: CandidateEvidence;
  readonly formatting = new Map<string, { promise: Promise<void>; abort: AbortController }>();
  readonly cancelledJobs = new Set<string>();
  readonly jobCancels = new Map<string, () => void>();
  readonly reviewWorkers = new Map<string, OwnedWorker>();
  readonly jobs = new Map<string, OwnedCommand | ToolchainVerification>();
  verificationPreparation?: {
    key: string;
    hash: string;
    principal: string;
    taskId: string;
    abort: AbortController;
    promise: Promise<CommandResult>;
  };
  /** Design and recipe drafts still waiting on their model, by command key. */
  private readonly drafts = new Map<
    string,
    { hash: string; principal: string; promise: Promise<CommandResult> }
  >();
  readonly nativeReviewWorkers = new Map<string, NativeReviewRuntime>();
  localSecret: LocalSecretCell | null = null;
  localOperation?: LocalOperationRuntime;
  readonly pendingLocalLaunches = new Set<string>();
  readonly localWriters = new Map<string, LocalWriterRuntime>();
  readonly combinedCheckOwners = new Map<string, { stop: () => void; done: Promise<void> }>();
  readonly combinedPipelines = new Map<string, Promise<void>>();
  readonly combinedOperations = new Map<string, { stop: () => void; done: Promise<unknown> }>();
  conversation!: TaskConversation;
  private readonly owner: DatabaseSync;
  closed = false;
  projectionCache?: Map<string, unknown>;
  readonly options: ControllerOptions;
  profiles: NativeProfileResolution[];
  private closing?: Promise<void>;
  private readonly webhook: WebhookNotifier;
  private readonly away: Away;
  /** Clients attached to this controller, as the server counts them. Schedules start only then. */
  private clients = 0;
  readonly workers = new Map<string, FakeRuntime | NativeRuntime>();
  readonly quotaRetries = new Map<string, () => void>();
  /** OpenAI Connects so far. A model read that spans one cannot sign out the new connection. */
  private openAiConnects = 0;
  private chatModelRead?: {
    stopped: boolean;
    stop?: () => void;
    promise: Promise<CommandResult>;
  };
  /** Each family's first usage read since launch, or Local's reconnect, until it ends. */
  readonly launchReads = new Map<ChatFamily, Promise<unknown>>();
  /** Ends when the launch reconnect of Local connects, fails or is disconnected. */
  readonly localLaunch = Promise.withResolvers<void>();
  openAiUsageRead?: {
    id: string;
    stopped: boolean;
    handle?: { stop: () => void };
    done: Promise<void>;
  };
  /** The sign-in of CrewKite's own OpenAI client home while it waits for the browser, or how it ended. */
  openAiSignIn?: {
    key: string;
    state: 'waiting' | 'failed';
    url: string | null;
    stopped: boolean;
    handle?: { stop: () => void };
    done: Promise<void>;
  };
  usageResolution: GoogleUsageClientResolution;
  googleUsageReport?: {
    commandId: string;
    authorityRevision: number;
    attemptedAt: string | null;
    observedAt: string;
    bindingHash: string;
    home: string | undefined;
    buckets: Parameters<typeof googleUsageObservations>[0];
  };
  private xaiSeen?: { at: number; found: ReturnType<typeof resolveXaiClient> };
  usageRead?: {
    key: string;
    hash: string;
    principal: string;
    abort: AbortController;
    promise: Promise<CommandResult>;
    resolve: (result: CommandResult) => void;
  };
  acpSetupRuntime?: {
    key: string;
    hash: string;
    principal: string;
    promise: Promise<CommandResult>;
    resolve: (result: CommandResult) => void;
    handle?: ReturnType<typeof startGoogleAcpSetup>;
    stopped: boolean;
  };
  /** The Google setup steps the controller starts on its own at launch. */
  googleAcpPreparation?: Promise<void>;
  /**
   * The signed Google agents the last scan found, newest first. Null until a scan completes in
   * this controller, so nothing reads an agent as gone before anyone looked.
   */
  googleAgents: readonly GoogleAgent[] | null = null;
  /** Digests of copies the last scan saw on the device and could not verify this time. */
  googleUnverified = new Set<string>();
  /** Digests refused this session, including refusals carried over from disk. */
  readonly googleRefused = new Set<string>();
  /** The running scan, fetch and qualify work, one after another. */
  googleAgentWork: Promise<void> | null = null;
  /** Scan runs queued or running. While one is, a ready setup off its copy reads as checking. */
  googleAgentRuns = 0;
  /**
   * A catalog read started a scan because the copy in use changed on disk, and no scan has stored
   * a result since. A scan that throws would otherwise start again on every read.
   */
  googleChangeScan = false;
  /** The newer copy a setup command targets, by command key. */
  acpQualifyTarget?: { key: string; client: AcpClient; signIn: boolean };
  /** One controller.log line per provider connect, at launch and on the card's Connect. */
  readonly connectLog = new ConnectLog();
  acpStart?: {
    key: string;
    hash: string;
    principal: string;
    taskId: string;
    runId: string;
    aborted: boolean;
    usageKey?: string;
    authorityRevision?: number;
    deadline: number;
    wallDeadline: number;
    expired: boolean;
    promise: Promise<CommandResult>;
  };

  constructor(options: ControllerOptions) {
    assertSchemaCompatibility(join(options.home, 'state.sqlite'), migrations);
    this.options = options;
    this.anthropicModelRows = options.anthropicModels ?? null;
    this.googleApi = new GoogleApi(
      options.googleApiFetch,
      options.googleProjectKeys ?? projectKeys(options.localInputHelper),
    );
    this.usageResolution = options.googleUsageClient?.() ?? resolveGoogleUsageClient();
    this.profiles = [];
    this.home = options.home;
    this.now = () => TimestampSchema.parse((options.now ?? (() => new Date().toISOString()))());
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.id = options.id ?? createIds(this.now);
    makePrivateFolder(this.home);
    const home = lstatSync(this.home);
    if (!home.isDirectory() || home.isSymbolicLink() || !ownedByUser(this.home, home))
      throw new Error('Controller home must be a private directory.');
    chmodSync(this.home, 0o700);
    // A mode is set above. A Windows access list is only read, so a shared home refuses here.
    if (!privateToUser(this.home, lstatSync(this.home)))
      throw new Error('Controller home must be a private directory.');
    const ownerPath = join(this.home, 'owner.sqlite');
    const ownerFile = openSyncNoFollow(
      ownerPath,
      constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK,
      0o600,
    );
    try {
      const state = fstatSync(ownerFile);
      if (!state.isFile() || state.nlink !== 1 || !ownedByUser(ownerPath, state))
        throw new Error('Invalid controller ownership file.');
    } finally {
      closeSync(ownerFile);
    }
    chmodSync(ownerPath, 0o600);
    this.owner = new DatabaseSync(ownerPath);
    try {
      this.owner.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
      // The key file joins the home only once this controller owns it.
      this.launchIdentity = (options.launchIdentity ?? readLaunchIdentity)(this.home);
      this.store = new Store(join(this.home, 'state.sqlite'));
      this.away = new Away({ store: this.store, now: this.now });
      this.store.applyMigrations(migrations);
      this.store.transaction(() => {
        for (const value of options.routes ?? []) {
          const route = RouteSchema.parse(value);
          if (!route.fake) throw new Error('Live routes are unsupported in D0.');
          if (!this.store.get('route', route.id)) this.store.put('route', route.id, 0, route);
        }
        for (const value of options.observations ?? []) {
          const observation = ObservationSchema.parse(value);
          if (!this.store.get('route', observation.routeId))
            throw new Error('Usage route is not registered.');
          const key = `${observation.routeId}/${observation.windowId}`;
          if (!this.store.get('window', key)) this.store.put('window', key, 0, observation);
        }
      });
      this.artifacts = new ArtifactFiles(join(this.home, 'artifacts'));
      this.artifacts.recoverIncoming();
      this.evidence = new CandidateEvidence({
        home: this.home,
        artifacts: this.artifacts,
        id: this.id,
        getArtifact: (id) => {
          const artifact = this.store.get<Artifact>('artifact', id);
          if (!artifact) throw new Error('Artifact metadata is missing.');
          return artifact;
        },
      });
      this.profiles = this.resolveProfiles();
      this.conversation = new TaskConversation(this.store);
      this.recover();
      this.nativeConnections().recover();
      // The records change now. Each kept connection's proof starts once startup has finished.
      // A restored account then reads its usage at once, so it does not wait five minutes.
      this.connections()
        .restore()
        .then(() => this.anthropicConnectionUsage().readAll())
        .catch(() => {});
      this.anthropicUsage().recover();
      this.anthropicConnectionUsage().start();
      this.googleInstallation().recover();
      this.taskOperations().recover();
      this.chat().recover();
      this.store.transaction(() => this.captain().recover());
      this.remoteEffects().recover();
      // After the GitHub writes, so their ledger rows already read unresolved.
      this.store.transaction(() =>
        this.remoteEffects().ledger.recover((taskId) => {
          const task = this.store.get<Task>('task', taskId);
          return task && this.projectPath(task.projectId);
        }),
      );
      this.chat().showOpenPushes();
      // After the Accepts and the writes, so a landing cut off in one is read as it ended.
      this.landing().recover();
      this.armQuotaRetries();
      for (const row of this.store.db
        .prepare("SELECT candidate_id FROM publications WHERE state='prepared'")
        .all())
        this.reconcilePublication(row.candidate_id as string);
    } catch (error) {
      this.store?.close();
      this.owner.close();
      throw error;
    }
    // A Google metadata row whose recorded group is proven gone stops holding the gate before the
    // launch steps below look at it. A failure here leaves every hold in place.
    try {
      this.store.transaction(() => recoverGoogleMetadata(this, 'automatic'));
    } catch {}
    // Google setup is three client runs and can take a minute. Recovery above has settled any
    // interrupted step, so the runs that need no click start here.
    if (this.store.hasConnectedOnce('google')) this.connectLog.begin('google', 'auto');
    // A controller that scans for signed Google agents scans first, so the steps see the copy the
    // setup proof names before they decide anything.
    this.googleAcpPreparation = (
      this.googleScan() ? this.refreshGoogleAgents(false) : this.prepareGoogleAcp()
    )
      .catch(() => {})
      .then(() => this.settleGoogleConnect())
      .catch(() => {});
    // Local reconnects its saved endpoint from the desktop at launch.
    if (this.store.hasConnectedOnce('local') && this.localControl().endpoint)
      this.connectLog.begin('local', 'auto');
    // Recovery and the launch steps above have committed what they will. The webhook posts from
    // here, so a restart never posts for work that ended before it started.
    this.webhook = new WebhookNotifier({
      address: () => this.store.webhookUrl(),
      fetch: options.webhookFetch ?? fetch,
      now: () => new Date(this.now()),
      log: options.webhookLog ?? ((line) => process.stderr.write(`${line}\n`)),
      ledger: this.remoteEffects().ledger,
    });
    // Recovery told the tracker what it stopped. A run whose thread it left waiting or finished
    // is read again from the thread once. A failure here leaves the rows as they are, and the
    // controller still starts.
    try {
      this.runTracker().reconcile();
    } catch (error) {
      process.stderr.write(`Recipe runs were not read again at startup: ${String(error)}\n`);
    }
    // A step whose turn recovery failed ends from the turn's row.
    try {
      this.results().reconcile();
    } catch (error) {
      process.stderr.write(`Step records were not closed at startup: ${String(error)}\n`);
    }
    this.armXaiPlan();
    // Schedules read the runs as the tracker left them. A start that came due while CrewKite was
    // closed waits for the first client to attach.
    try {
      this.scheduler().wake();
    } catch {}
  }

  /**
   * The server tells the controller how many clients are attached. The first one after a time
   * with none lets the schedules make the starts they missed. Nothing here can refuse a client:
   * a schedule that fails to wake is logged and the client attaches all the same.
   */
  clientsChanged(count: number) {
    const first = this.clients === 0 && count > 0;
    this.clients = count;
    if (!first || this.closed) return;
    try {
      this.scheduler().wake();
    } catch (error) {
      process.stderr.write(`Schedules did not wake: ${String(error)}\n`);
    }
    void this.carryOn();
  }

  /**
   * What a restart cut off while the person is away goes on now. The providers' launch reads come
   * first, for a minute at most, so a turn does not start on what was known before the restart.
   */
  private async carryOn() {
    if (!this.chat().carries) return;
    const bound = Promise.withResolvers<void>();
    const cancel = (this.options.scheduleStarts ?? defaultSchedule)(bound.resolve, LAUNCH_READS_MS);
    await Promise.race([Promise.allSettled([...this.launchReads.values()]), bound.promise]);
    cancel();
    if (!this.closed) this.chat().carryOn();
  }

  private schedulerRuntime?: Scheduler;
  private scheduler(): Scheduler {
    this.schedulerRuntime ??= new Scheduler({
      store: this.store,
      now: this.now,
      recipes: this.recipes(),
      runs: this.recipeRuns(),
      projectPath: (projectId) => this.projectPath(projectId),
      families: () => this.withProfiles(() => this.chatCatalog().families),
      // The same read a start at reset makes before it runs anything.
      refreshUsage: async (family) => {
        if (family === 'openai') await this.refreshOpenAiUsage('interval');
        else if (family === 'anthropic') await this.anthropicUsage().refreshWhenDue(this.id('cmd'));
        else if (family === 'xai') await this.requestXaiPlan();
        else await this.refreshGoogleUsage('interval');
      },
      launchRead: (family) => this.launchReads.get(family),
      issues: (work, taken) => this.remoteEffects().issueWork(work, taken),
      startsFrom: (projectId) => this.landing().startsFrom(projectId),
      attached: () => this.clients > 0,
      schedule: this.options.scheduleStarts,
      notify: (notice) => {
        this.away.heard(notice);
        this.webhook?.notify(notice);
      },
      changed: (projectId, recipeId) =>
        this.event('recipes.changed', null, 0, { projectId, recipeId }),
    });
    return this.schedulerRuntime;
  }

  // Built on the first event, so the runs hear what startup recovery stops.
  private runTrackerRuntime?: RunTracker;
  private runTracker(): RunTracker {
    this.runTrackerRuntime ??= new RunTracker({
      store: this.store,
      now: this.now,
      home: this.home,
      projectPath: (projectId) => this.projectPath(projectId),
      families: () => this.withProfiles(() => this.chatCatalog().families),
      changed: (projectId, recipeId) =>
        this.event('recipes.changed', null, 0, { projectId, recipeId }),
      onRun: (next, before) => this.scheduler().settled(next, before),
      goesOn: (taskId) => this.away.waiting().some((entry) => entry.taskId === taskId),
    });
    return this.runTrackerRuntime;
  }

  // Built on the first event too, so the records hear what startup recovery stops.
  private resultsRuntime?: ResultRecorder;
  private results(): ResultRecorder {
    this.resultsRuntime ??= new ResultRecorder({
      store: this.store,
      // shortcut: record IDs borrow a message ID's time-ordered suffix, like run IDs do. Upgrade:
      // add 'srs' to IdPrefix and to the testkit ID helper.
      id: () => `srs_${this.id('msg').slice(4)}`,
      home: this.home,
      projectPath: (projectId) => this.projectPath(projectId),
      now: this.now,
    });
    return this.resultsRuntime;
  }

  /** The commands that came through the window of the app that started this controller. */
  private readonly fromWindow = new WeakSet<Command>();
  private readonly organization = new Organization();
  private landingRuntime?: LandingService;
  private landing(): LandingService {
    this.landingRuntime ??= new LandingService({
      store: this.store,
      home: this.home,
      threads: () => this.chat(),
      workers: () => this.workers.size > 0,
      sandbox: this.sandbox(),
      organization: this.options.organization ?? (() => this.organization.read()),
      log: {
        fetch: this.options.webhookFetch ?? fetch,
        schedule: this.options.schedule ?? defaultSchedule,
      },
      effects: () => this.remoteEffects(),
      identity: () => this.options.identity,
      projectPath: (projectId) => this.projectPath(projectId),
      now: this.now,
      // shortcut: a landing's ID borrows a message ID's time-ordered suffix, like run IDs do.
      // Upgrade: add 'lnd' to IdPrefix and to the testkit ID helper.
      id: () => this.id('msg').slice(4),
      away: this.away,
      schedule: this.options.landingWaits ?? this.options.schedule ?? defaultSchedule,
      notice: (event) => {
        this.away.heard(event);
        postThreadNotice(this.store, this.webhook, event);
      },
    });
    return this.landingRuntime;
  }

  private remoteEffectsRuntime?: RemoteEffects;
  private remoteEffects(): RemoteEffects {
    this.remoteEffectsRuntime ??= new RemoteEffects({
      store: this.store,
      home: this.home,
      now: this.now,
      id: () => this.id('rfx'),
      projectPath: (projectId) => this.projectPath(projectId),
      environment: this.options.gitEnvironment,
      // The thread hears each change and reads the record again. A landing saves what its own
      // write came to with the write.
      changed: (taskId, change) => {
        this.event(
          'remote-effect.updated',
          taskId,
          this.store.get<Task>('task', taskId)?.revision ?? 0,
          change,
        );
        if (change.state === 'applied') this.landing().wrote(change.id);
      },
    });
    return this.remoteEffectsRuntime;
  }

  private taskOperationRuntime?: TaskOperations;
  private taskOperations(): TaskOperations {
    if (this.taskOperationRuntime) return this.taskOperationRuntime;
    this.taskOperationRuntime = new TaskOperations({
      store: this.store,
      artifacts: this.artifacts,
      home: this.home,
      now: this.now,
      id: (prefix) => this.id(prefix),
      event: (record) =>
        this.event(
          'operation.updated',
          record.taskId,
          record.revision,
          taskOperationSummary(record),
        ),
      launchIdentity: this.launchIdentity,
    });
    return this.taskOperationRuntime;
  }

  /** The person's MCP servers as the desktop last supplied them. Memory only. */
  private readonly mcpServers = new McpRegistry();
  private extensionRuntime?: ExtensionHost;
  private extensions(): ExtensionHost {
    this.extensionRuntime ??= new ExtensionHost({
      home: this.home,
      task: (taskId) => this.store.get<Task>('task', taskId),
      readThread: (taskId) => this.chat().readThread({ taskId, limit: 50 }),
      emit: (task, payload) => this.event('extension.event', task.id, task.revision, payload),
    });
    return this.extensionRuntime;
  }

  private savedPrompts(
    command: Extract<
      Command,
      { command: 'ReadChatPrompts' | 'SaveChatPrompt' | 'DeleteChatPrompt' }
    >,
  ): CommandResult {
    try {
      const prompts =
        command.command === 'SaveChatPrompt'
          ? savePrompt(this.home, command.payload)
          : command.command === 'DeleteChatPrompt'
            ? deletePrompt(this.home, command.payload.name)
            : readPrompts(this.home);
      return { outcome: 'applied', data: { kind: 'chat-prompts', ...prompts } };
    } catch (failure) {
      if (failure instanceof PromptsRefused)
        return { outcome: 'blocked', reason: failure.reason, next: failure.next };
      throw failure;
    }
  }

  private notesRuntime?: ProjectNotes;
  private projectNotes(): ProjectNotes {
    // shortcut: notes borrow a message ID's time-ordered suffix, like turns do. Upgrade: add
    // 'not' to IdPrefix and to the testkit ID helper.
    this.notesRuntime ??= new ProjectNotes(
      this.store.db,
      this.now,
      () => `not_${this.id('msg').slice(4)}`,
    );
    return this.notesRuntime;
  }

  private designRuntime?: DesignSystems;
  private designSystems(): DesignSystems {
    this.designRuntime ??= new DesignSystems({
      store: this.store,
      now: this.now,
      projectPath: (projectId) => this.projectPath(projectId),
      saved: (projectId, system, versionHash) =>
        this.designChecks().saved(projectId, system, versionHash),
      draftTurn: async (input) => {
        const selection = this.orchestratorSelection();
        return selection && this.chat().oneTurn({ ...input, role: 'orchestrator', selection });
      },
    });
    return this.designRuntime;
  }

  private recipesRuntime?: Recipes;
  private recipes(): Recipes {
    this.recipesRuntime ??= new Recipes({
      store: this.store,
      now: this.now,
      reportRuns: this.options.reportRuns,
      // shortcut: recipe IDs borrow a message ID's time-ordered suffix, like notes do. Upgrade:
      // add 'rcp' to IdPrefix and to the testkit ID helper.
      id: () => `rcp_${this.id('msg').slice(4)}`,
      home: this.home,
      projectPath: (projectId) => this.projectPath(projectId),
      readiness: (selections) =>
        this.withProfiles(() => {
          const families = this.chatCatalog().families;
          return selections.map((selection) => {
            const family = families.find((entry) => entry.family === selection.family);
            if (!family?.connected) return 'not-connected';
            if (!this.chatSelection(selection, families)) return 'model-unknown';
            return null;
          });
        }),
      armed: (record, body, approved) => this.scheduler().armed(record, body, approved),
      forgotten: (recipeId) => this.scheduler().forgotten(recipeId),
      changed: (projectId, recipeId) =>
        this.event('recipes.changed', null, 0, { projectId, recipeId }),
    });
    return this.recipesRuntime;
  }

  private recipeDescriptionsRuntime?: RecipeDescriptions;
  private recipeDescriptions(): RecipeDescriptions {
    this.recipeDescriptionsRuntime ??= new RecipeDescriptions({
      projectPath: (projectId) => this.projectPath(projectId),
      now: () => this.now(),
      selection: () => this.orchestratorSelection(),
      turn: (input) => this.chat().oneTurn({ ...input, role: 'orchestrator' }),
    });
    return this.recipeDescriptionsRuntime;
  }

  private captainRuntime?: Captain;
  private captain(): Captain {
    this.captainRuntime ??= new Captain({
      store: this.store,
      now: this.now,
      // shortcut: question IDs borrow a message ID's time-ordered suffix, like notes do. Upgrade:
      // add 'cpt' to IdPrefix and to the testkit ID helper.
      id: () => `cpt_${this.id('msg').slice(4)}`,
      timeZone: this.timeZone,
      families: () => this.withProfiles(() => this.chatCatalog().families),
      select: (selection, families) => this.chatSelection(selection, [...families]),
      localContext: (model) => this.localContext(model),
      turn: (input) => this.chat().oneTurn({ ...input, projectId: null, role: 'ask' }),
      send: (taskId, text, effects) =>
        this.chat().sendMessage(
          { taskId, text, role: 'assistant', attachments: [], files: [] },
          effects,
        ),
      changed: (turnId) => this.event('captain.changed', null, 0, { turnId }),
      settled: (family) => void this.readAndSweep(family),
    });
    return this.captainRuntime;
  }

  private recipeRunsRuntime?: RecipeRuns;
  private recipeRuns(): RecipeRuns {
    this.recipeRunsRuntime ??= new RecipeRuns({
      store: this.store,
      now: this.now,
      // shortcut: run IDs borrow a message ID's time-ordered suffix, like recipe IDs do. Upgrade:
      // add 'rrn' to IdPrefix and to the testkit ID helper.
      id: () => `rrn_${this.id('msg').slice(4)}`,
      home: this.home,
      projectPath: (projectId) => this.projectPath(projectId),
      recipes: this.recipes(),
      createTask: (input) => this.createTask(input),
      startThread: (task, setup, effects, matches) =>
        this.chat().startRecipeThread(task, setup, effects, matches),
      families: () => this.withProfiles(() => this.chatCatalog().families),
      landing: (taskId) => this.landing().threadLanding(taskId),
      changed: (projectId, recipeId) =>
        this.event('recipes.changed', null, 0, { projectId, recipeId }),
      reportRuns: this.options.reportRuns,
    });
    return this.recipeRunsRuntime;
  }

  /**
   * The model a project's own question runs on: the orchestrator of the default crew when that
   * crew is saved with one, else the model a new thread starts on. Null when nothing can run it.
   */
  private orchestratorSelection(): ChatModelSelection | null {
    const { crews, defaultCrew } = this.savedCrews().read();
    const pinned = crews
      .find((crew) => `saved:${crew.id}` === defaultCrew)
      ?.members.find((member) => member.role === 'orchestrator')?.selection;
    return (pinned && this.chatSelection(pinned)) || this.chatSelection();
  }

  /**
   * A draft asks its model before the command's transaction opens. A retry that arrives while the
   * model is still answering waits for that answer, so one key never asks a model twice.
   */
  private drafting(
    command: Extract<Command, { command: 'DraftDesignSystem' | 'DraftRecipeFromDescription' }>,
    principal: string,
  ): Promise<CommandResult> {
    const hash = hashCanonical(command);
    const running = this.drafts.get(command.key);
    if (running)
      return running.hash === hash && running.principal === principal
        ? running.promise
        : Promise.resolve({
            outcome: 'denied',
            reason: 'idempotency-key-reused',
            next: 'Use a new key for changed command content.',
          });
    const commit = () => this.commitCommand(command, principal);
    const promise = (
      command.command === 'DraftDesignSystem'
        ? this.designSystems().drafting(command.payload, commit)
        : this.recipeDescriptions().describing(command.payload, commit)
    ).finally(() => this.drafts.delete(command.key));
    this.drafts.set(command.key, { hash, principal, promise });
    return promise;
  }

  /**
   * A merge is proposed only when its head merges cleanly onto the pull request's base, fetched
   * now, and GitHub's required checks and rules let it through. A conflict refuses with its paths,
   * and Resolve conflicts in the Changes tab starts the resolution. The proposal names what GitHub
   * showed, and the send reads it again.
   */
  private async proposeMerge(
    command: Extract<Command, { command: 'ProposeRemoteEffect' }>,
    principal: string,
  ): Promise<CommandResult> {
    const { taskId, target, request } = command.payload;
    if (request.kind !== 'merge' || !this.store.get<Task>('task', taskId))
      return { outcome: 'blocked', reason: 'task-not-found', next: 'Choose a registered task.' };
    if (!target.baseRef)
      return {
        outcome: 'blocked',
        reason: 'merge-base-unknown',
        next: 'Name the branch the pull request merges into, then propose the merge.',
      };
    // The base is fetched from the remote that points at the pull request's repository, so a
    // repository no remote of the project names refuses before any fetch or GitHub read.
    const remote = this.remoteEffects().remoteFor(taskId, target.repo);
    if (!remote)
      return {
        outcome: 'blocked',
        reason: 'repository-not-a-remote',
        next: `${target.repo.host}/${target.repo.owner}/${target.repo.name} is not a remote of this project. Choose the project's own repository.`,
      };
    const checked = await this.chat().checkMerge({
      taskId,
      remote,
      base: target.baseRef,
      head: request.expectedHead,
    });
    if (checked.outcome !== 'applied') return checked;
    const ready = await this.remoteEffects().mergeReadiness(target);
    if (ready.reason !== null)
      return { outcome: 'blocked', reason: 'merge-not-ready', next: ready.reason };
    const proposed = this.commitCommand(command, principal);
    return proposed.outcome === 'applied' ? { ...proposed, next: ready.line } : proposed;
  }

  private designChecksRuntime?: DesignChecks;
  private designChecks(): DesignChecks {
    this.designChecksRuntime ??= new DesignChecks({
      store: this.store,
      now: this.now,
      // shortcut: findings borrow a message ID's time-ordered suffix, like notes do. Upgrade: add
      // 'dsf' to IdPrefix and to the testkit ID helper.
      id: () => `dsf_${this.id('msg').slice(4)}`,
      projectPath: (projectId) => this.projectPath(projectId),
      scratchDirectory: (taskId) => chatScratchDirectory(this.home, taskId),
      recordRun: (taskId, run) => this.chat().recordCheckRun(taskId, run),
      checksInCopy: (taskId) => this.chat().checksInCopy(taskId),
    });
    return this.designChecksRuntime;
  }

  private dependenciesRuntime?: DependencyPreparer;
  /** The dependency copy for each writable directory. Each copy's checks ask it for their environment. */
  dependencies(): DependencyPreparer {
    this.dependenciesRuntime ??= new DependencyPreparer({
      store: this.store,
      home: this.home,
      now: this.now,
      // shortcut: borrows a message ID's time-ordered suffix, like findings do. Upgrade: add 'prp'
      // to IdPrefix and to the testkit ID helper.
      id: () => `prp_${this.id('msg').slice(4)}`,
      projectPath: (projectId) => this.projectPath(projectId),
    });
    return this.dependenciesRuntime;
  }

  private readonly googleApi: GoogleApi;
  private connectionsRuntime?: Connections;
  connections(): Connections {
    // A connection's profile folder sits under the state root its turns' environment names, so
    // the folder the person signs in to is the one its turns run in.
    const environment = (connection: Connection) =>
      connection.family === 'anthropic'
        ? {
            ...this.chatEnvironment('anthropic'),
            CREWKITE_CLAUDE_PROFILE: connection.profileId,
          }
        : { ...this.chatEnvironment('openai'), CREWKITE_CODEX_PROFILE: connection.profileId };
    this.connectionsRuntime ??= new Connections({
      store: this.store,
      now: this.now,
      timeZone: this.timeZone,
      // shortcut: borrows a message ID's time-ordered suffix, like findings do. Upgrade: add 'con'
      // to IdPrefix and to the testkit ID helper.
      id: () => `con_${this.id('msg').slice(4)}`,
      client: {
        projectKeysAvailable: () => this.googleApi.available(),
        forgetProjectKey: (id) => this.googleApi.forget(id),
        prepare: (connection) => {
          if (connection.backend === 'google-api') return;
          if (connection.family !== 'anthropic')
            return prepareCodexHome(nativeDiscoveryEnvironment(environment(connection)));
          // The API settings are in place before the line exists, so a refusal here stops the
          // add. The guard makes the folder when it writes.
          if (connection.billingMode === 'api')
            return guardConsoleSignIn(environment(connection), connection.profileId);
          prepareClaudeConfigDir(environment(connection));
        },
        loginLine: (connection) =>
          connection.backend === 'google-api'
            ? googleApiLogin(connection.connectionId)
            : connection.family === 'anthropic'
              ? connection.billingMode === 'subscription'
                ? anthropicSubscriptionLoginLine(environment(connection), connection.profileId)
                : guardedApiLoginLine(environment(connection), connection.profileId)
              : connection.billingMode === 'subscription'
                ? openAiSubscriptionLoginLine(environment(connection), connection.profileId)
                : openAiApiLoginLine(environment(connection), connection.profileId),
        readMode: (connection) => this.readConnectionMode(connection),
        secondAccount: (family) =>
          family === 'openai' ? OPENAI_SECOND_ACCOUNT : ANTHROPIC_SECOND_ACCOUNT,
        sameAsPrimary: (connection) =>
          connection.family === 'openai'
            ? this.openAiSameAsPrimary(connection)
            : this.anthropicSameAsPrimary(connection),
        signOut: (connection) =>
          connection.backend === 'google-api'
            ? Promise.resolve()
            : connection.family === 'anthropic'
              ? this.signOutAnthropicConnection(connection)
              : this.signOutOpenAiConnection(connection),
      },
      stopTurns: (connectionId) => {
        this.googleApi.clear(connectionId);
        this.chat().stopConnectionTurns(connectionId);
      },
      dropGrants: (connectionId) => this.chat().dropGrants(connectionId),
    });
    return this.connectionsRuntime;
  }

  /**
   * The mode an API connection's own profile is signed in with, read by its client outside any
   * turn: OpenAI's account read, Anthropic's auth status. Each runs once through the owned process
   * path with its own timeout and sends no prompt. Null when signed out, undefined when the client
   * could not be run or named nothing CrewKite can place.
   */
  private async readConnectionMode(
    connection: Connection,
  ): Promise<BillingMode | null | undefined> {
    if (connection.backend === 'google-api') return this.googleApi.restore(connection.connectionId);
    if (connection.family === 'anthropic' && connection.billingMode === 'subscription')
      return this.readAnthropicAccountMode(connection);
    if (connection.family === 'openai' && connection.billingMode === 'subscription')
      return connection.backend === 'native-client'
        ? this.readOpenAiSubscription(connection)
        : undefined;
    if (connection.billingMode !== 'api' || connection.backend !== 'native-client') return;
    if (connection.family === 'anthropic') {
      const metadata = await this.anthropicAuthStatus(connection);
      return metadata ? authStatusMode(metadata) : undefined;
    }
    const profile = connection.family === 'openai' ? this.options.openAiUsageClient?.() : undefined;
    if (!profile?.facts.available || !profile.client || !profile.environment) return;
    const directory = mkdtempSync(join(this.home, 'openai-proof-'));
    try {
      const { metadata } = await startOpenAiAccountStep(
        {
          ...profile.client,
          directory,
          repositoryRoot: this.home,
          environment: { ...profile.environment, CREWKITE_CODEX_PROFILE: connection.profileId },
        },
        'read',
        { schedule: this.options.schedule, spawn: this.options.openAiUsageSpawn },
      ).result;
      return metadata?.success ? metadata.mode : undefined;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * The first Anthropic sign-in read again with the check its own Connect runs, journal and all.
   * Unknown unless that check landed a fresh record, so a saved signed-in never reads as new. A
   * signed-out answer drops what threads allowed on it, as any sign-out does.
   */
  private async rereadAnthropicFirstSignIn(): Promise<'signed-in' | 'signed-out' | 'unknown'> {
    if (this.closed || this.anthropicUsage().blocker()) return 'unknown';
    const key = this.id('cmd');
    const directory = join(this.home, 'native', `connection-${key}`);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const result = await this.nativeConnections().check(
        {
          key,
          requestHash: hashCanonical({ key, guard: true }),
          profile: this.anthropicChatProfile(),
          directory,
          repositoryRoot: this.home,
        },
        { spawn: this.options.nativeSpawn, schedule: this.options.schedule },
      );
      const state = this.nativeConnections().status().state;
      // A signed-out record answers blocked with no reason. Every refusal before a read has one.
      if (state === 'signed-out' && result.outcome === 'blocked' && !result.reason) {
        this.settleAnthropicConnect(result);
        return 'signed-out';
      }
      return state === 'signed-in' && result.outcome === 'applied' ? 'signed-in' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * After Check sign-in on an Anthropic API connection, reads every subscription route again with
   * the status read the person's own Check uses, and says which route that was ready now reads
   * signed out. The second account's record drops to disconnected the way any sign-out does.
   * The reads start with the API proof, so Check sign-in waits for the slower of the two.
   */
  private readAnthropicSubscriptions(): Promise<string | null> {
    const second = this.store
      .connections()
      .find((value) => value.family === 'anthropic' && value.billingMode === 'subscription');
    return subscriptionsAfterApiSignIn([
      {
        account: 1,
        wasReady: this.nativeConnections().status().state === 'signed-in',
        read: () => this.rereadAnthropicFirstSignIn(),
      },
      ...(second
        ? [
            {
              account: 2 as const,
              wasReady: second.readiness === 'ready',
              read: async () => {
                const proof = await this.connections().prove(second.connectionId, false);
                return proof.reason === 'signed-out'
                  ? ('signed-out' as const)
                  : proof.reason === 'proof-unavailable'
                    ? ('unknown' as const)
                    : ('signed-in' as const);
              },
            },
          ]
        : []),
    ]);
  }

  /**
   * What `claude auth status` says in a folder: a connection's own, or the person's when none is
   * named. It runs through the owned process path and sends no prompt. Null when the client could
   * not be run.
   */
  private async anthropicAuthStatus(connection: Connection | null, identity = false) {
    const profile = this.chatClientFor('anthropic').profile;
    if (!profile?.facts.available || !profile.client || !profile.environment) return null;
    const directory = mkdtempSync(join(this.home, 'anthropic-proof-'));
    try {
      const { metadata } = await startNativeAuthStatus(
        {
          ...profile.client,
          directory,
          repositoryRoot: this.home,
          environment: connection
            ? { ...profile.environment, CREWKITE_CLAUDE_PROFILE: connection.profileId }
            : profile.environment,
        },
        { schedule: this.options.schedule, spawn: this.options.nativeSpawn, identity },
      ).result;
      return metadata;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * The mode a second Anthropic account's own folder is signed in with. It reads `claude auth
   * status` there, never the person's own sign-in, and keeps the identity the client names on the
   * connection. The check requires a subscription, so an API sign-in in that folder reads as api.
   */
  private async readAnthropicAccountMode(
    connection: Connection,
  ): Promise<BillingMode | null | undefined> {
    const metadata = await this.anthropicAuthStatus(connection, true);
    if (!metadata) return;
    const mode = authStatusMode(metadata);
    const current = this.store.connection(connection.connectionId);
    if (current && current.identity !== metadata.identity) {
      const { identity: _old, ...rest } = current;
      this.store.transaction(() =>
        this.store.putConnection(
          { ...rest, ...(metadata.identity ? { identity: metadata.identity } : {}) },
          this.now(),
        ),
      );
    }
    return mode;
  }

  /**
   * True only when the person's own client and the second account's folder both report an identity
   * and the two match. Either one missing leaves the person's own label as the only check.
   */
  private async anthropicSameAsPrimary(connection: Connection): Promise<boolean> {
    if (connection.family !== 'anthropic') return false;
    const own = this.store.connection(connection.connectionId)?.identity;
    return this.connections().comparePrimary(
      'anthropic',
      connection.connectionId,
      own,
      async () => {
        const status = await this.anthropicAuthStatus(null, true);
        return {
          identity: status?.identity,
          subscription: !!status && authStatusMode(status) === 'subscription',
        };
      },
    );
  }

  private connectionUsageRuntime?: AnthropicConnectionUsage;
  /** The five-minute read of each Anthropic subscription account, one at a time. */
  anthropicConnectionUsage(): AnthropicConnectionUsage {
    this.connectionUsageRuntime ??= new AnthropicConnectionUsage({
      store: this.store,
      home: this.home,
      now: this.now,
      resolve: () => this.anthropicChatProfile(),
      folder: (connection) =>
        ownedClaudeConfigDir({
          ...this.chatEnvironment('anthropic'),
          CREWKITE_CLAUDE_PROFILE: connection.profileId,
        }) as string,
      primaryRead: () => this.anthropicUsage().activeRead(),
      primaryBlocked: () => !!this.anthropicUsage().blocker(),
      schedule: this.options.schedule,
      reader: this.options.anthropicUsageReader,
      // A second account's turn closes its usage pair on the first reading of that account after
      // it ends, which arrives here and not with the person's own read.
      onRead: () => {
        this.clientCardChanged('anthropic');
        this.sweepTurnUsage();
      },
    });
    // The person's own read is skipped or refused while an account read runs.
    this.anthropicUsage().skipWhile(() => this.connectionUsageRuntime?.busy() ?? false);
    return this.connectionUsageRuntime;
  }

  /**
   * Forget on an OpenAI connection signs out its own Codex home. The first sign-in has its own
   * command, and no other family's client is touched here.
   */
  private async signOutOpenAiConnection(connection: Connection) {
    if (connection.family !== 'openai' || connection.backend !== 'native-client') return;
    await this.signOutOpenAiConnectionHome(connection);
  }

  /**
   * Forget on an Anthropic connection, API or second account, signs out its own configuration
   * folder. The person's own sign-in lives in the default folder and is not touched.
   */
  private async signOutAnthropicConnection(connection: Connection) {
    if (connection.billingMode === 'local' || connection.backend !== 'native-client') return;
    const profile = this.chatClientFor('anthropic').profile;
    if (!profile?.facts.available || !profile.client || !profile.environment) return;
    const directory = mkdtempSync(join(this.home, 'anthropic-sign-out-'));
    try {
      const handle = startNativeAuthStatus(
        {
          ...profile.client,
          directory,
          repositoryRoot: this.home,
          environment: { ...profile.environment, CREWKITE_CLAUDE_PROFILE: connection.profileId },
        },
        { schedule: this.options.schedule, spawn: this.options.nativeSpawn, signOut: true },
      );
      await handle.result;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private crewsRuntime?: SavedCrews;
  private savedCrews(): SavedCrews {
    this.crewsRuntime ??= new SavedCrews(this.store.db, this.now);
    return this.crewsRuntime;
  }

  private turnUsageRuntime?: TurnUsageLog;
  private turnUsage(): TurnUsageLog {
    this.turnUsageRuntime ??= new TurnUsageLog({ store: this.store, now: this.now });
    return this.turnUsageRuntime;
  }

  /** Closes the turn usage pairs a reading that just landed can close. Never throws. */
  sweepTurnUsage() {
    try {
      this.turnUsage().sweep();
    } catch {
      // The next settle or read tries again.
    }
  }

  /**
   * The read after a turn and at a permission card, then a look at the turn usage log once it
   * lands: a pair closes on the first reading after its turn ends. Reads of the log only read. A
   * fresh reading is used as it is (ADR 0069). The freshness is the first sign-in's, so a second
   * account the turn ran on is read anyway, under its own cooldown.
   */
  private readAndSweep(family: ChatFamily, taskId?: string): Promise<unknown> | undefined {
    const read = this.readAfterTurn(family, taskId, !this.readingFresh(family));
    const sweep = () => this.sweepTurnUsage();
    void read?.then(sweep, sweep);
    return read;
  }

  /**
   * Whether every window the catalog shows for the family was observed under FRESH_READING_MS ago
   * and at or after the newest turn there ended and the last sign-out. Such a reading already
   * holds what that turn spent, so another read would only cost a call. A reading from before the
   * turn ended is not fresh for it, which keeps a stop at most one turn past its line (ADR 0069).
   */
  private readingFresh(family: ChatFamily): boolean {
    try {
      const seen = (
        this.chatCatalog().families.find((entry) => entry.family === family)?.remaining ?? []
      ).flatMap((window) => (window.observedAt ? [Date.parse(window.observedAt)] : []));
      if (!seen.length) return false;
      const now = Date.parse(this.now());
      const floor = this.store.readingFloor(family);
      const after = floor === null ? Number.NEGATIVE_INFINITY : Date.parse(floor);
      return seen.every((at) => now - at >= 0 && now - at < FRESH_READING_MS && at >= after);
    } catch {
      return false;
    }
  }

  private sandboxRuntime?: Sandbox;
  /** One for the whole controller. It starts nothing before its first test. */
  private sandbox(): Sandbox {
    this.sandboxRuntime ??= this.options.sandbox ?? new RuntimeSandbox({ home: this.home });
    return this.sandboxRuntime;
  }

  /** Why a command that starts to count on the sandbox can't run yet, or null. */
  private async sandboxFirst(
    command: SandboxedCommand,
    fromWindow: boolean,
  ): Promise<CommandResult | null> {
    if (command.command === 'SetLandingPolicy')
      return this.landing().sandboxRefusal(command.payload, fromWindow);
    if (command.command === 'ResumeLanding')
      return this.landing().resumeRefusal(command.payload, fromWindow);
    const next = await this.sandboxRefusal(command.payload);
    return next === null ? null : { outcome: 'blocked', reason: 'sandbox-unavailable', next };
  }

  /**
   * Attacks the sandbox before a time away counts on it, so the person hears while they are still
   * here that it does not hold. The reason, or null.
   */
  private async sandboxRefusal({ until, sandbox }: SetAwayPayload): Promise<string | null> {
    if (until === null || sandbox === null) return null;
    // One that runs keeps its sandbox, which was tested as it started.
    if (sandbox === undefined && this.away.current()) return null;
    const problem = await this.sandbox().test();
    return problem
      ? `${problem} Fix that, or let the project's checks run outside the sandbox this time.`
      : null;
  }

  private chatRuntime?: ChatService;
  chat(): ChatService {
    this.chatRuntime ??= new ChatService({
      store: this.store,
      artifacts: this.artifacts,
      home: this.home,
      now: this.now,
      timeZone: this.timeZone,
      // shortcut: the shared ID helpers have no turn prefix. A fresh message ID lends its
      // time-ordered suffix. Upgrade: add 'trn' to IdPrefix and to the testkit ID helper.
      id: (prefix) => (prefix === 'trn' ? `trn_${this.id('msg').slice(4)}` : this.id(prefix)),
      emit: (type, taskId, revision, payload) => this.event(type, taskId, revision, payload),
      // The notifier exists once startup is done, so nothing that ended before it is posted.
      notice: (event) => {
        this.away.heard(event);
        postThreadNotice(this.store, this.webhook, event);
        // Finished work may land on its own where the project's policy says so.
        this.landing().heard(event);
      },
      attemptEnded: (attempt) => this.landing().attemptEnded(attempt),
      away: this.away,
      sandbox: this.sandbox(),
      landingSites: (projectId) => this.landing().sites(projectId),
      budgetSpent: (event) => this.landing().budgetSpent(event),
      filesHeld: (taskId, files) => this.landing().filesHeld(taskId, files),
      // A recipe run's row and the plan's step records follow the thread in the same transaction.
      // Both are built on the first event, so they hear what startup recovery stops.
      observe: fanOut(
        this.store,
        {
          run_tracker: (event) => this.runTracker().observe(event),
          step_records: (event) => this.results().observe(event),
          file_waits: ({ kind }) => {
            if (FREES_FILES.has(kind)) this.landingRuntime?.freed();
          },
        },
        (line) => process.stderr.write(`${line}\n`),
      ),
      adapters: this.options.chatAdapters ?? this.defaultChatAdapters(),
      resolveEnvironment: (family) => this.chatEnvironment(family),
      launchIdentity: this.launchIdentity,
      signedOut: (family) => family !== 'xai' && this.store.signedOut(family),
      heldAtNight: (family) => this.heldAtNight(family),
      familyModel: (family) => this.store.familyModel(family),
      projectPath: (projectId) => this.projectPath(projectId),
      projectNotes: (projectId) => this.projectNotes().texts(projectId),
      writingRules: () => this.store.writingRules(),
      resolveSelection: (_taskId, selection, families) => this.chatSelection(selection, families),
      catalog: (_taskId, mode) => this.chatCatalog(mode),
      localContext: (model) => this.localContext(model),
      // A start at reset reads the window again before it runs anything. Local has no window.
      refreshUsage: async (family) => {
        if (family === 'openai') await this.refreshOpenAiUsage('interval');
        else if (family === 'anthropic') await this.anthropicUsage().refreshWhenDue(this.id('cmd'));
        else if (family === 'google') await this.refreshGoogleUsage('interval');
        else if (family === 'xai') await this.requestXaiPlan();
      },
      // A settled turn spent allowance, so the gauge reads again. A usage stop judges that reading
      // before the next turn on the family, and asks again while it waits (ADR 0069).
      onTurnSettled: (family, taskId) => void this.readAndSweep(family, taskId),
      readUsage: (family) => (family === 'xai' ? this.requestXaiPlan() : this.readAndSweep(family)),
      turnUsage: this.turnUsage(),
      launchRead: (family) => this.launchReads.get(family),
      // The turn's thread tools token dies with the turn.
      onTurnEnded: (turnId) => this.threadToolsRuntime?.broker.end(turnId),
      threadToolsDown: () =>
        this.threadToolsRuntime !== undefined && (!this.threadToolsRuntime.ready || this.closed),
      mcp: this.mcpServers,
      previews: {
        ...this.options.previews,
        declared: (projectId) => this.store.designPreview(projectId),
      },
      remoteEffects: this.remoteEffects(),
      dependencies: this.dependencies(),
      // The design check needs no permission and starts no process, so Accept runs it in its own
      // command. A project with no saved design system answers design-system-not-found.
      designCheck: (taskId) => this.designChecks().run(taskId),
    });
    return this.chatRuntime;
  }

  // One broker for the controller's life. Its socket listens once the default adapters exist, and
  // a turn that starts before it listens, or after listening failed, runs without the tools. The
  // chat service asks once per turn, so the packet, the client's config and the thread notice agree.
  private threadToolsRuntime?: {
    broker: ThreadToolsBroker;
    ready: boolean;
    started: Promise<void>;
  };
  private threadToolsBroker() {
    if (this.threadToolsRuntime) return this.threadToolsRuntime;
    const broker = new ThreadToolsBroker({ home: this.home });
    const runtime = { broker, ready: false, started: Promise.resolve() };
    runtime.started = broker.start().then(
      () => {
        runtime.ready = !this.closed;
      },
      () => {
        // The socket stays closed, and every cloud turn runs without the tools.
      },
    );
    this.threadToolsRuntime = runtime;
    return runtime;
  }

  /** The thread tools server for one cloud turn, with a token scoped to its thread and turn. */
  private threadTools(request: ChatTurnRequest): ThreadToolsServer | null {
    const runtime = this.threadToolsRuntime;
    if (!runtime?.ready || this.closed) return null;
    return runtime.broker.mint({
      taskId: request.taskId,
      turnId: request.turnId,
      reader: this.chat().threadReads(request.taskId, request.scratch.directory, request.turnId),
      // At night Google's client asks before each tool of a server, and CrewKite answers for its
      // own.
      ownName: request.nightRules === true,
      run: request.sandboxed,
    });
  }

  /** The context of the Local model a turn would run on, when Local is connected. */
  private localContext(model?: string): number | null {
    const setup = this.localSetup();
    if (setup.connected !== true || setup.observationStale) return null;
    const loaded = (setup.observation?.models ?? []).filter(
      (choice) => choice.state === 'loaded-eligible',
    );
    const chosen =
      model === undefined
        ? (loaded.find((choice) => choice.selectionId === setup.selection?.selectionId) ??
          loaded[0])
        : loaded.find((choice) => choice.identity.modelKey === model);
    if (
      chosen &&
      chosen.selectionId === setup.selection?.selectionId &&
      setup.selection.contextWindow
    )
      return setup.selection.contextWindow;
    return chosen?.contextLength ?? null;
  }

  // What the Google and Local clients last reported about the files they take. Memory only: the
  // next turn on each family reports again.
  private googlePrompt: GooglePromptCapabilities | null = null;
  /** The read of an OpenAI-compatible Local endpoint that last started. Tests wait on it. */
  openAiRead?: Promise<void>;
  private localVision: { modelKey: string; vision: boolean } | null = null;
  // What the OpenAI client said about credits during the last chat turn. The quota read keeps its
  // own copy on disk, and the newer of the two counts.
  private openAiTurnCredits: OpenAiCreditReading | null = null;

  // The Anthropic client's picker rows, read in the background. A read that fails leaves the last
  // rows in place, or none, and the catalog then lists the model IDs this home ran turns on.
  private anthropicModelRows: readonly AnthropicLiveModel[] | null = null;
  private anthropicModelRead = {
    at: Number.NEGATIVE_INFINITY,
    busy: false,
    done: Promise.resolve(false),
  };

  /**
   * Starts a picker read when the last one is old, or at once with `force`. A catalog read never
   * waits for it. The promise says whether rows landed, and a read already running is joined.
   */
  private refreshAnthropicModels(profiles: NativeProfileResolution[], force = false) {
    const read = this.anthropicModelRead;
    if (this.options.anthropicModels || !this.store.hasConnectedOnce('anthropic'))
      return Promise.resolve(false);
    if (read.busy) return read.done;
    const client = this.chatClientFor('anthropic', profiles).profile?.client;
    const now = Date.parse(this.now());
    // Ten minutes after a read, one minute after a miss.
    if (
      !client ||
      this.closed ||
      (!force && now - read.at < (this.anthropicModelRows ? 600_000 : 60_000))
    )
      return Promise.resolve(false);
    read.busy = true;
    read.at = now;
    const directory = join(this.home, 'native', 'chat-models-anthropic');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    read.done = readAnthropicModels({
      executable: client.executable,
      sha256: client.sha256,
      environment: this.chatEnvironment('anthropic'),
      directory,
      spawn: this.options.nativeSpawn as Parameters<typeof readAnthropicModels>[0]['spawn'],
      schedule: this.options.schedule,
    })
      .then((rows) => {
        if (!rows || this.closed) return false;
        this.anthropicModelRows = rows;
        // CrewKite ships no Anthropic model names, so an open picker reads again when the list
        // arrives.
        this.store.transaction(() =>
          this.event('chat.catalog', null, 0, {
            family: 'anthropic',
            models: Math.min(rows.length, 64),
            reason: null,
          }),
        );
        return true;
      })
      .catch(() => false)
      .finally(() => {
        read.busy = false;
      });
    return read.done;
  }

  /** Refresh models on the Anthropic card: read the picker rows from the client CrewKite runs. */
  private async readAnthropicModelsNow(): Promise<CommandResult> {
    if (!this.store.hasConnectedOnce('anthropic'))
      return {
        outcome: 'blocked',
        reason: 'not-connected',
        next: 'Connect Anthropic, then refresh models.',
      };
    if (this.options.anthropicModels) return { outcome: 'applied' };
    return (await this.refreshAnthropicModels(this.resolveProfiles(), true))
      ? { outcome: 'applied' }
      : {
          outcome: 'blocked',
          reason: 'model-read-unavailable',
          next:
            this.nativeConnections().status().state === 'signed-out'
              ? 'Sign in with the Anthropic client, then press Connect.'
              : 'The Anthropic client did not list its models. Check again, then refresh models.',
        };
  }

  private catalogClients?: {
    profiles: NativeProfileResolution[];
    clients: Partial<Record<'openai' | 'anthropic', ChatClientResolution>>;
    openAi?: NativeProfileResolution;
  };

  /** Keep the last host resolution so a thread read can use it without looking for clients. */
  private resolveCatalogClients() {
    const profiles = this.resolveProfiles();
    this.refreshAnthropicModels(profiles);
    const clients = {
      openai: this.options.chatClients?.openai ? this.chatClientFor('openai', profiles) : undefined,
      anthropic: this.options.chatClients?.anthropic
        ? this.chatClientFor('anthropic', profiles)
        : undefined,
    };
    return {
      profiles,
      clients,
      openAi: this.chatOpenAiProfile(profiles, clients.openai),
    };
  }

  private chatCatalog(mode?: 'recorded'): ChatCatalogRead {
    if (mode !== 'recorded') this.catalogClients = this.resolveCatalogClients();
    const { profiles, clients, openAi } = this.catalogClients ?? {
      profiles: this.profiles,
      clients: {},
      openAi: undefined,
    };
    const openAiList = this.latestOpenAiModels(profiles, openAi);
    let openAiModelRead = null;
    if (mode !== 'recorded') {
      try {
        openAiModelRead = this.chatModelReadRecord();
      } catch {
        // A damaged read record says nothing about the list. The catalog still reads.
      }
    }
    return buildChatCatalog({
      profiles: profiles.map((profile) => profile.facts),
      openAiModels: openAiList?.models ?? null,
      openAiAccount2: this.secondOpenAiList(openAi?.client?.sha256),
      openAiListedAt: openAiList?.observedAt ?? null,
      openAiModelRead,
      // A controller built with fixed profiles and no chat resolver lets those profiles decide.
      clients,
      anthropicModel: this.anthropicUsage().clientModel(),
      anthropicModels: this.anthropicModelRows,
      googlePrompt: this.googlePrompt,
      ...(mode === 'recorded' ? {} : this.googleAgentView()),
      local: this.localSetup(),
      connectedOnce: (['openai', 'anthropic', 'google', 'local'] as const).filter((family) =>
        this.store.hasConnectedOnce(family),
      ),
      localVision: this.localVision,
      credits:
        mode === 'recorded'
          ? undefined
          : { openai: this.openAiCredits(), anthropic: this.anthropicCredits() },
      creditSpending: {
        openai: this.store.creditSpending('openai'),
        anthropic: this.store.creditSpending('anthropic'),
      },
      xai: this.store.xaiSetup(),
      // A client that passed a check but is no longer connected shows the latest look, so a copy
      // that disappeared is never shown as accepted.
      xaiDetected:
        mode === 'recorded' || this.store.xaiSetup().connected ? null : this.xaiResolution(),
      windows: [
        ...this.store.list<Observation>('window').map((observation) => ({
          family: this.store.get<Route>('route', observation.routeId)?.family,
          observation,
        })),
        ...this.anthropicUsage().catalogWindows(),
      ],
      turns: this.store.db,
      nowMs: Date.parse(this.now()),
    });
  }

  /**
   * The card's status for the Google agent in use, or null before there is one, and whether the
   * card says checking. A copy in use whose file changed since it was hashed is a new file, so
   * the scan and the preparation step run as at launch.
   */
  private googleAgentView(): { googleAgent: ClientVersionStatus | null; googleChecking: boolean } {
    try {
      const resolution = this.acpResolution();
      const client = resolution.client;
      if (
        client &&
        !isAcpBundle(client) &&
        this.googleAgentRuns === 0 &&
        !this.googleChangeScan &&
        fileChangedSinceDigest(client.executable, client.sha256)
      ) {
        this.googleChangeScan = true;
        void this.refreshGoogleAgents(false);
      }
      // Until the first scan ends the pool is empty, so a setup on another copy resolves to the
      // bundle. A copy the proof names that the last scan could not verify is on the Mac and may
      // be newer than anything else. The card names no copy until the scan says which one runs.
      let stored: string | undefined;
      try {
        stored = this.acpProof()?.client.sha256;
      } catch {}
      const unknown =
        (this.googleAgents === null && !!this.googleScan()) ||
        (!!stored && this.googleUnverified.has(stored));
      return {
        googleAgent:
          client && !(unknown && !resolution.facts.available)
            ? googleAgentStatus(client, this.options.managedClients?.root ?? null)
            : null,
        googleChecking: this.googleChecking(),
      };
    } catch {
      return { googleAgent: null, googleChecking: false };
    }
  }

  /**
   * A scan runs, or waits to, for a setup that was ready and connected. Its copy may have changed
   * or gone, and the preparation step sets up the newest signed copy on the saved sign-in, so
   * the card says checking until the run ends. It never asks for Connect meanwhile.
   */
  private googleChecking(): boolean {
    if (this.googleAgentRuns === 0) return false;
    const setup = this.store.googleAcpSetup();
    return setup.state === 'ready' && !!setup.proofId && this.store.hasConnectedOnce('google');
  }

  private openAiCredits(): OpenAiCreditReading | null {
    let read: OpenAiCreditReading | null = null;
    try {
      read = this.openAiUsageState()?.credits ?? null;
    } catch {
      // A damaged read record reads as no credit reading.
    }
    const turn = this.openAiTurnCredits;
    if (!read || !turn) return read ?? turn;
    return Date.parse(turn.observedAt) > Date.parse(read.observedAt) ? turn : read;
  }

  private anthropicCredits(): { extraUsage: boolean; observedAt: string } | null {
    try {
      const reading = this.anthropicUsage().status().reading;
      return reading?.extraUsage
        ? { extraUsage: reading.extraUsage.is_enabled, observedAt: reading.receivedAt }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * The newest OpenAI model list observed with the same client and profile as now. The chat read
   * keeps its own record, read first. Lists the removed task and planning flows kept still count.
   */
  private latestOpenAiModels(
    profiles: NativeProfileResolution[],
    openAi: NativeProfileResolution | undefined,
  ) {
    let latest: ModelCatalogObservation | OpenAiModelCatalogObservation | undefined;
    const keys = this.store.db
      .prepare(
        "SELECT command_key FROM receipts WHERE command_key=? OR command_key LIKE 'task-model-catalog:%' OR command_key LIKE 'conversation-model-catalog:%' ORDER BY command_key=? DESC",
      )
      .all(CHAT_MODEL_CATALOG, CHAT_MODEL_CATALOG);
    for (const { command_key: key } of keys) {
      try {
        const value = this.nativeRecord(key as string, 32768).value;
        const catalog =
          key === CHAT_MODEL_CATALOG
            ? OpenAiModelCatalogObservationSchema.parse(value)
            : ModelCatalogObservationSchema.parse(value);
        // The chat client first, so a list read with the build found by range still counts.
        const profile = [openAi, ...profiles].find(
          (value) => value?.facts.id === catalog.profileId,
        );
        if (
          !profile?.facts.available ||
          hashCanonical(profile.client) !== hashCanonical(catalog.client) ||
          profile.locationHash !== catalog.locationHash ||
          hashCanonical(profile.facts) !== catalog.profileHash
        )
          continue;
        if (!latest || Date.parse(catalog.observedAt) > Date.parse(latest.observedAt))
          latest = catalog;
      } catch {
        // A damaged or partial observation is not a model list.
      }
    }
    return latest;
  }

  /**
   * Starts a model read when the picker has nothing current: no list from the client a turn
   * would use, or one older than a day. After a failed read the next one waits a minute.
   */
  private refreshStaleChatModels() {
    try {
      // The model read starts the OpenAI client, so it waits for the first OpenAI connect on this device.
      if (this.closed || this.chatModelRead || !this.store.hasConnectedOnce('openai')) return;
      const profiles = this.resolveProfiles();
      const openAi = this.chatOpenAiProfile(profiles);
      if (!openAi) return;
      const now = Date.parse(this.now());
      const observed = this.latestOpenAiModels(profiles, openAi);
      const last = this.chatModelReadRecord();
      // A read that found no sign-in is stale once the person connects again, whatever its age.
      const signedOut = last?.accountAnswer === 'no-account';
      if (observed && !signedOut && now - Date.parse(observed.observedAt) < 86_400_000) return;
      if (last?.reason && !signedOut && now - Date.parse(last.attemptedAt) < 60_000) return;
      // Both reads start the same client. At launch they ran side by side and the quota read ran
      // out of time, so the model read waits until the quota read settles and checks again.
      const usage = this.openAiUsageRead?.done;
      if (usage) {
        void usage.then(() => this.refreshStaleChatModels());
        return;
      }
      void this.readChatModels();
    } catch {
      // A damaged read record leaves the catalog as it is. Refresh models reports the failure.
    }
  }

  /**
   * Check again looks for a newer published client, in the background. It runs only on that
   * press or the card's fetch action, one at a time per family: the person asked CrewKite to
   * look, and a download of some hundred megabytes should not start unasked. With no copy on the
   * device only the fetch action starts one (ADR 0072).
   * The next read of the client status names the fetched copy or says why it is not used. Each
   * attempt writes one line to the controller log, so a fetch that got nothing says why there,
   * and the card reads again when it ends. Started, still running from an earlier press, or null
   * when nothing was fetched.
   */
  fetchNewerClient(
    family: ManagedFamily,
    installed: string | null,
    inUse?: string,
  ): 'started' | 'running' | null {
    const managed = this.options.managedClients;
    // Another computer gets no build, so no fetch starts and no card claims one.
    if (!managed || !installed || this.closed || !fetchesClients(managed.host ?? process))
      return null;
    if (this.clientFetches.has(family)) return 'running';
    this.clientFetchEnds.delete(family);
    const started = performance.now();
    // The fetch leaves the running set before the card hears of its end, so a press that
    // answers the card sees no fetch running.
    const ended = (outcome: FetchEnd) => {
      this.clientFetches.delete(family);
      logEvent(fetchLine(family, outcome, performance.now() - started));
      this.clientFetchEnds.set(family, outcome);
      if (family !== 'google') this.clientCardChanged(family);
    };
    this.clientFetches.set(
      family,
      fetchNewerClient(family, {
        ...managed,
        installed,
        ...(inUse ? { inUse } : {}),
        now: this.now,
        signal: this.outputAbort.signal,
      })
        // A throw names no host or code. Its line still shows the attempt and how long it ran.
        .then(ended, () => ended({ outcome: 'unavailable' })),
    );
    return 'started';
  }

  /** Check again: the card stops saying how the last fetch ended, unless one still runs. */
  forgetFetchEnd(family: ManagedFamily) {
    if (!this.clientFetches.has(family)) this.clientFetchEnds.delete(family);
  }

  /**
   * The card, the rail and the picker read again on this event, so a card that said a fetch
   * started shows the copy it got or why it got none without a press. The OpenAI event carries
   * the last model read's line, which the card keeps.
   */
  clientCardChanged(family: 'openai' | 'anthropic') {
    if (this.closed) return;
    try {
      const reason = family === 'openai' ? (this.chatModelReadRecord()?.reason ?? null) : null;
      this.store.transaction(() =>
        this.event('chat.catalog', null, 0, { family, models: 0, reason }),
      );
    } catch {}
  }

  /**
   * How a client's connect-time reads ended, a sentence for a failure and null for a pass. A
   * fetched client that fails them twice in a row goes, so the copy before it runs.
   */
  private connectReadEnded(
    family: ManagedFamily,
    ran: { executable: string; sha256: string; version?: string },
    failure: string | null,
  ) {
    // A copy on the device counts by the digest of the launch that read it.
    const { executable, sha256, version } = ran;
    return connectReadEnded(
      this.options.managedClients?.root ?? null,
      family,
      executable,
      failure,
      this.now,
      version === undefined ? undefined : { sha256, version },
    );
  }

  /** The agents the chat route may run: the last scan without the builds refused by digest. */
  googleAgentPool(): readonly GoogleAgent[] {
    return (this.googleAgents ?? []).filter((agent) => !this.googleRefused.has(agent.sha256));
  }

  /**
   * The scan for signed Google agents. Without an injected one, a controller that may fetch
   * clients scans the device itself, and any other runs the 1.4.0 bundle alone.
   */
  private googleScan(): (() => Promise<GoogleScan>) | undefined {
    const managed = this.options.managedClients;
    return (
      this.options.googleAcp?.scan ??
      (managed && this.options.registerGoogleAcp
        ? () => scanGoogleAgents({ environment: process.env, managed: managed.root })
        : undefined)
    );
  }

  /**
   * Scans the device for signed Google agents, then lets the preparation step qualify a newer
   * one while the copy in use keeps serving turns. Check again also fetches a newer published
   * agent and scans once more. Each run waits for the one before it, so two never start setup
   * steps side by side.
   */
  refreshGoogleAgents(fetch: boolean): Promise<void> {
    const managed = this.options.managedClients;
    const scan = this.googleScan();
    if (!scan || this.closed) return this.googleAgentWork ?? Promise.resolve();
    // A scan that throws leaves what the last one found, null before any, and the preparation
    // step still runs on it.
    const found = async () => {
      try {
        const result = await scan();
        this.googleAgents = result.agents;
        this.googleUnverified = new Set(result.unverified);
        this.googleChangeScan = false;
      } catch {
        return;
      }
      // An unchanged copy in use reads Connected now, without waiting for the steps after it.
      this.googleCatalogChanged();
    };
    const run = async () => {
      if (this.closed) return;
      if (managed)
        for (const entry of readManagedRecord(managed.root, 'google').refused ?? [])
          this.googleRefused.add(entry.sha256);
      await found();
      if (fetch && managed) {
        // Every version CrewKite holds counts as installed, admitted by this scan or not. A held
        // copy whose signature check ran out of time is no copy that could not run, so the
        // fetch must neither fetch it again nor remove it. Nor may it remove the copy the
        // stored proof names, which is the one in use or the one to come back to.
        const versions = [
          ...this.googleAgentPool().map((agent) => agent.version),
          ...managedVersions(managed.root, 'google'),
          ...[this.acpResolution([]).client?.version ?? []].flat(),
        ];
        let inUse: string | undefined;
        try {
          inUse = this.acpProof()?.client.version;
        } catch {}
        this.fetchNewerClient(
          'google',
          newestByVersion(versions, (version) => version) ?? null,
          inUse,
        );
        await this.clientFetches.get('google');
        await found();
      }
      await this.prepareGoogleAcp();
    };
    this.googleAgentRuns++;
    const work = (this.googleAgentWork ?? Promise.resolve())
      .then(run)
      .catch(() => {})
      .finally(() => {
        this.googleAgentRuns--;
        this.googleCatalogChanged();
      });
    this.googleAgentWork = work;
    return work;
  }

  /**
   * The card, the rail and the picker read the catalog again on this event, so a card that said
   * checking, or named the copy before, shows what the scan or the run left without a press.
   */
  private googleCatalogChanged() {
    if (this.closed) return;
    try {
      const models = this.acpResolution().facts.configOptions?.model.supported.length ?? 0;
      this.store.transaction(() =>
        this.event('chat.catalog', null, 0, {
          family: 'google',
          models: Math.min(models, 64),
          reason: null,
        }),
      );
    } catch {}
  }

  /**
   * What the end of a setup step says about a build other than the bundle. A pass clears its
   * note. A wrong protocol or version refuses the build at once. Missing models or mode, a missing
   * sign-in method, a crash or a refused request can be passing states, so they refuse it on the
   * second time in a row and say why each time. A sign-in it needs waits for the person, for a
   * copy being qualified. Stop, a deadline and a launch that never started say nothing.
   */
  judgeGoogleAgent(
    client: AcpClient,
    ended: { passed: boolean; reason: string | null; refusal: AcpQualifyRefusal | null },
    qualify: boolean,
  ) {
    const agent = this.googleAgents?.find((value) => value.sha256 === client.sha256);
    if (isAcpBundle(client) || !agent) return;
    const root = this.options.managedClients?.root ?? null;
    // A build the stored proof names as passed is the one in use. A failed step on it, such as
    // Read models offline, leaves it in use, as it does for the bundle.
    let inUse: string | undefined;
    try {
      const stored = this.acpProof();
      if (stored?.reviewMode) inUse = stored.client.sha256;
    } catch {}
    if (!ended.passed && inUse === agent.sha256) return;
    if (ended.passed) {
      googleAgentStrike(agent.sha256, false);
      if (root) recordGoogleAgent(root, agent, 'passed', this.now());
      return;
    }
    if (ended.reason === 'authentication') {
      if (qualify && root) {
        const running = this.acpResolution();
        const version = running.facts.available ? (running.client?.version ?? null) : null;
        recordGoogleAgent(
          root,
          agent,
          { signIn: googleAgentLine(agent, 'sign-in', version) },
          this.now(),
        );
      }
      return;
    }
    if (ended.refusal === 'protocol' || ended.refusal === 'version')
      return this.refuseGoogleAgent(agent, ended.refusal);
    const verdict =
      ended.refusal ??
      (['protocol', 'output-limit', 'permission', 'configuration'].includes(ended.reason ?? '')
        ? 'unsteady'
        : null);
    if (!verdict) return;
    if (googleAgentStrike(agent.sha256, true)) this.refuseGoogleAgent(agent, verdict);
    else if (root)
      recordGoogleAgent(
        root,
        agent,
        { notUsed: googleAgentLine(agent, verdict, null) },
        this.now(),
      );
  }

  private refuseGoogleAgent(agent: GoogleAgent, verdict: Exclude<GoogleAgentVerdict, 'sign-in'>) {
    this.googleRefused.add(agent.sha256);
    googleAgentStrike(agent.sha256, false);
    const root = this.options.managedClients?.root;
    if (!root) return;
    const line = googleAgentLine(agent, verdict, null);
    try {
      // The card keeps the reason. The next launch needs the file on disk to check it again.
      if (verdict === 'unsteady' || verdict === 'protocol' || verdict === 'models')
        return recordGoogleAgent(root, agent, { notUsed: line }, this.now());
      // The fetched folder goes first, with its own note. The route's note, with the digest and
      // the refused list, then takes its place.
      if (agent.kind === 'fetched')
        refuseManagedClient(root, 'google', agent.executable, line, this.now);
      recordGoogleAgent(root, agent, { refused: line }, this.now());
    } catch {}
  }

  /**
   * A turn on an earned build stopped at a gate. The build goes, and the preparation step sets up
   * the next copy, the bundle at the end, on the saved sign-in.
   */
  googleGate(executable: string, reason: GoogleGate) {
    const agent = this.googleAgents?.find((value) => value.executable === executable);
    if (!agent) return;
    this.refuseGoogleAgent(agent, reason);
    void this.refreshGoogleAgents(false);
  }

  /**
   * The client a chat turn, model read or quota read launches, found by version range. Only a
   * controller that may fetch offers the fetch action, so a bench shows the fix alone.
   */
  chatClientFor(family: 'openai' | 'anthropic', profiles?: NativeProfileResolution[]) {
    const resolved = chatClient(
      family,
      this.options.chatClients,
      () => profiles ?? this.resolveProfiles(),
    );
    // A copy a writer refused still runs chat. The coding line says why the writers do not.
    const refusal =
      resolved.profile?.client && this.writerRefusals.get(resolved.profile.client.sha256);
    const found = refusal
      ? { ...resolved, status: { ...resolved.status, summary: refusal } }
      : resolved;
    const managed = this.options.managedClients;
    if (!managed) return found;
    const last = afterFetch(family, found.status, this.clientFetchEnds.get(family), managed.root);
    return {
      ...found,
      status: last.hold ? last.status : offerClientFetch(family, last.status, managed.host),
    };
  }

  /** The time away in which a client did not keep to CrewKite's rules, by its start. */
  private readonly brokeIn = new Map<ChatFamily, string>();
  brokeRules(family: ChatFamily) {
    const now = this.away.current();
    if (now) this.brokeIn.set(family, now.since);
  }
  /** Why a family takes no turn now that the person is away, or null. */
  private heldAtNight(family: ChatFamily): HeldAtNight | null {
    if (family !== 'google' && family !== 'xai') return null;
    const broke = this.brokeIn.get(family);
    if (broke && broke === this.away.current()?.since)
      return family === 'xai' ? grokBroke : googleBroke;
    if (family === 'xai') {
      const { client } = this.store.xaiSetup();
      return client && heldGrok(client.version, homedir());
    }
    const { client } = this.acpResolution();
    return client ? heldGoogle(client, homedir(), this.home) : null;
  }

  /** The OpenAI profile a chat turn launches with. */
  private chatOpenAiProfile(
    profiles?: NativeProfileResolution[],
    client = this.chatClientFor('openai', profiles),
  ) {
    const profile = client.profile;
    if (profile?.facts.available && profile.client && profile.environment && profile.locationHash)
      return profile;
  }

  private chatModelReadRecord() {
    if (!this.store.receipt(CHAT_MODEL_READ)) return null;
    return ChatModelReadSchema.parse(this.nativeRecord(CHAT_MODEL_READ, 4096).value);
  }

  private retainNativeRecord(key: string, value: unknown) {
    const artifact = this.nativeArtifact(value);
    this.store.db.prepare('DELETE FROM receipts WHERE command_key=?').run(key);
    this.store.saveReceipt(key, artifact.hash, 'local-owner', {
      outcome: 'applied',
      entity: artifact,
    });
  }

  /**
   * The person connected a provider on this device. The record makes every later launch
   * reconnect it with no click, and the reads a launch would run start now.
   */
  connectedNow(family: 'openai' | 'anthropic' | 'google' | 'local') {
    if (this.closed) return;
    if (family === 'openai' || family === 'anthropic') this.connections().forgetPrimary(family);
    if (family === 'openai') this.openAiConnects++;
    this.store.transaction(() => {
      this.store.markConnectedOnce(family);
      if (family === 'openai') this.dropSignInLine();
    });
    if (family === 'openai') {
      void this.refreshOpenAiUsage('manual');
      this.refreshStaleChatModels();
    }
    if (family === 'anthropic') {
      void this.anthropicUsage().refreshWhenDue(this.id('cmd'));
      this.refreshAnthropicModels(this.resolveProfiles());
    }
  }

  /**
   * A setup or install command of Google arrives. With the person's consent it connects Google on
   * this device, so the launch-time steps run from then on. One that has its answer already or
   * names an old revision starts nothing. It takes back no Sign out and leaves the connect log
   * alone, and this returns false. One that has not ended yet connected Google when it was new.
   */
  private googlePress(command: Command, consent: boolean, revision: number): boolean {
    const saved = this.store.receipt(command.key);
    if (saved && !GOOGLE_PENDING.has(saved.result.reason ?? '')) return false;
    if (!consent) return true;
    if (!saved) {
      if ('expectedRevision' in command && command.expectedRevision !== revision) return false;
      this.connectedNow('google');
    }
    this.connectLog.begin('google', 'manual');
    return true;
  }

  /**
   * The line that says to press Connect is untrue once the person has. The answer stays on the
   * record, so the read Connect starts still runs whatever the age of the list.
   */
  private dropSignInLine() {
    let last = null;
    try {
      last = this.chatModelReadRecord();
    } catch {
      // A damaged read record has no line to drop. The next read writes a new one.
    }
    if (last?.accountAnswer !== 'no-account' || !last.reason) return;
    this.retainNativeRecord(CHAT_MODEL_READ, { ...last, reason: null });
    this.event('chat.catalog', null, 0, { family: 'openai', models: 0, reason: null });
  }

  /** Settles when no model read is running. A quota retry waits for it before it starts. */
  openAiModelReadSettled(): Promise<unknown> {
    return this.chatModelRead?.promise ?? Promise.resolve();
  }

  /** At most one model read runs. A second caller gets the result of the one in flight. */
  private readChatModels(): Promise<CommandResult> {
    if (this.chatModelRead) return this.chatModelRead.promise;
    const runtime = { stopped: false } as NonNullable<Controller['chatModelRead']>;
    runtime.promise = Promise.resolve()
      .then(() => this.runChatModelRead(runtime))
      .catch(
        (): CommandResult => ({
          outcome: 'blocked',
          reason: 'model-read-unavailable',
          next: 'CrewKite could not record the model read. Refresh models to try again.',
        }),
      )
      .finally(() => {
        if (this.chatModelRead === runtime) this.chatModelRead = undefined;
      });
    this.chatModelRead = runtime;
    return runtime.promise;
  }

  /**
   * Reads the client's model list through its app-server, with no thread and no model turn. Each
   * process group is saved as it starts and dropped once it exits, so a crash mid-read leaves the
   * groups for the next read to check. While one is still present no new read starts.
   */
  private async runChatModelRead(
    runtime: NonNullable<Controller['chatModelRead']>,
  ): Promise<CommandResult> {
    if (this.closed || runtime.stopped) return { outcome: 'blocked', reason: 'controller-closing' };
    const profile = this.chatOpenAiProfile();
    if (!profile)
      return {
        outcome: 'blocked',
        reason: 'provider-unavailable',
        next: 'Install the OpenAI client and sign in, then refresh models.',
      };
    const previous = this.chatModelReadRecord();
    const leftover = (previous?.groups ?? []).filter((group) => !groupAbsent(group));
    if (leftover.length)
      return {
        outcome: 'blocked',
        reason: 'ownership-unknown',
        next: `CrewKite cannot confirm that process ${leftover.join(', ')} from the last model read ended. Refresh models checks again. If it stays, export diagnostics before taking further action.`,
      };
    // The last failure stays on the record while this read runs, and after a crash ends it, so the
    // card keeps saying the shown list is an old one. The end of the read writes its own reason.
    const record = ChatModelReadSchema.parse({
      version: 1,
      attemptedAt: this.now(),
      groups: [],
      reason: previous?.reason ?? null,
      ...(previous?.accountAnswer ? { accountAnswer: previous.accountAnswer } : {}),
    });
    const connects = this.openAiConnects;
    const save = () =>
      this.store.transaction(() => this.retainNativeRecord(CHAT_MODEL_READ, record));
    // One directory serves every read. Reads never overlap, and a fresh one each time would pile up
    // a log folder per day.
    const directory = join(this.home, 'native', 'chat-models-openai');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    save();
    let handle: ReturnType<typeof startOpenAiModelCatalogObservation> | undefined;
    let observation: OpenAiModelCatalogObservation | null = null;
    let failure: Parameters<typeof modelReadFailure>[0] = {
      reason: 'launch',
      lastRequest: 'initialize',
    };
    try {
      handle = startOpenAiModelCatalogObservation(
        profile,
        { directory, repositoryRoot: this.home },
        {
          timeoutMs: 20_000,
          observedAt: this.now,
          schedule: this.options.schedule,
          spawn: this.options.nativeSpawn ?? spawn,
          lifecycle: {
            beforePhase: () => {
              if (this.closed || runtime.stopped) throw Error('The model read was stopped.');
            },
            owned: (_phase, group) => {
              record.groups = [...record.groups, group];
              save();
            },
            quiescent: (_phase, group) => {
              record.groups = record.groups.filter((value) => value !== group);
              save();
            },
          },
        },
      );
      runtime.stop = handle.stop;
      if (this.closed || runtime.stopped) handle.stop();
      const outcome = await handle.result;
      failure = outcome;
      if (outcome.quiescent && !outcome.reason) observation = outcome.metadata;
    } catch {
      // A launch that throws has no process of its own. Groups it started are checked below.
    }
    record.groups = [...new Set([...record.groups, ...(handle?.groups ?? [])])].filter(
      (group) => !groupAbsent(group),
    );
    if (record.groups.length) observation = null;
    record.reason = record.groups.length
      ? `CrewKite cannot confirm that process ${record.groups.join(', ')} from the model read ended. Refresh models checks again. If it stays, export diagnostics before taking further action.`
      : observation
        ? null
        : modelReadFailure(failure);
    // The model read is a connect-time read too, under the same rule as a chat turn. A slow or
    // stopped read and a launch that never started say nothing about the build.
    const answered = observation !== null;
    if (
      !record.groups.length &&
      profile.client &&
      (answered || (failure.lastRequest === 'initialize' && failure.reason === 'protocol')) &&
      this.connectReadEnded(
        'openai',
        profile.client,
        answered ? null : 'It did not answer initialize when CrewKite read its models.',
      )
    )
      record.reason =
        'This OpenAI client failed two connect-time reads in a row, so CrewKite no longer runs it. The OpenAI card names the copy that runs now, or how to get one.';
    if (this.chatModelRead === runtime) this.chatModelRead = undefined;
    const answer = !record.groups.length && !observation ? (failure.accountAnswer ?? null) : null;
    if (answer) record.accountAnswer = answer;
    else delete record.accountAnswer;
    // A Connect while this read ran is newer than its answer. The read keeps its result and
    // leaves the connection alone, and one more read follows below.
    const reconnected = connects !== this.openAiConnects;
    const saveRead = () => {
      this.retainNativeRecord(CHAT_MODEL_READ, ChatModelReadSchema.parse(record));
      if (observation) this.retainNativeRecord(CHAT_MODEL_CATALOG, observation);
      this.event('chat.catalog', null, 0, {
        family: 'openai',
        models: observation?.models.length ?? 0,
        reason: record.reason,
      });
    };
    // Only a client that answered with no account signs OpenAI out. A crash, an error reply or an
    // account of another kind leaves the connection as it was.
    if (answer === 'no-account' && !reconnected) this.openAiSignInEnded(saveRead);
    else this.store.transaction(saveRead);
    if (reconnected && !this.closed) {
      const usage = this.openAiUsageRead?.done ?? Promise.resolve();
      void usage.then(() => this.readChatModels());
    }
    if (record.reason)
      return { outcome: 'blocked', reason: 'model-read-failed', next: record.reason };
    return { outcome: 'applied', data: { kind: 'chat-catalog', ...this.chatCatalog() } };
  }

  private chatSelection(
    selection?: ChatModelSelection,
    families = this.chatCatalog().families,
  ): ChatModelSelection | null {
    if (selection) {
      const models = families.find((entry) => entry.family === selection.family)?.models ?? [];
      const model = models.find((entry) => entry.model === selection.model);
      // An empty list means no catalog was observed. The adapter then reports a bad model. A
      // cloud family also takes an ID the list does not hold, since the person can type one and
      // the client rejects it on the first turn. A Local model has to be on this computer.
      if (models.length && !model && selection.family === 'local') return null;
      if (selection.family === 'openai' && selection.effort === 'persistent' && !model) return null;
      if (model && selection.effort !== 'default' && !model.efforts.includes(selection.effort))
        return null;
      // A thread saved with Default on a model that lists levels runs at the preselected level,
      // so the chip shows the level the turn asks for.
      if (model && selection.effort === 'default' && !model.efforts.includes('default'))
        return { ...selection, effort: model.defaultEffort };
      return selection;
    }
    for (const entry of families) {
      const name = entry.defaultModel ?? entry.models[0]?.model;
      if (!entry.connected || !name) continue;
      const model = entry.models.find((value) => value.model === name);
      return { family: entry.family, model: name, effort: model?.defaultEffort ?? 'default' };
    }
    return null;
  }

  private chatEnvironment(family: ChatFamily): NodeJS.ProcessEnv {
    const preferred: Record<ChatFamily, string[]> = {
      openai: ['openai-repository-v1', 'openai-file-v1'],
      anthropic: ['anthropic-file-v1', 'anthropic-file-compact-v1'],
      google: ['google-acp-v1'],
      local: [],
      xai: [],
    };
    const profiles = [
      ...(family === 'openai' || family === 'anthropic'
        ? [this.chatClientFor(family).profile ?? []].flat()
        : []),
      ...this.resolveProfiles(),
    ];
    // Writer profiles trim PATH to the system directories. A chat turn runs the person's own
    // commands through the client, so it keeps the PATH the controller was started with.
    const path = process.env.PATH ? { PATH: process.env.PATH } : {};
    for (const id of preferred[family]) {
      const profile = profiles.find((value) => value.facts.id === id);
      if (profile?.facts.available && profile.environment)
        return { ...profile.environment, ...path };
    }
    return Object.fromEntries(
      Object.entries({ HOME: process.env.HOME, ...path }).filter((entry) => entry[1] !== undefined),
    );
  }

  /** One adapter per family, each resolving its client by version range at launch time. */
  private defaultChatAdapters(): Map<ChatFamily, ChatAdapter> {
    this.threadToolsBroker();
    const threadTools = (request: ChatTurnRequest) => this.threadTools(request);
    const client = (family: 'openai' | 'anthropic') => {
      const found = this.chatClientFor(family);
      // The turn's error has no card buttons, so it keeps the fix alone.
      if (!found.profile?.client) throw new ChatClientRefused(clientFixLine(found.status));
      return found.profile.client;
    };
    const openai = openAiChatAdapter({
      launch: (request: ChatTurnRequest) => ({
        ...client('openai'),
        directory: request.work.directory,
        repositoryRoot: this.home,
        environment: request.environment,
      }),
      spawn: this.options.nativeSpawn as Parameters<typeof openAiChatAdapter>[0]['spawn'],
      // The client proved the mode of a connection's sign-in before sending. A missing sign-in
      // ends the connection's availability and stops its other turns, the way the person's own
      // check does. A connection forgotten meanwhile has nothing to record.
      onAccountMode: ({ connectionId, mode, proofGeneration }) => {
        try {
          this.connections().record(connectionId, mode, false, proofGeneration);
        } catch {}
      },
      onUsage: (usage, connectionId) => {
        // A second account's credits are its own. They never stand in for the first sign-in's.
        if (connectionId) return;
        const reading = openAiCreditReading(usage);
        if (reading) this.openAiTurnCredits = { ...reading, observedAt: this.now() };
      },
      onConnectRead: (ran, failure) => void this.connectReadEnded('openai', ran, failure),
      threadTools,
    });
    const anthropic = anthropicChatAdapter({
      launch: () => client('anthropic'),
      // The client's system/init proved the mode of a connection's sign-in before sending. A
      // source the client names that CrewKite does not know proves nothing. A connection forgotten
      // meanwhile has nothing to record.
      onAccountMode: ({ connectionId, mode, proofGeneration }) => {
        try {
          if (mode) this.connections().record(connectionId, mode, false, proofGeneration);
        } catch {}
      },
      spawn: this.options.nativeSpawn as Parameters<typeof anthropicChatAdapter>[0]['spawn'],
      schedule: this.options.schedule,
      // A second account's frames describe that account. Its meter comes from its own /usage read,
      // so they never become the person's own reading.
      onUsage: (reading, connection) => {
        if (!connection) this.anthropicUsage().recordTurnReading(reading);
      },
      threadTools,
    });
    const google = googleChatAdapter({
      onPromptCapabilities: (capabilities) => {
        this.googlePrompt = capabilities;
      },
      onGate: (executable, reason) => this.googleGate(executable, reason),
      onBroke: () => this.brokeRules('google'),
      threadTools,
      launch: (request: ChatTurnRequest) => {
        const setup = this.store.googleAcpSetup();
        const resolution = this.acpResolution();
        if (setup.state !== 'ready' || !setup.proofId || !resolution.client)
          throw Error('The Google client is not connected.');
        const proof = validateAcpSetupProof(
          this.acpProof(setup.proofId),
          resolution.client,
          this.options.googleAcp?.reviewMappings,
        );
        const select = (value: { optionId: string; supported: readonly string[] }) => ({
          optionId: value.optionId,
          supported: value.supported,
        });
        const client = resolution.client;
        // A copy that changed since its signature was checked, such as one Google's desktop app
        // updated, does not run. The scan and the preparation step find and set up what is there.
        if (!isAcpBundle(client))
          try {
            validateAcpClientIdentity(client, true);
          } catch (error) {
            void this.refreshGoogleAgents(false);
            throw error;
          }
        return {
          client,
          earned:
            !isAcpBundle(client) && proof.reviewMode?.mappingEvidenceHash === ACP_EARNED_REVIEW,
          configuration: proof.configOptions
            ? {
                model: select(proof.configOptions.model),
                thoughtLevel: proof.configOptions.thoughtLevel
                  ? select(proof.configOptions.thoughtLevel)
                  : null,
              }
            : null,
          reviewMode: proof.reviewMode
            ? { configId: proof.reviewMode.configId, valueId: proof.reviewMode.valueId }
            : null,
          environment: resolution.environment ?? request.environment,
          spawn: this.options.googleAcp?.spawn,
          schedule: this.options.schedule,
        };
      },
    });
    const local = localChatAdapter({
      connect: async (request: ChatTurnRequest) => {
        const control = this.localControl();
        if (!control.endpoint || !this.localConnected(control))
          throw Error('Local is not connected. Open Settings, load a model and connect Local.');
        // The probe at connect decided whether a token exists. The saved mode does not.
        if (isOpenAiLocalEndpoint(control.endpoint)) {
          const connection = await connectOpenAiModel({
            endpoint: control.endpoint,
            model: request.selection.model,
            fetch: this.options.localFetch,
            requireNative: control.observation?.models.some((m) => m.contextLimit !== undefined),
            contextWindow:
              control.selectedModelKey === request.selection.model
                ? control.selection?.contextWindow
                : undefined,
          });
          this.localVision = { modelKey: connection.modelKey, vision: connection.vision };
          return { ...connection, connectedWithoutToken: true };
        }
        const secret = this.localSecretMatches(control)
          ? (this.localSecret?.secret.toString('utf8') ?? null)
          : null;
        const connection = await connectLocalModel({
          endpoint: control.endpoint,
          token: secret,
          model: request.selection.model,
        });
        this.localVision = { modelKey: connection.modelKey, vision: connection.vision };
        return { ...connection, connectedWithoutToken: secret === null };
      },
      // Local runs the same five reads as functions in this process. No socket or token.
      threadReader: (request) =>
        this.chat().threadReads(request.taskId, request.scratch.directory, request.turnId),
    });
    const xai = xaiChatAdapter({
      resolve: () => {
        const setup = this.store.xaiSetup();
        return resolveXaiLaunch({
          setup,
          proved: this.xaiProofMatches(setup),
          save: (client) => this.saveXaiClient(client),
        });
      },
      spawn: this.options.xaiSpawn,
      models: () => this.store.xaiSetup().models,
      onBroke: () => this.brokeRules('xai'),
      usage: {
        signInEpoch: () => this.store.usageEpoch('xai'),
        planWriter: (turnId) => {
          const setup = this.store.xaiSetup();
          if (!setup.enabled || !setup.connected || !this.xaiPlanDue()) return null;
          return (reading) => this.saveXaiPlan(reading, setup.revision, turnId);
        },
        metered: (turn) => this.saveXaiTurn(turn),
      },
    });
    return new Map<ChatFamily, ChatAdapter>([
      ['openai', openai],
      ['anthropic', anthropic],
      [
        'google',
        this.googleApi.adapter(
          google,
          (id) => this.store.connection(id),
          (id) => this.connections().record(id, null),
        ),
      ],
      ['local', local],
      ['xai', xai],
    ]);
  }

  /** The stored proof names the same copy as the setup row. A missing or different proof does not. */
  xaiProofMatches(setup: XaiSetup): boolean {
    if (!setup.proofId || !setup.client) return false;
    try {
      const body = this.readXaiProof(setup.proofId);
      return body.sha256 === setup.client.sha256 && body.executable === setup.client.executable;
    } catch {
      return false;
    }
  }

  private readXaiProof(proofId: string) {
    const artifact = this.store.get<Artifact>('artifact', proofId);
    if (!artifact || artifact.bytes > MAX_FRAME_BYTES)
      throw new Error('Grok failed the proof check.');
    const bytes = this.artifacts.read(artifact.hash);
    if (bytes.length !== artifact.bytes) throw new Error('Grok failed the proof check.');
    return XaiProofBodySchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    );
  }

  private xaiProofArtifact(client: XaiClientIdentity) {
    return this.nativeArtifact({
      profileId: 'xai-grok-v1' as const,
      version: client.version,
      sha256: client.sha256,
      executable: client.executable,
    });
  }

  /** When the plan was last asked for, so Connect, Check again and turns ask at most once a minute. */
  private xaiPlanTriedAt: number | null = null;

  private idleMissRevision?: number;
  private cancelPlan?: () => void;
  private planProbe?: Promise<void>;
  private readonly planAbort = new AbortController();

  private armXaiPlan(floor = 0) {
    this.cancelPlan?.();
    if (this.closed) return;
    const setup = this.store.xaiSetup();
    if (!setup.enabled || !setup.connected || !setup.client) return;
    const now = Date.parse(this.now());
    const due = setup.usage
      ? Math.min(Date.parse(setup.usage.observedAt) + 300_000, Date.parse(setup.usage.resetsAt))
      : now;
    const earliest = (this.xaiPlanTriedAt ?? 0) + XAI_PLAN_INTERVAL_MS;
    this.cancelPlan = (this.options.schedule ?? defaultSchedule)(
      () => this.requestXaiPlan(true),
      Math.max(floor, Math.max(due, earliest) - now),
    );
  }

  private requestXaiPlan(idle = false) {
    if (this.closed || this.planProbe) return this.planProbe;
    const now = Date.parse(this.now());
    if (this.xaiPlanTriedAt !== null && now - this.xaiPlanTriedAt < XAI_PLAN_INTERVAL_MS) {
      if (idle) this.armXaiPlan();
      return;
    }
    this.planProbe = this.refreshXaiPlan(idle).finally(() => {
      this.planProbe = undefined;
      this.armXaiPlan(XAI_PLAN_INTERVAL_MS);
    });
    return this.planProbe;
  }

  // An idle read can replace the weekly window. Only a manual check can change the connection.
  private async refreshXaiPlan(idle: boolean) {
    const setup = this.store.xaiSetup();
    if (
      !setup.enabled ||
      !setup.connected ||
      !setup.client ||
      this.xaiConnecting ||
      (idle && this.chatRuntime?.activeRoutes().includes('xai')) ||
      !this.xaiProofMatches(setup)
    )
      return;
    try {
      let cause: XaiPlanMiss | undefined;
      const answer = await connectXai({
        onPlanMiss: (value) => {
          cause = value;
        },
        client: setup.client,
        environment: process.env,
        spawn: this.options.xaiSpawn,
        signal: this.planAbort.signal,
        planDue: () =>
          !this.closed && this.store.xaiSetup().revision === setup.revision && this.xaiPlanDue(),
        now: () => Date.parse(this.now()),
      });
      if (this.closed || !answer.planAsked || this.store.xaiSetup().revision !== setup.revision)
        return;
      this.saveXaiPlan(answer.plan, setup.revision);
      if (!idle) return;
      // A client without billing can miss every minute. Log one line per outage and its recovery.
      if (cause && this.idleMissRevision !== setup.revision) {
        this.idleMissRevision = setup.revision;
        appendControllerLog(this.home, `xai idle plan unavailable (${cause})`, this.now);
      } else if (answer.plan && this.idleMissRevision === setup.revision) {
        this.idleMissRevision = undefined;
        appendControllerLog(this.home, 'xai idle plan recovered', this.now);
      }
    } catch {
      // A failed launch says nothing about the allowance. Retry on the next idle tick.
    }
  }

  /** The one-minute rule for every plan read. Asking marks the time. */
  private xaiPlanDue() {
    const now = Date.parse(this.now());
    if (this.xaiPlanTriedAt !== null && now - this.xaiPlanTriedAt < XAI_PLAN_INTERVAL_MS)
      return false;
    this.xaiPlanTriedAt = now;
    return true;
  }

  /**
   * A reading replaces the last one. A failed or unparsed read clears it, so the card falls back
   * to token counts with no error line (ADR 0082).
   * Usage writes leave the revision alone, so a turn ending mid Connect does not void it.
   */
  private saveXaiPlan(reading: XaiPlanReading | null, revision: number, turnId?: string) {
    this.store.transaction(() => {
      const current = this.store.xaiSetup();
      // A reply that lands after a disconnect, a failed check or a new connection belongs to the
      // connection before it, so it is dropped.
      if (!current.connected || current.revision !== revision) return;
      this.store.putXaiSetup({ ...current, usage: reading });
      if (turnId && reading) this.turnUsage().afterPrompt(turnId, reading);
      this.xaiCardChanged();
    });
    this.sweepTurnUsage();
  }

  /** Keep each finished Grok turn for 7 days, for the counts on the rail and the card. */
  private saveXaiTurn(turn: XaiMeteredTurn) {
    this.store.transaction(() => {
      const current = this.store.xaiSetup();
      const since = Date.parse(turn.at) - XAI_WEEK_MS;
      const turns = [
        ...(current.turns ?? []).filter((each) => Date.parse(each.at) > since),
        { ...turn, ms: Math.round(turn.ms) },
      ].slice(-XAI_TURNS_KEPT);
      this.store.putXaiSetup({ ...current, turns });
      this.xaiCardChanged();
    });
  }

  /** Save the digest and proof id of a copy that passed, before that copy is launched. */
  saveXaiClient(client: XaiClientIdentity) {
    this.store.transaction(() => {
      const current = this.store.xaiSetup();
      this.store.putXaiSetup({
        ...current,
        connected: true,
        client,
        proofId: this.xaiProofArtifact(client).id,
        revision: current.revision + 1,
      });
    });
  }

  /**
   * The last look for grok, for the card before the first Connect. Only an enabled Grok looks.
   * The catalog read never probes: a look older than 10 minutes, or none, is queued after the read,
   * and the card shows it on the next read. Connect looks again and replaces it.
   */
  private xaiResolution() {
    if (!this.store.xaiSetup().enabled) return null;
    const seen = this.xaiSeen;
    if (!seen || Date.parse(this.now()) - seen.at >= 600_000) this.lookForXai();
    return seen?.found ?? null;
  }

  private xaiLooking = false;
  private lookForXai() {
    if (this.xaiLooking || this.closed) return;
    this.xaiLooking = true;
    const previous = this.xaiSeen;
    setImmediate(() => {
      this.xaiLooking = false;
      // Connect can replace the cached lookup while this one waits for the catalog read to end.
      if (this.closed || this.xaiSeen !== previous) return;
      const setup = this.store.xaiSetup();
      if (!setup.enabled || setup.connected) return;
      try {
        this.xaiSeen = { at: Date.parse(this.now()), found: this.findXai() };
      } catch {
        return;
      }
      this.store.transaction(() => this.xaiCardChanged());
    });
  }

  private findXai() {
    return this.options.xaiResolve ? this.options.xaiResolve() : resolveXaiClient();
  }

  /** A Connect or Check again that fails leaves Grok not connected, so the card says so. */
  private xaiCheckFailed(result: CommandResult): CommandResult {
    this.store.transaction(() => {
      const current = this.store.xaiSetup();
      // A failed check disconnects Grok, so the plan reading it held is no longer current. The
      // turn counts stay.
      if (current.connected) this.store.signedOutUsage('xai', this.now());
      if (current.connected || current.usage !== null) {
        this.store.putXaiSetup({
          ...current,
          connected: false,
          usage: null,
          revision: current.revision + 1,
        });
      }
      // Even the first failed Connect can replace the client shown on the card.
      this.xaiCardChanged();
    });
    return result;
  }

  /**
   * The card, the rail and the picker read the catalog again on this event. Without it a sign
   * out or a failed check showed Connected until the window reloaded. Call it in the transaction
   * that changed the Grok setup.
   */
  xaiCardChanged() {
    this.armXaiPlan();
    this.event('chat.catalog', null, 0, {
      family: 'xai',
      models: Math.min(this.store.xaiSetup().models.length, 64),
      reason: null,
    });
  }

  /** A second press while a Connect runs gets the same answer. Only one grok probe runs. */
  private xaiConnecting?: Promise<CommandResult>;
  private connectXai(): Promise<CommandResult> {
    if (this.xaiConnecting) return this.xaiConnecting;
    const revision = this.store.xaiSetup().revision;
    const running = (
      this.planProbe
        ? this.planProbe.then(() =>
            this.closed
              ? { outcome: 'blocked' as const, reason: 'controller-closing' }
              : this.store.xaiSetup().revision !== revision
                ? { outcome: 'blocked' as const, reason: 'setup-changed' }
                : this.connectXaiOnce(),
          )
        : this.connectXaiOnce()
    ).finally(() => {
      if (this.xaiConnecting === running) this.xaiConnecting = undefined;
    });
    this.xaiConnecting = running;
    return running;
  }

  private async connectXaiOnce(): Promise<CommandResult> {
    const setup = this.store.xaiSetup();
    const stale = () => this.closed || this.store.xaiSetup().revision !== setup.revision;
    const changed = {
      outcome: 'blocked',
      reason: 'setup-changed',
      next: 'Check the current connection and try again.',
    } as const;
    if (!setup.enabled)
      return {
        outcome: 'blocked',
        reason: 'terms-pending',
        next: 'Enable Grok in Settings, then Connect Grok.',
      };
    const found = this.findXai();
    this.xaiSeen = { at: Date.parse(this.now()), found };
    const client = found.client;
    if (!client)
      return this.xaiCheckFailed({
        outcome: 'blocked',
        reason: 'client-missing',
        next: found.line,
      });
    try {
      assertXaiIdentity(client);
    } catch (error) {
      return this.xaiCheckFailed({
        outcome: 'blocked',
        reason: 'xai-connect-failed',
        next: error instanceof Error ? error.message : found.line,
      });
    }
    try {
      const connected = await connectXai({
        client,
        environment: process.env,
        spawn: this.options.xaiSpawn,
        planDue: () => !stale() && this.xaiPlanDue(),
        now: () => Date.parse(this.now()),
      });
      if (stale()) return changed;
      this.store.transaction(() => {
        const current = this.store.xaiSetup();
        this.store.putXaiSetup({
          ...current,
          connected: true,
          client,
          proofId: this.xaiProofArtifact(client).id,
          models: connected.models,
          capabilities: connected.capabilities,
          // A new reading replaces the old one. A skipped lookup keeps the reading
          // only when the same copy of the client is still connected. Another copy, or a new
          // connection, starts with no reading.
          ...(connected.plan !== null
            ? { usage: connected.plan }
            : connected.planAsked
              ? // The client was asked and gave no reading, so the old one is cleared (ADR 0082).
                { usage: null }
              : current.connected && current.client?.sha256 === client.sha256
                ? {}
                : { usage: null }),
          probe:
            `Self-test of ${client.version}: initialize, sign-in with ${connected.method} and a new session answered, with no prompt.`.slice(
              0,
              400,
            ),
          revision: current.revision + 1,
        });
        this.xaiCardChanged();
      });
      this.sweepTurnUsage();
      return { outcome: 'applied' };
    } catch (error) {
      if (stale()) return changed;
      return this.xaiCheckFailed({
        outcome: 'blocked',
        reason: 'xai-connect-failed',
        next: error instanceof Error ? error.message : 'Grok is not signed in.',
      });
    }
  }

  /** `fromWindow` says that the app that started this controller sent exactly this command. */
  async execute(input: unknown, principal: string, fromWindow = false): Promise<CommandResult> {
    if (this.closed) return { outcome: 'blocked', reason: 'controller-closing' };
    if (principal !== 'local-owner')
      return {
        outcome: 'denied',
        reason: 'unauthenticated-actor',
        next: 'Connect through the private authenticated socket.',
      };
    const parsed = CommandSchema.safeParse(input);
    if (!parsed.success)
      return {
        outcome: 'unsupported',
        reason: 'invalid-command',
        next: 'Send a valid protocol 1 command.',
      };
    const command = parsed.data;
    if (fromWindow) this.fromWindow.add(command);
    if (PENDING_COMMANDS.has(command.command)) return notAvailable();
    // A copy takes real time, so it answers when the copy is done. It writes no receipt: running it
    // again prepares the same copy again.
    if (
      command.command === 'PrepareDependencies' ||
      command.command === 'ReadDependencyPreparation'
    )
      return dependenciesCommand(
        this.dependencies(),
        (taskId) => !!this.store.get<Task>('task', taskId),
        (taskId) => this.store.transaction(() => this.chat().preparationRefusal(taskId)),
        command,
      );
    if (
      [
        'PrepareProjectCommand',
        'StartProjectCommand',
        'ReadGitHub',
        'StopProjectOperation',
        'GetTaskOperations',
        'GetProjectOperation',
      ].includes(command.command)
    )
      return this.taskOperations().execute(command as TaskOperationCommand);
    // A key must never enter a receipt or a retry record.
    if (command.command === 'SupplyGoogleApiKey') {
      if (command.actor.kind !== 'cli') return { outcome: 'denied', reason: 'terminal-only' };
      const { connectionId, apiKey } = command.payload;
      if (this.store.connection(connectionId)?.backend !== 'google-api')
        return {
          outcome: 'blocked',
          reason: 'connection-family',
          next: 'Choose a Google API connection.',
        };
      return this.googleApi.authorize(
        connectionId,
        apiKey,
        () =>
          !this.closed &&
          this.connections().record(connectionId, 'api', true)?.readiness === 'ready',
      );
    }
    // A repeat gets its saved answer, or hears that the key is taken, whatever the sandbox does now.
    if (countsOnSandbox(command) && !this.store.receipt(command.key)) {
      const refused = await this.sandboxFirst(command, fromWindow);
      if (this.closed) return { outcome: 'blocked', reason: 'controller-closing' };
      if (refused) return refused;
    }
    // Before any receipt path: a server's secrets must not reach a journal row either.
    if (command.command === 'SupplyMcpServers') {
      if (command.actor.kind !== 'desktop')
        return { outcome: 'denied', reason: 'desktop-actor-only' };
      this.mcpServers.set(command.payload);
      return { outcome: 'applied' };
    }
    // Before any receipt path: the token must not reach a journal row.
    if (command.command === 'SupplyLocalToken' || command.command === 'ReadLocalToken')
      return this.localTokenCommand(command);
    if (command.command === 'GetArtifactRange' || command.command === 'GetTaskActivityPage') {
      const reading = this.readOutput(command);
      this.outputReads.add(reading);
      try {
        return await reading;
      } finally {
        this.outputReads.delete(reading);
      }
    }
    if (command.command === 'SetXaiPreview') {
      return this.store.transaction(() => {
        const current = this.store.xaiSetup();
        // Enabling is enough. A preview acknowledgment saved by an older build is dropped.
        const { acknowledged: _acknowledged, ...rest } = current;
        this.store.putXaiSetup({
          ...rest,
          enabled: command.payload.enabled,
          revision: current.revision + 1,
        });
        // Onboarding reads the catalog only on this event, so without it the switch stayed off.
        this.xaiCardChanged();
        return { outcome: 'applied' };
      });
    }
    if (command.command === 'ConnectXai') return this.connectXai();
    if (command.command === 'CheckProviderClient') {
      // A fetch downloads some hundred megabytes, so only the person's press on the card starts
      // one with no copy on the device.
      if (command.payload.fetch && command.actor.kind !== 'desktop')
        return { outcome: 'denied', reason: 'desktop-actor-only' };
      return this.checkProviderClient(command.payload.family, command.payload.fetch === true);
    }
    if (command.command === 'RefreshGoogleAcpModels') {
      // A refresh from Ready keeps the setup as it is and stays out of the connect log. After Sign
      // out, the Connect press sends it, and it connects Google on this device again.
      const refreshed = this.executeAcpSetup(command, principal);
      if (!this.store.hasConnectedOnce('google'))
        void refreshed
          .then((result) => {
            if (result.outcome === 'applied') this.connectedNow('google');
          })
          .catch(() => {});
      return refreshed;
    }
    if (
      [
        'InitializeGoogleAcp',
        'AuthenticateGoogleAcp',
        'DiscoverGoogleAcp',
        'StopGoogleAcpSetup',
      ].includes(command.command)
    ) {
      const consent = 'consent' in command.payload && command.payload.consent === 'explicit';
      const open = this.googlePress(command, consent, this.store.googleAcpSetup().revision);
      const setup = this.executeAcpSetup(command as AcpSetupCommand, principal);
      if (open) void setup.then((result) => this.settleGoogleConnect(result)).catch(() => {});
      return setup;
    }
    if (command.command === 'StartRun' && this.isPreparedAcp(command.payload.runId))
      return this.executeAcpStart(command, principal);
    if (command.command === 'InstallGoogleAcp' || command.command === 'StopGoogleAcpInstall') {
      const open = this.googlePress(command, command.command === 'InstallGoogleAcp', 0);
      const install = this.executeGoogleInstall(command, principal);
      if (open) void install.then((result) => this.settleGoogleConnect(result)).catch(() => {});
      return install;
    }
    if (command.command === 'CheckNativeConnection') {
      this.connectLog.begin('anthropic', 'manual');
      const check = this.checkNativeConnection(command, principal);
      void check.then((result) => this.settleAnthropicConnect(result)).catch(() => {});
      return check;
    }
    if (command.command === 'SignInOpenAi') return this.signInOpenAi(command);
    // A proof waits on the client and records only what it says, so it keeps no receipt. Running
    // it again reads the mode again.
    if (command.command === 'ProveConnection') {
      const id = command.payload.connectionId;
      const api = this.store.connection(id);
      const anthropicApi = api?.family === 'anthropic' && api.billingMode === 'api';
      const subscriptions = anthropicApi ? this.readAnthropicSubscriptions() : null;
      return this.connections()
        .prove(id, true)
        .then(async (result) => {
          if (subscriptions) {
            // The proof's own refusal stands when it says why it is not ready.
            const proof =
              result.reason === 'mode-mismatch' &&
              this.store.connection(id)?.observedMode === 'subscription'
                ? { ...result, next: API_PROFILE_HAS_SUBSCRIPTION }
                : result;
            const lost = await subscriptions;
            return lost
              ? {
                  ...proof,
                  reason: SUBSCRIPTION_SIGNED_OUT,
                  next: proof.next ? `${lost} ${proof.next}` : lost,
                }
              : proof;
          }
          const checked = this.store.connection(id);
          if (
            checked?.family === 'anthropic' &&
            checked.billingMode === 'subscription' &&
            result.outcome === 'applied'
          )
            void this.anthropicConnectionUsage().afterSignIn();
          if (checked?.family !== 'openai') return result;
          if (result.outcome === 'applied') void this.refreshOpenAiConnectionUsage('connect');
          // A sign-in the provider refused leaves the home signed out. The check says why in the
          // provider's words.
          const refusal = result.reason === 'signed-out' ? this.openAiSignInRefusal(id) : null;
          return refusal ? { ...result, next: refusal } : result;
        });
    }
    if (command.command === 'DisconnectConnection')
      this.stopOpenAiConnectionSignIn(command.payload.connectionId);
    if (command.command === 'SignInConnection') {
      const connection = this.store.connection(command.payload.connectionId);
      if (connection?.family === 'openai') return this.signInOpenAiConnection(connection);
    }
    if (command.command === 'SignOutOpenAi') return this.signOutOpenAi(command);
    if (command.command === 'SignOutProvider') return this.signOutProvider(command);
    if (command.command === 'RefreshAnthropicUsage' || command.command === 'StopAnthropicUsage') {
      return this.anthropicUsage().execute(command, () => {
        void this.anthropicConnectionUsage().readAll();
      });
    }
    if (command.command === 'ObserveUsage') return this.observeUsageCommand(command, principal);
    // A model read changes no task and no authority. A retry with the same key reads again.
    if (command.command === 'RefreshChatModels')
      return command.payload.family === 'anthropic'
        ? this.readAnthropicModelsNow()
        : this.readChatModels();
    // Git steps after Accept run git and gh, which wait on the network, so they answer later.
    if (
      command.command === 'PushChatBranch' ||
      command.command === 'OpenChatPullRequest' ||
      command.command === 'ReadChatBranchStatus' ||
      command.command === 'CheckChatMerge'
    ) {
      if (!this.store.get<Task>('task', command.payload.taskId))
        return { outcome: 'blocked', reason: 'task-not-found', next: 'Choose a registered task.' };
      if (command.command === 'PushChatBranch') return this.chat().pushBranch(command.payload);
      if (command.command === 'OpenChatPullRequest')
        return this.chat().openPullRequest(command.payload);
      if (command.command === 'CheckChatMerge') return this.chat().checkMerge(command.payload);
      return this.chat().branchStatus(command.payload);
    }
    // A merge proposal first merges its head onto the base it would land on, then reads what
    // GitHub asks of that head. Both wait on the network and write nothing, so they run before the
    // command's transaction. A replay answers from its receipt.
    if (
      command.command === 'ProposeRemoteEffect' &&
      command.payload.request.kind === 'merge' &&
      !this.store.receipt(command.key)
    )
      return this.proposeMerge(command, principal);
    // A confirmed write and a reconcile wait on git, gh and the network, so they answer later.
    // The write's own state answers a repeat, so neither keeps a receipt.
    if (command.command === 'ConfirmRemoteEffect')
      return this.remoteEffects().confirm(command.payload);
    // So does an undo, which pushes a revert and opens its pull request on this one confirmation.
    if (command.command === 'UndoLanding') return this.landing().undo(command.payload);
    if (command.command === 'ReadLandingRecord') return this.landing().checkRecord(command.payload);
    // A plain push has a ledger row and no GitHub record. The same command reads its remote.
    if (command.command === 'ReconcileRemoteEffect')
      return this.store.remoteEffect(command.payload.effectId)
        ? this.remoteEffects().reconcile(command.payload)
        : this.chat().reconcilePush(command.payload);
    if (command.command === 'ReadReviewComments')
      return this.remoteEffects().readReviewComments(command.payload);
    if (command.command === 'ReadMergeReadiness')
      return this.remoteEffects().readMergeReadiness(command.payload);
    // The file copies before the command's transaction opens. A replay answers from its receipt.
    if (command.command === 'ImportChatAttachment' && !this.store.receipt(command.key))
      return this.chat().importing(command.payload, () => this.commitCommand(command, principal));
    // A replay answers from its receipt and asks no model.
    if (
      (command.command === 'DraftDesignSystem' ||
        command.command === 'DraftRecipeFromDescription') &&
      !this.store.receipt(command.key)
    )
      return this.drafting(command, principal);
    const preparing = this.verificationPreparation;
    if (preparing?.key === command.key)
      return preparing.hash === hashCanonical(command) && preparing.principal === principal
        ? preparing.promise
        : {
            outcome: 'denied',
            reason: 'idempotency-key-reused',
            next: 'Use a new key for changed command content.',
          };
    if (
      command.command === 'ResumeRun' &&
      !this.store.receipt(command.key) &&
      this.store.receipt(`native-run:${command.payload.runId}`)
    ) {
      try {
        const run = this.store.get<Run>('run', command.payload.runId);
        if (!run) throw Error('Native run is unavailable.');
        this.quotaRetryEvidence(run, true);
      } catch {
        return { outcome: 'blocked', reason: 'native-pilot-retain-only' };
      }
    }
    if (!('expectedRevision' in command)) {
      try {
        return CommandResultSchema.parse(this.apply(command, []));
      } catch {
        return {
          outcome: 'blocked',
          reason: 'read-unavailable',
          next: 'Inspect the current source or retained artifact before retrying.',
        };
      }
    }
    let preflightFailure: CommandResult | undefined;
    if (
      command.command === 'ResumeRun' &&
      !this.store.receipt(`native-run:${command.payload.runId}`) &&
      !this.store.receipt(command.key) &&
      !this.checkRevision(command)
    ) {
      try {
        this.prepareResumeContext(command.payload.taskId, command.payload.runId);
      } catch {
        preflightFailure = {
          outcome: 'blocked',
          reason: 'retained-context-unavailable',
          next: 'Inspect retained work and ownership before requesting resume.',
        };
      }
    }
    if (
      command.command === 'PrepareCandidateEvaluation' &&
      command.payload.checkRecipeId === 'crewkite-verify-v1' &&
      !this.store.receipt(command.key) &&
      !this.checkRevision(command)
    )
      return this.prepareVerificationCommand(command, principal);
    return this.commitCommand(command, principal, preflightFailure);
  }

  private async readOutput(
    command: Extract<Command, { command: 'GetArtifactRange' | 'GetTaskActivityPage' }>,
  ): Promise<CommandResult> {
    try {
      if (command.command === 'GetArtifactRange') {
        const artifact = this.store.get<Artifact>('artifact', command.payload.artifactId);
        if (!artifact) return { outcome: 'blocked', reason: 'artifact-not-found' };
        const range = await this.artifacts.readRange(artifact.hash, command.payload);
        if (range.totalBytes !== artifact.bytes) throw Error('artifact-length-mismatch');
        return CommandResultSchema.parse({
          outcome: 'applied',
          data: {
            kind: 'artifact-range',
            artifact,
            offset: command.payload.offset,
            encoding: 'base64',
            content: range.bytes.toString('base64'),
            eof: range.eof,
            integrity: 'unverified-range',
          },
        });
      }
      if (!this.store.get<Task>('task', command.payload.taskId))
        return { outcome: 'blocked', reason: 'task-not-found' };
      const data = await taskActivityOutputPage(
        this.store.db,
        command.payload,
        (cursor, eventId, bytes) => this.prepareActivityOutput(cursor, eventId, bytes),
      );
      return { outcome: 'applied', data };
    } catch {
      return {
        outcome: 'blocked',
        reason: 'output-read-unavailable',
        next: 'Retained output could not be read. No history was skipped. Retry the same page.',
      };
    }
  }

  private prepareActivityOutput(cursor: string, eventId: string, bytes: number): Promise<Artifact> {
    const pending = this.outputPreparations.get(cursor);
    if (pending) return pending;
    const preparing = (async () => {
      const mapping = this.store.db
        .prepare('SELECT event_id,artifact_id FROM activity_output WHERE cursor=?')
        .get(BigInt(cursor));
      if (mapping) {
        const artifact = this.store.get<Artifact>('artifact', mapping.artifact_id as string);
        if (mapping.event_id !== eventId || !artifact || artifact.bytes !== bytes)
          throw Error('activity-output-invalid');
        return artifact;
      }
      const published = await this.artifacts.publishStream(
        activityBodyChunks(this.store.db, cursor, eventId, bytes, this.outputAbort.signal),
        { signal: this.outputAbort.signal },
      );
      this.outputAbort.signal.throwIfAborted();
      const artifact = ArtifactSchema.parse({
        id: this.id('art'),
        ...published,
        mediaType: 'application/vnd.crewkite.event+json',
      });
      this.store.transaction(() => {
        this.store.put('artifact', artifact.id, 0, artifact);
        this.store.db
          .prepare('INSERT INTO activity_output(cursor,event_id,artifact_id) VALUES (?,?,?)')
          .run(BigInt(cursor), eventId, artifact.id);
      });
      return artifact;
    })();
    this.outputPreparations.set(cursor, preparing);
    void preparing.finally(() => this.outputPreparations.delete(cursor)).catch(() => {});
    return preparing;
  }

  commitCommand(
    command: Command,
    principal: string,
    preflightFailure?: CommandResult,
    verification?: PreparedVerification,
    acpContext?: CapturedContext,
  ): CommandResult {
    if (this.closed && !preflightFailure)
      return { outcome: 'blocked', reason: 'controller-closing' };
    const hash = hashCanonical(command);
    const effects: (() => void)[] = [];
    let result: CommandResult;
    const combinedCommand =
      command.command === 'PrepareCombinedRun' ||
      ('taskId' in command.payload &&
        !!command.payload.taskId &&
        !!this.store.combinedGroup(command.payload.taskId));
    try {
      result = this.store.transaction<CommandResult>(() => {
        const receipt = this.store.receipt(command.key);
        if (receipt) {
          if (!sameRequest(receipt.hash, command) || receipt.principal !== principal)
            return {
              outcome: 'denied',
              reason: 'idempotency-key-reused',
              next: 'Use a new key for changed command content.',
            };
          if (receipt.result.outcome === 'outcome-unknown' && command.command === 'AcceptCandidate')
            effects.push(() => this.reconcilePublication(command.payload.candidateId, command.key));
          return receipt.result.outcome === 'applied'
            ? { ...receipt.result, outcome: 'already-applied' }
            : receipt.result;
        }
        const stale = this.checkRevision(command);
        const result = CommandResultSchema.parse(
          stale ?? preflightFailure ?? this.apply(command, effects, verification, acpContext),
        );
        this.store.saveReceipt(command.key, hash, principal, result);
        return result;
      });
    } catch (error) {
      if (!combinedCommand) throw error;
      effects.length = 0;
      result = {
        outcome: 'blocked',
        reason: 'combined-authority-unavailable',
        next: 'Review the exact group, source, phase permissions and remaining limits.',
      };
      this.store.transaction(() => this.store.saveReceipt(command.key, hash, principal, result));
    }
    for (const effect of effects) effect();
    return effects.length > 0 && result.outcome === 'outcome-unknown'
      ? (this.store.receipt(command.key)?.result ?? result)
      : result;
  }

  anthropicUsageRuntime?: AnthropicUsageRefresh;
  googleInstallOperation?: GoogleAcpInstallation;

  connectionChecks?: NativeConnectionChecks;

  subscribe(listener: (event: Event) => void): () => void {
    return this.store.subscribe(listener);
  }
  close(): void | Promise<void> {
    if (this.closed) return this.closing;
    this.closed = true;
    this.cancelPlan?.();
    this.planAbort.abort();
    this.googleApi.close();
    this.webhook.close();
    this.schedulerRuntime?.close();
    this.landingRuntime?.close();
    for (const cancel of this.quotaRetries.values()) cancel();
    this.quotaRetries.clear();
    const native: Promise<unknown>[] = [];
    if (this.planProbe) native.push(this.planProbe);
    const operationClosing = this.taskOperationRuntime?.close();
    if (operationClosing) native.push(operationClosing);
    // Before the chat service stops the turn, so its result is not written to a closing store.
    const captainClosing = this.captainRuntime?.close();
    if (captainClosing) native.push(captainClosing);
    const chatClosing = this.chatRuntime?.close();
    if (chatClosing) native.push(chatClosing);
    const sandboxClosing = this.sandboxRuntime?.close();
    if (sandboxClosing) native.push(sandboxClosing);
    const effectsClosing = this.remoteEffectsRuntime?.close();
    if (effectsClosing) native.push(effectsClosing);
    // The thread tools socket closes now, so a controller started next on this home binds its
    // own. Nothing the store holds waits on it.
    const tools = this.threadToolsRuntime;
    if (tools) {
      const closeTools = () => void tools.broker.close().catch(() => {});
      if (tools.ready) closeTools();
      else void tools.started.then(closeTools);
      tools.ready = false;
    }
    this.outputAbort.abort();
    native.push(...this.outputReads);
    // An aborted client fetch removes its staging folder before it settles.
    native.push(...this.clientFetches.values());
    const usageClosing = this.anthropicUsageRuntime?.close();
    if (usageClosing) native.push(usageClosing);
    const accountUsageClosing = this.connectionUsageRuntime?.close();
    if (accountUsageClosing) native.push(accountUsageClosing);
    const connectionClosing = this.connectionChecks?.close();
    if (connectionClosing) native.push(connectionClosing);
    const installClosing = this.googleInstallOperation?.close();
    if (installClosing) native.push(installClosing);
    if (this.acpStart) {
      this.acpStart.aborted = true;
      native.push(this.acpStart.promise);
    }
    if (this.acpSetupRuntime) {
      this.acpSetupRuntime.stopped = true;
      this.acpSetupRuntime.handle?.stop();
      native.push(this.acpSetupRuntime.promise);
    }
    if (this.chatModelRead) {
      this.chatModelRead.stopped = true;
      this.chatModelRead.stop?.();
      native.push(this.chatModelRead.promise);
    }
    if (this.openAiUsageRead) {
      this.openAiUsageRead.stopped = true;
      this.openAiUsageRead.handle?.stop();
      native.push(this.openAiUsageRead.done);
    }
    if (this.openAiSignIn?.state === 'waiting') {
      this.openAiSignIn.stopped = true;
      this.openAiSignIn.handle?.stop();
      native.push(this.openAiSignIn.done);
    }
    if (this.usageRead) {
      this.usageRead.abort.abort();
      native.push(this.usageRead.promise);
    }
    if (this.verificationPreparation) {
      this.verificationPreparation.abort.abort();
      native.push(this.verificationPreparation.promise);
    }
    for (const run of this.formatting.values()) {
      run.abort.abort();
      native.push(run.promise);
    }
    for (const runtime of this.workers.values()) {
      if (runtime.kind === 'native') {
        runtime.stopped = true;
        runtime.handle?.stop();
        if (runtime.done) native.push(runtime.done);
      } else {
        runtime.cancel?.();
        runtime.worker.child.stdin.end();
      }
    }
    native.push(...this.stopOpenAiConnectionWork());
    this.revokeLocalSecret();
    if (this.localOperation) {
      this.localOperation.stopped = true;
      this.localOperation.handle?.stop();
      native.push(this.localOperation.done);
    }
    for (const runtime of this.localWriters.values()) {
      runtime.stopped = true;
      runtime.handle?.stop();
      native.push(runtime.done);
    }
    for (const runtime of this.nativeReviewWorkers.values()) {
      runtime.stopped = true;
      runtime.handle?.stop();
      native.push(runtime.done);
    }
    for (const intent of this.store.intents()) {
      if (
        intent.state === 'intent' &&
        this.store.receipt(`combined-check:${intent.attempt_id}`) &&
        !this.jobs.has(intent.attempt_id)
      ) {
        const attempt = this.store.get<Attempt>('attempt', intent.attempt_id) as Attempt;
        this.settleJob(attempt, true, true, () =>
          this.store.db
            .prepare("UPDATE combined_dispatches SET state='stopped' WHERE attempt_id=?")
            .run(attempt.id),
        );
      }
    }
    native.push(...this.combinedPipelines.values());
    for (const owner of this.combinedCheckOwners.values()) {
      owner.stop();
      native.push(owner.done);
    }
    for (const operation of this.combinedOperations.values()) {
      operation.stop();
      native.push(operation.done);
    }
    for (const cancel of this.jobCancels.values()) cancel();
    for (const job of this.jobs.values()) {
      job.stop();
      if (job instanceof ToolchainVerification) native.push(job.closed);
    }
    for (const worker of this.reviewWorkers.values()) worker.child.stdin.end();
    const finish = () => {
      try {
        this.store.close();
      } finally {
        this.owner.close();
      }
    };
    if (!native.length) finish();
    else this.closing = Promise.allSettled(native).then(finish);
    return this.closing;
  }

  checkRevision(command: Command): CommandResult | undefined {
    if (!('expectedRevision' in command)) return;
    if (command.command === 'ConfigureExtension' || command.command === 'RunExtensionCommand')
      return this.extensions().checkRevision(command);
    if (
      command.command === 'ConfigureLocal' ||
      command.command === 'BeginLocalConnectionInput' ||
      command.command === 'CancelLocalConnectionInput' ||
      command.command === 'DisconnectLocal' ||
      command.command === 'RefreshLocalModels' ||
      command.command === 'SelectLocalModel'
    ) {
      const setup = this.localSetup();
      if (command.expectedRevision !== setup.revision)
        return { outcome: 'stale-revision', revision: setup.revision };
      return;
    }
    if (
      [
        'InitializeGoogleAcp',
        'AuthenticateGoogleAcp',
        'DiscoverGoogleAcp',
        'RefreshGoogleAcpModels',
        'StopGoogleAcpSetup',
        'RecoverGoogleMetadata',
      ].includes(command.command)
    ) {
      const setup = this.store.googleAcpSetup();
      if (command.expectedRevision !== setup.revision)
        return {
          outcome: 'stale-revision',
          revision: setup.revision,
          data: { kind: 'google-acp-setup', setup },
        };
      return;
    }
    // Saved prompts have no task. Their receipts come from the normal journal, so a replayed key
    // answers from its receipt and an old save cannot overwrite a newer body.
    if (command.command === 'SaveChatPrompt' || command.command === 'DeleteChatPrompt') return;
    // Notes belong to a project, not a task. The controller checks the project and the size cap
    // when it applies the command, and a replayed key answers from its receipt.
    if (notesMutations.includes(command.command)) return;
    // Saved crews belong to no task. The controller checks names, the limit and the default when
    // it applies the command, and a replayed key answers from its receipt.
    if (crewsMutations.includes(command.command)) return;
    // Captain belongs to no task. A suggestion checks its own state and the thread it names.
    if (captainMutations.includes(command.command)) return;
    // A design system belongs to a project. A save checks its own expected version.
    if (designMutations.includes(command.command)) return;
    // A recipe belongs to a project. A save checks its own expected version, and a draft from a
    // description saves nothing.
    if (
      recipeMutations.includes(command.command) ||
      runMutations.includes(command.command) ||
      command.command === 'DraftRecipeFromDescription'
    )
      return;
    // So does a schedule, which belongs to its recipe.
    if (command.command === 'SetRecipeSchedule') return;
    // A design check reads its thread as it stands, and a finding names its own thread.
    if (findingMutations.includes(command.command)) return;
    // A policy belongs to a project. A save replaces it whole, and a replayed key answers from its
    // receipt.
    if (command.command === 'SetRepositoryPolicy') return;
    // So does a landing policy, a pause and a thread's landing, which each check their own record.
    if (landingMutations.includes(command.command)) return;
    // A remote write checks its own thread and state, and a replayed key answers from its receipt.
    if (
      command.command === 'ProposeRemoteEffect' ||
      command.command === 'CancelRemoteEffect' ||
      command.command === 'SettleRemoteEffect'
    )
      return;
    // So does an Accept attempt, which names its own thread.
    if (command.command === 'CancelAcceptance') return;
    // The credit switch belongs to no task. A replayed key answers from its receipt.
    if (command.command === 'SetCreditSpending') return;
    // So does the webhook address, which belongs to the controller and no task.
    if (command.command === 'SetWebhook') return;
    // And the time the person is away, one for the whole home.
    if (command.command === 'SetAway') return;
    // A connection or an assignment checks its own record, and a replayed key answers from its
    // receipt.
    if (connectionMutations.includes(command.command)) return;
    // So do the writing rules: one preference per rule, shared by desktop and CLI.
    if (command.command === 'SetWritingRule') return;
    // An export belongs to a project. It checks its own preview hash and the file's digest.
    if (command.command === 'ExportWritingRules') return;
    // So does the default model per family.
    if (command.command === 'SetFamilyModel') return;
    if (
      [
        'SendChatMessage',
        'ResolveChatPermission',
        'StopChatTurn',
        'ConfigureChatThread',
        'RunChatTests',
        'ReleaseChatCheck',
        'HandoffChatThread',
        'CompactChatThread',
        'AssignAccountSet',
        'AcceptChatChanges',
        'SteerChatMessage',
        'ImportChatAttachment',
        'RetryChatTurn',
        'DiscardChatChange',
        'DecideChatHunk',
        'DiscardChatHunk',
        'CommentChatChange',
        'RenameChatThread',
        'DeleteChatThread',
        'AskChatFamily',
        'RemoveChatSideQuestion',
        'RunChatPlan',
        'CancelChatPlan',
        'SetChatPlanGraph',
        'SetChatPlanSliceSet',
      ].includes(command.command)
    ) {
      // A thread streams events many times a second. Its commands serialize on the active turn,
      // so a revision race would only block Stop at the moment it matters most.
      if (!('taskId' in command.payload) || !this.store.get<Task>('task', command.payload.taskId))
        return { outcome: 'blocked', reason: 'task-not-found', next: 'Choose a registered task.' };
      return;
    }
    // A removal answered project-not-found tells the window the project is already gone.
    if (command.command === 'RemoveProject') {
      const project = this.store.get<Project>('project', command.payload.projectId);
      if (!project)
        return { outcome: 'blocked', reason: 'project-not-found', next: 'The project is gone.' };
      if (project.revision !== command.expectedRevision)
        return { outcome: 'stale-revision', entity: project, revision: project.revision };
      return;
    }
    if (
      command.command === 'RegisterProject' ||
      command.command === 'CreateTask' ||
      command.command === 'ObserveUsage' ||
      command.command === 'InitializeGoogleAcp' ||
      command.command === 'AuthenticateGoogleAcp' ||
      command.command === 'DiscoverGoogleAcp' ||
      command.command === 'StopGoogleAcpSetup'
    ) {
      if (command.expectedRevision !== 0)
        return { outcome: 'stale-revision', revision: 0, next: 'Create from revision zero.' };
      return;
    }
    const taskId =
      command.command === 'ResolveApproval'
        ? command.payload.binding.taskId
        : 'taskId' in command.payload
          ? command.payload.taskId
          : undefined;
    const task = taskId ? this.store.get<Task>('task', taskId) : undefined;
    if (!task)
      return { outcome: 'blocked', reason: 'task-not-found', next: 'Choose a registered task.' };
    if (task.revision !== command.expectedRevision)
      return {
        outcome: 'stale-revision',
        entity: task,
        revision: task.revision,
        next: 'Refresh the task and review the action.',
      };
  }

  /** A new task in a project, the way a new thread starts. Runs inside a command's transaction. */
  private createTask(payload: {
    projectId: string;
    title: string;
    outcome: string;
    criteria: string[];
  }): Task {
    const task = TaskSchema.parse({
      ...payload,
      id: this.id('tsk'),
      state: 'draft',
      waitingReason: null,
      revision: 0,
      runId: null,
      next: 'Prepare the run.',
    });
    this.store.put('task', task.id, task.revision, task);
    this.event('task.created', task.id, task.revision, task);
    return task;
  }

  private apply(
    command: Command,
    effects: (() => void)[],
    verification?: PreparedVerification,
    acpContext?: CapturedContext,
  ): CommandResult {
    if (
      'taskId' in command.payload &&
      typeof command.payload.taskId === 'string' &&
      ['PrepareRun', 'PrepareNativeRun', 'PrepareCombinedRun', 'StartRun', 'ResumeRun'].includes(
        command.command,
      ) &&
      this.taskOperationRuntime?.busyTask(command.payload.taskId)
    )
      return {
        outcome: 'blocked',
        reason: 'task-operation-active',
        next: 'Stop or reconcile the exact project command before starting a task writer.',
      };

    if ('taskId' in command.payload && typeof command.payload.taskId === 'string') {
      const group = this.store.combinedGroup(command.payload.taskId);
      if (
        group &&
        [
          'AmendTask',
          'PrepareRun',
          'PrepareNativeRun',
          'PrepareNativeHandoff',
          'StartNativeHandoff',
          'PrepareCandidateEvaluation',
          'StartCandidateEvaluation',
          'StartCandidateReview',
          'AcceptCandidate',
          'ResumeRun',
          'SwitchRoute',
          'PrepareCombinedRun',
        ].includes(command.command) &&
        (group.task_id !== command.payload.taskId ||
          ![
            'PrepareCandidateEvaluation',
            'StartCandidateEvaluation',
            'StartCandidateReview',
            'AcceptCandidate',
            'ResumeRun',
          ].includes(command.command))
      )
        return {
          outcome: 'blocked',
          reason: 'combined-member-owned',
          next: 'Inspect the parent combined run. Child work cannot be accepted independently.',
        };
    }
    if (
      'taskId' in command.payload &&
      command.payload.taskId &&
      ['ResumeRun', 'SwitchRoute'].includes(command.command)
    ) {
      const task = this.store.get<Task>('task', command.payload.taskId);
      if (task?.runId && this.store.receipt(`native-run:${task.runId}`)) {
        try {
          if (command.command !== 'ResumeRun') throw Error('Native switch is unavailable.');
          const run = this.store.get<Run>('run', task.runId);
          if (!run) throw Error('Native run is unavailable.');
          this.quotaRetryEvidence(run, true);
        } catch {
          return { outcome: 'blocked', reason: 'native-pilot-retain-only' };
        }
      }
    }
    if (
      'taskId' in command.payload &&
      ['AcceptCandidate', 'ExportPatch', 'GetChanges'].includes(command.command) &&
      command.payload.taskId &&
      this.hasUncertainWriter(command.payload.taskId)
    )
      return {
        outcome: 'blocked',
        reason: 'writer-ownership-unknown',
        next: 'Prove the process group is gone before reading or publishing retained work.',
      };
    if (command.command === 'AcceptCandidate' || command.command === 'ExportPatch') {
      const task = this.store.get<Task>('task', command.payload.taskId);
      const run = task?.runId ? this.store.get<Run>('run', task.runId) : undefined;
      const candidate = this.store.get<Candidate>('candidate', command.payload.candidateId);
      if (
        !task ||
        !run ||
        !candidate ||
        candidate.taskId !== task.id ||
        this.latestCandidate(run.id)?.id !== candidate.id
      )
        return { outcome: 'blocked', reason: 'candidate-not-current' };
      if (!this.candidateCurrent(run, candidate))
        return {
          outcome: 'blocked',
          reason: 'candidate-binding-changed',
          next: 'Seal and check the changed work before publication.',
        };
    }
    switch (command.command) {
      case 'SendChatMessage':
        return this.chat().sendMessage(command.payload, effects);
      case 'ResolveChatPermission':
        return this.chat().resolvePermission(command.payload, effects);
      case 'StopChatTurn':
        return this.chat().stopTurn(command.payload, effects);
      case 'ConfigureChatThread':
        return this.chat().configure(command.payload, effects);
      case 'RunChatTests':
        return this.chat().runTests(command.payload, effects);
      case 'ReleaseChatCheck':
        return this.chat().releaseCheck(command.payload, effects);
      case 'HandoffChatThread':
        return this.chat().handoff(command.payload, effects);
      case 'CompactChatThread':
        return this.chat().compact(command.payload);
      case 'AssignAccountSet':
        return this.chat().assignSet(command.payload);
      case 'SteerChatMessage':
        return this.chat().steer(command.payload, effects);
      case 'ImportChatAttachment':
        return this.chat().importAttachment(command.payload);
      case 'RetryChatTurn':
        return this.chat().retryTurn(command.payload, effects);
      case 'DiscardChatChange':
        return this.chat().discardChange(command.payload, command.key);
      case 'DecideChatHunk':
        return this.chat().decideHunk(command.payload);
      case 'DiscardChatHunk':
        return this.chat().discardHunk(command.payload);
      case 'CommentChatChange':
        return this.chat().commentChange(command.payload, effects);
      case 'RenameChatThread':
        return this.chat().renameThread(command.payload);
      case 'DeleteChatThread':
        effects.push(() => this.landing().threadGone(command.payload.taskId));
        return this.chat().deleteThread(command.payload, effects);
      case 'AskChatFamily':
        return this.chat().ask(command.payload, effects);
      case 'RemoveChatSideQuestion':
        return this.chat().removeSideQuestion(command.payload, effects);
      case 'RunChatPlan':
        return this.chat().runPlan(command.payload, effects);
      case 'CancelChatPlan':
        return this.chat().cancelPlan(command.payload, effects);
      case 'SetChatPlanGraph':
        return this.chat().setPlanGraph(command.payload);
      case 'SetChatPlanSliceSet':
        return this.chat().setPlanSliceSet(command.payload);
      case 'ReadChatTurnEvents':
        return this.chat().readTurnEvents(command.payload);
      case 'ReadExtensions':
        return { outcome: 'applied', data: { kind: 'extensions', ...this.extensions().read() } };
      case 'ConfigureExtension':
        return this.extensions().configure(command.payload, effects);
      case 'RunExtensionCommand':
        return this.extensions().run(command.payload);
      case 'AcceptChatChanges':
        // Accept with no checks writes the branch after this command commits. Its result takes
        // the place of the receipt's outcome-unknown in the transaction that wrote the branch.
        return this.chat().accept(command.payload, this.options.identity, effects, (result) =>
          this.store.db
            .prepare('UPDATE receipts SET result=? WHERE command_key=?')
            .run(canonicalJson(CommandResultSchema.parse(result)), command.key),
        );
      case 'ReadAcceptance':
        return this.chat().readAcceptance(command.payload);
      case 'CancelAcceptance':
        return this.chat().cancelAcceptance(command.payload, effects);
      case 'ReadChatThread':
      case 'ReadChatChanges': {
        const task = this.store.get<Task>('task', command.payload.taskId);
        if (!task) return { outcome: 'blocked', reason: 'task-not-found' };
        if (command.command === 'ReadChatChanges') {
          const page = this.chat().readChanges(command.payload);
          return 'outcome' in page
            ? page
            : { outcome: 'applied', data: { kind: 'chat-changes', ...page } };
        }
        return this.chat().readThreadResult(task, command.payload);
      }
      case 'SearchChatHistory':
        return {
          outcome: 'applied',
          data: { kind: 'chat-search', ...this.chat().searchHistory(command.payload) },
        };
      case 'CompleteChatMention':
      case 'ReadChatInstructions':
        if (!this.store.get<Task>('task', command.payload.taskId))
          return { outcome: 'blocked', reason: 'task-not-found' };
        return {
          outcome: 'applied',
          data:
            command.command === 'CompleteChatMention'
              ? { kind: 'chat-mentions', ...this.chat().completeMention(command.payload) }
              : { kind: 'chat-instructions', ...this.chat().readInstructions(command.payload) },
        };
      case 'ExportChatThread': {
        const exported = exportThread(
          {
            store: this.store,
            projectPath: (projectId) => this.projectPath(projectId),
            scratchDirectory: (taskId) => chatScratchDirectory(this.home, taskId),
            homes: [homedir()],
          },
          command.payload,
        );
        return exported
          ? { outcome: 'applied', data: { kind: 'chat-export', ...exported } }
          : { outcome: 'blocked', reason: 'task-not-found' };
      }
      case 'ReadChatPrompts':
      case 'SaveChatPrompt':
      case 'DeleteChatPrompt':
        return this.savedPrompts(command);
      case 'ReadDiagnostics':
        return readDiagnostics(
          {
            home: this.home,
            store: this.store,
            profiles: () => this.resolveProfiles(),
            google: () => this.googleDiagnostics(),
          },
          command.payload,
        );
      case 'ReadConnections':
      case 'AddConnection':
      case 'AssignConnection':
      case 'UnassignConnection':
      case 'SetShowOnRail':
      case 'SetKeepConnected':
      case 'DisconnectConnection':
      case 'ForgetConnection':
      case 'SetApiBudget':
      case 'SetApiBudgetCap':
        return connectionsCommand(this.connections(), command, effects, () =>
          this.chatRuntime?.activeRoutes(),
        );
      case 'ReadWritingRules':
        return {
          outcome: 'applied',
          data: { kind: 'writing-rules', ...readWritingRules(this.store.writingRules()) },
        };
      case 'SetWritingRule':
        this.store.putWritingRule({
          ruleId: command.payload.ruleId,
          enabled: command.payload.enabled,
          updatedAt: this.now(),
        });
        return { outcome: 'applied' };
      case 'PreviewWritingRulesExport':
      case 'ExportWritingRules':
        return writingRulesExportCommand(
          { store: this.store, projectPath: (projectId) => this.projectPath(projectId) },
          command,
        );
      case 'ReadProjectNotes':
      case 'AddProjectNote':
      case 'EditProjectNote':
      case 'RemoveProjectNote':
        return notesCommand(this.projectNotes(), command);
      case 'ReadDesignSystem':
      case 'ImportDesignSystem':
      case 'ExportDesignSystem':
      case 'DraftDesignSystem':
      case 'SaveDesignSystem':
      case 'SetDesignSystemDelivery':
      case 'SetDesignEnforcement':
      case 'SetDesignPreview':
      case 'ReadProjectDesignFindings':
      case 'ScanDesignProject':
        return designCommand(this.designSystems(), command);
      case 'ReadRecipes':
      case 'ReadRecipe':
      case 'ResolveRecipeChecks':
      case 'SetRecipeFolder':
      case 'SaveRecipe':
      case 'ForgetRecipe':
        return recipesCommand(this.recipes(), command);
      case 'DraftRecipe':
        return draftCommand(this.store, command.payload);
      case 'DraftRecipeFromDescription':
        return this.recipeDescriptions().command(command.payload);
      case 'RunRecipe':
      case 'ReadRecipeRuns':
        return runsCommand(this.recipeRuns(), command, effects);
      case 'SetRecipeSchedule':
      case 'ReadSchedules':
        return schedulesCommand(this.scheduler(), command, effects);
      case 'ReadResults': {
        const { projectId, recipeId } = command.payload;
        return {
          outcome: 'applied',
          data: { kind: 'results', ...this.results().read(projectId, recipeId) },
        };
      }
      case 'ExportResults': {
        const { part, ...rest } = command.payload;
        return {
          outcome: 'applied',
          data: {
            kind: 'results-export',
            ...(part === 'usage'
              ? this.turnUsage().page(rest)
              : this.results().page({ ...rest, part })),
          },
        };
      }
      case 'ReadUsageForecast': {
        const forecast = this.chat().readUsageForecast(
          command.payload.taskId,
          command.payload.plan ?? false,
          command.payload.selection,
        );
        return forecast
          ? { outcome: 'applied', data: { kind: 'usage-forecast', ...forecast } }
          : { outcome: 'blocked', reason: 'task-not-found' };
      }
      case 'RunDesignCheck':
      case 'ReadDesignFindings':
      case 'ResolveDesignFinding':
        return findingsCommand(this.designChecks(), command);
      case 'ReadRepositoryPolicy':
      case 'SetRepositoryPolicy':
        return policyCommand(
          { store: this.store, now: this.now, projectPath: (id) => this.projectPath(id) },
          command,
        );
      case 'ReadLanding':
      case 'ReadAssemblyLine':
      case 'SetLandingPolicy':
      case 'StartLanding':
      case 'StopLanding':
      case 'PauseLanding':
      case 'ResumeLanding':
      case 'OpenNightPass':
      case 'CloseNightPass':
      case 'ReadNightPass':
        return this.landing().command(command, this.fromWindow.has(command));
      case 'ReadRemoteEffects':
        return this.remoteEffects().read(command.payload);
      case 'ProposeRemoteEffect':
        return this.remoteEffects().propose(command.payload);
      case 'CancelRemoteEffect':
        return this.remoteEffects().cancel(command.payload);
      case 'SettleRemoteEffect':
        return this.store.remoteEffect(command.payload.effectId)
          ? this.remoteEffects().settle(command.payload)
          : this.chat().settlePush(command.payload);
      case 'ReadRemoteEffectPreview':
        return this.remoteEffects().preview(command.payload);
      case 'SetFamilyModel': {
        const { family, selection } = command.payload;
        this.store.setFamilyModel(family, selection);
        return { outcome: 'applied' };
      }
      case 'ReadAway': {
        const connected = {
          google: this.store.googleAcpSetup().state === 'ready',
          xai: this.store.xaiSetup().connected,
        };
        const held = (['google', 'xai'] as const).flatMap((family) => {
          const why = connected[family] && this.heldAtNight(family);
          return why ? [`${why.message} ${why.next}`] : [];
        });
        const active = this.away.current() !== null;
        const open = this.store.openThreads();
        const asks = active ? [] : this.chat().openFileAsks(open);
        const files =
          connected.google && !this.heldAtNight('google') && this.chat().heldByFiles(open);
        if (files) held.push(files);
        const record = this.away.record();
        return {
          outcome: 'applied',
          data: {
            kind: 'away',
            active,
            record,
            work: this.store.openWork(),
            ...this.landing().report(record),
            ...(held.length ? { held } : {}),
            fileAsks: asks.slice(0, MAX_AWAY_ASKS),
            moreFileAsks: Math.max(0, asks.length - MAX_AWAY_ASKS),
          },
        };
      }
      case 'SetAway': {
        const { until, sandbox } = command.payload;
        const refused = this.away.set(until, sandbox);
        if (refused) return { outcome: 'blocked', reason: 'away-time-invalid', next: refused };
        // Turns that run hear of it once the switch is saved.
        queueMicrotask(() => {
          this.chat().awayChanged();
          this.landing().passEnded();
        });
        return { outcome: 'applied' };
      }
      case 'ReadWebhook':
        return { outcome: 'applied', data: { kind: 'webhook', url: this.store.webhookUrl() } };
      case 'SetWebhook': {
        const url = command.payload.url.trim() === '' ? '' : webhookUrl(command.payload.url);
        if (url === null)
          return {
            outcome: 'blocked',
            reason: 'webhook-address-invalid',
            next: 'That address is not allowed. Use https, or http to this computer.',
          };
        // The address can be a bearer secret, so the receipt keeps no copy of it.
        this.store.setWebhookUrl(url);
        return { outcome: 'applied' };
      }
      case 'SetCreditSpending': {
        const { family, allowed, connectionId } = command.payload;
        // A second account keeps its own switch. The family's switch is the first sign-in's.
        if (connectionId !== undefined) {
          try {
            this.connections().setCreditSpending(connectionId, family, allowed);
          } catch (failure) {
            if (failure instanceof ConnectionsRefused)
              return { outcome: 'blocked', reason: failure.reason, next: failure.next };
            throw failure;
          }
        } else if (family === 'xai') {
          const current = this.store.xaiSetup();
          this.store.putXaiSetup({
            ...current,
            creditSpending: allowed,
            revision: current.revision + 1,
          });
        } else this.store.setCreditSpending(family, allowed);
        // The picker, the rail and Settings read the catalog again on this event.
        const models = this.chatCatalog().families.find((entry) => entry.family === family);
        this.event('chat.catalog', null, 0, {
          family,
          models: Math.min(models?.models.length ?? 0, 64),
          reason: null,
        });
        return { outcome: 'applied' };
      }
      case 'ReadSavedCrews':
      case 'SaveCrew':
      case 'DeleteCrew':
      case 'SetDefaultCrew':
      case 'ImportSavedCrews':
        return crewsCommand(this.savedCrews(), command);
      case 'ReadCaptainSettings':
      case 'ReadCaptain':
      case 'SetCaptain':
      case 'AskCaptain':
      case 'StopCaptain':
      case 'AnswerCaptainSuggestion':
      case 'ClearCaptain':
        return captainCommand(this.captain(), command, effects);
      case 'ReadChatAnalytics': {
        const analytics = readAnalytics(this.store, command.payload, this.now());
        return analytics
          ? { outcome: 'applied', data: { kind: 'chat-analytics', ...analytics } }
          : {
              outcome: 'blocked',
              reason: command.payload.scope === 'thread' ? 'task-not-found' : 'project-not-found',
            };
      }
      case 'ReadChatCatalog':
        this.refreshStaleChatModels();
        return {
          outcome: 'applied',
          data: { kind: 'chat-catalog', ...this.chat().readCatalog(command.payload) },
        };
      case 'ConfigureLocal':
      case 'BeginLocalConnectionInput':
      case 'CancelLocalConnectionInput':
      case 'DisconnectLocal':
      case 'RefreshLocalModels':
      case 'SelectLocalModel':
        return this.localCommand(command, effects);
      case 'PrepareCombinedRun':
        return this.prepareCombined(command);
      case 'AssembleCombinedCandidate':
        return this.assembleCombined(command, effects);
      case 'GetTaskConversation':
        return {
          outcome: 'applied',
          data: this.conversation.page(command.payload.taskId, command.payload.beforeCursor),
        };
      case 'GetTaskConversationState':
        return {
          outcome: 'applied',
          data: {
            kind: 'conversation-state',
            state: this.conversationState(command.payload.taskId),
          },
        };
      case 'InitializeGoogleAcp':
      case 'AuthenticateGoogleAcp':
      case 'DiscoverGoogleAcp':
      case 'RefreshGoogleAcpModels':
      case 'StopGoogleAcpSetup':
        return this.applyAcpSetup(command, effects);
      case 'RecoverGoogleMetadata':
        return recoverGoogleMetadataCommand(this);
      case 'ObserveUsage':
        return this.observeUsage(command, effects);
      case 'RegisterProject': {
        let path: string;
        try {
          path = projectRoot(command.payload.path);
        } catch {
          const problem = gitProblem((this.options.gitState ?? gitState)());
          if (problem)
            return {
              outcome: 'blocked',
              reason: 'git-unavailable',
              next: `${problem}. Install it and put it on your PATH. No new project was registered.`,
            };
          return {
            outcome: 'blocked',
            reason: 'project-folder-unavailable',
            next: 'Choose a readable Git repository root. No new project was registered.',
          };
        }
        if (!ProjectSchema.shape.name.safeParse(basename(path)).success)
          return {
            outcome: 'blocked',
            reason: 'project-folder-name-invalid',
            next: 'Choose a repository root with a folder name of 1 to 200 characters.',
          };
        const existing = this.store.db
          .prepare('SELECT project_id FROM project_paths WHERE path=?')
          .get(path);
        if (existing)
          return {
            outcome: 'already-applied',
            entity: this.store.get<Project>('project', existing.project_id as string),
          };
        const project = ProjectSchema.parse({
          id: this.id('prj'),
          name: basename(path),
          revision: 0,
        });
        this.store.put('project', project.id, project.revision, project);
        this.store.db
          .prepare('INSERT INTO project_paths(project_id,path) VALUES (?,?)')
          .run(project.id, path);
        // Every window reads the workspace again on this, the one whose picker added it included,
        // so the sidebar never waits on that window's own refresh.
        this.event('project.registered', null, project.revision, project);
        return { outcome: 'applied', entity: project, revision: 0 };
      }
      case 'RemoveProject': {
        // A schedule's timer lives in the scheduler. Each one disarms once the removal commits.
        const recipes = this.store.db
          .prepare('SELECT id FROM recipes WHERE project_id=?')
          .all(command.payload.projectId)
          .map((row) => row.id as string);
        const removed = this.chat().removeProject(command.payload, effects);
        if (removed.outcome === 'applied')
          for (const recipeId of recipes) this.scheduler().forgotten(recipeId);
        return removed;
      }
      case 'ReadProjectRemoval': {
        if (!this.store.get('project', command.payload.projectId))
          return { outcome: 'blocked', reason: 'project-not-found' };
        return {
          outcome: 'applied',
          data: {
            kind: 'project-removal',
            projectId: command.payload.projectId,
            path: this.projectPath(command.payload.projectId) ?? null,
            ...this.store.projectRemoval(command.payload.projectId),
          },
        };
      }
      case 'InspectSource': {
        const path = this.projectPath(command.payload.projectId);
        if (!path) return { outcome: 'blocked', reason: 'project-not-found' };
        return {
          outcome: 'applied',
          data: { kind: 'source', ...inspectSourceDetails(command.payload.projectId, path) },
        };
      }
      case 'CreateTask': {
        if (!this.store.get('project', command.payload.projectId))
          return { outcome: 'blocked', reason: 'project-not-found' };
        const task = this.createTask(command.payload);
        return { outcome: 'applied', entity: task, revision: task.revision };
      }
      case 'AmendTask': {
        const task = this.store.get<Task>('task', command.payload.taskId);
        if (!task || !['draft', 'stopped', 'interrupted', 'failed'].includes(task.state))
          return {
            outcome: 'blocked',
            reason: 'task-not-amendable',
            next: 'Stop the current work before changing its criteria.',
          };
        const gate = this.draftEditGate(task);
        if (gate) return gate;
        const updated = TaskSchema.parse({
          ...task,
          title: command.payload.title,
          outcome: command.payload.outcome,
          criteria: command.payload.criteria,
          id: task.id,
          revision: task.revision + 1,
          runId: null,
          next: 'Prepare the run.',
        });
        this.store.put('task', updated.id, updated.revision, updated);
        this.event('task.updated', updated.id, updated.revision, updated);
        return { outcome: 'applied', entity: updated, revision: updated.revision };
      }
      case 'AcceptCandidate':
        return this.accept(command, effects);
      case 'ExportPatch':
        return this.exportPatch(command);
      case 'PrepareRun':
        return this.prepare(command);
      case 'PrepareNativeRun':
        return this.prepareNative(command);
      case 'PrepareNativeHandoff':
        return this.prepareNativeHandoff(command);
      case 'StartNativeHandoff':
        return this.startNativeHandoff(command, effects);
      case 'PrepareCandidateEvaluation':
        return this.prepareEvaluation(command, verification);
      case 'StartCandidateEvaluation':
        return this.startEvaluation(command, effects);
      case 'StartCandidateReview':
        return this.startCandidateReview(command, effects);
      case 'StartRun':
      case 'ResumeRun':
        return this.start(command, effects, undefined, undefined, false, undefined, acpContext);
      case 'ResolveApproval':
        return this.resolve(command, effects);
      case 'SwitchRoute':
        return this.switchRoute(command, effects);
      case 'StopRun': {
        const result = this.stop(command, effects);
        if (result.outcome === 'applied')
          effects.push(() => this.taskOperationRuntime?.stopTask(command.payload.taskId));
        const start = this.acpStart;
        if (
          result.outcome === 'applied' &&
          start?.taskId === command.payload.taskId &&
          start.runId === command.payload.runId
        )
          effects.push(() => {
            start.aborted = true;
            if (start.usageKey && this.usageRead?.key === start.usageKey)
              this.usageRead.abort.abort();
          });
        const pending = this.verificationPreparation;
        if (result.outcome === 'applied' && pending?.taskId === command.payload.taskId)
          effects.push(() => pending.abort.abort());
        return result;
      }
      case 'PauseAdmissions': {
        const task = this.store.get<Task>('task', command.payload.taskId);
        const run = this.store.get<Run>('run', command.payload.runId);
        if (!task || !run || task.runId !== run.id)
          return { outcome: 'blocked', reason: 'run-not-current' };
        if (
          this.store.db
            .prepare(
              "SELECT approval_id FROM pending_effects WHERE task_id=? AND state='pending' LIMIT 1",
            )
            .get(task.id)
        )
          return {
            outcome: 'blocked',
            reason: 'approval-already-pending',
            next: 'Resolve the exact pending action, or stop this run.',
          };
        const group = this.store.combinedGroup(run.id);
        if (group) {
          if (group.task_id !== task.id)
            return { outcome: 'blocked', reason: 'combined-member-owned' };
          if (group.phase === 'paused')
            return { outcome: 'applied', entity: task, revision: task.revision };
          if (['stopping', 'stopped', 'unknown', 'blocked', 'accepted'].includes(group.phase))
            return { outcome: 'blocked', reason: 'combined-pause-unavailable' };
          this.store.db
            .prepare('UPDATE combined_groups SET paused_phase=? WHERE run_id=? AND generation=?')
            .run(group.phase, group.run_id, group.generation);
          this.updateCombined(group, 'paused', 'paused');
        }
        if (!this.store.receipt(`paused:${run.id}`))
          this.store.saveReceipt(
            `paused:${run.id}`,
            hashCanonical({ runId: run.id }),
            'local-owner',
            { outcome: 'applied', entity: run },
          );
        const updated = this.updateTask(task, {
          next: 'Admissions paused. The current owned process may finish.',
        });
        this.event('admissions.paused', task.id, updated.revision, {
          runId: run.id,
          reason: 'Admissions were paused explicitly.',
        });
        return { outcome: 'applied', entity: updated, revision: updated.revision };
      }
      case 'GetChanges': {
        const task = this.store.get<Task>('task', command.payload.taskId);
        const candidate = task?.runId ? this.latestCandidate(task.runId) : undefined;
        if (
          candidate &&
          task?.runId &&
          !this.candidateCurrent(this.store.get<Run>('run', task.runId) as Run, candidate)
        )
          return { outcome: 'blocked', reason: 'candidate-binding-changed' };
        return candidate
          ? (this.store.receipt(`changes:${candidate.id}`)?.result ?? {
              outcome: 'blocked',
              reason: 'changes-not-ready',
            })
          : {
              outcome: 'blocked',
              reason: 'candidate-not-ready',
              next: 'Stop the writer and wait for candidate capture.',
            };
      }
      case 'GetArtifact': {
        const artifact = this.store.get<Artifact>('artifact', command.payload.artifactId);
        if (!artifact) return { outcome: 'blocked', reason: 'artifact-not-found' };
        const bytes = this.artifacts.read(artifact.hash);
        const chunk = bytes.subarray(
          command.payload.offset,
          command.payload.offset + command.payload.limit,
        );
        return {
          outcome: 'applied',
          data: {
            kind: 'artifact',
            artifact,
            offset: command.payload.offset,
            encoding: 'base64',
            content: chunk.toString('base64'),
            eof: command.payload.offset + chunk.length >= bytes.length,
          },
        };
      }
      case 'GetTaskActivity': {
        if (!this.store.get<Task>('task', command.payload.taskId))
          return { outcome: 'blocked', reason: 'task-not-found' };
        try {
          return { outcome: 'applied', data: taskActivityPage(this.store.db, command.payload) };
        } catch (error) {
          const oversized = error instanceof Error && error.message === 'activity-event-too-large';
          return {
            outcome: 'blocked',
            reason: oversized ? 'activity-event-too-large' : 'activity-history-unavailable',
            next: oversized
              ? 'One retained event exceeds the page size. No history was skipped.'
              : 'Retained activity could not be read. No history was skipped.',
          };
        }
      }
      case 'GetWorkspaceState':
        return { outcome: 'applied', data: this.workspaceState() };
      case 'GetProjectPage':
      case 'GetTaskPage': {
        try {
          return {
            outcome: 'applied',
            data:
              command.command === 'GetProjectPage'
                ? projectPage(this.store, command.payload)
                : taskPage(this.store, command.payload),
          };
        } catch (error) {
          return {
            outcome: 'blocked',
            reason:
              error instanceof Error &&
              [
                'workspace-page-stale',
                'workspace-page-invalid',
                'workspace-row-too-large',
              ].includes(error.message)
                ? error.message
                : 'workspace-page-unavailable',
            next: 'Refresh workspace state and start a new page sequence.',
          };
        }
      }
      case 'GetSnapshot':
        return {
          outcome: 'applied',
          data: { kind: 'snapshot', snapshot: this.snapshot(command.payload) },
        };
      case 'GetUsage':
        return {
          outcome: 'applied',
          data: { kind: 'usage', windows: this.workspaceState().usage },
        };
      case 'GetHealth': {
        const problem = gitProblem((this.options.gitState ?? gitState)());
        return {
          outcome: 'applied',
          data: {
            kind: 'health',
            status: problem ? 'degraded' : 'ready',
            version: CREWKITE_VERSION,
            blockers: problem ? [problem] : [],
          },
        };
      }
      default:
        return {
          outcome: 'unsupported',
          reason: 'command-not-implemented',
          next: 'This command has no qualified D0 implementation.',
        };
    }
  }

  event(type: Event['type'], taskId: string | null, revision: number, payload: Event['payload']) {
    this.store.append({
      protocol: 1,
      id: this.id('evt'),
      at: this.now(),
      taskId,
      revision,
      type,
      payload,
    });
  }
}

// Controller methods live in the domain files next to this one. Each file is a class whose
// methods take `this: Controller`. The interface merges their types and the loop copies them
// onto the prototype, so a method in any file calls any other through `this`.
export interface Controller
  extends ProjectCommands,
    UsageCommands,
    OpenAiConnectionCommands,
    ProviderCommands,
    RunCommands,
    CombinedCommands,
    CombinedAssemblyCommands,
    CombinedEvaluationCommands,
    NativeRunCommands,
    NativePrepareCommands,
    EvaluationCommands,
    NativeEvidenceCommands,
    NativePlanCommands,
    NativeLaunchCommands,
    WriterCommands,
    RecoveryCommands,
    CandidateCommands,
    AcceptanceCommands {}
for (const part of [
  ProjectCommands,
  UsageCommands,
  OpenAiConnectionCommands,
  ProviderCommands,
  RunCommands,
  CombinedCommands,
  CombinedAssemblyCommands,
  CombinedEvaluationCommands,
  NativeRunCommands,
  NativePrepareCommands,
  EvaluationCommands,
  NativeEvidenceCommands,
  NativePlanCommands,
  NativeLaunchCommands,
  WriterCommands,
  RecoveryCommands,
  CandidateCommands,
  AcceptanceCommands,
])
  for (const name of Object.getOwnPropertyNames(part.prototype))
    if (name !== 'constructor')
      Object.defineProperty(
        Controller.prototype,
        name,
        Object.getOwnPropertyDescriptor(part.prototype, name) as PropertyDescriptor,
      );
