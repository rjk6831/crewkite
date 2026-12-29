import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, relative, sep } from 'node:path';
import { analyticsToCsv, promptsToJson } from '@crewkite/client';
import { type ControllerClient, createCommandKey, transferArtifact } from '@crewkite/client/node';
import { openSyncNoFollow } from '@crewkite/client/private-path';
import {
  ArtifactSchema,
  ArtifactVerificationSchema,
  type AwayRead,
  ChatAnalyticsReadSchema,
  ChatExportSchema,
  type Command,
  type CommandResult,
  CommandResultSchema,
  CommandSchema,
  canonicalJson,
  DesignScreenshotRequestSchema,
  type DesktopNotice,
  DesktopNoticeSchema,
  type Event,
  EventSchema,
  MAX_FRAME_BYTES,
  type McpServerInput,
  type McpState,
  projectNotesMarkdown,
  ReadChatAnalyticsPayloadSchema,
  ReadProjectNotesPayloadSchema,
  SnapshotSchema,
  SnapshotScopeSchema,
} from '@crewkite/contracts';
import {
  type BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  shell,
  systemPreferences,
} from 'electron';
import { attachRequest } from '../shared/attach.ts';
import { attachmentTarget, PREVIEW_EXTENSIONS } from '../shared/open-file.ts';
import { ComposerFiles } from './attach.ts';
import { takesWindowLock } from './command-lock.ts';
import { designCapture } from './design-capture.ts';
import { saveDesignExport } from './design-export.ts';
import { installDiagnostics } from './diagnostics.ts';
import { ExportStage } from './export.ts';
import { installFeedback } from './feedback.ts';
import { PathGrants, storedAttachmentPath } from './grants.ts';
import {
  controllerPort,
  LocalTokenVault,
  RememberedLocalToken,
  type SecretStorage,
} from './local-token.ts';
import { McpVault, supplyMcp } from './mcp-vault.ts';
import { Revivals } from './night.ts';
import { PassKeeper } from './night-pass.ts';
import {
  CommandReceipts,
  discardHeld,
  dropRemoved,
  REMOVALS,
  removedBy,
  sendRetained,
  syncDirectory,
} from './receipts.ts';
import { saveResultsFile } from './results-save.ts';
import {
  connectionNotice,
  type DesktopController,
  desktopActor,
  offlineNotice,
} from './runtime.ts';
import { saveTextFile } from './save-file.ts';
import { assertSender, openExternalLink } from './security.ts';

const verifications = new WeakMap<BrowserWindow, { requestId: string; abort: AbortController }>();
const validVerificationId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const applied = (result: CommandResult) =>
  result.outcome === 'applied' || result.outcome === 'already-applied';
export function installBridge(
  window: BrowserWindow,
  controller: DesktopController,
  storage: SecretStorage = safeStorage,
  /** Called when the controller is there, and when the time away changed. */
  onAway: () => void = () => {},
) {
  verifications.get(window)?.abort.abort();
  let client: ControllerClient | null = null;
  let listening = false;
  let busy = false;
  let activeCommand: Command | null = null;
  let cancelling = false;
  const receipts = new CommandReceipts(controller.paths.home, controller.paths.profile);
  const grants = new PathGrants();
  let connection: DesktopNotice = {
    kind: 'connection',
    state: 'connecting',
    reconnectAvailable: false,
  };
  let lastCursor = '0';
  let droppedThrough = '0';
  const events: Event[] = [];
  let eventBytes = 0;
  // The banner names the first held change, the one Retry and Discard act on.
  const retryNotice = (): DesktopNotice => {
    const first = receipts.commands[0];
    return { kind: 'retry', available: !!first, ...(first ? { command: first.command } : {}) };
  };
  function notice(value: DesktopNotice) {
    const parsed = DesktopNoticeSchema.parse(value);
    if (!window.isDestroyed() && window.webContents.getURL() === 'app://crewkite/index.html')
      window.webContents.send('crewkite:notice', parsed);
  }
  // Keys of commands sent and not yet answered, counted, since a retry can send a key again.
  const inFlight = new Map<string, number>();
  /** `fromWindow` is for what the person just did there, never for a command read from a file. */
  async function send(command: Command, fromWindow = false) {
    const active = client;
    if (!active || (connection.kind === 'connection' && connection.state !== 'connected'))
      throw new Error('The controller is offline. Reconnect before sending a command.');
    const dispatch = async () =>
      CommandResultSchema.parse(await active.command(command, fromWindow));
    inFlight.set(command.key, (inFlight.get(command.key) ?? 0) + 1);
    try {
      if (!('expectedRevision' in command)) return await dispatch();
      return await sendRetained(receipts, command, dispatch, () => notice(retryNotice()));
    } finally {
      const left = (inFlight.get(command.key) ?? 1) - 1;
      if (left) inFlight.set(command.key, left);
      else inFlight.delete(command.key);
    }
  }
  async function save(result: CommandResult, assertCurrent: () => void) {
    const parsed = ArtifactSchema.safeParse(result.entity);
    if (!applied(result) || !parsed.success) return;
    const artifact = parsed.data;
    try {
      if (artifact.bytes > 64 * 1024 * 1024) throw new Error('The patch exceeds the save bound.');
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset < artifact.bytes || offset === 0) {
        const part = await send(
          CommandSchema.parse({
            protocol: 1,
            key: createCommandKey(),
            actor: desktopActor,
            command: 'GetArtifact',
            payload: { artifactId: artifact.id, offset, limit: 65536 },
          }),
        );
        if (!applied(part) || part.data?.kind !== 'artifact')
          throw new Error('The patch is unavailable.');
        const data = part.data;
        if (
          canonicalJson(data.artifact) !== canonicalJson(artifact) ||
          data.offset !== offset ||
          data.encoding !== 'base64'
        )
          throw new Error('The patch identity changed.');
        const bytes = Buffer.from(data.content, 'base64');
        if (
          bytes.toString('base64') !== data.content ||
          bytes.length > 65536 ||
          (bytes.length === 0 && offset !== artifact.bytes)
        )
          throw new Error('The patch chunk is invalid.');
        chunks.push(bytes);
        offset += bytes.length;
        if (offset > artifact.bytes || data.eof !== (offset === artifact.bytes))
          throw new Error('The patch length changed.');
        if (data.eof) break;
      }
      const bytes = Buffer.concat(chunks);
      if (
        bytes.length !== artifact.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== artifact.hash
      )
        throw new Error('The patch checksum changed.');
      assertCurrent();
      const choice = await dialog.showSaveDialog(window, {
        title: 'Save exported patch',
        defaultPath: 'candidate.patch',
        filters: [{ name: 'Patch', extensions: ['patch'] }],
      });
      assertCurrent();
      if (choice.canceled || !choice.filePath) {
        notice({ kind: 'export', artifactId: artifact.id, outcome: 'cancelled' });
        return;
      }
      const file = openSyncNoFollow(
        choice.filePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        writeFileSync(file, bytes);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      syncDirectory(dirname(choice.filePath));
      notice({ kind: 'export', artifactId: artifact.id, outcome: 'saved' });
    } catch {
      notice({ kind: 'export', artifactId: artifact.id, outcome: 'failed' });
    }
  }
  /** Reads through the controller, or null when it did not answer with this kind of data. */
  async function readData<K extends NonNullable<CommandResult['data']>['kind']>(
    command: 'ReadAway' | 'ReadNightPass',
    kind: K,
  ) {
    if (!client) return null;
    const read = CommandResultSchema.parse(
      await client.command(
        CommandSchema.parse({
          protocol: 1,
          key: createCommandKey(),
          actor: desktopActor,
          command,
          payload: {},
        }),
      ),
    );
    if (!applied(read) || read.data?.kind !== kind) return null;
    return read.data as Extract<NonNullable<CommandResult['data']>, { kind: K }>;
  }
  // Touch ID has room for a short reason. Show the destination and rollback choice for
  // each project in the system dialog before asking for a fingerprint.
  const pass = new PassKeeper(async ({ reason, message, detail }) => {
    const touch = process.platform === 'darwin' && systemPreferences.canPromptTouchID();
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message,
      detail,
      buttons: ['Cancel', touch ? 'Continue to Touch ID' : 'Open the pass'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return false;
    if (!touch) return true;
    return systemPreferences.promptTouchID(reason).then(
      () => true,
      () => false,
    );
  });
  /** Gives the open night pass to a controller that took over from one that died. */
  async function givePassBack() {
    const payload = pass.again();
    if (!payload || !client) return;
    await client.command(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: desktopActor,
        expectedRevision: 0,
        command: 'OpenNightPass',
        payload,
      }),
      true,
    );
  }
  async function execute(command: Command, assertCurrent: () => void, fromWindow = false) {
    const exportResult =
      command.command === 'ExportPatch' ||
      (command.command === 'ResolveApproval' &&
        command.payload.decision === 'approved' &&
        command.payload.binding.action === 'export-patch');
    const result = await send(command, fromWindow);
    if (applied(result)) pass.heard(command, result);
    if (exportResult) await save(result, assertCurrent);
    return result;
  }
  const handlers = [
    'snapshot',
    'command',
    'pick-project',
    'reconnect',
    'retry',
    'discard-retry',
    'events',
    'verify-artifact',
    'cancel-artifact-verification',
    'open-link',
    'attach',
    'open-attachment',
    'save-notes',
    'save-results',
    'save-design-export',
    'capture-design-screenshots',
    'local-token-status',
    'local-token-remember',
    'local-token-forget',
    'export-diagnostics',
    'feedback-draft',
    'feedback-send',
    'dismiss-crash',
    'export-preview',
    'export-save',
  ];
  for (const channel of handlers) ipcMain.removeHandler(`crewkite:${channel}`);
  const diagnostics = installDiagnostics({
    window,
    home: controller.paths.home,
    send,
    notice,
  });
  installFeedback(window);
  ipcMain.handle('crewkite:verify-artifact', async (event, input: unknown) => {
    assertSender(event, window);
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).length !== 2 ||
      !('requestId' in input) ||
      !('artifact' in input) ||
      !validVerificationId(input.requestId)
    )
      throw Error('Output verification request is invalid.');
    const artifact = ArtifactSchema.parse(input.artifact);
    if (!client) throw Error('The controller is offline.');
    if (verifications.has(window)) throw Error('Another output verification is still finishing.');
    const reader = client;
    const operation = { requestId: input.requestId, abort: new AbortController() };
    verifications.set(window, operation);
    try {
      const proof = await transferArtifact(
        artifact,
        (request) => reader.artifactRange(request),
        () => {},
        { signal: operation.abort.signal },
      );
      assertSender(event, window);
      return ArtifactVerificationSchema.parse(proof);
    } finally {
      if (verifications.get(window) === operation) verifications.delete(window);
    }
  });
  ipcMain.handle('crewkite:cancel-artifact-verification', (event, requestId: unknown) => {
    assertSender(event, window);
    if (!validVerificationId(requestId)) throw Error('Output verification identity is invalid.');
    const operation = verifications.get(window);
    if (operation?.requestId === requestId) operation.abort.abort();
  });
  ipcMain.handle('crewkite:snapshot', async (event, scope: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    const snapshot = SnapshotSchema.parse(
      await client.snapshot(SnapshotScopeSchema.parse(scope ?? {})),
    );
    assertSender(event, window);
    return snapshot;
  });
  ipcMain.handle('crewkite:command', async (event, input: unknown) => {
    assertSender(event, window);
    const bytes = JSON.stringify(input);
    if (
      !bytes ||
      Buffer.byteLength(bytes) > MAX_FRAME_BYTES ||
      input === null ||
      typeof input !== 'object' ||
      Array.isArray(input)
    )
      throw new Error('The desktop command is invalid.');
    const value = input as Record<string, unknown>;
    if (
      'protocol' in value ||
      'key' in value ||
      'actor' in value ||
      value.command === 'RegisterProject'
    )
      throw new Error('The desktop command requests trusted metadata or a native-only action.');
    const command = CommandSchema.parse({
      ...value,
      protocol: 1,
      key: createCommandKey(),
      actor: desktopActor,
    });
    const refused = grants.refusal(command);
    if (refused) throw new Error(refused);
    if (!takesWindowLock(command.command)) {
      if (!client) throw new Error('The controller is offline.');
      // A remembered token goes to the controller in memory first, so the connect that follows
      // uses it with no token window. Without one, or when the hand over fails, the window asks.
      if (command.command === 'BeginLocalConnectionInput') {
        await tokens.supply().catch(() => false);
        assertSender(event, window);
      }
      const result = CommandResultSchema.parse(await client.command(command));
      if (command.command === 'ConfigureLocal' && applied(result))
        await tokens.reconcile().catch(() => {});
      if (applied(result)) pass.heard(command, result);
      if (command.command === 'SetAway') onAway();
      assertSender(event, window);
      return result;
    }
    const stopSetup = command.command === 'StopGoogleAcpSetup';
    const setupCommands = ['InitializeGoogleAcp', 'AuthenticateGoogleAcp', 'DiscoverGoogleAcp'];
    const matchesSetup =
      stopSetup &&
      activeCommand?.key === command.payload.operationId &&
      setupCommands.includes(activeCommand.command);
    const matchesStart =
      command.command === 'StopRun' &&
      activeCommand?.command === 'StartRun' &&
      activeCommand.payload.taskId === command.payload.taskId &&
      activeCommand.payload.runId === command.payload.runId;
    // A chat turn runs on its own in the controller. Its stop, a steer that stops it and the
    // answer to one of its asks have to get through while another desktop command holds the lock
    // or waits for an exact retry, so they neither wait for a lock nor take one.
    const stopTurn =
      command.command === 'StopChatTurn' ||
      command.command === 'SteerChatMessage' ||
      command.command === 'ResolveChatPermission';
    const cancellation = stopSetup || matchesStart || stopTurn;
    if (!stopTurn && (cancelling || (busy && !(matchesSetup || matchesStart))))
      throw new Error('Another change is still running. Try again when it finishes.');
    if (
      receipts.commands.length &&
      'expectedRevision' in command &&
      command.command !== 'StopRun' &&
      !cancellation &&
      !REMOVALS.has(command.command)
    )
      throw new Error(
        'An earlier change may not have finished. Retry it before making another change.',
      );
    if (
      command.command === 'StopRun' &&
      receipts.commands.some(
        (item) => item.command === 'StopRun' && item.payload.taskId === command.payload.taskId,
      )
    )
      throw new Error('An earlier stop may not have finished. Retry it before stopping again.');
    if (
      stopSetup &&
      receipts.commands.some(
        (item) =>
          item.command === 'StopGoogleAcpSetup' &&
          item.payload.operationId === command.payload.operationId,
      )
    )
      throw new Error(
        'An earlier setup stop may not have finished. Retry it before stopping again.',
      );
    const lock = stopTurn ? null : cancellation ? 'cancelling' : 'busy';
    if (lock === 'cancelling') cancelling = true;
    if (lock === 'busy') {
      busy = true;
      activeCommand = command;
    }
    try {
      if (stopSetup) {
        const setup = (await client?.workspaceState())?.googleAcpSetup;
        assertSender(event, window);
        if (
          !setup ||
          setup.operationId !== command.payload.operationId ||
          setup.revision !== command.expectedRevision
        )
          throw new Error('The setup operation changed. Read its current state before stopping.');
      }
      if (command.command === 'OpenNightPass') {
        const away = await readData('ReadAway', 'away');
        if (!away?.active || !away.record)
          throw new Error('Leave first. A night pass ends as you return.');
        const read = await readData('ReadNightPass', 'night-pass');
        if (!read) throw new Error('The controller is offline.');
        assertSender(event, window);
        command.payload.since = away.record.since;
        await pass.approve(command.payload, read);
        assertSender(event, window);
      }
      const result = await execute(command, () => assertSender(event, window), true);
      const removed = removedBy(command, result);
      if (removed) {
        dropRemoved(receipts, removed);
        notice(retryNotice());
      }
      assertSender(event, window);
      return result;
    } finally {
      if (lock === 'cancelling') cancelling = false;
      if (lock === 'busy') {
        busy = false;
        activeCommand = null;
      }
    }
  });
  ipcMain.handle('crewkite:pick-project', async (event) => {
    assertSender(event, window);
    if (busy || cancelling || receipts.commands.length)
      throw new Error(
        'Another change is still pending. Wait for it, or retry it, before choosing a project.',
      );
    busy = true;
    try {
      const choice = await dialog.showOpenDialog(window, {
        title: 'Choose a project',
        properties: ['openDirectory'],
      });
      assertSender(event, window);
      if (choice.canceled || choice.filePaths.length !== 1) return null;
      const result = await send(
        CommandSchema.parse({
          protocol: 1,
          key: createCommandKey(),
          actor: desktopActor,
          expectedRevision: 0,
          command: 'RegisterProject',
          payload: { path: choice.filePaths[0] },
        }),
      );
      assertSender(event, window);
      return result;
    } finally {
      busy = false;
    }
  });
  ipcMain.handle('crewkite:retry', async (event, expected: unknown) => {
    assertSender(event, window);
    if (busy || cancelling)
      throw new Error('Another change is still running. Try again when it finishes.');
    const command = receipts.commands[0];
    if (expected !== undefined) {
      if (
        !expected ||
        typeof expected !== 'object' ||
        Array.isArray(expected) ||
        Buffer.byteLength(JSON.stringify(expected)) > MAX_FRAME_BYTES ||
        'protocol' in expected ||
        'key' in expected ||
        'actor' in expected
      )
        throw new Error('The expected desktop command is invalid.');
      const parsed = CommandSchema.parse({
        ...expected,
        protocol: 1,
        key: createCommandKey(),
        actor: desktopActor,
      });
      const normalize = ({ protocol: _protocol, key: _key, actor: _actor, ...value }: Command) =>
        value;
      if (!command || canonicalJson(normalize(parsed)) !== canonicalJson(normalize(command)))
        throw new Error('The retained command does not match this draft.');
    }
    if (!command) return null;
    busy = true;
    activeCommand = command;
    try {
      const result = await execute(command, () => assertSender(event, window));
      assertSender(event, window);
      return result;
    } finally {
      busy = false;
      activeCommand = null;
    }
  });
  // Discard sends nothing and touches no controller record. It only stops the window holding a
  // change whose answer never came, so it is allowed while another change runs, except while any
  // send of that same change still waits for its answer.
  ipcMain.handle('crewkite:discard-retry', (event, name: unknown) => {
    assertSender(event, window);
    if (typeof name !== 'string') throw new Error('The held change to discard is invalid.');
    const first = receipts.commands[0];
    if (first && inFlight.has(first.key))
      throw new Error('This change is still on its way. Discard it once it answers.');
    discardHeld(receipts, name);
    notice(retryNotice());
  });
  ipcMain.handle('crewkite:open-link', (event, url: unknown) => {
    assertSender(event, window);
    return openExternalLink(window, url);
  });
  // Reading the setup fails while the controller is offline. That must not look like no setup,
  // because no setup deletes the remembered token.
  const tokens = new RememberedLocalToken(
    new LocalTokenVault(controller.paths.profile, storage),
    controllerPort(async (command) => {
      if (!client) throw new Error('The controller is offline.');
      return client.command(command);
    }, desktopActor),
    async () => {
      if (!client) throw new Error('The controller is offline.');
      return (await client.workspaceState()).localSetup ?? null;
    },
    async (revision) => {
      await send(
        CommandSchema.parse({
          protocol: 1,
          key: createCommandKey(),
          actor: desktopActor,
          expectedRevision: revision,
          command: 'DisconnectLocal',
          payload: {},
        }),
      );
    },
  );
  // The person's MCP servers. Main keeps the secrets and the renderer gets the view only. Every
  // change goes to the controller in memory, so a thread's next turn sees it.
  const mcp = new McpVault(controller.paths.profile, storage);
  const handOver = async () => {
    if (client)
      await supplyMcp(
        mcp,
        (value) => client?.command(value) ?? Promise.resolve(null),
        desktopActor,
      );
  };
  const mcpCall = (name: string, run: (input: Record<string, unknown>) => McpState) => {
    ipcMain.handle(`crewkite:mcp-${name}`, async (event, input: unknown) => {
      assertSender(event, window);
      const state = run((input ?? {}) as Record<string, unknown>);
      await handOver().catch(() => {});
      return state;
    });
  };
  ipcMain.handle('crewkite:mcp-state', (event) => {
    assertSender(event, window);
    return mcp.state();
  });
  mcpCall('save', (input) => mcp.save(input as McpServerInput));
  mcpCall('remove', (input) => mcp.remove(String(input.name)));
  mcpCall('thread', (input) =>
    mcp.setThread(
      String(input.taskId),
      String(input.name),
      (input.policy as string | null) ?? null,
    ),
  );
  ipcMain.handle('crewkite:local-token-status', async (event) => {
    assertSender(event, window);
    return tokens.status();
  });
  ipcMain.handle('crewkite:local-token-remember', async (event) => {
    assertSender(event, window);
    return tokens.remember();
  });
  ipcMain.handle('crewkite:local-token-forget', async (event) => {
    assertSender(event, window);
    return tokens.forget();
  });
  const files = new ComposerFiles(window, grants);
  ipcMain.handle('crewkite:attach', async (event, input: unknown) => {
    assertSender(event, window);
    const request = attachRequest(input);
    if (!request) throw new Error('The file request is invalid.');
    const found = await files.find(request);
    assertSender(event, window);
    return found;
  });
  // A stored attachment, named by thread, hash and name. Main builds the path under the controller
  // home and refuses a link that leaves the thread's files folder.
  ipcMain.handle('crewkite:open-attachment', async (event, input: unknown) => {
    assertSender(event, window);
    const target = attachmentTarget(input);
    const path = target && storedAttachmentPath(controller.paths.home, target);
    if (!target || !path) throw new Error('That file is not one this thread stored.');
    let real: string;
    try {
      real = realpathSync(path);
      const inside = relative(realpathSync(dirname(dirname(path))), real);
      if (inside.startsWith(`..${sep}`) || inside === '..' || !statSync(real).isFile())
        throw new Error('outside');
    } catch {
      throw new Error('The stored file is missing.');
    }
    if (target.action === 'reveal') {
      shell.showItemInFolder(real);
      return 'done';
    }
    if (target.action === 'save') {
      const choice = await dialog.showSaveDialog(window, {
        title: 'Save a copy',
        defaultPath: target.name,
      });
      assertSender(event, window);
      if (choice.canceled || !choice.filePath) return 'cancelled';
      if (choice.filePath === real) throw new Error('Choose a different place to save the copy.');
      copyFileSync(real, choice.filePath);
      return 'done';
    }
    // Opening a file hands it to the system, which would run a script or an app. Only a picture or
    // a PDF opens, whatever the page says its type is.
    if (!PREVIEW_EXTENSIONS.has(extname(target.name).toLowerCase()))
      throw new Error('Only a picture or a PDF opens here. Use Save as for other files.');
    if (process.platform === 'darwin') window.previewFile(real, target.name);
    else {
      const failed = await shell.openPath(real);
      if (failed) throw new Error('The system could not open this file.');
    }
    return 'done';
  });
  // The saved prompts are the controller's. Main reads them, so the page never supplies the bytes,
  // and the person picks where the file goes.
  ipcMain.handle('crewkite:save-prompts', async (event) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    const read = await send(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: desktopActor,
        command: 'ReadChatPrompts',
        payload: {},
      }),
    );
    if (!applied(read) || read.data?.kind !== 'chat-prompts')
      throw new Error('The saved prompts could not be read.');
    const choice = await dialog.showSaveDialog(window, {
      title: 'Save prompts',
      defaultPath: 'crewkite-prompts.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    assertSender(event, window);
    if (choice.canceled || !choice.filePath) return 'cancelled';
    try {
      const file = openSyncNoFollow(
        choice.filePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
        0o600,
      );
      try {
        writeFileSync(file, promptsToJson(read.data.prompts));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
    } catch {
      throw new Error('The file could not be written there. Choose another place.');
    }
    return 'saved';
  });
  const capture = designCapture();
  ipcMain.handle('crewkite:capture-design-screenshots', async (event, input: unknown) => {
    assertSender(event, window);
    const { projectId, expected } = DesignScreenshotRequestSchema.parse(input);
    const result = await send(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: desktopActor,
        command: 'ReadDesignSystem',
        payload: { projectId },
      }),
    );
    assertSender(event, window);
    if (!applied(result)) throw Error(result.next ?? 'The preview declaration could not be read.');
    if (
      result.data?.kind !== 'design-system' ||
      result.data.projectId !== projectId ||
      !result.data.preview
    )
      throw Error('This project has no saved preview views.');
    const declaration = result.data.preview;
    if (
      canonicalJson({ url: declaration.url, views: declaration.views }) !== canonicalJson(expected)
    )
      throw Error('The preview views changed. Reload the Design page and refresh again.');
    const images = await capture.run(declaration);
    assertSender(event, window);
    return images;
  });
  // A design system export is the controller's. Main reads it, so the page never supplies a byte
  // or a path, and the person picks where the files go.
  ipcMain.handle('crewkite:save-design-export', async (event, input: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    return saveDesignExport(
      {
        read: (payload) =>
          send(
            CommandSchema.parse({
              protocol: 1,
              key: createCommandKey(),
              actor: desktopActor,
              command: 'ExportDesignSystem',
              payload,
            }),
          ),
        choose: async (options) => {
          const choice = await dialog.showSaveDialog(window, options);
          assertSender(event, window);
          return choice;
        },
        folder: async ({ title }) => {
          const choice = await dialog.showOpenDialog(window, {
            title,
            buttonLabel: 'Save here',
            properties: ['openDirectory', 'createDirectory'],
          });
          assertSender(event, window);
          return choice;
        },
      },
      input,
    );
  });
  // A project's notes are the controller's. Main reads them, so the page never supplies the text,
  // and the person picks where the Markdown file goes.
  ipcMain.handle('crewkite:save-notes', async (event, projectId: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    const payload = ReadProjectNotesPayloadSchema.safeParse({ projectId });
    if (!payload.success) throw new Error('Choose a project to export.');
    const read = await send(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: desktopActor,
        command: 'ReadProjectNotes',
        payload: payload.data,
      }),
    );
    if (!applied(read) || read.data?.kind !== 'project-notes')
      throw new Error('The notes could not be read.');
    const { projectName, notes } = read.data;
    const choice = await dialog.showSaveDialog(window, {
      title: 'Export project notes',
      defaultPath: `${projectName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'project'}-notes.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    assertSender(event, window);
    if (choice.canceled || !choice.filePath) return 'cancelled';
    try {
      const file = openSyncNoFollow(
        choice.filePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
        0o600,
      );
      try {
        writeFileSync(file, projectNotesMarkdown(projectName, notes));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
    } catch {
      throw new Error('The file could not be written there. Choose another place.');
    }
    return 'saved';
  });
  // The recorded results are the controller's. Main reads every page, so the page never supplies
  // the bytes or a path, and the person picks where the file goes.
  ipcMain.handle('crewkite:save-results', async (event, projectId: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    return saveResultsFile(
      {
        send: (request) =>
          send(
            CommandSchema.parse({
              protocol: 1,
              key: createCommandKey(),
              actor: desktopActor,
              command: 'ExportResults',
              payload: request,
            }),
          ),
        choose: async (options) => {
          const choice = await dialog.showSaveDialog(window, options);
          assertSender(event, window);
          return choice;
        },
        now: () => new Date(),
      },
      projectId,
    );
  });
  // The usage numbers are the controller's. Main reads them for the thread or project the page
  // names, so the page never supplies the bytes, and the person picks where the file goes.
  ipcMain.handle('crewkite:save-analytics', async (event, input: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    const payload = ReadChatAnalyticsPayloadSchema.parse(input);
    const read = await send(
      CommandSchema.parse({
        protocol: 1,
        key: createCommandKey(),
        actor: desktopActor,
        command: 'ReadChatAnalytics',
        payload,
      }),
    );
    if (!applied(read) || read.data?.kind !== 'chat-analytics')
      throw new Error('The usage numbers could not be read.');
    const { kind: _kind, ...rest } = read.data;
    const analytics = ChatAnalyticsReadSchema.parse(rest);
    const slug = analytics.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40);
    const choice = await dialog.showSaveDialog(window, {
      title: 'Save usage',
      defaultPath: `crewkite-usage-${slug || analytics.scope}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    assertSender(event, window);
    if (choice.canceled || !choice.filePath) return 'cancelled';
    try {
      saveTextFile(choice.filePath, analyticsToCsv(analytics));
    } catch {
      throw new Error('The file could not be written there. Choose another place.');
    }
    return 'saved';
  });
  // The controller renders an export and main holds the text, so the page never supplies the
  // bytes of a file. The share page saves as previewed, and the person picks where it goes.
  const exports = new ExportStage({
    read: async (taskId, format) => {
      const read = await send(
        CommandSchema.parse({
          protocol: 1,
          key: createCommandKey(),
          actor: desktopActor,
          command: 'ExportChatThread',
          payload: { taskId, format },
        }),
      );
      if (!applied(read) || read.data?.kind !== 'chat-export')
        throw new Error(read.next ?? 'The thread could not be exported.');
      const { kind: _kind, ...rest } = read.data;
      return ChatExportSchema.parse(rest);
    },
    choose: (options) => dialog.showSaveDialog(window, options),
  });
  ipcMain.handle('crewkite:export-preview', async (event, taskId: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    const shared = await exports.preview(taskId);
    assertSender(event, window);
    return shared;
  });
  ipcMain.handle('crewkite:export-save', async (event, input: unknown) => {
    assertSender(event, window);
    if (!client) throw new Error('The controller is offline.');
    const saved = await exports.save(input);
    assertSender(event, window);
    return saved;
  });
  ipcMain.handle('crewkite:events', (event) => {
    assertSender(event, window);
    listening = true;
    notice(connection);
    notice(retryNotice());
    diagnostics.announce();
    if (droppedThrough !== '0') notice({ kind: 'history-gap', after: droppedThrough });
    for (const row of events) window.webContents.send('crewkite:event', row);
  });
  ipcMain.handle('crewkite:reconnect', async (event) => {
    assertSender(event, window);
    if (opening) await opening;
    else {
      // A controller that ended took its connection with it. The window then starts over, which
      // starts a controller when none runs.
      const live = client?.connect().then(
        () => true,
        () => connection.kind === 'connection' && connection.state === 'connected',
      );
      if (!(await live)) {
        dropClient();
        await attach();
      }
    }
    assertSender(event, window);
  });
  window.webContents.on('did-start-loading', () => {
    listening = false;
  });
  window.once('closed', () => {
    controller.onLateReady = undefined;
    controller.onGone = undefined;
    verifications.get(window)?.abort.abort();
    capture.close();
    files.close();
    for (const channel of handlers) ipcMain.removeHandler(`crewkite:${channel}`);
  });
  function dropClient() {
    controller.resetClient();
    client = null;
  }
  const revivals = new Revivals();
  let reviving = false;
  /**
   * Starts the controller again after it died, so the work goes on with nobody here to press
   * Retry. Once it died three times in ten minutes the window says offline and Retry starts it.
   */
  async function revive() {
    if (reviving) return;
    reviving = true;
    try {
      await opening?.catch(() => {});
      for (let wait = revivals.next(); wait !== null; wait = revivals.next()) {
        dropClient();
        connection = { kind: 'connection', state: 'connecting', reconnectAvailable: false };
        notice(connection);
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (window.isDestroyed()) return;
        await attach();
        if (client) return;
      }
      dropClient();
      connection = { kind: 'connection', state: 'offline', reconnectAvailable: true };
      notice(connection);
    } finally {
      reviving = false;
    }
  }
  // Retry and a late ready line can arrive together. Only one caller installs the subscription.
  let opening: Promise<void> | undefined;
  function attach() {
    opening ??= connect().finally(() => {
      opening = undefined;
    });
    return opening;
  }
  async function connect() {
    try {
      connection = { kind: 'connection', state: 'connecting', reconnectAvailable: false };
      notice(connection);
      receipts.load();
      client = await controller.connect();
      if (window.isDestroyed()) return;
      await handOver().catch(() => {});
      await givePassBack().catch(() => {});
      if (window.isDestroyed()) return;
      client.onConnection((state) => {
        connection = connectionNotice(state, controller.startedHere);
        notice(connection);
      });
      client.onReconnectExhausted(() => {
        connection = { kind: 'connection', state: 'offline', reconnectAvailable: true };
        notice(connection);
      });
      await client.subscribe(
        '0',
        (value) => {
          const event = EventSchema.parse(value);
          if (BigInt(event.cursor) <= BigInt(lastCursor)) return;
          lastCursor = event.cursor;
          events.push(event);
          eventBytes += Buffer.byteLength(JSON.stringify(event));
          while (events.length > 1000 || eventBytes > MAX_FRAME_BYTES) {
            const dropped = events.shift();
            if (!dropped) break;
            eventBytes -= Buffer.byteLength(JSON.stringify(dropped));
            droppedThrough = dropped.cursor;
          }
          if (listening && !window.isDestroyed()) window.webContents.send('crewkite:event', event);
        },
        undefined,
        {
          resync: 'workspace',
          onResync: (header) => {
            events.length = 0;
            eventBytes = 0;
            lastCursor = header.cursor;
            droppedThrough = header.cursor;
            notice({ kind: 'history-gap', after: header.cursor });
          },
        },
      );
      onAway();
    } catch (error) {
      dropClient();
      connection = offlineNotice(error);
      notice(connection);
    }
  }
  controller.onLateReady = () => {
    if (!client && !window.isDestroyed()) void attach();
  };
  controller.onGone = () => {
    if (!window.isDestroyed()) void revive();
  };
  void attach();
  return {
    /** Whether the person is away and what still runs, or null while the controller is offline. */
    async readAway(): Promise<AwayRead | null> {
      const read = await readData('ReadAway', 'away');
      if (!read) return null;
      const { kind: _kind, ...away } = read;
      pass.seen(away);
      return away;
    },
  };
}
