import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandResult, Connection } from '@crewkite/contracts';
import { defaultSchedule } from '../host/worker.ts';
import { connectionUsageWindows, readHomeUsage } from '../providers/openai/connection-usage.ts';
import { startOpenAiAccountStep } from '../providers/openai/login.ts';
import {
  type NativeLaunch,
  nativeDiscoveryEnvironment,
  prepareCodexHome,
} from '../providers/openai/native-discovery.ts';
import type { Controller } from './controller.ts';

/** How long the client has to name the browser page, or refuse, after a sign-in starts. */
export const SIGN_IN_ANSWER_MS = 20_000;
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
  /** False until the sign-in, and the check that follows it, are over. */
  settled: boolean;
};
type Running = { stop: () => void; result: Promise<unknown> };
type UsageAttempt = {
  at: number;
  epoch: number;
  owner: string | number;
  running?: Promise<void>;
};
type Held = {
  models?: {
    connectionId: string;
    epoch: number;
    owner: string | number;
    sha256: string;
    rows: NonNullable<Awaited<ReturnType<typeof readHomeUsage>>>['models'];
  };
  signIns: Map<string, SignIn>;
  reads: Map<string, UsageAttempt>;
  /** The identity each connection's home last reported, for the duplicate check. */
  identities: Map<string, string | null>;
  /** Every client this file started that has not ended, so closing the controller stops them. */
  running: Set<Running>;
};
const held = new WeakMap<Controller, Held>();
const heldFor = (controller: Controller): Held => {
  const existing = held.get(controller);
  if (existing) return existing;
  const created: Held = {
    signIns: new Map(),
    reads: new Map(),
    identities: new Map(),
    running: new Set(),
  };
  held.set(controller, created);
  return created;
};
const keep = (controller: Controller, handle: Running) => {
  const state = heldFor(controller);
  state.running.add(handle);
  const drop = () => void state.running.delete(handle);
  handle.result.then(drop, drop);
};

// A second OpenAI account keeps its own client home. Each step below runs the client in that home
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
      const handle = startOpenAiAccountStep(launch, 'read', {
        schedule: this.options.schedule,
        spawn: this.options.openAiUsageSpawn,
      });
      keep(this, handle);
      const { metadata } = await handle.result;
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
    const identity = read.mode === 'subscription' ? (read.identity ?? undefined) : undefined;
    heldFor(this).identities.set(connection.connectionId, identity ?? null);
    if (current && identity !== current.identity) {
      const { identity: _old, ...rest } = current;
      this.store.transaction(() =>
        this.store.putConnection({ ...rest, ...(identity ? { identity } : {}) }, this.now()),
      );
    }
    return read.mode;
  }

  /**
   * True only when both homes report an identity and the two match. The connection's identity is
   * the one its home reported in the read that just ran, so only the first sign-in's home is read
   * here. A client that reports none leaves the check to the person's own label.
   */
  async openAiSameAsPrimary(this: Controller, connection: Connection): Promise<boolean> {
    if (connection.family !== 'openai' || connection.billingMode !== 'subscription') return false;
    const own = heldFor(this).identities.get(connection.connectionId);
    return this.connections().comparePrimary('openai', connection.connectionId, own, async () => {
      const status = await this.readOpenAiHome(null);
      return { identity: status?.identity, subscription: status?.mode === 'subscription' };
    });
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
    try {
      prepareCodexHome(nativeDiscoveryEnvironment(launch.environment));
      // This may be another account, so what threads allowed on the connection is dropped first.
      this.store.transaction(() => this.chat().dropGrants(connection.connectionId));
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    const finished = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const run: SignIn = {
      state: 'waiting',
      url: null,
      error: null,
      stopped: false,
      done: finished.promise,
      settled: false,
    };
    state.signIns.set(connection.connectionId, run);
    void (async () => {
      try {
        const handle = startOpenAiAccountStep(launch, 'sign-in', {
          schedule: this.options.schedule,
          spawn: this.options.openAiUsageSpawn,
          onUrl: (url) => {
            run.url = url;
            answered.resolve();
          },
        });
        run.handle = handle;
        keep(this, handle);
        if (run.stopped) handle.stop();
        const outcome = await handle.result;
        const result = outcome.metadata;
        if (!run.stopped && result?.success === true) run.state = 'done';
        else {
          run.state = 'failed';
          run.error = run.stopped
            ? run.error
            : (result?.error ?? 'The OpenAI client ended the sign-in with no answer.');
        }
      } catch {
        run.state = 'failed';
        run.error = 'The OpenAI client could not run the sign-in.';
      } finally {
        rmSync(directory, { recursive: true, force: true });
        answered.resolve();
        if (run.state === 'done' && !this.closed) {
          this.store.transaction(() => this.chat().dropGrants(connection.connectionId));
          await this.connections()
            .prove(connection.connectionId, true)
            .catch(() => {});
          if (!this.closed) void this.refreshOpenAiConnectionUsage('connect');
        }
        run.settled = true;
        finished.resolve();
      }
    })();
    // A client that names no page and refuses nothing does not hold the command.
    const cancel = (this.options.schedule ?? defaultSchedule)(() => {
      if (run.url || run.state !== 'waiting') return;
      run.error = 'The OpenAI client did not answer the sign-in.';
      run.stopped = true;
      run.handle?.stop();
      answered.resolve();
    }, SIGN_IN_ANSWER_MS);
    await answered.promise;
    cancel();
    if (run.url) return { outcome: 'applied', next: `Open this page to sign in: ${run.url}` };
    if (run.state === 'failed' || run.stopped)
      return {
        outcome: 'blocked',
        reason: 'sign-in-refused',
        next: run.error ?? 'The sign-in was stopped.',
      };
    return { outcome: 'applied' };
  }

  /**
   * The provider's words for a sign-in that ended with a refusal, shown once, so a check that
   * finds the home signed out can say why. Nothing here starts another sign-in.
   */
  openAiSignInRefusal(this: Controller, connectionId: string): string | null {
    const state = heldFor(this);
    const run = state.signIns.get(connectionId);
    if (run?.state !== 'failed') return null;
    state.signIns.delete(connectionId);
    return run.error;
  }

  /** Ends a sign-in that still waits for its browser, as Disconnect asks. */
  stopOpenAiConnectionSignIn(this: Controller, connectionId: string) {
    const run = heldFor(this).signIns.get(connectionId);
    if (run?.state !== 'waiting') return;
    run.stopped = true;
    run.handle?.stop();
  }

  /**
   * Stops every client this file started and waits for each sign-in and the check after it, as
   * the controller closes.
   */
  stopOpenAiConnectionWork(this: Controller): Promise<unknown>[] {
    const state = heldFor(this);
    const ended: Promise<unknown>[] = [];
    for (const run of state.signIns.values()) {
      if (run.state === 'waiting') run.stopped = true;
      if (!run.settled) ended.push(run.done);
    }
    for (const handle of state.running) {
      handle.stop();
      ended.push(handle.result);
    }
    return ended;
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
    state.identities.delete(connection.connectionId);
    const directory = mkdtempSync(join(this.home, 'openai-sign-out-'));
    try {
      const launch = this.openAiHomeLaunch(connection, directory);
      if (!launch) return;
      const handle = startOpenAiAccountStep(launch, 'sign-out', {
        schedule: this.options.schedule,
        spawn: this.options.openAiUsageSpawn,
      });
      keep(this, handle);
      await handle.result;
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
    /** Only these connections, such as the one a turn ran on. Undefined reads every ready one. */
    only?: readonly string[],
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
      if (only && !only.includes(connection.connectionId)) continue;
      const last = state.reads.get(connection.connectionId);
      const epoch = this.store.signInEpoch(connection.connectionId);
      const owner = this.store.usageOwner(connection);
      const sameAccount = last?.epoch === epoch && last.owner === owner;
      if (last?.running) {
        // A new sign-in gets its own read after the old client releases the folder.
        reads.push(
          sameAccount
            ? last.running
            : last.running.then(() =>
                this.refreshOpenAiConnectionUsage('connect', [connection.connectionId]),
              ),
        );
        continue;
      }
      const wait = trigger === 'interval' ? INTERVAL_MS : trigger === 'turn' ? COOLDOWN_MS : 0;
      if (sameAccount && Date.parse(this.now()) - last.at < wait) continue;
      const entry: UsageAttempt = {
        at: Date.parse(this.now()),
        epoch,
        owner,
      };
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

  /** A different account or client must finish its own read before the picker offers models. */
  secondOpenAiList(this: Controller, sha256: string | undefined) {
    const found = held.get(this)?.models;
    if (!found || found.sha256 !== sha256) return;
    const current = this.store.connection(found.connectionId);
    if (
      current?.readiness !== 'ready' ||
      this.store.signInEpoch(found.connectionId) !== found.epoch ||
      this.store.usageOwner(current) !== found.owner
    )
      return;
    return { connectionId: found.connectionId, models: found.rows };
  }

  async readOpenAiConnectionUsage(this: Controller, connection: Connection) {
    const epoch = this.store.signInEpoch(connection.connectionId);
    const directory = mkdtempSync(join(this.home, 'openai-usage-'));
    try {
      const launch = this.openAiHomeLaunch(connection, directory);
      if (!launch) return;
      const read = await readHomeUsage(launch, {
        schedule: this.options.schedule,
        spawn: this.options.openAiUsageSpawn,
        onHandle: (handle) => keep(this, handle),
      });
      if (!read || this.closed) return;
      const current = this.store.connection(connection.connectionId);
      if (
        current?.readiness !== 'ready' ||
        this.store.usageOwner(current) !== this.store.usageOwner(connection) ||
        this.store.signInEpoch(connection.connectionId) !== epoch
      )
        return;
      const readAt = this.now();
      this.store.transaction(() => {
        this.store.putConnectionUsage(
          connection.connectionId,
          connectionUsageWindows(read.windows, readAt),
          readAt,
          read.credits && { ...read.credits, observedAt: readAt },
        );
      });
      heldFor(this).models = {
        connectionId: connection.connectionId,
        epoch,
        owner: this.store.usageOwner(current),
        sha256: launch.sha256,
        rows: read.models,
      };
      this.clientCardChanged('openai');
      // A turn on this account closes its usage pair on this reading, whatever read asked for it.
      this.sweepTurnUsage();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
