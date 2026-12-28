import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { encodeFrame, FrameDecoder, ProtocolError } from '@crewkite/client';
import { sealedByWindow } from '@crewkite/client/controller-window';
import {
  controllerProof,
  controllerSocketPlace,
  publishControllerSocket,
  readControllerToken,
  withdrawControllerSocket,
} from '@crewkite/client/node';
import {
  type Command,
  canonicalJson,
  MAX_FRAME_BYTES,
  type TransportMessage,
} from '@crewkite/contracts';
import type { Controller } from '../commands/controller.ts';
import { logTiming } from '../diagnostics/timing.ts';

export async function serve(
  controller: Controller,
  /** The secret of the app that started this controller, where one did. */
  windowSecret: string | null = null,
): Promise<{ close: () => Promise<void>; socketPath: string }> {
  const socketPath = controllerSocketPlace(controller.home);
  const sockets = new Set<Socket>();
  const authenticated = new Set<Socket>();
  let usageTimer: ReturnType<typeof setInterval> | undefined;
  let release = async () => {};
  try {
    try {
      const tokenFile = openSync(
        join(controller.home, 'token'),
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      try {
        writeFileSync(tokenFile, randomBytes(32).toString('hex'));
        fsyncSync(tokenFile);
      } finally {
        closeSync(tokenFile);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const token = readControllerToken(controller.home);
    // A Windows pipe has no file. Its name is new for each controller process.
    if (process.platform !== 'win32')
      try {
        const state = lstatSync(socketPath);
        if (!state.isSocket() || state.uid !== process.getuid?.())
          throw new Error('Controller socket path is occupied.');
        unlinkSync(socketPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    const server = createServer((socket) => {
      sockets.add(socket);
      const decoder = new FrameDecoder();
      let actor: Command['actor'] | null = null;
      let proved = false;
      let unsubscribe: (() => void) | undefined;
      let pending = Promise.resolve();
      let queued = 0;
      const send = (message: TransportMessage) => {
        if (socket.destroyed) return;
        if (socket.writableLength > MAX_FRAME_BYTES * 2) {
          socket.destroy();
          return;
        }
        try {
          socket.write(encodeFrame(message));
        } catch (error) {
          socket.destroy();
          throw error;
        }
      };
      const respond = async (command: Command, received: number, seal?: string) => {
        const started = performance.now();
        try {
          const result = await controller.execute(
            command,
            'local-owner',
            sealedByWindow(windowSecret, command, seal),
          );
          logTiming(
            `command ${command.command} wait=${Math.round(started - received)} run=${Math.round(performance.now() - started)}`,
          );
          try {
            encodeFrame({ type: 'result', key: command.key, result });
            send({ type: 'result', key: command.key, result });
          } catch {
            send({
              type: 'result',
              key: command.key,
              result: {
                outcome: 'expectedRevision' in command ? 'outcome-unknown' : 'blocked',
                reason: 'response-too-large',
                next:
                  'expectedRevision' in command
                    ? 'Read current state and retry the exact command key.'
                    : 'Request bounded artifact chunks or reduce the retained snapshot.',
              },
            });
          }
        } catch {
          send({
            type: 'result',
            key: command.key,
            result: {
              outcome: 'outcome-unknown',
              reason: 'command-could-not-complete',
              next: 'Refresh state and retry the same command key.',
            },
          });
        }
      };
      const reject = (reason: Extract<TransportMessage, { type: 'error' }>['reason']) => {
        try {
          send({
            type: 'error',
            reason,
            next: 'Reconnect with a valid authenticated protocol 1 client.',
          });
        } finally {
          socket.end();
        }
      };
      socket.setTimeout(5000, () => socket.destroy());
      socket.on('data', (chunk) => {
        try {
          for (const message of decoder.push(chunk)) {
            if (actor === null && message.type === 'prove' && !proved) {
              proved = true;
              const mac = controllerProof(token, socketPath, message.nonce);
              send({ type: 'proof', protocol: 1, mac });
              continue;
            }
            if (actor === null) {
              if (
                message.type !== 'hello' ||
                !timingSafeEqual(Buffer.from(message.token), Buffer.from(token))
              ) {
                reject('unauthorized');
                return;
              }
              actor = message.actor;
              socket.setTimeout(0);
              send({ type: 'welcome', protocol: 1, cursor: controller.store.cursor() });
              authenticated.add(socket);
              controller.clientsChanged(authenticated.size);
              void controller.refreshUsage('connect');
              continue;
            }
            if (
              message.type !== 'command' ||
              canonicalJson(message.command.actor) !== canonicalJson(actor)
            ) {
              reject('unauthorized');
              return;
            }
            if (queued >= 32) {
              reject('invalid-frame');
              return;
            }
            queued++;
            const command = message.command;
            const received = performance.now();
            // Stop and the answer to an ask act only on a running turn and never wait inside the
            // controller. They skip this connection's line, so a slow command sent earlier never
            // makes a stop late and leaves its outcome unknown.
            if (command.command === 'StopChatTurn' || command.command === 'ResolveChatPermission') {
              void respond(command, received)
                .catch(() => socket.destroy())
                .finally(() => {
                  queued--;
                });
              continue;
            }
            let detached = false;
            pending = pending
              .then(async () => {
                if (socket.destroyed) return;
                if (command.command === 'Subscribe') {
                  unsubscribe?.();
                  unsubscribe = undefined;
                  try {
                    const replay = controller.store.eventsAfter(command.payload.after);
                    for (const event of replay) send({ type: 'event', event });
                    unsubscribe = controller.subscribe((event) => {
                      const size = controller.store.db
                        .prepare(
                          'SELECT length(CAST(body AS BLOB)) AS bytes FROM events WHERE cursor=?',
                        )
                        .get(BigInt(event.cursor));
                      if (typeof size?.bytes === 'number' && size.bytes > MAX_FRAME_BYTES - 4096) {
                        send({
                          type: 'resync',
                          reason: 'history-gap',
                          cursor: controller.store.cursor(),
                        });
                        return;
                      }
                      send({ type: 'event', event });
                    });
                    send({ type: 'result', key: command.key, result: { outcome: 'applied' } });
                  } catch {
                    send({
                      type: 'resync',
                      reason: 'history-gap',
                      cursor: controller.store.cursor(),
                    });
                    send({ type: 'result', key: command.key, result: { outcome: 'applied' } });
                  }
                  return;
                }
                // Reads, Local setup and the long commands below answer on their own, so a slow
                // command never holds another behind it in this socket's line. Most of them reach
                // their transaction before their first wait, so their changes commit in arrival
                // order. Some wait first, a Google start among them, so a command sent after one
                // can commit before it. The start compares the setup, task, run, source and plan
                // again before it commits, and the commit checks the revision, so a late commit
                // refuses when any of them moved.
                if (
                  [
                    'GetWorkspaceState',
                    'GetSnapshot',
                    'GetProjectPage',
                    'ReadChatCatalog',
                    'ConfigureLocal',
                    'BeginLocalConnectionInput',
                    'RefreshLocalModels',
                    'GetArtifactRange',
                    'GetTaskActivityPage',
                    'GetTaskOperations',
                    'GetProjectOperation',
                    'PrepareProjectCommand',
                    'StartProjectCommand',
                    'ReadGitHub',
                    'StopProjectOperation',
                    'ObserveUsage',
                    'RefreshChatModels',
                    'PushChatBranch',
                    'OpenChatPullRequest',
                    'ReadChatBranchStatus',
                    'CheckChatMerge',
                    'ProposeRemoteEffect',
                    'ConfirmRemoteEffect',
                    'ReconcileRemoteEffect',
                    'ReadReviewComments',
                    'ReadMergeReadiness',
                    'UndoLanding',
                    'ReadLandingRecord',
                    'RefreshAnthropicUsage',
                    'StopAnthropicUsage',
                    'CheckNativeConnection',
                    'ProveConnection',
                    // A dependency copy runs up to ten minutes and a design or recipe draft up to
                    // three. The copy takes its place before its first wait, and a draft saves
                    // nothing.
                    'PrepareDependencies',
                    'DraftDesignSystem',
                    'DraftRecipeFromDescription',
                    // A Google start waits up to 30 seconds before it commits, and a stop for that
                    // run has to be answered while it waits.
                    'StartRun',
                    'InstallGoogleAcp',
                    'StopGoogleAcpInstall',
                    'InitializeGoogleAcp',
                    'AuthenticateGoogleAcp',
                    'DiscoverGoogleAcp',
                    'RefreshGoogleAcpModels',
                    'StopGoogleAcpSetup',
                  ].includes(command.command) ||
                  (command.command === 'PrepareCandidateEvaluation' &&
                    command.payload.checkRecipeId === 'crewkite-verify-v1')
                ) {
                  detached = true;
                  void respond(command, received)
                    .catch(() => socket.destroy())
                    .finally(() => {
                      queued--;
                    });
                  return;
                }
                await respond(command, received, message.seal);
              })
              .catch(() => {
                socket.destroy();
              })
              .finally(() => {
                if (!detached) queued--;
              });
          }
        } catch (error) {
          reject(error instanceof ProtocolError ? error.reason : 'invalid-frame');
        }
      });
      socket.on('end', () => {
        try {
          decoder.finish();
        } catch {
          socket.destroy();
        }
      });
      socket.on('error', () => socket.destroy());
      socket.once('close', () => {
        unsubscribe?.();
        sockets.delete(socket);
        authenticated.delete(socket);
        controller.clientsChanged(authenticated.size);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const file = process.platform !== 'win32';
    if (file) chmodSync(socketPath, 0o600);
    // The socket is removed only while it is still the one this process bound.
    const bound = file ? lstatSync(socketPath).ino : null;
    let released = false;
    release = async () => {
      if (released) return;
      released = true;
      clearInterval(usageTimer);
      for (const socket of sockets) socket.destroy();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      if (file)
        try {
          const state = lstatSync(socketPath);
          if (state.isSocket() && state.ino === bound) unlinkSync(socketPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      withdrawControllerSocket(controller.home, socketPath);
    };
    // Startup migrated the database to every migration this build bundles, so its version is the
    // schema an app of this build expects.
    const schema = controller.store.db.prepare('PRAGMA user_version').get()?.user_version;
    publishControllerSocket(controller.home, socketPath, schema as number);
    void controller.refreshUsage('start');
    usageTimer = setInterval(() => {
      if (authenticated.size) void controller.refreshUsage('interval');
    }, 10000);
    usageTimer.unref();
    return {
      socketPath,
      close: () => release(),
    };
  } catch (error) {
    clearInterval(usageTimer);
    await release();
    throw error;
  }
}
