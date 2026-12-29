import { foldersOf, rankMentions } from '@crewkite/client';
import {
  type AwayRecord,
  type ChatCatalogRead,
  type ChatThread,
  type CommandResult,
  type ConnectionsRead,
  canonicalJson,
  type Event,
  isAway,
  PROJECT_NOTES_BYTES,
  type ProjectPageRequest,
  type RemoteEffect,
  type Task,
  type TaskPageRequest,
  type UsageForecastEntry,
  type WorkspaceStamp,
  webhookUrl,
} from '@crewkite/contracts';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import { createDemoFixtures, createTestIds, DEMO_TIME } from '@crewkite/testkit';
import { externalLink } from '../shared/external-link.ts';
import {
  awayChangesPreview,
  awayPreview,
  fileAsksPreview,
  nightPassPreview,
} from './away/preview-away.ts';
import { captainPreview } from './captain/preview-captain.ts';
import { designPreview } from './design/preview-design.ts';
import { landingPreview } from './landing/preview-landing.ts';
import { linePreview } from './line/preview-line.ts';
import { recipesPreview } from './recipes/preview-recipes.ts';
import { connectionsPreview } from './settings/preview-connections.ts';
import { settingsPreview } from './settings/preview-data.ts';
import {
  kiteCatalog,
  projectAnalytics,
  providerCatalog,
  providerFacts,
  rulesPreview,
  setupNotes,
  setupThread,
} from './settings/preview-states.ts';
import { firstRunCatalog, firstRunFacts } from './settings/providers/preview-first-run.ts';
import type { DesktopCommand, DesktopSource } from './source.ts';
import { acceptPreview } from './thread/preview-accept.ts';
import { FIRST_SELECTION } from './thread/preview-data.ts';
import { githubPreview } from './thread/preview-github.ts';
import { createThreadScript } from './thread/preview-script.ts';
import { workPreview } from './thread/preview-work.ts';
import {
  budgetConnections,
  railCatalog,
  railCommand,
  railLocalSetup,
} from './thread/rail-preview.ts';

export function createPreviewSource(): DesktopSource {
  const fixtures = createDemoFixtures();
  const state = structuredClone(fixtures.snapshot);
  state.tasks = [structuredClone(fixtures.task)];
  const { localHardware, ...providers } = settingsPreview(state.routes, DEMO_TIME);
  Object.assign(state, providers);
  // A named state, such as ?preview=1&state=provider-stale, changes the facts it is named for.
  const named = new URLSearchParams(window.location.search).get('state');
  Object.assign(state, providerFacts(named, state, DEMO_TIME));
  const { providerConnections, ...firstRun } = firstRunFacts(named, state, DEMO_TIME) ?? {};
  Object.assign(state, firstRun);
  state.localSetup = railLocalSetup(named, state.localSetup);
  const id = createTestIds(DEMO_TIME, 1000n);
  const listeners = new Set<(event: Event) => void>();
  let cursor = 0n;
  function emit(type: Event['type'] | string, payload: unknown, task: Task) {
    cursor += 1n;
    state.cursor = cursor.toString();
    const event = {
      protocol: 1,
      id: id('evt'),
      cursor: state.cursor,
      at: DEMO_TIME,
      taskId: task.id,
      revision: task.revision,
      type,
      // A thread event may build its payload from the cursor it is given.
      payload: typeof payload === 'function' ? payload(state.cursor) : payload,
    } as Event;
    for (const listener of listeners) listener(structuredClone(event));
    return state.cursor;
  }
  const chatCommands = new Set([
    'ReadChatThread',
    'ReadChatChanges',
    'ReadChatCatalog',
    'SendChatMessage',
    'AskChatFamily',
    'RemoveChatSideQuestion',
    'ResolveChatPermission',
    'StopChatTurn',
    'ConfigureChatThread',
    'HandoffChatThread',
    'CompactChatThread',
    'AcceptChatChanges',
    'PushChatBranch',
    'OpenChatPullRequest',
    'ReadChatBranchStatus',
    'SteerChatMessage',
  ]);
  // The composer commands answer from a small scripted project and an in-memory prompt list.
  const sampleFiles = ['net.mjs', 'test/net.test.mjs', 'docs/usage.md', 'AGENTS.md'];
  const sampleEntries = [
    ...sampleFiles.map((path) => ({ path, kind: 'file' as const })),
    ...foldersOf(sampleFiles).map((path) => ({ path, kind: 'folder' as const })),
  ];
  const prompts = new Map<string, string>();
  const promptList = () => ({
    kind: 'chat-prompts',
    prompts: [...prompts]
      .map(([name, body]) => ({ name, body }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  });
  const notes = new Map<string, { id: string; text: string; createdAt: string }[]>([
    [
      fixtures.task.projectId,
      setupNotes(named).map((text, index) => ({
        id: `not_${String(index + 1).padStart(26, '0')}`,
        text,
        createdAt: new Date(0).toISOString(),
      })),
    ],
  ]);
  const noteList = (projectId: string) => {
    const rows = notes.get(projectId) ?? [];
    return {
      kind: 'project-notes',
      projectId,
      projectName: state.projects.find(({ id }) => id === projectId)?.name ?? 'Project',
      notes: rows,
      bytes: rows.reduce((total, row) => total + row.text.length + 3, 0),
      capBytes: PROJECT_NOTES_BYTES,
    };
  };
  function noteCommand(name: string, payload: Record<string, unknown>): CommandResult | null {
    if (
      !['ReadProjectNotes', 'AddProjectNote', 'EditProjectNote', 'RemoveProjectNote'].includes(name)
    )
      return null;
    const projectId = String(payload.projectId);
    const rows = notes.get(projectId) ?? [];
    if (name === 'AddProjectNote')
      rows.push({
        id: `not_${String(rows.length + 1).padStart(26, '0')}`,
        text: String(payload.text),
        createdAt: new Date(0).toISOString(),
      });
    if (name === 'EditProjectNote')
      for (const row of rows) if (row.id === payload.noteId) row.text = String(payload.text);
    if (name === 'RemoveProjectNote')
      notes.set(
        projectId,
        rows.filter((row) => row.id !== payload.noteId),
      );
    else notes.set(projectId, rows);
    const now = noteList(projectId);
    // A read answers with the list. A change answers with the small record the controller sends.
    return {
      outcome: 'applied',
      data:
        name === 'ReadProjectNotes'
          ? now
          : { kind: 'project-notes-changed', projectId, bytes: now.bytes },
    } as CommandResult;
  }
  // Saved crews answer from memory with the whole list, as the controller does.
  let crews = {
    crews: [] as { id: string }[],
    defaultCrew: 'preset:Solo',
    soloReview: true,
    imported: true,
  };
  function crewCommand(name: string, payload: Record<string, unknown>): CommandResult | null {
    if (name === 'SaveCrew') {
      const crew = payload.crew as { id: string };
      crews = {
        ...crews,
        crews: crews.crews.some(({ id }) => id === crew.id)
          ? crews.crews.map((value) => (value.id === crew.id ? crew : value))
          : [...crews.crews, crew],
      };
    } else if (name === 'DeleteCrew')
      crews = {
        ...crews,
        crews: crews.crews.filter(({ id }) => id !== payload.id),
        defaultCrew:
          crews.defaultCrew === `saved:${payload.id}` ? 'preset:Solo' : crews.defaultCrew,
      };
    else if (name === 'SetDefaultCrew')
      crews =
        'soloReview' in payload
          ? { ...crews, soloReview: payload.soloReview === true }
          : { ...crews, defaultCrew: String(payload.id) };
    else if (name !== 'ReadSavedCrews' && name !== 'ImportSavedCrews') return null;
    return {
      outcome: 'applied',
      data: { kind: 'saved-crews', ...structuredClone(crews) },
    } as CommandResult;
  }
  function composerCommand(name: string, payload: Record<string, unknown>): CommandResult | null {
    const applied = (data: unknown) => ({ outcome: 'applied', data }) as CommandResult;
    const noted = noteCommand(name, payload);
    if (noted) return noted;
    const crewed = crewCommand(name, payload);
    if (crewed) return crewed;
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : fixtures.task.id;
    if (name === 'CompleteChatMention')
      return applied({
        kind: 'chat-mentions',
        taskId,
        mentions: rankMentions(
          sampleEntries,
          String(payload.query ?? ''),
          Number(payload.limit ?? 8),
        ),
      });
    if (name === 'ReadChatInstructions') {
      const wanted = payload.name === 'AGENTS.md';
      return applied({
        kind: 'chat-instructions',
        taskId,
        files: ['AGENTS.md'],
        name: wanted ? 'AGENTS.md' : null,
        text: wanted ? 'Keep changes small and run the tests.\n' : null,
        truncated: false,
      });
    }
    if (name === 'ReadChatPrompts') return applied(promptList());
    if (name === 'SaveChatPrompt') {
      prompts.set(String(payload.name), String(payload.body));
      return applied(promptList());
    }
    if (name === 'DeleteChatPrompt') {
      prompts.delete(String(payload.name));
      return applied(promptList());
    }
    return null;
  }
  // A named state, such as ?preview=1&state=findings, sets up the design system and its findings.
  const design = designPreview(
    new URLSearchParams(window.location.search).get('state'),
    fixtures.task.projectId,
    fixtures.task.id,
  );
  // ?preview=1&state=api-spend puts two API connections on the rail: one whose turns reported no
  // cost, and one with a reported cost whose sign-in changed. The connections- states start the
  // Settings card and the Crew tab's API billing, and every other preview has none.
  const connections = connectionsPreview(
    named,
    DEMO_TIME,
    named === 'api-spend' ? apiSpendPreview() : budgetConnections(named, fixtures.task.id),
  );
  const scripts = new Map<string, ReturnType<typeof createThreadScript>>();
  // A gh- state, such as ?preview=1&state=gh-open, starts the demo thread accepted and pushed and
  // answers the GitHub writes, CI and review comments of the Changes tab.
  // Two states start from an existing one and add rows of their own below.
  const base: Record<string, string> = {
    'gh-plain-pushes': 'gh-plain',
    'gh-held-elsewhere': 'gh-open',
  };
  const github = githubPreview((named && base[named]) ?? named, fixtures.task.id, {
    publish: (type, payload) => emit(type, payload, fixtures.task),
    patch: (thread) => scripts.get(fixtures.task.id)?.patch(thread),
  });
  // gh-plain-pushes is gh-plain with two pushes that have no settled result: one whose git is gone
  // and one whose git may still run after a restart. Check and Settle answer the way the controller
  // answers them, and a settled push leaves the thread.
  let openPushes: NonNullable<ChatThread['openPushes']> =
    named === 'gh-plain-pushes'
      ? [
          {
            id: `rfx_0${'1'.repeat(24)}A`,
            branch: 'feat/net-minor-totals',
            remote: 'origin',
            commit: '9d3c7a1e5f2b8460c1d7e3a9b5f0c2d4e6a8b1f3',
            ended: true,
            line: 'feat/net-minor-totals on origin holds 5a0e2d9c71b8 and this push sent 9d3c7a1e5f2b. A later push may have moved it. Choose Check to read origin again, or settle it yourself.',
          },
          {
            id: `rfx_0${'1'.repeat(24)}B`,
            branch: 'feat/net-minor-rounding',
            remote: 'origin',
            commit: '2b7e4f9a0c3d6581e2f7a4c9b0d3e6f1a5c8b2d7',
            ended: false,
            line: 'CrewKite stopped while this push ran, and its git may still be running. Choose Check to read origin again.',
          },
        ]
      : [];
  // gh-held-elsewhere is gh-open with a pull request open for an earlier branch whose result is
  // unknown. It shows under Writes with no result, away from the current branch's steps.
  let elsewhere: RemoteEffect | null =
    named === 'gh-held-elsewhere'
      ? {
          id: `rfx_0${'2'.repeat(24)}A`,
          taskId: fixtures.task.id,
          kind: 'pr-open',
          state: 'unknown',
          target: {
            repo: { host: 'github.com', owner: 'crew-kite', name: 'demo-shop' },
            branch: 'feat/net-minor-totals',
            pr: null,
            headSha: '9d3c7a1e5f2b8460c1d7e3a9b5f0c2d4e6a8b1f3',
            baseRef: 'main',
          },
          request: {
            kind: 'pr-open',
            title: 'feat: total net amounts per order',
            body: 'Totals netMinor across an order.',
            draft: false,
          },
          confirmation: { at: DEMO_TIME, by: 'person' },
          observed: null,
          reason: null,
        }
      : null;
  async function elsewhereCommand(
    name: string,
    payload: Record<string, unknown>,
  ): Promise<CommandResult | null> {
    if (!elsewhere) return null;
    if (name === 'ReadRemoteEffects') {
      const read = await github.command(name, payload);
      if (read?.data?.kind === 'remote-effects')
        read.data.effects = [...read.data.effects, structuredClone(elsewhere)];
      return read;
    }
    if (payload.effectId !== elsewhere.id) return null;
    const data = {
      kind: 'remote-effect' as const,
      effect: elsewhere,
      preview: 'Open a pull request.',
    };
    if (name === 'ReconcileRemoteEffect')
      return {
        outcome: 'blocked',
        reason: 'remote-unreadable',
        next: 'The remote could not be read, so the write stays unknown. error connecting to api.github.com',
        data,
      };
    if (name !== 'SettleRemoteEffect') return null;
    const done = payload.outcome === 'applied';
    elsewhere = {
      ...elsewhere,
      state: done ? 'applied' : 'refused',
      reason: done
        ? 'You checked GitHub and marked this as done.'
        : 'You checked GitHub and marked this as not sent.',
      settled: { at: DEMO_TIME, by: 'person', note: String(payload.note) },
    };
    const { id, kind, state, reason } = elsewhere;
    emit('remote-effect.updated', { id, kind, state, reason }, fixtures.task);
    return { outcome: 'applied', data: { ...data, effect: elsewhere } };
  }
  // A second Check of a push reads the same remote and finds nothing new.
  const checkedPushes = new Set<string>();
  function pushCommand(name: string, payload: Record<string, unknown>): CommandResult | null {
    const push = openPushes.find(({ id }) => id === payload.effectId);
    if (!push) return null;
    if (name === 'ReconcileRemoteEffect') {
      if (checkedPushes.has(push.id))
        return {
          outcome: 'blocked',
          reason: 'push-unchanged',
          next: `CrewKite checked ${push.remote} again. Nothing changed.`,
        };
      checkedPushes.add(push.id);
      if (push.ended)
        return { outcome: 'blocked', reason: 'push-unresolved', next: push.line ?? undefined };
      const line = `${push.branch} is not on ${push.remote} now. Its git may still be running. Choose Check to read ${push.remote} again, or settle it yourself.`;
      openPushes = openPushes.map((open) => (open.id === push.id ? { ...open, line } : open));
      scripts.get(fixtures.task.id)?.patch({ openPushes });
      return { outcome: 'blocked', reason: 'push-running', next: line };
    }
    if (name !== 'SettleRemoteEffect') return null;
    openPushes = openPushes.filter(({ id }) => id !== push.id);
    scripts.get(fixtures.task.id)?.patch({ openPushes });
    return { outcome: 'applied' };
  }
  // A captain- state, such as ?preview=1&state=captain-answer, turns Captain on over four projects.
  // Every other state answers Captain as off.
  const captain = captainPreview(named, DEMO_TIME, state, (turnId) =>
    emit('captain.changed', { turnId }, fixtures.task),
  );
  // A recipes- state, such as ?preview=1&state=recipes-schedule, answers the Recipes page.
  const recipes = recipesPreview(
    new URLSearchParams(window.location.search).get('state'),
    fixtures.task.projectId,
    fixtures.task.id,
  );
  // A work- state, such as ?preview=1&state=work-running, starts the demo thread on a plan in
  // that state and answers the records the Work tab reads beside it.
  const work = workPreview(
    new URLSearchParams(window.location.search).get('state'),
    fixtures.task.id,
  );
  // An accept- state answers Accept with required checks, and rules- the writing rules export.
  const accept = acceptPreview(named, fixtures.task.id);
  const rules = rulesPreview(named);
  const setup = setupThread(named);
  const usage = usageStopsPreview(named, fixtures.task.id);
  const landing = landingPreview(
    named,
    { taskId: fixtures.task.id, projectId: fixtures.task.projectId },
    DEMO_TIME,
  );
  function chatCommand(name: string, payload: Record<string, unknown>): CommandResult | null {
    if (!chatCommands.has(name)) return null;
    // The catalog read has no task, and the scripted thread answers it for the demo task.
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : fixtures.task.id;
    const task = state.tasks.find(({ id }) => id === taskId);
    if (!task) return { outcome: 'blocked', reason: 'The preview task could not be found.' };
    let script = scripts.get(taskId);
    if (!script) {
      script = createThreadScript(
        {
          publish: (type, value) => emit(type, value, task),
          advance(to) {
            if (cursor < to) {
              cursor = to;
              state.cursor = to.toString();
            }
          },
          cursor: () => state.cursor,
        },
        taskId,
        taskId === fixtures.task.id && named !== 'handoff',
        connections.turnConnection,
      );
      scripts.set(taskId, script);
      // ?preview=1&state=handoff starts an empty thread on OpenAI, whose window is used up, so a
      // first message stops on its limit and the offer to continue on another provider follows.
      if (taskId === fixtures.task.id && named === 'handoff')
        script.patch({ selection: FIRST_SELECTION });
      if (taskId === fixtures.task.id && github.thread) script.patch(github.thread);
      if (taskId === fixtures.task.id && openPushes.length) script.patch({ openPushes });
      if (taskId === fixtures.task.id && work.thread) script.patch(work.thread);
      if (taskId === fixtures.task.id) script.addTurns(work.turns);
      if (taskId === fixtures.task.id && accept.thread) script.patch(accept.thread);
      if (taskId === fixtures.task.id && connections.thread) script.patch(connections.thread);
      if (taskId === fixtures.task.id && setup) script.patch(setup);
      if (taskId === fixtures.task.id && usage.thread) script.patch(usage.thread);
      if (taskId === fixtures.task.id && landing.thread) script.patch(landing.thread);
    }
    return script.command(name, payload);
  }
  let webhookAddress: string | null = null;
  let awayRecord: AwayRecord | null = awayPreview(named, fixtures.task.id);
  const nightPass = nightPassPreview(named, fixtures.task.projectId, () => awayRecord);
  async function command(input: DesktopCommand): Promise<CommandResult> {
    // ?preview=1&state=changes-folder-gone answers the Changes read as the controller does when
    // the project folder was deleted.
    if (named === 'changes-folder-gone' && input.command === 'ReadChatChanges')
      return {
        outcome: 'blocked',
        reason: 'project-folder-unavailable',
        next: 'The project folder cannot be read. Restore the folder at /Users/demo/projects/demo-shop, then read Changes again.',
      };
    const captained = captain.command(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (captained) return captained;
    const designed = design.command(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (designed) return designed;
    const passed = nightPass.command((input as { command: string }).command, input.payload);
    if (passed) return passed;
    const landed = landing.command(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
      (thread) => scripts.get(fixtures.task.id)?.patch(thread),
    );
    if (landed) return landed;
    const recipe = recipes.command(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (recipe) return recipe;
    const elsewhereAnswer = await elsewhereCommand(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (elsewhereAnswer) return elsewhereAnswer;
    const pushAnswer = pushCommand(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (pushAnswer) return pushAnswer;
    const githubAnswer = github.command(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (githubAnswer) return githubAnswer;
    const workAnswer = work.command(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (workAnswer) return workAnswer;
    const name = (input as { command: string }).command;
    const payload = input.payload as Record<string, unknown>;
    const forecast = usage.command(name, payload);
    if (forecast) return forecast;
    if (name === 'ReadChatAnalytics' && payload.scope === 'project') {
      const project = state.projects.find(({ id }) => id === payload.projectId);
      const thread = state.tasks.find(({ projectId }) => projectId === project?.id);
      if (project && thread)
        return {
          outcome: 'applied',
          data: projectAnalytics(project, thread, DEMO_TIME),
        } as CommandResult;
    }
    const answered =
      accept.command(name, input.payload as Record<string, unknown>) ??
      rules(name, input.payload as Record<string, unknown>);
    if (answered) return answered;
    const composer = composerCommand(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (composer) return composer;
    const chat = chatCommand(
      (input as { command: string }).command,
      input.payload as Record<string, unknown>,
    );
    if (chat) {
      // The style files a design finding points at show in Changes beside the scripted edit.
      const extra = input.command === 'ReadChatChanges' ? design.changes() : [];
      const read = chat.data as { files?: unknown[]; total?: number } | undefined;
      if (extra.length && read?.files) {
        read.files.push(...extra);
        read.total = read.files.length;
      }
      const catalog = chat.data as ChatCatalogRead | undefined;
      if (input.command === 'ReadChatCatalog' && catalog)
        catalog.families = railCatalog(
          named,
          kiteCatalog(
            named,
            firstRunCatalog(named, providerCatalog(named, catalog.families), DEMO_TIME),
          ),
        );
      return chat;
    }
    const connected =
      railCommand(named, name, Date.now()) ??
      connections.command(name, input.payload as Record<string, unknown>);
    if (connected) return connected;
    switch (input.command) {
      case 'CreateTask': {
        const created: Task = {
          ...input.payload,
          id: id('tsk'),
          state: 'draft',
          waitingReason: null,
          revision: 0,
          runId: null,
          next: 'Prepare the run.',
        };
        state.tasks.push(created);
        emit('task.created', created, created);
        return { outcome: 'applied', entity: created, revision: created.revision };
      }
      case 'ReadAssemblyLine':
        return linePreview(named, fixtures.task, Number(input.payload.days));
      case 'ReadAway':
        return {
          outcome: 'applied',
          data: {
            kind: 'away',
            active: isAway(awayRecord, new Date().toISOString()),
            record: awayRecord,
            work: { running: 2, asking: 1, next: null },
            fileAsks: awayRecord ? [] : fileAsksPreview(fixtures.task.id),
            ...awayChangesPreview(named),
          },
        };
      case 'SetAway': {
        const until = input.payload.until === null ? null : String(input.payload.until);
        const now = new Date().toISOString();
        if (until === null) awayRecord = awayRecord && { ...awayRecord, ended: now };
        else
          awayRecord = {
            since: now,
            until,
            ended: null,
            refused: [],
            moreRefused: 0,
            events: [],
            moreEvents: 0,
            restarts: 0,
            carried: [],
            nightPass: [],
            sandbox: input.payload.sandbox === null ? null : { sites: [] },
          };
        return { outcome: 'applied' };
      }
      case 'ReadWebhook':
        return { outcome: 'applied', data: { kind: 'webhook', url: webhookAddress } };
      case 'SetWebhook': {
        const url = String(input.payload.url ?? '').trim();
        const checked = url === '' ? '' : webhookUrl(url);
        if (checked === null)
          return {
            outcome: 'blocked',
            reason: 'webhook-address-invalid',
            next: 'That address is not allowed. Use https, or http to this computer.',
          };
        webhookAddress = checked || null;
        return { outcome: 'applied' };
      }
      case 'GetSnapshot':
        return { outcome: 'applied', data: { kind: 'snapshot', snapshot: structuredClone(state) } };
      default:
        return {
          outcome: 'unsupported',
          reason: 'This action needs the connected controller.',
          next: 'Open the desktop demo.',
        };
    }
  }
  let projection = '';
  let generation = 0n;
  const currentStamp = (): WorkspaceStamp => {
    const next = canonicalJson({
      projects: state.projects.map(({ id, name }) => ({ id, name })),
      tasks: state.tasks.map(({ id, projectId, title, outcome, criteria }) => ({
        id,
        projectId,
        title,
        outcome,
        criteria,
      })),
    });
    if (next !== projection) {
      projection = next;
      generation += 1n;
    }
    return { epoch: '0'.repeat(32), revision: generation.toString() };
  };
  const workspaceState = async () => ({
    kind: 'workspace-state' as const,
    version: 1 as const,
    protocol: 1 as const,
    stamp: currentStamp(),
    cursor: state.cursor,
    routes: state.routes,
    usage: state.usage,
    usageReaders: state.usageReaders,
    nativeProfiles: state.nativeProfiles,
    googleAcpSetup: state.googleAcpSetup,
    googleAcpInstall: state.googleAcpInstall,
    googleMetadataHolds: state.googleMetadataHolds,
    nativeConnections: state.nativeConnections,
    localSetup: state.localSetup,
    localHardware,
    ...(providerConnections ? { providerConnections } : {}),
  });
  const projectPage = async (input: Omit<ProjectPageRequest, 'limit'> & { limit?: number }) => ({
    kind: 'project-page' as const,
    version: 1 as const,
    stamp: currentStamp(),
    cursor: state.cursor,
    projects: state.projects
      .filter((project) => !input.projectId || project.id === input.projectId)
      .map((project) => ({
        ...project,
        taskCount: state.tasks.filter((task) => task.projectId === project.id).length,
      })),
    next: null,
    complete: true,
  });
  const taskPage = async (input: Omit<TaskPageRequest, 'limit'> & { limit?: number }) => {
    const query = input.query?.trim();
    const pattern = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'iu') : null;
    const tasks = state.tasks
      .filter(
        (task) =>
          (!input.projectId || task.projectId === input.projectId) &&
          (!input.taskId || task.id === input.taskId),
      )
      .flatMap((task) => {
        const fields = [
          task.title,
          state.projects.find((project) => project.id === task.projectId)?.name ?? '',
          task.outcome,
          ...task.criteria,
          task.id,
          task.projectId,
        ];
        if (pattern && !fields.some((text) => pattern.test(text))) return [];
        const { id, projectId, title, state: status, waitingReason, revision, runId, next } = task;
        return [
          {
            id,
            projectId,
            title,
            state: status,
            waitingReason,
            revision,
            runId,
            next,
            chatActivity: 'idle' as const,
          },
        ];
      });
    return {
      kind: 'task-page' as const,
      version: 1 as const,
      stamp: currentStamp(),
      cursor: state.cursor,
      tasks,
      next: null,
      complete: true,
      scanned: state.tasks.length,
    };
  };
  return {
    workspaceState,
    projectPage,
    taskPage,
    getSnapshot: async (scope) => {
      if (!scope || !('taskId' in scope) || !scope.taskId)
        throw new Error('Choose a task to read its detail.');
      const detail = structuredClone(state);
      detail.tasks = detail.tasks.filter((task) => task.id === scope.taskId);
      return detail;
    },
    command,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onConnection(listener) {
      listener('connected');
      return () => {};
    },
    // The export as main answers it. The state picks the answer: a save that went through, a
    // dialog that was cancelled, or a write that failed.
    saveResults: async () => {
      if (named === 'recipes-results-cancelled') return 'cancelled';
      if (named === 'recipes-results-failed')
        throw new Error('The file could not be written there. Choose another place.');
      return { records: 43, file: 'crewkite-results.json' };
    },
    // The feedback report as main builds it, from what was written and the lines ticked.
    feedbackDraft: async (draft) => {
      const versions = [
        ...(draft.app ? [`App: ${CREWKITE_VERSION}`] : []),
        ...(draft.os ? ['OS: Darwin 25.1.0 arm64'] : []),
        ...(draft.clients && draft.clientVersions.length
          ? [`Clients: ${draft.clientVersions.join(', ')}`]
          : []),
      ];
      return [
        '## What happened',
        '',
        draft.what.trim() || '(nothing written yet)',
        ...(versions.length ? ['', '## Versions', '', ...versions] : []),
      ].join('\n');
    },
    // The browser preview has no main process, so it opens the checked address itself.
    openLink: async (url) => {
      const target = externalLink(url);
      if (!target) return 'refused';
      window.open(target.href, '_blank', 'noopener,noreferrer');
      return 'opened';
    },
  };
}

function apiSpendPreview(): ConnectionsRead {
  const connection = {
    backend: 'native-client',
    billingMode: 'api',
    keepConnected: true,
    readiness: 'ready',
    proofGeneration: 1,
    observedMode: 'api',
    observedAt: DEMO_TIME,
  } as const;
  const openai = 'con_01KA0000000000000000000001';
  const anthropic = 'con_01KA0000000000000000000002';
  return {
    loginLines: [],
    connections: [
      { ...connection, connectionId: openai, family: 'openai', profileId: 'openai-api' },
      {
        ...connection,
        connectionId: anthropic,
        family: 'anthropic',
        profileId: 'anthropic-api',
        label: 'Team key',
        readiness: 'needs-attention',
        observedMode: 'subscription',
      },
    ],
    assignments: [],
    spend: [
      { connectionId: openai, spend: { reported: null, estimated: null, unreportedTurns: 2 } },
      {
        connectionId: anthropic,
        spend: {
          reported: { amountMicros: 420_000, currency: 'USD' },
          estimated: null,
          unreportedTurns: 0,
        },
      },
    ],
  };
}

// ?preview=1&state=usage-stops starts the demo thread on a proposed plan with a stop on the thread
// and one on the reviewer, and answers the usage forecast for the next send and for the plan. The
// lines cover each kind the controller sends: a range from token counts, a range from the
// whole-percent readings, and a provider with too little history.
function usageStopsPreview(
  named: string | null,
  taskId: string,
): {
  thread: Partial<ChatThread> | null;
  command: (name: string, payload: Record<string, unknown>) => CommandResult | null;
} {
  const queued = named === 'usage-stops' ? workPreview('work-queued', taskId).thread : null;
  if (!queued?.crew) return { thread: null, command: () => null };
  const threadStop = { family: 'anthropic', left: 5, action: 'pause' } as const;
  const crew = {
    ...queued.crew,
    members: queued.crew.members.map((member) =>
      member.role === 'reviewer'
        ? { ...member, usageStops: [{ family: 'anthropic', left: 10, action: 'handoff' } as const] }
        : member,
    ),
  };
  const send: UsageForecastEntry[] = [
    {
      family: 'google',
      unit: 'send',
      planned: 1,
      window: 'daily',
      stop: null,
      forecast: { kind: 'no-history', samples: 3 },
    },
    {
      family: 'openai',
      unit: 'send',
      planned: 1,
      window: '5-hour',
      stop: null,
      forecast: { kind: 'range', low: 1.2, high: 2.6, samples: 12, basis: 'tokens' },
    },
    {
      family: 'anthropic',
      unit: 'send',
      planned: 1,
      window: '5-hour',
      stop: threadStop,
      forecast: { kind: 'range', low: 2, high: 4.4, samples: 7, basis: 'readings' },
    },
  ];
  const plan: UsageForecastEntry[] = [
    {
      family: 'google',
      unit: 'slice',
      planned: 2,
      window: 'daily',
      stop: null,
      forecast: { kind: 'range', low: 4, high: 9, samples: 6, basis: 'readings' },
    },
    {
      family: 'openai',
      unit: 'slice',
      planned: 2,
      window: '5-hour',
      stop: null,
      forecast: { kind: 'range', low: 6.5, high: 13.2, samples: 9, basis: 'tokens' },
    },
  ];
  return {
    thread: { ...queued, crew, usageStops: [threadStop] },
    command: (name, payload) =>
      name === 'ReadUsageForecast'
        ? ({
            outcome: 'applied',
            data: { kind: 'usage-forecast', taskId, entries: payload.plan ? plan : send },
          } as CommandResult)
        : null,
  };
}
