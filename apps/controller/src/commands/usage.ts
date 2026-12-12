import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  type Artifact,
  type Attempt,
  type ChatFamily,
  ChatFamilySchema,
  type Command,
  type CommandResult,
  CommandResultSchema,
  CommandSchema,
  canonicalJson,
  FamilySchema,
  NativeProfileSchema,
  type Observation,
  ObservationSchema,
  type ProviderConnections,
  type Route,
  RouteSchema,
  type Task,
  UsageReaderSchema,
} from '@crewkite/contracts';
import { hashCanonical } from '@crewkite/contracts/hash';
import type { z } from 'zod';
import { forgetProbes } from '../providers/anthropic/client-probe.ts';
import { AnthropicUsageRefresh } from '../providers/anthropic/usage-refresh.ts';
import {
  type ClientFamily,
  clientFetchBase,
  forgetClientReads,
} from '../providers/client-versions.ts';
import {
  GoogleWriterError,
  googleUsageObservations,
  startGoogleUsage,
} from '../providers/google/native-writer.ts';
import {
  type GoogleUsageClientResolution,
  googleUsageDescriptor,
  resolveGoogleUsageClient,
} from '../providers/google/profile.ts';
import { clearDeviceRefusals } from '../providers/managed-client.ts';
import { OpenAiDiscovery, openAiCreditReading } from '../providers/openai/discovery.ts';
import { startOpenAiAccountStep } from '../providers/openai/login.ts';
import { startNativeSession } from '../providers/openai/native-discovery.ts';
import {
  type NativeProfileResolution,
  unavailableNativeProfile,
} from '../providers/openai/profile.ts';
import { readCheckedXaiUsage, xaiUsageUnchanged } from '../providers/xai/usage.ts';
import { deriveWindow } from '../usage/index.ts';
import type { Controller } from './controller.ts';
import { googleTermsAcknowledged } from './google-terms.ts';
import { removeUsageDirectory } from './google-usage-sweep.ts';
import {
  OpenAiUsageReadSchema,
  ProviderUsageBatchSchema,
  ProviderUsageDraftSchema,
} from './schemas.ts';

// The OpenAI reader's client, resolved before an ObserveUsage command opens its transaction. A
// version read can take seconds, and it never runs while the database is locked.
const preparedUsage = new WeakMap<
  Controller,
  { key: string; openai?: ReturnType<UsageCommands['openAiUsageInputs']> }
>();

// Controllers with an OpenAI retry chain waiting. A connect during the chain reads once and leaves
// the retries to the chain.
const retrying = new WeakSet<Controller>();

// The server checks every ten seconds whether a timed quota read is due. OpenAI and Google read
// once this long after the last attempt, so the rail stays near current between turns. A failed
// attempt counts too, so a reader that keeps failing never reads faster than this.
export const INTERVAL_READ_MS = 90_000;
// A read at start, connect or Refresh waits this long after the last attempt.
const READ_COOLDOWN_MS = 60_000;

// Usage readers and the provider usage observations that admission reads.
export class UsageCommands {
  anthropicUsage(this: Controller) {
    this.anthropicUsageRuntime ??= new AnthropicUsageRefresh({
      store: this.store,
      artifacts: this.artifacts,
      home: this.home,
      now: this.now,
      artifactId: () => this.id('art'),
      resolve: () => this.anthropicChatProfile(),
      client: () =>
        this.options.chatClients?.anthropic ? this.chatClientFor('anthropic').status : undefined,
      blocked: () => {
        // Sign out ends every read of the family, so the periodic and post-turn reads stop too.
        if (this.store.signedOut('anthropic')) return 'anthropic-connect-required';
        const connection = this.nativeConnections().status();
        if (connection.state === 'unknown') return 'anthropic-connection-ownership-unknown';
        if (connection.state === 'checking') return 'anthropic-connection-ownership-pending';
        if (connection.state === 'signed-out') return 'anthropic-sign-in-required';
        if (
          this.store.intents().some((intent) => {
            if (intent.state === 'stopped') return false;
            const route = this.store.get<Route>('route', intent.route_id);
            return !route || (route.family === 'anthropic' && !route.fake);
          })
        )
          return 'anthropic-task-active';
      },
      // The status resolves the client, so it is read before the event's transaction opens.
      changed: () => {
        const status = this.anthropicUsage().status();
        this.store.transaction(() => this.event('usage.reader-updated', null, 0, status));
      },
      schedule: this.options.schedule,
      reader: this.options.anthropicUsageReader,
    });
    return this.anthropicUsageRuntime;
  }

  /**
   * The Anthropic client the quota reader and the sign-in check run: the chat client found by
   * version range, or the writer profile the controller was built with when it has no chat
   * resolver. A build the range refuses stays refused here too.
   */
  anthropicChatProfile(this: Controller): NativeProfileResolution {
    const fixed = this.profileFor('anthropic-file-v1');
    if (!this.options.chatClients?.anthropic) return fixed;
    return (
      this.chatClientFor('anthropic').profile ?? {
        facts: NativeProfileSchema.parse({
          ...fixed.facts,
          available: false,
          reason: 'client-unavailable',
        }),
      }
    );
  }

  googleUsageReader(this: Controller) {
    const reader = this.store.googleUsageReader();
    return UsageReaderSchema.parse({
      id: googleUsageDescriptor.id,
      family: 'google',
      clientVersion: this.usageResolution.status?.version ?? googleUsageDescriptor.clientVersion,
      available: this.usageResolution.available,
      reason: this.usageResolution.reason,
      ...(this.usageResolution.status ? { client: this.usageResolution.status } : {}),
      lastObservedAt: reader.last_observed_at,
      lastAttemptAt: reader.last_attempt_at,
    });
  }

  /**
   * Check again on a provider card: forget what was read about the family's client files and
   * resolve them afresh. Nothing launches beyond each client's own version and help flags. A copy
   * on the device that failed the compatibility check is checked again too. The card's fetch
   * action sends the same command with `fetch`, which also fetches when no copy is on the device.
   * The reason says whether a fetch started, so the card claims none that did not. Check again
   * also forgets how the last fetch ended and which copies a writer refused, so the card offers
   * the fetch again and the writers try the copy again.
   */
  checkProviderClient(this: Controller, family: ClientFamily, fetch = false): CommandResult {
    forgetClientReads(family);
    try {
      if (family === 'google') {
        // The chat agent is found apart from the quota client: a scan for signed agents, a fetch
        // of a newer published one, and a check of any newer copy in the background.
        void this.refreshGoogleAgents(true);
        this.usageResolution = this.options.googleUsageClient?.() ?? resolveGoogleUsageClient();
        const status = this.usageResolution.status;
        return status
          ? { outcome: 'applied', next: status.message }
          : { outcome: 'applied', reason: this.usageResolution.reason };
      }
      clearDeviceRefusals(this.options.managedClients?.root ?? null, family);
      this.forgetFetchEnd(family);
      if (family === 'anthropic') forgetProbes();
      if (family === 'openai') {
        this.writerRefusals.clear();
        this.options.openAiUsageClient?.();
      }
      const status = this.chatClientFor(family).status;
      const fetching = this.fetchNewerClient(family, clientFetchBase(family, status, fetch));
      return {
        outcome: 'applied',
        next: status.message,
        ...(fetching ? { reason: `client-fetch-${fetching}` } : {}),
      };
    } catch {
      return { outcome: 'blocked', reason: 'client-check-failed' };
    }
  }

  /** The OpenAI reader's profile and client status. This is the part that resolves. */
  openAiUsageInputs(this: Controller) {
    let resolved: NativeProfileResolution | undefined;
    try {
      resolved = this.options.openAiUsageClient?.();
    } catch {}
    return {
      profile: resolved?.facts.family === 'openai' ? resolved : unavailableNativeProfile(),
      client: this.options.chatClients?.openai ? this.chatClientFor('openai').status : undefined,
    };
  }

  openAiUsageReader(this: Controller, inputs = this.openAiUsageInputs()) {
    const profile = inputs.profile;
    const facts = profile.facts;
    if (facts.family !== 'openai') throw Error('The usage reader requires an OpenAI profile.');
    const state = this.openAiUsageState();
    return UsageReaderSchema.parse({
      id: 'openai-usage-v1',
      family: 'openai',
      clientVersion: facts.clientVersion,
      available: profile.facts.available,
      reason: profile.facts.available ? 'available' : profile.facts.reason,
      ...(inputs.client ? { client: inputs.client } : {}),
      readState: state?.state ?? 'idle',
      readReason: state?.reason ?? null,
      lastRequest: state?.lastRequest ?? null,
      lastAttemptAt: state?.attemptedAt ?? null,
      lastObservedAt: state?.lastObservedAt ?? null,
    });
  }

  refreshUsage(this: Controller, trigger: 'start' | 'connect' | 'interval'): Promise<void> {
    const reads = {
      // Each second OpenAI account reads its own quota in its own home.
      openaiAccounts: this.refreshOpenAiConnectionUsage(trigger),
      google: this.refreshGoogleUsage(trigger),
      openai:
        trigger === 'start' && this.store.hasConnectedOnce('openai')
          ? this.reconnectOpenAiAtLaunch()
          : this.refreshOpenAiUsageWithRetry(trigger),
      // The Anthropic gauge reads once at start, from the client's own sign-in, once the person
      // connected Anthropic on this device. Turns and the card's Refresh read it after that.
      anthropic:
        trigger === 'start' && this.store.hasConnectedOnce('anthropic')
          ? this.checkAnthropicAtLaunch().then(() =>
              this.anthropicUsage().refreshWhenDue(this.id('cmd')),
            )
          : undefined,
    };
    if (trigger === 'start') {
      // A schedule start waits for these, since a read asked for while one of them runs can
      // return with nothing, and a family can read as not connected until its launch connect
      // ends. Local has no read: its launch is the reconnect the desktop sends once it attaches.
      const launch = {
        ...reads,
        google: this.googleLaunch(reads.google),
        local: this.connectLog.mode('local') === 'auto' ? this.localLaunch.promise : undefined,
        xai: this.refreshXaiUsage(),
      };
      for (const family of ChatFamilySchema.options) {
        const read = Promise.resolve(launch[family])
          .catch(() => {})
          .finally(() => {
            if (this.launchReads.get(family) === read) this.launchReads.delete(family);
          });
        this.launchReads.set(family, read);
      }
    }
    return Promise.allSettled(Object.values(reads)).then(() => {});
  }

  /**
   * Google's launch: its start read and the launch scan and setup, then any agent work, setup
   * step or usage read running once those end, including one they started. Google reads nothing
   * while its setup or a scan runs, so its first reading after launch follows all of them.
   */
  async googleLaunch(this: Controller, read: unknown): Promise<void> {
    await Promise.allSettled([read, this.googleAcpPreparation]);
    // The agent work stays set once it ends, so each piece of work is waited for once.
    const seen = new Set<unknown>();
    for (;;) {
      const busy = [this.googleAgentWork, this.acpSetupRuntime?.promise, this.usageRead?.promise];
      const left = busy.filter((work) => work && !seen.has(work));
      if (this.closed || !left.length) return;
      for (const work of left) seen.add(work);
      await Promise.allSettled(left);
    }
  }

  /**
   * OpenAI reconnects at launch through its quota read, with the sign-in the client keeps in
   * CrewKite's home. A read that brings in a reading, after its retries, is the connect.
   */
  async reconnectOpenAiAtLaunch(this: Controller): Promise<void> {
    this.connectLog.begin('openai', 'auto');
    try {
      await this.refreshOpenAiUsageWithRetry('start');
    } finally {
      let reason: string | null = 'unreadable-state';
      try {
        reason = this.openAiUsageState()?.reason ?? 'no-read';
      } catch {}
      if (reason === 'observed') this.connectLog.ok('openai');
      else this.connectLog.failed('openai', reason);
    }
  }

  /**
   * A read at start or connect runs while the rest of launch competes for the same seconds: the
   * chat catalog read, the first workspace reads and the other quota reads. A read that ends with
   * no reading, for any reason, runs again 5 s later and once more 30 s after that, so the rail
   * does not open on "unknown" until the person presses Refresh. The interval read keeps its own
   * cooldown. One retry chain runs at a time.
   */
  async refreshOpenAiUsageWithRetry(
    this: Controller,
    trigger: 'start' | 'connect' | 'interval',
  ): Promise<void> {
    await this.refreshOpenAiUsage(trigger);
    if (trigger === 'interval' || retrying.has(this)) return;
    const schedule =
      this.options.schedule ??
      ((run: () => void, ms: number) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      });
    retrying.add(this);
    try {
      for (const delay of [5000, 30000]) {
        if (this.closed) return;
        let state: ReturnType<Controller['openAiUsageState']>;
        try {
          state = this.openAiUsageState();
        } catch {
          return;
        }
        // A read that is unknown, still running or never started has nothing to retry.
        if (state?.state !== 'quiescent' || state.reason === 'observed') return;
        await new Promise<void>((resolve) => schedule(resolve, delay));
        await this.openAiModelReadSettled();
        if (!this.closed) await this.refreshOpenAiUsage('retry');
      }
    } finally {
      retrying.delete(this);
    }
  }

  /** What the provider cards need to know about connecting on this device. */
  providerConnections(this: Controller): ProviderConnections {
    const signIn = this.openAiSignIn;
    return {
      connectedOnce: FamilySchema.options.filter((family) => this.store.hasConnectedOnce(family)),
      openAiSignIn: {
        state: signIn?.state ?? 'idle',
        url: signIn?.state === 'waiting' ? signIn.url : null,
      },
    };
  }

  /**
   * A model read found that CrewKite's own client home has no OpenAI sign-in. OpenAI's connection
   * ends where Sign out leaves it, so the card and the rail offer Connect, and the launch reads
   * stop until the person connects again. `alongside` saves the read in the same transaction. A
   * refused account on the quota read keeps the connection and its timed reads. The next sign-in
   * may be another account, so the usage epoch moves on as a sign-out moves it.
   */
  openAiSignInEnded(this: Controller, alongside: () => void) {
    this.store.transaction(() => {
      this.signedOutNow('openai');
      alongside();
    });
    this.openAiAccountChanged();
  }

  /**
   * Where every sign-out leaves a family, inside the caller's transaction. A send and a launch on
   * it are refused until Connect, and what threads allowed on it is dropped, so a sign-in
   * after it, maybe to another account, asks again. The usage epoch moves on with it.
   */
  signedOutNow(this: Controller, family: 'openai' | 'anthropic' | 'google') {
    this.store.forgetConnectedOnce(family);
    this.store.markSignedOut(family, this.now());
    this.chat().dropGrants(family);
  }

  private openAiAccountChanged(this: Controller) {
    try {
      const status = this.openAiUsageReader();
      this.store.transaction(() => this.event('usage.reader-updated', null, 0, status));
    } catch {}
  }

  /**
   * Starts the sign-in of CrewKite's own OpenAI client home and answers at once. The browser page shows
   * in the workspace state when the client names it, and the card opens it. A sign-in that ends
   * well connects OpenAI on this device. A second press while one waits changes nothing.
   */
  signInOpenAi(
    this: Controller,
    command: Extract<Command, { command: 'SignInOpenAi' }>,
  ): CommandResult {
    if (command.expectedRevision !== 0) return { outcome: 'stale-revision', revision: 0 };
    if (this.closed) return { outcome: 'blocked', reason: 'controller-closing' };
    if (this.openAiSignIn?.state === 'waiting') return { outcome: 'already-applied' };
    let profile: NativeProfileResolution | undefined;
    try {
      profile = this.options.openAiUsageClient?.();
    } catch {}
    if (!profile?.facts.available || !profile.client || !profile.environment) {
      // Connect gives the same reason and fix as the card's client line.
      let next = 'Install the OpenAI client, then press Connect again.';
      try {
        if (this.options.chatClients?.openai) next = this.chatClientFor('openai').status.message;
      } catch {}
      return { outcome: 'blocked', reason: 'openai-client-unavailable', next };
    }
    // A new sign-in may be another account, so what threads allowed on it is dropped first.
    this.store.transaction(() => this.chat().dropGrants('openai'));
    let directory: string;
    try {
      directory = mkdtempSync(join(this.home, 'openai-sign-in-'));
    } catch {
      return { outcome: 'blocked', reason: 'openai-sign-in-storage-failed' };
    }
    const completion = Promise.withResolvers<void>();
    const runtime: NonNullable<Controller['openAiSignIn']> = {
      key: command.key,
      state: 'waiting',
      url: null,
      stopped: false,
      done: completion.promise,
    };
    this.openAiSignIn = runtime;
    this.connectLog.begin('openai', 'manual');
    void (async () => {
      let success = false;
      try {
        const handle = startOpenAiAccountStep(
          {
            ...(profile.client as NonNullable<NativeProfileResolution['client']>),
            directory,
            repositoryRoot: this.home,
            environment: profile.environment as NodeJS.ProcessEnv,
          },
          'sign-in',
          {
            schedule: this.options.schedule,
            spawn: this.options.openAiUsageSpawn,
            onUrl: (url) => {
              if (this.openAiSignIn !== runtime) return;
              runtime.url = url;
              this.openAiAccountChanged();
            },
          },
        );
        runtime.handle = handle;
        if (runtime.stopped) handle.stop();
        const outcome = await handle.result;
        success = !runtime.stopped && outcome.metadata?.success === true;
      } catch {
      } finally {
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch {}
        if (this.openAiSignIn === runtime) {
          if (success || runtime.stopped) this.openAiSignIn = undefined;
          else {
            runtime.state = 'failed';
            runtime.url = null;
          }
        }
        // A turn launched while the login waited still ran on the old account, so what threads
        // allowed on it is dropped again before the new account connects.
        if (success && !this.closed) this.store.transaction(() => this.chat().dropGrants('openai'));
        if (success) this.connectedNow('openai');
        if (success) this.connectLog.ok('openai');
        else
          this.connectLog.failed('openai', runtime.stopped ? 'sign-in-stopped' : 'sign-in-failed');
        this.openAiAccountChanged();
        completion.resolve();
      }
    })();
    return { outcome: 'applied' };
  }

  /**
   * Signs CrewKite's own OpenAI client home out and ends a sign-in that still waits. OpenAI stops
   * reconnecting at launch at once. The client removes its own sign-in in the background.
   */
  signOutOpenAi(
    this: Controller,
    command: Extract<Command, { command: 'SignOutOpenAi' }>,
  ): CommandResult {
    if (command.expectedRevision !== 0) return { outcome: 'stale-revision', revision: 0 };
    const waiting = this.openAiSignIn;
    if (waiting?.state === 'waiting') {
      waiting.stopped = true;
      waiting.handle?.stop();
    }
    this.openAiSignIn = undefined;
    this.store.transaction(() => this.signedOutNow('openai'));
    let profile: NativeProfileResolution | undefined;
    try {
      profile = this.options.openAiUsageClient?.();
    } catch {}
    if (profile?.facts.available && profile.client && profile.environment) {
      const directory = mkdtempSync(join(this.home, 'openai-sign-out-'));
      void (async () => {
        try {
          await (waiting?.done ?? Promise.resolve());
          const handle = startOpenAiAccountStep(
            {
              ...(profile.client as NonNullable<NativeProfileResolution['client']>),
              directory,
              repositoryRoot: this.home,
              environment: profile.environment as NodeJS.ProcessEnv,
            },
            'sign-out',
            { schedule: this.options.schedule, spawn: this.options.openAiUsageSpawn },
          );
          await handle.result;
        } catch {
        } finally {
          try {
            rmSync(directory, { recursive: true, force: true });
          } catch {}
          this.openAiAccountChanged();
        }
      })();
    }
    this.openAiAccountChanged();
    return { outcome: 'applied' };
  }

  /**
   * Ends CrewKite's connection to Anthropic or Google. The sign-in for both lives in the person's
   * own home, so no client file and no sign-in is touched. The family drops out of the catalog,
   * its launch, periodic and post-turn reads stop, and a send on it is refused until Connect
   * runs. A turn already running is not stopped. A Google step that still runs holds the setup,
   * so Sign out waits for it. Grok's Sign out marks the preview not connected, so sends on it are
   * refused until Connect. It does not run `grok logout`, and the client stays signed in.
   */
  signOutProvider(
    this: Controller,
    command: Extract<Command, { command: 'SignOutProvider' }>,
  ): CommandResult {
    if (command.expectedRevision !== 0) return { outcome: 'stale-revision', revision: 0 };
    const { family } = command.payload;
    if (family === 'xai') {
      this.store.transaction(() => {
        const current = this.store.xaiSetup();
        if (!current.connected) return;
        this.store.putXaiSetup({
          ...current,
          connected: false,
          usage: null,
          revision: current.revision + 1,
        });
      });
      return { outcome: 'applied' };
    }
    if (family === 'google' && this.store.googleAcpSetup().operationId)
      return {
        outcome: 'blocked',
        reason: 'google-step-running',
        next: 'A Google setup step is still running. Cancel it or wait for it, then sign out.',
      };
    this.store.transaction(() => this.signedOutNow(family));
    return { outcome: 'applied' };
  }

  openAiUsageState(this: Controller) {
    if (!this.store.receipt('usage-reader:openai')) return null;
    return OpenAiUsageReadSchema.parse(this.nativeRecord('usage-reader:openai', 4096).value);
  }

  saveOpenAiUsage(this: Controller, value: z.infer<typeof OpenAiUsageReadSchema>) {
    const artifact = this.nativeArtifact(OpenAiUsageReadSchema.parse(value));
    this.store.db.prepare('DELETE FROM receipts WHERE command_key=?').run('usage-reader:openai');
    this.store.saveReceipt('usage-reader:openai', artifact.hash, 'local-owner', {
      outcome: 'applied',
      entity: artifact,
    });
  }

  openAiUsageBlocker(this: Controller, routeId: string | Route) {
    const route = typeof routeId === 'string' ? this.store.get<Route>('route', routeId) : routeId;
    if (route?.family === 'anthropic' && !route.fake) return this.anthropicUsage().blocker();
    if (route?.family !== 'openai' || route.fake) return;
    try {
      const state = this.openAiUsageState();
      if (state?.state === 'unknown') return 'openai-metadata-ownership-unknown';
      if (state && state.state !== 'quiescent') return 'openai-metadata-ownership-pending';
    } catch {
      return 'openai-metadata-ownership-unknown';
    }
  }

  refreshOpenAiUsage(
    this: Controller,
    // turn: a turn on the family settled. It keeps the 60 second cooldown, without the interval's
    // longer wait, so a usage stop reads what the turn spent (ADR 0069).
    trigger: 'start' | 'connect' | 'interval' | 'retry' | 'manual' | 'turn',
    commandId?: string,
  ): Promise<void> | undefined {
    try {
      if (this.closed || !this.options.openAiUsageClient) return;
      // Only the person's own read connects OpenAI. Until then nothing starts the client on its own.
      if (trigger !== 'manual' && !this.store.hasConnectedOnce('openai')) return;
      if (this.openAiUsageRead) return this.openAiUsageRead.done;
      const profile = this.options.openAiUsageClient();
      if (
        !profile.facts.available ||
        profile.facts.family !== 'openai' ||
        !profile.client ||
        !profile.environment ||
        !profile.locationHash
      )
        return;
      const client = profile.client;
      const environment = profile.environment;
      const profileHash = hashCanonical({
        facts: profile.facts,
        client: profile.client,
        locationHash: profile.locationHash,
      });
      const attemptedAt = this.now();
      const previous = this.openAiUsageState();
      // A retry, or a connect after a read that published nothing, skips the cooldown. The cooldown
      // spaces out reads that worked, and an unread gauge is what the person sees otherwise.
      const unread = previous?.reason !== 'observed';
      if (
        previous &&
        (previous.state !== 'quiescent' ||
          (trigger !== 'retry' &&
            !(trigger === 'connect' && unread) &&
            Date.parse(attemptedAt) - Date.parse(previous.attemptedAt) <
              (trigger === 'interval' ? INTERVAL_READ_MS : READ_COOLDOWN_MS)))
      )
        return;
      if (
        this.store.intents().some((intent) => {
          if (intent.state === 'stopped') return false;
          const route = this.store.get<Route>('route', intent.route_id);
          return !route || (route.family === 'openai' && !route.fake);
        })
      )
        return;
      const readerRoute = this.store.transaction(() => {
        const receipt = this.store.receipt('usage-route:openai');
        if (receipt) {
          const route = RouteSchema.parse(this.nativeRecord('usage-route:openai', 4096).value);
          if (
            hashCanonical(this.store.get<Route>('route', route.id)) !== hashCanonical(route) ||
            route.family !== 'openai' ||
            route.fake ||
            route.qualified
          )
            throw Error('usage-route-changed');
          return route;
        } else {
          const route = RouteSchema.parse({
            id: this.id('rte'),
            family: 'openai',
            displayName: 'OpenAI usage reader',
            model: 'unknown',
            effort: { requested: 'unknown', effective: 'unknown', supported: [] },
            billing: 'included',
            qualified: false,
            fake: false,
          });
          this.store.put('route', route.id, 0, route);
          const artifact = this.nativeArtifact(route);
          this.store.saveReceipt('usage-route:openai', artifact.hash, 'local-owner', {
            outcome: 'applied',
            entity: artifact,
          });
          return route;
        }
      });
      if (trigger === 'connect') {
        const windows = this.store
          .list<Observation>('window')
          .filter((value) => value.routeId === readerRoute.id && value.source === 'client');
        if (
          windows.length &&
          windows.every(
            (value) =>
              value.confidence === 'reported' &&
              value.remaining !== null &&
              deriveWindow(value, { nowMs: Date.parse(attemptedAt), maxAgeMs: 300000 }).state ===
                'fresh',
          )
        )
          return;
      }
      const state = OpenAiUsageReadSchema.parse({
        id: this.id('cmd'),
        state: 'intent',
        attemptedAt,
        profileHash,
        groups: [],
        reason: null,
        lastRequest: null,
        lastObservedAt: previous?.lastObservedAt ?? null,
        credits: previous?.credits ?? null,
        ...(commandId ? { commandId } : {}),
      });
      this.store.transaction(() => this.saveOpenAiUsage(state));
      const completion = Promise.withResolvers<void>();
      const runtime = {
        id: state.id,
        stopped: false,
        done: completion.promise,
        handle: undefined as { stop: () => void } | undefined,
      };
      this.openAiUsageRead = runtime;
      void (async () => {
        let invoked = false;
        const reports: { value: unknown; prior: ReadonlyMap<string, Observation> }[] = [];
        let reportBytes = 0;
        let credits: ReturnType<typeof openAiCreditReading> = null;
        const current = () => {
          const saved = this.openAiUsageState();
          // This runs inside transactions too, so it takes only a version already read. A client
          // file that changed since then reads as unreadable and revokes the read.
          const currentProfile = this.options.openAiUsageClient?.({ cachedOnly: true });
          if (
            this.closed ||
            runtime.stopped ||
            this.openAiUsageRead !== runtime ||
            saved?.id !== state.id ||
            saved.profileHash !== state.profileHash ||
            saved.attemptedAt !== state.attemptedAt ||
            hashCanonical(saved.groups) !== hashCanonical(state.groups) ||
            !['intent', 'owned'].includes(saved.state) ||
            !currentProfile ||
            hashCanonical({
              facts: currentProfile.facts,
              client: currentProfile.client,
              locationHash: currentProfile.locationHash,
            }) !== profileHash ||
            hashCanonical(this.store.get<Route>('route', readerRoute.id)) !==
              hashCanonical(readerRoute)
          )
            throw Error('usage-read-revoked');
        };
        // The read's private client home holds its config copy and logs. Nothing reads it after
        // the read settles, and one was left behind for every read.
        let directory: string | undefined;
        try {
          current();
          directory = mkdtempSync(join(this.home, 'openai-usage-'));
          const onUsage = this.providerUsageAdapter(readerRoute.id, (value, prior) => {
            current();
            const bytes = Buffer.byteLength(canonicalJson({ value, prior: [...prior.values()] }));
            if (reports.length >= 32 || reportBytes + bytes > 32768) return false;
            reports.push({ value, prior: new Map(prior) });
            reportBytes += bytes;
            return true;
          });
          const options = {
            timeoutMs: 20000,
            schedule: this.options.schedule,
            spawn: this.options.openAiUsageSpawn,
            lifecycle: {
              beforePhase: () => current(),
              owned: (_phase: unknown, group: number) => {
                this.store.transaction(() => {
                  current();
                  state.groups.push(group);
                  state.state = 'owned';
                  this.saveOpenAiUsage(state);
                });
              },
              quiescent: () => {},
            },
          };
          // The session runs two launches, the features preflight and the app-server, each with its
          // own window. Publication has to land inside both.
          const deadline = performance.now() + 2 * options.timeoutMs;
          const wallDeadline = Date.parse(this.now()) + 2 * options.timeoutMs;
          invoked = true;
          const handle = startNativeSession(
            {
              ...client,
              directory,
              repositoryRoot: this.home,
              environment,
            },
            options,
            (remaining) =>
              new OpenAiDiscovery({
                now: () => performance.now(),
                timeoutMs: remaining,
                readConfiguration: true,
                configurationDirectory: directory,
                onUsage: (usage) => {
                  credits = openAiCreditReading(usage) ?? credits;
                  onUsage(usage);
                },
              }),
          );
          runtime.handle = handle;
          if (runtime.stopped || this.closed) handle.stop();
          const outcome = await handle.result;
          const known = outcome.quiescent && state.groups.length > 0;
          // Usage follows the supported account check. A later protocol refusal
          // cannot grant authority or erase that validated read. Cancellation revokes it.
          let published = false;
          if (
            known &&
            performance.now() < deadline &&
            Date.parse(this.now()) < wallDeadline &&
            (outcome.reason === null || outcome.reason === 'protocol')
          ) {
            const publicationCurrent = () => {
              current();
              if (performance.now() >= deadline || Date.parse(this.now()) >= wallDeadline)
                throw Error('usage-read-deadline');
            };
            for (const report of reports)
              published =
                this.storeProviderUsage(
                  readerRoute.id,
                  report.value,
                  publicationCurrent,
                  report.prior,
                ) || published;
          }
          this.store.transaction(() =>
            this.saveOpenAiUsage({
              ...state,
              state: known ? 'quiescent' : 'unknown',
              reason: !known
                ? 'ownership-unknown'
                : published
                  ? 'observed'
                  : (outcome.reason ?? 'no-observations'),
              lastRequest: outcome.lastRequest,
              lastObservedAt: published ? this.now() : state.lastObservedAt,
              credits:
                published && credits ? { ...credits, observedAt: this.now() } : state.credits,
            }),
          );
        } catch {
          try {
            this.store.transaction(() =>
              this.saveOpenAiUsage({
                ...state,
                state: invoked ? 'unknown' : 'quiescent',
                reason: 'read-failed',
              }),
            );
          } catch {}
        } finally {
          try {
            if (directory) rmSync(directory, { recursive: true, force: true });
          } catch {}
          if (this.openAiUsageRead === runtime) this.openAiUsageRead = undefined;
          completion.resolve();
        }
      })();
      return runtime.done;
    } catch {
      return;
    }
  }

  /**
   * The read after a turn on the family settled, or the read already running, or undefined when
   * none starts: inside the cooldown, signed out, or Local. A usage stop waits on it (ADR 0069).
   * With `primary` false the first sign-in is not read, and only an OpenAI second account the
   * thread runs on is.
   */
  readAfterTurn(
    this: Controller,
    family: ChatFamily,
    taskId?: string,
    primary = true,
  ): Promise<unknown> | undefined {
    if (family === 'openai') {
      // A turn on a second account reads that account alone. A turn with none leaves them be.
      const accounts = taskId
        ? this.store
            .connectionAssignments(taskId)
            .filter((assignment) => assignment.family === 'openai')
            .map((assignment) => assignment.connectionId)
        : [];
      const own = accounts.length ? this.refreshOpenAiConnectionUsage('turn', accounts) : undefined;
      return primary ? Promise.all([this.refreshOpenAiUsage('turn'), own]) : own;
    }
    if (!primary) return undefined;
    if (family === 'anthropic') return this.anthropicUsage().refreshWhenDue(this.id('cmd'));
    if (family === 'google') return this.refreshGoogleUsage('turn');
    if (family === 'xai') return this.refreshXaiUsage();
    return undefined;
  }

  /**
   * The plan limit from `grok usage --json`, on launch and after a turn. The command names no
   * model and sends no prompt. A missing report clears the saved reading.
   */
  refreshXaiUsage(this: Controller): Promise<void> {
    if (this.closed) return Promise.resolve();
    const setup = this.store.xaiSetup();
    if (!setup.connected || !setup.client) return Promise.resolve();
    if (this.xaiUsageRead) return this.xaiUsageRead;
    const read = (async () => {
      const usage = await readCheckedXaiUsage({
        setup,
        proved: this.xaiProofMatches(setup),
        now: this.now(),
        save: (client) => this.saveXaiClient(client),
        run: this.options.xaiUsage ? async () => this.options.xaiUsage?.() ?? null : undefined,
      });
      if (this.closed) return;
      try {
        if (xaiUsageUnchanged(this.store.xaiSetup().usage, usage)) return;
        this.store.transaction(() => {
          const current = this.store.xaiSetup();
          if (xaiUsageUnchanged(current.usage, usage)) return;
          this.store.putXaiSetup({ ...current, usage, revision: current.revision + 1 });
          this.event('chat.catalog', null, 0, {
            family: 'xai',
            models: Math.min(current.models.length, 64),
            reason: null,
          });
        });
      } catch {
        // The next launch or turn reads again.
      }
    })().finally(() => {
      if (this.xaiUsageRead === read) this.xaiUsageRead = undefined;
    });
    this.xaiUsageRead = read;
    return read;
  }

  /** Google is connected once its setup is ready: installed, signed in and discovered. */
  googleConnected(this: Controller): boolean {
    return this.store.googleAcpSetup().state === 'ready';
  }

  refreshGoogleUsage(
    this: Controller,
    trigger: 'start' | 'connect' | 'interval' | 'turn',
  ): Promise<CommandResult> | undefined {
    try {
      if (this.closed || this.acpStart || !this.store.hasConnectedOnce('google')) return;
      if (!googleTermsAcknowledged(this.store) || !this.googleConnected()) return;
      if (this.usageRead) return this.usageRead.promise;
      const reader = this.store.googleUsageReader();
      const nowMs = Date.parse(this.now());
      if (
        reader.last_attempt_at &&
        nowMs - Date.parse(reader.last_attempt_at) <
          (trigger === 'interval' ? INTERVAL_READ_MS : READ_COOLDOWN_MS)
      )
        return;
      if (trigger === 'connect') {
        const routes = this.store
          .list<Route>('route')
          .filter((route) => route.family === 'google' && !route.fake);
        const windows = this.store.list<Observation>('window');
        if (
          reader.last_observed_at &&
          routes.length &&
          routes.every((route) => {
            const observations = windows.filter((window) => window.routeId === route.id);
            return (
              observations.length &&
              observations.every(
                (window) =>
                  deriveWindow(window, { nowMs, maxAgeMs: 300000 }).state === 'fresh' &&
                  window.remaining !== null &&
                  window.source === 'client' &&
                  window.confidence === 'reported',
              )
            );
          })
        )
          return;
      }
      if (this.store.transaction(() => this.store.googleOperationBlocker())) return;
      try {
        this.usageResolution = this.options.googleUsageClient?.() ?? resolveGoogleUsageClient();
      } catch {
        this.usageResolution = { available: false, reason: 'client-unavailable' };
      }
      if (!this.usageResolution.available) return;
      const command = CommandSchema.parse({
        protocol: 1,
        key: this.id('cmd'),
        actor: { id: 'controller', kind: 'controller' },
        command: 'ObserveUsage',
        expectedRevision: 0,
        payload: { family: 'google' },
      }) as Extract<Command, { command: 'ObserveUsage' }>;
      return this.observeUsageCommand(command, 'local-owner');
    } catch {
      return;
    }
  }

  observeUsageCommand(
    this: Controller,
    command: Extract<Command, { command: 'ObserveUsage' }>,
    principal: string,
  ): Promise<CommandResult> {
    if (command.payload.family === 'google' && !googleTermsAcknowledged(this.store))
      return Promise.resolve({
        outcome: 'blocked',
        reason: 'google-terms-not-acknowledged',
        next: 'Acknowledge the Google terms in Settings > App > Providers > Google before reading Google usage.',
      });
    // The Google quota read starts the Google client. It waits for Connect, so nothing Google runs
    // before the person connected it, and no gauge shows for a provider that is not connected.
    if (command.payload.family === 'google' && !this.googleConnected())
      return Promise.resolve({
        outcome: 'blocked',
        reason: 'google-not-connected',
        next: 'Connect Google in Settings > App > Providers > Google before reading Google usage.',
      });
    // Resolve the client now. observeUsage runs inside the command's transaction.
    if (command.payload.family === 'openai')
      preparedUsage.set(this, { key: command.key, openai: this.openAiUsageInputs() });
    else
      try {
        this.usageResolution = this.options.googleUsageClient?.() ?? resolveGoogleUsageClient();
      } catch {
        this.usageResolution = { available: false, reason: 'client-unavailable' };
      }
    const pendingReason =
      command.payload.family === 'openai' ? 'openai-usage-read-pending' : 'usage-read-pending';
    const prior = this.usageRead;
    const hash = hashCanonical(command);
    if (prior?.key === command.key)
      return prior.hash === hash && prior.principal === principal
        ? prior.promise
        : Promise.resolve({ outcome: 'denied', reason: 'idempotency-key-reused' });
    if (prior || this.store.receipt(command.key)) {
      let result = this.commitCommand(command, principal);
      if (result.outcome === 'outcome-unknown' && result.reason === pendingReason) {
        result = {
          outcome: 'outcome-unknown',
          reason:
            command.payload.family === 'openai'
              ? 'openai-metadata-ownership-unknown'
              : 'google-ownership-unknown',
        };
        this.store.transaction(() => this.finishMetadataReceipt(command.key, result));
      }
      return Promise.resolve(result);
    }
    const completion = Promise.withResolvers<CommandResult>();
    const pending = {
      key: command.key,
      hash,
      principal,
      abort: new AbortController(),
      promise: completion.promise,
      resolve: completion.resolve,
    };
    this.usageRead = pending;
    try {
      const result = this.commitCommand(command, principal);
      if (result.outcome !== 'outcome-unknown' || result.reason !== pendingReason)
        completion.resolve(result);
    } catch (error) {
      if (this.usageRead === pending) this.usageRead = undefined;
      throw error;
    }
    return pending.promise.finally(() => {
      if (this.usageRead === pending) this.usageRead = undefined;
    });
  }

  observeUsage(
    this: Controller,
    command: Extract<Command, { command: 'ObserveUsage' }>,
    effects: (() => void)[],
  ): CommandResult {
    if (this.usageRead && this.usageRead.key !== command.key)
      return { outcome: 'blocked', reason: 'usage-reader-busy' };
    if (command.payload.family === 'openai') {
      const prepared = preparedUsage.get(this);
      if (prepared?.key !== command.key || !prepared.openai)
        return { outcome: 'blocked', reason: 'client-unavailable' };
      const reader = this.openAiUsageReader(prepared.openai);
      if (!reader.available) return { outcome: 'blocked', reason: reader.reason };
      if (this.openAiUsageRead)
        return { outcome: 'blocked', reason: 'openai-metadata-ownership-pending' };
      if (reader.readState === 'unknown')
        return { outcome: 'outcome-unknown', reason: 'openai-metadata-ownership-unknown' };
      if (reader.readState === 'intent' || reader.readState === 'owned')
        return { outcome: 'blocked', reason: 'openai-metadata-ownership-pending' };
      if (reader.lastAttemptAt && Date.parse(this.now()) - Date.parse(reader.lastAttemptAt) < 60000)
        return {
          outcome: 'blocked',
          reason: 'usage-reader-cooldown',
          next: `Refresh after ${new Date(Date.parse(reader.lastAttemptAt) + 60000).toISOString()}.`,
        };
      if (
        this.store.intents().some((intent) => {
          if (intent.state === 'stopped') return false;
          const route = this.store.get<Route>('route', intent.route_id);
          return !route || (route.family === 'openai' && !route.fake);
        })
      )
        return { outcome: 'blocked', reason: 'openai-task-active' };
      // Only the OpenAI card's sign-in connects OpenAI. A quota read before it would start the
      // client in a home with no account and leave the card claiming an expired sign-in.
      if (!this.store.hasConnectedOnce('openai'))
        return {
          outcome: 'blocked',
          reason: 'openai-not-connected',
          next: 'Connect OpenAI in Settings > App > Providers > OpenAI before reading OpenAI usage.',
        };
      effects.push(() => void this.launchOpenAiUsage(command.key));
      return { outcome: 'outcome-unknown', reason: 'openai-usage-read-pending' };
    }
    const reader = this.store.googleUsageReader();
    const now = this.now();
    if (reader.last_attempt_at && Date.parse(now) - Date.parse(reader.last_attempt_at) < 60000)
      return {
        outcome: 'blocked',
        reason: 'usage-reader-cooldown',
        next: `Refresh after ${new Date(Date.parse(reader.last_attempt_at) + 60000).toISOString()}.`,
      };
    const blocker = this.store.googleOperationBlocker();
    if (blocker)
      return {
        outcome: 'blocked',
        reason: blocker,
        // The reason code alone leaves the card with nothing to say. An unknown owner is a held
        // metadata row, which Recovery lists, or a Google task that only its own Stop can close.
        next:
          blocker === 'google-operation-active'
            ? 'Another Google operation is running. Refresh when it ends.'
            : this.store.heldGoogleMetadata().length
              ? 'An interrupted Google operation is holding Google quota reads. Recovery on the Google card in Settings says why and what releases it.'
              : 'CrewKite cannot confirm that an interrupted Google task ended, so Google quota reads wait. Stop that task, then refresh.',
      };
    this.store.recordGoogleUsageAttempt(now);
    // observeUsageCommand resolved the client before this transaction opened.
    if (!this.usageResolution.available)
      return {
        outcome: 'blocked',
        reason: this.usageResolution.reason,
        ...(this.usageResolution.status ? { next: this.usageResolution.status.message } : {}),
      };
    this.store.beginGoogleMetadata(command.key, 'usage', reader.authority_revision, now);
    this.store.recordLaunchIdentity('google-metadata', command.key, this.launchIdentity, now);
    const resolution = this.usageResolution;
    effects.push(
      () => void this.launchGoogleUsage(command.key, reader.authority_revision, resolution),
    );
    return { outcome: 'outcome-unknown', reason: 'usage-read-pending' };
  }

  async launchOpenAiUsage(this: Controller, commandId: string) {
    const runtime = this.usageRead;
    if (!runtime || runtime.key !== commandId) return;
    let result: CommandResult;
    try {
      const read = this.refreshOpenAiUsage('manual', commandId);
      await read;
      const state = this.openAiUsageState();
      result =
        !read || state?.commandId !== commandId
          ? { outcome: 'blocked', reason: 'usage-read-unavailable' }
          : state.state === 'unknown'
            ? { outcome: 'outcome-unknown', reason: 'openai-metadata-ownership-unknown' }
            : state.reason === 'observed'
              ? {
                  outcome: 'applied',
                  data: {
                    kind: 'usage',
                    windows: this.store.list<Observation>('window').map((observation) =>
                      deriveWindow(observation, {
                        nowMs: Date.parse(this.now()),
                        maxAgeMs: 300000,
                      }),
                    ),
                  },
                }
              : { outcome: 'blocked', reason: state.reason ?? 'no-observations' };
    } catch {
      result = { outcome: 'outcome-unknown', reason: 'openai-metadata-ownership-unknown' };
    }
    try {
      this.store.transaction(() => this.finishMetadataReceipt(commandId, result));
    } catch {
      result = { outcome: 'outcome-unknown', reason: 'openai-metadata-ownership-unknown' };
    } finally {
      runtime.resolve(result);
    }
  }

  async launchGoogleUsage(
    this: Controller,
    commandId: string,
    authorityRevision: number,
    resolution: Extract<GoogleUsageClientResolution, { available: true }>,
  ) {
    const runtime = this.usageRead;
    if (!runtime || runtime.key !== commandId) return;
    this.googleUsageReport = undefined;
    let result: CommandResult = { outcome: 'blocked', reason: 'usage-read-failed' };
    let beforeSpawn = true;
    let directory: string | undefined, temporaryDirectory: string | undefined;
    const current = () => {
      const reader = this.store.googleUsageReader();
      if (
        this.closed ||
        runtime.abort.signal.aborted ||
        reader.authority_revision !== authorityRevision
      )
        throw new Error('usage-read-revoked');
      const operation = this.store
        .googleMetadataOperations()
        .find((row) => row.command_id === commandId);
      if (!operation || !['intent', 'owned'].includes(operation.state))
        throw new Error('google-ownership-unknown');
    };
    try {
      current();
      directory = mkdtempSync(join(this.home, 'google-usage-'));
      temporaryDirectory = mkdtempSync(join(this.home, 'google-usage-tmp-'));
      const handle = startGoogleUsage({
        client: resolution.client,
        repositoryRoot: this.home,
        directory,
        temporaryDirectory,
        environment: resolution.environment,
        timeoutMs: googleUsageDescriptor.maximumReadMs,
        signal: runtime.abort.signal,
        spawn: this.options.googleUsageSpawn,
        schedule: this.options.schedule,
        lifecycle: {
          beforePhase: () => {
            current();
            beforeSpawn = false;
          },
          owned: (_, group) => {
            this.store.transaction(() => this.store.ownGoogleMetadata(commandId, group));
            current();
          },
          quiescent: (_, group) =>
            this.store.transaction(() =>
              this.store.finishGoogleMetadata(commandId, group, this.now(), 'closed'),
            ),
        },
      });
      const outcome = await handle.result;
      let published: Controller['googleUsageReport'];
      this.store.transaction(() => {
        if (!outcome.quiescent) this.store.unknownGoogleMetadata(commandId);
        const reader = this.store.googleUsageReader();
        const operation = this.store
          .googleMetadataOperations()
          .find((row) => row.command_id === commandId);
        if (operation?.state !== 'quiescent') this.store.unknownGoogleMetadata(commandId);
        if (
          this.closed ||
          runtime.abort.signal.aborted ||
          reader.authority_revision !== authorityRevision
        )
          result = { outcome: 'blocked', reason: 'usage-read-revoked' };
        // The fence: only a normal close publishes, under the reader authority the read began
        // with. A row recovery settled after proving its group gone keeps its result unknown.
        else if (!outcome.quiescent || !this.store.googleMetadataPublishable(commandId))
          result = { outcome: 'outcome-unknown', reason: 'google-ownership-unknown' };
        else if (!outcome.reason && outcome.metadata) {
          const observedAt = this.now();
          let routes = this.store
            .list<Route>('route')
            .filter((route) => route.family === 'google' && !route.fake);
          if (!routes.length) {
            const route = RouteSchema.parse({
              id: this.id('rte'),
              family: 'google',
              displayName: 'Google',
              model: 'unknown',
              effort: { requested: 'unknown', effective: 'unknown', supported: [] },
              billing: 'included',
              qualified: false,
              fake: false,
            });
            this.store.put('route', route.id, 0, route);
            this.store.saveReceipt('usage-route:google', hashCanonical(route), 'local-owner', {
              outcome: 'applied',
            });
            routes = [route];
          }
          // A complete account report replaces its client windows. Retaining a removed
          // bucket would leave an expired allowance blocking every Google route.
          const reported = new Set(outcome.metadata.map((bucket) => bucket.windowId));
          const live = new Set(routes.map((route) => route.id));
          for (const window of this.store.list<Observation>('window'))
            if (
              window.source === 'client' &&
              live.has(window.routeId) &&
              !reported.has(window.windowId)
            )
              this.store.db
                .prepare("DELETE FROM entities WHERE kind='window' AND id=?")
                .run(`${window.routeId}/${window.windowId}`);
          for (const observation of googleUsageObservations(
            outcome.metadata,
            routes.map((route) => route.id),
            observedAt,
          )) {
            this.store.put(
              'window',
              `${observation.routeId}/${observation.windowId}`,
              0,
              ObservationSchema.parse(observation),
            );
            this.event('usage.observed', null, 0, observation);
          }
          this.store.recordGoogleUsageObservation(observedAt);
          const bindingHash = this.googleUsageBinding(resolution);
          if (bindingHash)
            published = {
              commandId,
              authorityRevision,
              attemptedAt: reader.last_attempt_at,
              observedAt,
              bindingHash,
              home: resolution.environment.HOME,
              buckets: structuredClone(outcome.metadata),
            };
          result = {
            outcome: 'applied',
            // Inside this transaction: the windows come from the store alone. The workspace read
            // would resolve every family's client.
            data: {
              kind: 'usage',
              windows: this.store
                .list<Observation>('window')
                .map((observation) =>
                  deriveWindow(observation, { nowMs: Date.parse(this.now()), maxAgeMs: 300000 }),
                ),
            },
          };
        }
        this.finishMetadataReceipt(commandId, result);
      });
      this.googleUsageReport = published;
    } catch (error) {
      result = { outcome: 'outcome-unknown', reason: 'google-ownership-unknown' };
      try {
        this.store.transaction(() => {
          const operation = this.store
            .googleMetadataOperations()
            .find((row) => row.command_id === commandId);
          if (
            operation?.state === 'intent' &&
            (beforeSpawn || (error instanceof GoogleWriterError && error.reason === 'start'))
          )
            this.store.finishGoogleMetadata(commandId, null, this.now(), 'closed');
          else if (operation?.state !== 'quiescent') this.store.unknownGoogleMetadata(commandId);
          const reader = this.store.googleUsageReader();
          const finished = this.store
            .googleMetadataOperations()
            .find((row) => row.command_id === commandId);
          if (reader.authority_revision !== authorityRevision || this.closed)
            result = { outcome: 'blocked', reason: 'usage-read-revoked' };
          else if (finished?.state === 'quiescent' && finished.settlement !== 'owner-absent')
            result = { outcome: 'blocked', reason: 'usage-read-failed' };
          this.finishMetadataReceipt(commandId, result);
        });
      } catch {
        // A failed persistence boundary leaves the committed ownership intent in place.
        result = { outcome: 'outcome-unknown', reason: 'google-ownership-unknown' };
      }
    } finally {
      // Only a row this read settled as closed or never-spawned proves no process of its group can
      // still write to these folders. Any other end leaves them for recovery's sweep. Timed reads
      // run about every 90 s, so a pair left by each would pile up until the next start.
      try {
        const row = this.store.googleMetadataOperation(commandId);
        if (row?.settlement === 'closed' || row?.settlement === 'never-spawned') {
          const root = realpathSync(this.home);
          for (const path of [directory, temporaryDirectory])
            if (path) removeUsageDirectory(root, basename(path));
        }
      } catch {}
      runtime.resolve(CommandResultSchema.parse(result));
    }
  }

  googleUsageBinding(
    this: Controller,
    resolution: Extract<GoogleUsageClientResolution, { available: true }>,
  ) {
    try {
      const setup = this.store.googleAcpSetup();
      if (setup.state !== 'ready' || !setup.proofId) return;
      const proof = this.store.get<Artifact>('artifact', setup.proofId);
      if (!proof) return;
      return hashCanonical({
        client: resolution.client,
        environment: resolution.environment,
        setup,
        proofHash: proof.hash,
      });
    } catch {
      return;
    }
  }

  attachGoogleUsage(this: Controller, routeId: string, environment: NodeJS.ProcessEnv) {
    const report = this.googleUsageReport;
    if (!report || this.store.googleOperationBlocker()) return;
    let observations: Observation[];
    try {
      // This runs inside a preparation transaction, so it takes only a version already read.
      const resolution =
        this.options.googleUsageClient?.() ??
        resolveGoogleUsageClient(process.env, undefined, { cachedOnly: true });
      const reader = this.store.googleUsageReader();
      if (
        !resolution.available ||
        !report.home ||
        environment.HOME !== report.home ||
        this.googleUsageBinding(resolution) !== report.bindingHash ||
        reader.authority_revision !== report.authorityRevision ||
        reader.last_attempt_at !== report.attemptedAt ||
        reader.last_observed_at !== report.observedAt ||
        // The same fence as the read's own publication.
        !this.store.googleMetadataPublishable(report.commandId)
      )
        return;
      observations = googleUsageObservations(report.buckets, [routeId], report.observedAt);
      if (
        !observations.every(
          (window) =>
            deriveWindow(window, { nowMs: Date.parse(this.now()), maxAgeMs: 300000 }).state ===
            'fresh',
        )
      )
        return;
    } catch {
      return;
    }
    // A new preparation can follow the startup read inside its cooldown.
    // Keep that complete report's original time and account assertion binding.
    for (const observation of observations) {
      this.store.put('window', `${routeId}/${observation.windowId}`, 0, observation);
      this.event('usage.observed', null, 0, observation);
    }
  }

  finishMetadataReceipt(this: Controller, commandId: string, result: CommandResult) {
    this.store.db
      .prepare('UPDATE receipts SET result=? WHERE command_key=?')
      .run(canonicalJson(CommandResultSchema.parse(result)), commandId);
  }

  storeProviderUsage(
    this: Controller,
    routeId: string,
    value: unknown,
    current: () => void,
    prior?: ReadonlyMap<string, Observation>,
  ): boolean {
    try {
      const parsed = ProviderUsageBatchSchema.safeParse(value);
      if (!parsed.success || Buffer.byteLength(canonicalJson(parsed.data)) > 32768) return false;
      const report = parsed.data;
      const ids = new Set(report.observations.map((observation) => observation.windowId));
      if (
        ids.size !== report.observations.length ||
        Date.parse(report.observedAt) > Date.parse(this.now()) ||
        report.observations.some(
          (observation) =>
            observation.routeId !== routeId ||
            observation.observedAt !== report.observedAt ||
            observation.source !== 'client' ||
            observation.confidence !== 'reported',
        )
      )
        return false;
      return this.store.transaction(() => {
        if (this.closed) return false;
        current();
        const windows = this.store
          .list<Observation>('window')
          .filter((window) => window.routeId === routeId);
        const existing = new Map(windows.map((window) => [window.windowId, window]));
        const ownedPrior = (window: Observation) =>
          window.source === 'client' &&
          prior?.has(window.windowId) &&
          hashCanonical(prior.get(window.windowId)) === hashCanonical(window);
        if (
          (report.mode === 'complete' &&
            windows.some(
              (window) =>
                window.source === 'client' &&
                Date.parse(window.observedAt) > Date.parse(report.observedAt),
            )) ||
          report.observations.some((observation) => {
            const previous = existing.get(observation.windowId);
            return (
              previous &&
              Date.parse(previous.observedAt) === Date.parse(observation.observedAt) &&
              hashCanonical(previous) !== hashCanonical(observation) &&
              !ownedPrior(previous)
            );
          })
        )
          return false;
        let removed = false;
        let written = false;
        if (report.mode === 'complete')
          for (const window of windows)
            if (
              window.source === 'client' &&
              !ids.has(window.windowId) &&
              (Date.parse(window.observedAt) < Date.parse(report.observedAt) ||
                (Date.parse(window.observedAt) === Date.parse(report.observedAt) &&
                  ownedPrior(window)))
            ) {
              this.store.db
                .prepare("DELETE FROM entities WHERE kind='window' AND id=?")
                .run(`${window.routeId}/${window.windowId}`);
              removed = true;
            }
        for (const observation of report.observations) {
          const previous = existing.get(observation.windowId);
          if (
            previous &&
            (Date.parse(previous.observedAt) > Date.parse(observation.observedAt) ||
              (Date.parse(previous.observedAt) === Date.parse(observation.observedAt) &&
                (!ownedPrior(previous) || hashCanonical(previous) === hashCanonical(observation))))
          )
            continue;
          this.store.put(
            'window',
            `${observation.routeId}/${observation.windowId}`,
            0,
            observation,
          );
          this.event('usage.observed', null, 0, observation);
          written = true;
        }
        if (removed && !written) this.event('usage.observed', null, 0, report.observations[0]);
        return true;
      });
    } catch {
      return false;
    }
  }

  providerUsageAdapter(
    this: Controller,
    routeId: string,
    onReport: (report: unknown, prior: ReadonlyMap<string, Observation>) => boolean,
  ) {
    const seen = new Map<string, Observation>();
    return (value: unknown) => {
      try {
        const parsed = ProviderUsageDraftSchema.safeParse(value);
        if (!parsed.success) return false;
        const complete =
          parsed.data.complete === true &&
          this.store.get<Route>('route', routeId)?.family === 'openai';
        const windows = parsed.data.windows.map((window) => {
          if ('remainingPercent' in window)
            return {
              windowId: window.windowId,
              kind: window.kind,
              semantics: window.semantics,
              remaining: { value: window.remainingPercent, unit: 'percent' as const },
              resetsAt: window.resetsAt,
              source: 'client' as const,
              confidence: 'reported' as const,
            };
          return window;
        });
        if (
          !complete &&
          new Set([...seen.keys(), ...windows.map((window) => window.windowId)]).size > 32
        )
          return false;
        const changed = complete
          ? windows
          : windows.filter((window) => {
              const previous = seen.get(window.windowId);
              if (!previous) return true;
              const { routeId: _route, observedAt: _time, ...reading } = previous;
              return hashCanonical(reading) !== hashCanonical(window);
            });
        if (!changed.length) return true;
        const observedAt = this.now();
        const observations = changed.map((window) => ({ ...window, routeId, observedAt }));
        if (onReport({ mode: complete ? 'complete' : 'partial', observedAt, observations }, seen)) {
          if (complete) seen.clear();
          for (const observation of observations) seen.set(observation.windowId, observation);
          return true;
        }
      } catch {}
      return false;
    };
  }

  providerUsage(
    this: Controller,
    attempt: Attempt,
    current: () => void,
    ownsRuntime: () => boolean,
    phases: readonly string[],
  ) {
    const route = this.store.get<Route>('route', attempt.routeId);
    const routeHash = hashCanonical(route ?? null);
    const onReport = (value: unknown, prior?: ReadonlyMap<string, Observation>) =>
      this.storeProviderUsage(
        attempt.routeId,
        value,
        () => {
          if (
            this.closed ||
            !ownsRuntime() ||
            !route ||
            route.fake ||
            !['openai', 'anthropic'].includes(route.family)
          )
            throw Error('Provider usage ownership changed.');
          current();
          const saved = this.store.get<Attempt>('attempt', attempt.id);
          const intent = this.store.intents().find((row) => row.attempt_id === attempt.id);
          const task = intent && this.store.get<Task>('task', intent.task_id);
          const lease =
            intent &&
            this.store.db
              .prepare('SELECT attempt_id,generation FROM writer_leases WHERE task_id=?')
              .get(intent.task_id);
          const phase = this.store.nativeProcesses(attempt.id).at(-1);
          if (
            !saved ||
            !['intent', 'running'].includes(saved.state) ||
            saved.generation !== attempt.generation ||
            saved.routeId !== attempt.routeId ||
            saved.runId !== attempt.runId ||
            !intent ||
            intent.state !== 'acknowledged' ||
            intent.run_id !== attempt.runId ||
            intent.route_id !== attempt.routeId ||
            intent.generation !== attempt.generation ||
            task?.runId !== intent.run_id ||
            lease?.attempt_id !== attempt.id ||
            lease.generation !== attempt.generation ||
            !phase ||
            phase.state !== 'owned' ||
            !phases.includes(phase.phase) ||
            hashCanonical(this.store.get<Route>('route', attempt.routeId) ?? null) !== routeHash
          )
            throw Error('Provider usage ownership changed.');
        },
        prior,
      );
    return {
      usage: {
        routeId: attempt.routeId,
        observedAt: this.now,
        onReport: (value: unknown) => onReport(value),
      },
      onUsage: this.providerUsageAdapter(attempt.routeId, onReport),
    };
  }
}
