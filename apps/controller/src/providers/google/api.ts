import { sep } from 'node:path';
import type { ChatFailure, CommandResult, Connection } from '@crewkite/contracts';
import { z } from 'zod';
import {
  type ChatAdapter,
  type ChatTurnRequest,
  type ChatTurnResult,
  chatFailure,
} from '../../chat/adapter.ts';
import { type ProjectKeys, projectKeys } from './project-key.ts';

const model = 'gemini-3.5-flash-lite';
const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}`;
export type GoogleFetch = (url: string, init: RequestInit) => Promise<Response>;
const count = z.number().int().nonnegative().max(10_000_000);
const usage = z.object({
  promptTokenCount: count,
  candidatesTokenCount: count,
  thoughtsTokenCount: count.optional(),
  cachedContentTokenCount: count.optional(),
  totalTokenCount: count,
});
const reply = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.literal('STOP'),
        content: z.object({
          role: z.literal('model').optional(),
          parts: z.array(z.object({ text: z.string(), thought: z.boolean().optional() })).min(1),
        }),
        citationMetadata: z
          .object({
            citationSources: z.array(
              z.object({
                uri: z.string().url().startsWith('https://'),
                license: z.string().max(120).optional(),
              }),
            ),
          })
          .optional(),
      }),
    )
    .length(1),
});
const details = z.object({
  name: z.literal(`models/${model}`),
  supportedGenerationMethods: z.array(z.string()),
});

export function googleApiLogin(connectionId: string) {
  return `crewkite connections authorize ${connectionId} --confirm`;
}

// Bound the decoded body even when a response has no Content-Length. Error bodies can echo a key.
async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw Error('Missing API response.');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw Error('Oversized API response.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function metering(value: unknown): Partial<ChatTurnResult> {
  const parsed = usage.safeParse(value);
  if (!parsed.success) return {};
  const u = parsed.data;
  const input = u.promptTokenCount;
  const output = u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0);
  const cached = u.cachedContentTokenCount ?? 0;
  if (!input || !output || cached > input || input + output !== u.totalTokenCount) return {};
  // Standard paid text prices per million tokens. Round up once, after the cache discount.
  const amountMicros = Math.ceil(((input - cached) * 30 + cached * 3 + output * 250) / 100);
  return {
    tokens: { input, output, cacheRead: u.cachedContentTokenCount ?? null, cacheWrite: null },
    usage: { usedTokens: u.totalTokenCount, capacityTokens: null },
    spend: {
      reported: null,
      estimated: {
        basis: 'price-table',
        at: '2026-12-12T00:00:00.000Z',
        currency: 'USD',
        amountMicros,
      },
      unreportedTurns: 0,
    },
  };
}

const empty = { assistantText: '', session: null, usage: null, changedPaths: [] };
function failure(kind: ChatFailure['kind'], message: string, nextAction: string): ChatTurnResult {
  return {
    ...empty,
    stopReason: kind === 'usage-limit' ? 'limit' : 'error',
    failure: chatFailure({ stage: 'prompt', kind, message, nextAction }),
  };
}

const reconnect = 'Disconnect and authorize the Google API connection again from the terminal.';
const unavailable = () =>
  failure('signed-out', 'This Google API connection has no current key.', reconnect);

// Disconnect clears the working copy. Forget also removes the Keychain item (ADR 0080).
export class GoogleApi {
  private readonly keys = new Map<string, string>();
  private readonly pending = new Map<string, AbortController>();
  private readonly fetch: GoogleFetch;
  private readonly vault: ProjectKeys;
  constructor(fetcher: GoogleFetch = fetch, vault: ProjectKeys = projectKeys()) {
    this.vault = vault;
    this.fetch = fetcher;
  }

  clear(id: string) {
    this.pending.get(id)?.abort();
    this.pending.delete(id);
    this.keys.delete(id);
  }
  close() {
    for (const id of this.pending.keys()) this.clear(id);
    this.keys.clear();
  }

  available() {
    return this.vault.available();
  }

  forget(id: string) {
    this.vault.forget(id);
    this.clear(id);
  }

  async restore(id: string): Promise<'api' | undefined> {
    if (this.pending.has(id)) return;
    const key = this.vault.read(id);
    const result = await this.check(id, key);
    return result.outcome === 'applied' ? 'api' : undefined;
  }

  async authorize(id: string, key: string, record: () => boolean): Promise<CommandResult> {
    if (!this.vault.available())
      return {
        outcome: 'blocked',
        reason: 'profile-unavailable',
        next: 'Use the packaged Mac app to save a Google project key in Keychain.',
      };
    return this.check(id, key, record);
  }

  private async check(id: string, key: string, record?: () => boolean): Promise<CommandResult> {
    if ((record && this.keys.has(id)) || this.pending.has(id))
      return {
        outcome: 'blocked',
        reason: 'connection-busy',
        next: 'Disconnect before changing the project key.',
      };
    const stop = new AbortController();
    this.pending.set(id, stop);
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]);
    const refused: CommandResult = {
      outcome: 'blocked',
      reason: 'proof-unavailable',
      next: `Check the project key and access to ${model}. No prompt was sent.`,
    };
    try {
      const response = await this.fetch(endpoint, {
        method: 'GET',
        redirect: 'error',
        signal,
        headers: { 'x-goog-api-key': key },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return refused;
      }
      const info = details.parse(await readJson(response));
      if (signal.aborted || !info.supportedGenerationMethods.includes('generateContent'))
        return refused;
      if (record) {
        try {
          this.vault.save(id, key);
        } catch {
          return {
            outcome: 'blocked',
            reason: 'profile-unavailable',
            next: 'Use the packaged Mac app with Keychain unlocked. The connection is unavailable.',
          };
        }
        if (!record()) return refused;
      }
      this.keys.set(id, key);
      return {
        outcome: 'applied',
        next: `Google API access confirmed. Assign this connection, then send with --model google/${model}. Billing tier unknown. Estimates use paid rates even on free quota.`,
      };
    } catch (error) {
      if (error instanceof Error && signal.aborted)
        return {
          outcome: 'blocked',
          reason: 'check-ended',
          next: 'The Google API check ended without a connection.',
        };
      return refused;
    } finally {
      if (this.pending.get(id) === stop) this.pending.delete(id);
    }
  }

  adapter(
    acp: ChatAdapter,
    current: (id: string) => Connection | undefined,
    rejected: (id: string) => void,
  ): ChatAdapter {
    return {
      family: 'google',
      connectionModes: ['api'],
      startTurn: (request, emit) => {
        if (!request.connection) return acp.startTurn(request, emit);
        const stop = new AbortController();
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(request.deadlineMs)]);
        const result = this.generate(request, current, signal, rejected)
          .catch((error: unknown): ChatTurnResult => {
            if (stop.signal.aborted) return { ...empty, stopReason: 'stopped', failure: null };
            if (signal.aborted)
              return failure(
                'timeout',
                'The Google API request timed out.',
                'Check project usage before sending again.',
              );
            return failure(
              'protocol',
              error instanceof z.ZodError
                ? 'Google returned no complete text answer.'
                : 'The Google API request failed.',
              'Check the request and project usage before sending again.',
            );
          })
          .then((answer) => {
            if (answer.assistantText) {
              const item = { turnId: request.turnId, itemId: 'reply', text: answer.assistantText };
              emit({ type: 'text.delta', ...item });
              emit({ type: 'text.completed', ...item });
            }
            return answer;
          });
        return { groups: [], respondPermission() {}, stop: () => stop.abort(), result };
      },
    };
  }

  private async generate(
    request: ChatTurnRequest,
    current: (id: string) => Connection | undefined,
    signal: AbortSignal,
    rejected: (id: string) => void,
  ): Promise<ChatTurnResult> {
    const route = request.connection;
    if (route?.billingMode !== 'api' || request.selection.family !== 'google') return unavailable();
    const id = route.connectionId;
    const key = this.keys.get(id);
    const connection = current(id);
    if (
      !key ||
      connection?.backend !== 'google-api' ||
      connection.family !== 'google' ||
      connection.connectionId !== id ||
      connection.readiness !== 'ready' ||
      connection.observedMode !== 'api' ||
      connection.billingMode !== 'api' ||
      connection.profileId !== route.profileId ||
      connection.proofGeneration !== route.proofGeneration
    )
      return unavailable();
    if (request.selection.model !== model || request.selection.effort !== 'default')
      return failure(
        'model-unavailable',
        `This Google API connection takes ${model} at default effort.`,
        'Select that model and effort, then send again.',
      );
    if (request.files?.some((file) => !file.earlier))
      return failure(
        'attachment-rejected',
        'The Google API connection takes text only.',
        'Remove the attachments to send.',
      );
    // Scratch and attachment paths can include the Mac login. The text route cannot open them.
    // Windows writes them with either slash.
    const { home } = request.work;
    const homes = home ? [`${home}${sep}`, `${home.split(sep).join('/')}/`] : [];
    const part = (text: string) => ({
      text: homes.reduce((left, path) => left.replaceAll(path, '[CrewKite]/'), text),
    });
    const contents = request.history.map((entry) => ({
      role: entry.role === 'assistant' ? 'model' : 'user',
      parts: [part(entry.text)],
    }));
    contents.push({ role: 'user', parts: [part(request.prompt)] });
    const response = await this.fetch(`${endpoint}:generateContent`, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        contents,
        systemInstruction: {
          parts: [
            part(request.systemContext),
            { text: 'Answer in text only. You have no tools or file access.' },
          ],
        },
        generationConfig: { maxOutputTokens: 8192 },
      }),
    });
    signal.throwIfAborted();
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429)
        return failure(
          'usage-limit',
          'Google reported a project quota or rate limit.',
          'Check the project limits before sending again.',
        );
      if (response.status === 401 || response.status === 403) {
        if (!signal.aborted && current(id)?.proofGeneration === route.proofGeneration) {
          this.clear(id);
          rejected(id);
        }
        return failure('signed-out', 'Google denied this API request.', reconnect);
      }
      return failure(
        'protocol',
        'Google refused the API request.',
        'Check the project and model access.',
      );
    }
    const raw = await readJson(response);
    signal.throwIfAborted();
    const cost = metering(
      z.object({ usageMetadata: z.unknown().optional() }).parse(raw).usageMetadata,
    );
    const data = reply.safeParse(raw);
    const candidate = data.success ? data.data.candidates[0] : null;
    const incomplete = {
      ...failure(
        'incomplete',
        'Google returned no complete text answer.',
        'Check project usage before sending again.',
      ),
      ...cost,
    };
    if (!candidate) return incomplete;
    const answer = candidate.content.parts
      .filter((part) => !part.thought)
      .map((part) => part.text)
      .join('');
    const sources =
      candidate.citationMetadata?.citationSources.map((source) =>
        [source.uri, source.license].filter(Boolean).join(' '),
      ) ?? [];
    const text = [answer, ...sources].join('\n');
    if (!answer.trim() || text.length > 65536 || text.includes(key)) return incomplete;
    return {
      ...empty,
      stopReason: 'done',
      failure: null,
      assistantText: text,
      ...cost,
    };
  }
}
