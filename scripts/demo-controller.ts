import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkOwner } from '../apps/controller/src/host/check-ownership.ts';
import { configuredIdentity } from '../apps/controller/src/host/publication.ts';
import { startController } from '../apps/controller/src/main.ts';
import { unavailableNativeProfile } from '../apps/controller/src/providers/openai/profile.ts';
import { onStopRequest } from '../packages/client/src/controller-stop.ts';
import { takeWindowSecret } from '../packages/client/src/controller-window.ts';
import { createCommandKey } from '../packages/client/src/node.ts';
import { privateToUser } from '../packages/client/src/private-path.ts';
import {
  AnthropicNativeProfileSchema,
  CommandSchema,
  SnapshotSchema,
} from '../packages/contracts/src/index.ts';
import {
  type ChatScriptStep,
  createScriptedChatAdapter,
} from '../packages/testkit/src/chat-adapter.ts';
import { createDemoFixtures } from '../packages/testkit/src/index.ts';
import { createSyntheticRepository } from '../packages/testkit/src/repository.ts';
import { prepareStateDirectory, syncDirectory } from './demo-state.ts';

// A chat script gives the chat a scripted Anthropic family. The catalog needs one available
// profile to offer a model, and the adapter plays the script, so no provider client runs.
const scriptedProfile = {
  facts: AnthropicNativeProfileSchema.parse({
    id: 'anthropic-file-v1',
    family: 'anthropic',
    displayName: 'Scripted chat',
    clientVersion: '0.0.0',
    model: 'scripted-model',
    effort: 'medium',
    effectiveEffort: 'unknown',
    accountClass: 'unknown',
    serviceTier: 'unknown',
    billingBasis: 'requires-user-attestation',
    qualifiedAt: null,
    creditPolicies: ['ordinary'],
    maximumTaskMs: 300000,
    maximumFileBytes: 65536,
    maximumSubmissions: 1,
    available: true,
    reason: 'available',
  }),
};

export async function startDemoController(
  home: string,
  // Turn N of the scripted family plays turn N of the script, and later turns play the last one.
  options: { chatScript?: readonly (readonly ChatScriptStep[])[] } = {},
  windowSecret: string | null = null,
) {
  const directory = resolve(home);
  const root = fileURLToPath(new URL('..', import.meta.url));
  const internal =
    checkOwner()?.stateRoot ??
    (existsSync(join(root, 'manifest.json'))
      ? dirname(dirname(root))
      : existsSync(join(root, 'internal/tools'))
        ? dirname(realpathSync(join(root, 'internal/tools')))
        : join(root, 'internal'));
  if (!existsSync(internal)) prepareStateDirectory(root, internal);
  prepareStateDirectory(internal, directory);
  const state = lstatSync(directory);
  if (
    !state.isDirectory() ||
    state.isSymbolicLink() ||
    !privateToUser(directory, state, process.getuid?.(), 0o700)
  )
    throw new Error('The demo home must be private to its owner.');
  const catalogPath = join(directory, 'demo-catalog.json');
  let catalog: ReturnType<typeof SnapshotSchema.parse>;
  try {
    const file = openSync(
      catalogPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const state = fstatSync(file);
      if (
        !state.isFile() ||
        state.nlink !== 1 ||
        state.size > 1048576 ||
        !privateToUser(catalogPath, state, process.getuid?.(), 0o600)
      )
        throw new Error('The demo catalog must be a bounded private file.');
      catalog = SnapshotSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    catalog = createDemoFixtures(new Date().toISOString()).snapshot;
    const file = openSync(
      catalogPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      writeFileSync(file, `${JSON.stringify(catalog)}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }
  syncDirectory(directory);
  if (catalog.routes.length !== 4 || catalog.routes.some((route) => !route.fake))
    throw new Error('The demo catalog is invalid.');
  const demo: Parameters<typeof startController>[0] = {
    home: directory,
    googleUsageClient: () => ({ available: false, reason: 'client-unavailable' }),
    routes: catalog.routes,
    observations: catalog.usage.map(({ observation }) => observation),
    identity:
      process.env.CREWKITE_FIXTURE_IDENTITY === '1'
        ? { name: 'CrewKite fixture', email: 'fixture@example.invalid' }
        : () => configuredIdentity(directory),
    ...(options.chatScript && {
      nativeProfiles: () => [unavailableNativeProfile(), scriptedProfile],
      // The scripted adapter takes any model. These rows stand in for the client's picker.
      anthropicModels: [
        { value: 'model-a', model: 'model-a', label: 'Scripted model A', efforts: ['low', 'high'] },
        { value: 'model-b', model: 'model-b', label: 'Scripted model B', efforts: [] },
      ],
      nativeSpawn: () => {
        throw new Error('The scripted chat does not start a provider client.');
      },
      chatAdapters: new Map([
        [
          'anthropic',
          createScriptedChatAdapter({ family: 'anthropic', turns: options.chatScript }),
        ],
      ]),
    }),
    scenarioForRoute: (route, generation) =>
      generation === 0 && route.family === 'anthropic'
        ? 'approval-reserve'
        : generation === 1
          ? 'crash'
          : 'complete',
  };
  const runtime = await startController(demo, windowSecret);
  try {
    // The scripted family stands for a provider the person already connected on this device.
    if (options.chatScript)
      runtime.controller.store.transaction(() =>
        runtime.controller.store.markConnectedOnce('anthropic'),
      );
    const source = join(directory, 'demo-shop');
    if (!existsSync(source)) createSyntheticRepository(source);
    // The scripted desktop journey adds this folder through the welcome.
    if (options.chatScript) return runtime;
    const result = await runtime.controller.execute(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: { id: 'demo-bootstrap', kind: 'controller' },
        command: 'RegisterProject',
        expectedRevision: 0,
        payload: { path: source },
      }),
      'local-owner',
    );
    if (result.outcome !== 'applied' && result.outcome !== 'already-applied')
      throw new Error('The demo source could not be registered.');
    return runtime;
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const windowSecret = takeWindowSecret();
  try {
    if (!process.env.CREWKITE_HOME) throw new Error('Choose an explicit demo home.');
    // The desktop journey passes its script as JSON, one list of steps per turn. It is test
    // input, not a command. A controller the app starts itself gets no such variable, so it reads
    // the file a test left in the demo home and writes its process number beside it.
    const file = join(process.env.CREWKITE_HOME, 'demo-script.json');
    const script =
      process.env.CREWKITE_DEMO_CHAT_SCRIPT ??
      (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
    const runtime = await startDemoController(
      process.env.CREWKITE_HOME,
      script ? { chatScript: JSON.parse(script) as ChatScriptStep[][] } : {},
      windowSecret,
    );
    const held = process.env.CREWKITE_DEMO_HOLD;
    if (held && process.platform === 'win32') {
      const still = new Int32Array(new SharedArrayBuffer(4));
      setInterval(() => {
        while (existsSync(held)) Atomics.wait(still, 0, 0, 20);
      }, 20).unref();
    }
    if (existsSync(file))
      writeFileSync(join(process.env.CREWKITE_HOME, 'demo-controller.pid'), `${process.pid}`);
    console.log('CREWKITE_CONTROLLER_READY');
    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      await runtime.close();
      process.exit(0);
    };
    onStopRequest(() => void close());
  } catch (error) {
    console.error(
      'The demo controller needs CREWKITE_HOME set to a directory you own, with mode 0700, inside the repository internal folder.',
    );
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
