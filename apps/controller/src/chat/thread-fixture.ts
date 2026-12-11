// A chat service on a temp store and a synthetic repository, for tests that drive a thread
// directly. Scripted adapters stand in for every provider, so nothing reaches a network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ChatModelSelection,
  ChatTurn,
  CommandResult,
  Event,
  Project,
} from '@crewkite/contracts';
import { createDemoFixtures, createTestClock, createTestIds } from '@crewkite/testkit';
import type { ChatScriptStep } from '@crewkite/testkit/chat-adapter';
import { createSyntheticRepository } from '@crewkite/testkit/repository';
import { ArtifactFiles } from '../artifacts/index.ts';
import { RemoteEffects } from '../github/effects.ts';
import { Store } from '../store/index.ts';
import { ChatService, type ChatServiceDeps } from './service.ts';

export const selection = { family: 'openai', model: 'fixture-model', effort: 'default' } as const;

export const textReply = (text: string): ChatScriptStep[] => [
  { kind: 'text', itemId: 'r', chunks: [text] },
];

/** A turn step that writes one file into the scratch copy. */
export const writes = (path: string, content: string): ChatScriptStep[] => [
  {
    kind: 'tool',
    callId: `w-${path}`,
    toolKind: 'edit',
    title: `Write ${path}`,
    write: { path, content },
  },
];

/**
 * A chat service over its own store, artifacts and repository. `start` builds another service on
 * the same store, the way a controller restart does. The home is the folder that holds the
 * repository, so a thread's copy and its operation folders sit beside it.
 */
export function standalone(t: TestContext, deps: Partial<ChatServiceDeps> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-chat-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = createTestClock();
  const ids = createTestIds(clock.now());
  const fixtures = createDemoFixtures(clock.now());
  const repository = createSyntheticRepository(join(directory, 'demo-shop'));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(() => store.close());
  store.applyMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));
  const project: Project = { id: fixtures.task.projectId, name: 'demo-shop', revision: 0 };
  store.transaction(() => {
    store.put('project', project.id, 0, project);
    store.put('task', fixtures.task.id, 0, fixtures.task);
  });
  const taskId = fixtures.task.id;
  const artifacts = new ArtifactFiles(join(directory, 'artifacts'));
  const start = () =>
    new ChatService({
      store,
      artifacts,
      home: directory,
      googleTermsAcknowledged: () => true,
      now: clock.now,
      id: (prefix) => (prefix === 'trn' ? `trn_${ids('msg').slice(4)}` : ids(prefix)),
      emit: (type, taskId, revision, payload) =>
        store.append({
          protocol: 1,
          id: ids('evt'),
          at: clock.now(),
          taskId,
          revision,
          type,
          payload,
        }),
      adapters: new Map(),
      resolveEnvironment: () => ({}),
      projectPath: () => repository.directory,
      resolveSelection: (_taskId, value) => value ?? null,
      catalog: () => ({ families: [] }),
      remoteEffects: new RemoteEffects({
        store,
        home: directory,
        now: clock.now,
        id: () => ids('rfx'),
        projectPath: () => repository.directory,
        // An ssh configuration that maps every name to itself, so no real one is read.
        sshHost: (alias) => alias,
      }),
      ...deps,
    });
  const service = start();
  const send = (text: string, choice: ChatModelSelection | null = selection): CommandResult =>
    act(store, (effects) =>
      service.sendMessage(
        {
          taskId,
          text,
          role: 'assistant',
          attachments: [],
          files: [],
          ...(choice ? { selection: choice } : {}),
        },
        effects,
      ),
    );
  const read = (on = service) => on.readThread({ taskId, limit: 100 });
  const configure = (patch: object) =>
    store.transaction(() => service.configure({ taskId, ...patch }));
  return {
    clock,
    store,
    taskId,
    service,
    start,
    send,
    read,
    configure,
    artifacts,
    home: directory,
    root: repository.directory,
  };
}

/** Run one service command in its own transaction, then its effects, as the controller does. */
export function act(store: Store, work: (effects: (() => void)[]) => CommandResult): CommandResult {
  const effects: (() => void)[] = [];
  const result = store.transaction(() => work(effects));
  for (const effect of effects) effect();
  return result;
}

/** Subscribe before the command that causes the event, then await. */
export function next(store: Store, match: (event: Event) => boolean): Promise<Event> {
  return new Promise((resolve) => {
    const stop = store.subscribe((event) => {
      if (!match(event)) return;
      stop();
      resolve(event);
    });
  });
}

export function turnReaches(store: Store, state: ChatTurn['state']): Promise<ChatTurn> {
  return next(store, (event) => event.type === 'chat.turn' && event.payload.state === state).then(
    (event) => event.payload as ChatTurn,
  );
}
