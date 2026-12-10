import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandResult, Connection } from '@crewkite/contracts';
import { connectionUsageWindows, readHomeUsage } from '../providers/openai/connection-usage.ts';
import type { openAiCreditReading } from '../providers/openai/discovery.ts';
import { startOpenAiAccountStep } from '../providers/openai/login.ts';
import {
  type NativeLaunch,
  nativeDiscoveryEnvironment,
  prepareCodexHome,
} from '../providers/openai/native-discovery.ts';
import type { Controller } from './controller.ts';

const COOLDOWN_MS = 60_000;
const INTERVAL_MS = 90_000;

type SignIn = {
  state: 'waiting' | 'failed' | 'done';
  url: string | null;
  /** The provider's own words when it refused or ended the sign-in. */
  error: string | null;
  stopped: boolean;
  handle?: { stop: () => void };
  done: Promise<void>;
};
type Held = {
  signIns: Map<string, SignIn>;
  reads: Map<string, { at: number; running?: Promise<void> }>;
  /** What the provider last said about paid use past each account's allowance. */
  credits: Map<string, ReturnType<typeof openAiCreditReading>>;
};
const held = new WeakMap<Controller, Held>();
const heldFor = (controller: Controller): Held => {
  const existing = held.get(controller);
  if (existing) return existing;
  const created: Held = { signIns: new Map(), reads: new Map(), credits: new Map() };
  held.set(controller, created);
  return created;
};

// A second OpenAI account keeps its own Codex home. Each step below runs the client in that home
// and never reads or copies a file from it. The first sign-in's home is the one with no profile.
export class OpenAiConnectionCommands {
  /** The client launch for one home: a connection's own, or the first sign-in's when null. */
  openAiHomeLaunch(
    this: Controller,
    connection: Connection | null,
    directory: string,
  ): NativeLaunch | undefined {
    const profile = this.options.openAiUsageClient?.();
    if (!profile?.facts.available || !profile.client || !profile.environment) return;
    const { CREWKITE_CODEX_PROFILE: _own, ...base } = profile.environment;
    return {
      ...profile.client,
      directory,
      repositoryRoot: this.home,
      environment: connection ? { ...base, CREWKITE_CODEX_PROFILE: connection.profileId } : base,
    };
  }

  /** What one home's client reports about its sign-in. Undefined when it could not be asked. */
  async readOpenAiHome(this: Controller, connection: Connection | null) {
    const directory = mkdtempSync(join(this.home, 'openai-proof-'));
    try {
      const launch = this.openAiHomeLaunch(connection, directory);
      if (!launch) return;
      const { metadata } = await startOpenAiAccountStep(launch, 'read', {
        schedule: this.options.schedule,
        spawn: this.options.openAiUsageSpawn,
      }).result;
      if (!metadata?.success) return;
      return { mode: metadata.mode, identity: metadata.identity ?? null };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * The mode a subscription connection's home is signed in with. A ChatGPT identity the client
   * reports is kept on the connection, so the card can name the account.
   */
  async readOpenAiSubscription(this: Controller, connection: Connection) {
    const read = await this.readOpenAiHome(connection);
    if (!read) return;
    const current = this.store.connection(connection.connectionId);
    const identity = read.identity ?? undefined;
    if (current && read.mode === 'subscription' && identity && identity !== current.identity)
      this.store.transaction(() => this.store.putConnection({ ...current, identity }, this.now()));
    return read.mode;
  }

  /**
   * True only when both homes report an identity and the two match. A client that reports none
   * leaves the check to the person's own label.
   */
  async openAiSameAsPrimary(this: Controller, connection: Connection): Promise<boolean> {
    if (connection.family !== 'openai' || connection.billingMode !== 'subscription') return false;
    const own = await this.readOpenAiHome(connection);
    if (!own?.identity) return false;
    const primary = await this.readOpenAiHome(null);
    return !!primary?.identity && primary.identity === own.identity;
  }

  /**
   * Starts the client's own sign-in in a subscription connection's home and answers once the
   * client names the browser page, or refuses. A refusal, such as "Device limit reached", comes
   * back in the provider's words and nothing retries. The sign-in ends in the browser, and a
   * check of the connection then proves it.
   */
  async signInOpenAiConnection(this: Controller, connection: Connection): Promise<CommandResult> {
    const state = heldFor(this);
    const waiting = state.signIns.get(connection.connectionId);
    if (waiting?.state === 'waiting')
      return {
        outcome: 'already-applied',
        ...(waiting.url ? { next: `Open this page to sign in: ${waiting.url}` } : {}),
      };
    if (this.closed) return { outcome: 'blocked', reason: 'controller-closing' };
    if (connection.billingMode !== 'subscription')
      return {
        outcome: 'blocked',
        reason: 'sign-in-by-key',
        next: 'An API connection signs in with a key. Run its sign-in line in your terminal.',
      };
    const directory = mkdtempSync(join(this.home, 'openai-sign-in-'));
    const launch = this.openAiHomeLaunch(connection, directory);
    if (!launch) {
      rmSync(directory, { recursive: true, force: true });
      return {
        outcome: 'blocked',
        reason: 'openai-client-unavailable',
        next: 'Install the OpenAI client, then press Connect again.',
      };
    }
    prepareCodexHome(nativeDiscoveryEnvironment(launch.environment));
    // This may be another account, so what threads allowed on the connection is dropped first.
    this.store.transaction(() => this.chat().dropGrants(connection.connectionId));
    const finished = Promise.withResolvers<void>();
    const urlNamed = Promise.withResolvers<void>();
    const run: SignIn = {
      state: 'waiting',
      url: null,
      error: null,
      stopped: false,
      done: finished.promise,
    };
    state.signIns.set(connection.connectionId, run);
    void (async () => {
      try {
        const handle = startOpenAiAccountStep(launch, 'sign-in', {
          schedule: this.options.schedule,
          spawn: this.options.openAiUsageSpawn,
          onUrl: (url) => {
            run.url = url;
            urlNamed.resolve();
          },
        });
        run.handle = handle;
        if (run.stopped) handle.stop();
        const outcome = await handle.result;
        const result = outcome.metadata;
        if (!run.stopped && result?.success === true) run.state = 'done';
        else {
          run.state = 'failed';
          run.error = run.stopped
            ? null
            : (result?.error ?? 'The OpenAI client ended the sign-in with no answer.');
        }
      } catch {
        run.state = 'failed';
        run.error = 'The OpenAI client could not run the sign-in.';
      } finally {
        rmSync(directory, { recursive: true, force: true });
        if (run.state === 'done' && !this.closed) {
          this.store.transaction(() => this.chat().dropGrants(connection.connectionId));
          await this.connections()
            .prove(connection.connectionId, true)
            .catch(() => {});
          void this.refreshOpenAiConnectionUsage('connect');
        }
        urlNamed.resolve();
        finished.resolve();
      }
    })();
    await urlNamed.promise;
    if (run.url) return { outcome: 'applied', next: `Open this page to sign in: ${run.url}` };
    if (run.state === 'failed')
      return {
        outcome: 'blocked',
        reason: 'sign-in-refused',
        next: run.error ?? 'The sign-in was stopped.',
      };
    return { outcome: 'applied' };
  }

  /**
   * The provider's words for a sign-in that ended with a refusal, once, so a check that finds
   * the home signed out can say why. Nothing here starts another sign-in.
   */
  openAiSignInRefusal(this: Controller, connectionId: string): string | null {
    const run = heldFor(this).signIns.get(connectionId);
    return run?.state === 'failed' ? run.error : null;
  }

  /** Ends every sign-in that still waits for its browser, as the controller closes. */
  stopOpenAiConnectionSignIns(this: Controller): Promise<void>[] {
    const stopped: Promise<void>[] = [];
    for (const run of heldFor(this).signIns.values()) {
      if (run.state !== 'waiting') continue;
      run.stopped = true;
      run.handle?.stop();
      stopped.push(run.done);
    }
    return stopped;
  }

  /** Ends a waiting sign-in and signs the connection's own home out. */
  async signOutOpenAiConnectionHome(this: Controller, connection: Connection) {
    const state = heldFor(this);
    const run = state.signIns.get(connection.connectionId);
    if (run?.state === 'waiting') {
      run.stopped = true;
      run.handle?.stop();
      await run.done;
    }
    state.signIns.delete(connection.connectionId);
    state.credits.delete(connection.connectionId);
    const directory = mkdtempSync(join(this.home, 'openai-sign-out-'));
    try {
      const launch = this.openAiHomeLaunch(connection, directory);
      if (!launch) return;
      await startOpenAiAccountStep(launch, 'sign-out', {
        schedule: this.options.schedule,
        spawn: this.options.openAiUsageSpawn,
      }).result;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * Reads each ready subscription connection's own quota and writes it to that connection. The
   * read runs in the connection's home and sends no prompt. A read that fails leaves the last
   * reading as it was, and a connection never read has no row.
   */
  refreshOpenAiConnectionUsage(
    this: Controller,
    trigger: 'start' | 'connect' | 'interval' | 'turn',
  ): Promise<void> {
    if (this.closed || !this.options.openAiUsageClient) return Promise.resolve();
    const state = heldFor(this);
    const reads: Promise<void>[] = [];
    for (const connection of this.store.connections()) {
      if (
        connection.family !== 'openai' ||
        connection.billingMode !== 'subscription' ||
        connection.backend !== 'native-client' ||
        connection.readiness !== 'ready'
      )
        continue;
      const last = state.reads.get(connection.connectionId);
      if (last?.running) {
        reads.push(last.running);
        continue;
      }
      const wait = trigger === 'interval' ? INTERVAL_MS : trigger === 'turn' ? COOLDOWN_MS : 0;
      if (last && Date.parse(this.now()) - last.at < wait) continue;
      const entry: { at: number; running?: Promise<void> } = { at: Date.parse(this.now()) };
      entry.running = this.readOpenAiConnectionUsage(connection)
        .catch(() => {})
        .finally(() => {
          entry.running = undefined;
        });
      state.reads.set(connection.connectionId, entry);
      reads.push(entry.running);
    }
    return Promise.all(reads).then(() => {});
  }

  async readOpenAiConnectionUsage(this: Controller, connection: Connection) {
    const directory = mkdtempSync(join(this.home, 'openai-usage-'));
    try {
      const launch = this.openAiHomeLaunch(connection, directory);
      if (!launch) return;
      const read = await readHomeUsage(launch, {
        schedule: this.options.schedule,
        spawn: this.options.openAiUsageSpawn,
      });
      if (!read || this.closed || !this.store.connection(connection.connectionId)) return;
      const readAt = this.now();
      this.store.transaction(() =>
        this.store.putConnectionUsage(
          connection.connectionId,
          connectionUsageWindows(read.windows, readAt),
          readAt,
        ),
      );
      heldFor(this).credits.set(connection.connectionId, read.credits);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
