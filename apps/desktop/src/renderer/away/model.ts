import {
  type AwayFileAsk,
  type AwayRead,
  AwayReadSchema,
  type AwayRecord,
  MAX_AWAY_MS,
  ResolveChatPermissionPayloadSchema,
  SetAwayPayloadSchema,
  type WebhookEventKind,
} from '@crewkite/contracts';
import { shortTime } from '../format-time.ts';
import type { DesktopCommand, DesktopSource } from '../source.ts';

export type AwaySource = Pick<DesktopSource, 'command'>;

const REFUSED = 'The controller did not accept this request.';

async function send(source: AwaySource, command: object) {
  const result = await source.command(command as unknown as DesktopCommand);
  if (result.outcome !== 'applied' && result.outcome !== 'already-applied')
    throw new Error(result.next ?? result.reason ?? REFUSED);
  return result.data;
}

export async function readAway(source: AwaySource): Promise<AwayRead> {
  const data = await send(source, { command: 'ReadAway', payload: {} });
  const { kind: _kind, ...rest } = (data ?? {}) as Record<string, unknown>;
  return AwayReadSchema.parse(rest);
}

/** Leaves until this time, or with null comes back now. */
export async function setAway(source: AwaySource, until: string | null): Promise<void> {
  const payload = SetAwayPayloadSchema.parse({ until });
  await send(source, { command: 'SetAway', payload, expectedRevision: 0 });
}

/** Answers a question about a project's own files before leaving. */
export async function answerFiles(
  source: AwaySource,
  { taskId, turnId, requestId }: AwayFileAsk,
  choice: string,
): Promise<void> {
  const payload = ResolveChatPermissionPayloadSchema.parse({ taskId, turnId, requestId, choice });
  await send(source, { command: 'ResolveChatPermission', payload, expectedRevision: 0 });
}

/** The next time the clock shows `time`, written as 07:30, or null when it is no time. */
export function nextAt(time: string, now: Date = new Date()): string | null {
  const parts = /^(\d{2}):(\d{2})$/.exec(time);
  if (!parts) return null;
  const at = new Date(now);
  at.setHours(Number(parts[1]), Number(parts[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  // The night the clocks go back has 25 hours, and the controller takes 24.
  return new Date(Math.min(at.getTime(), now.getTime() + MAX_AWAY_MS)).toISOString();
}

/** How far off a time is, as "9 hours 35 minutes". */
export function until(iso: string, now: Date = new Date()): string {
  const minutes = Math.max(1, Math.round((Date.parse(iso) - now.getTime()) / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours && some(hours, 'hour'), rest && some(rest, 'minute')].filter(Boolean).join(' ');
}

export const some = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** A time in the next 24 hours needs no day. */
export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The time away as it reads once it is over. */
export const span = (record: AwayRecord) =>
  `${shortTime(record.since)} to ${shortTime(record.ended ?? record.until)}`;

/** What the running threads would ask about, or null when none asks. */
export function askLine({ work }: AwayRead): string | null {
  if (!work.asking) return null;
  const who =
    work.running === 1
      ? 'The running thread asks'
      : work.asking === work.running
        ? `All ${work.running} running threads ask`
        : `${work.asking} of ${work.running} running threads ${work.asking === 1 ? 'asks' : 'ask'}`;
  return `${who} about some steps. Those steps are refused while you are away.`;
}

const EVENTS: Record<WebhookEventKind, string> = {
  finished: 'Finished',
  failed: 'Failed',
  limit: 'Stopped at a limit',
  paused: 'Paused',
  stopped: 'Stopped',
  'approval-needed': 'Waited for you',
};
export const eventWord = (event: WebhookEventKind) => EVENTS[event];

const refusals = (record: AwayRecord) =>
  record.refused.reduce((total, entry) => total + entry.count, 0) + record.moreRefused;

/**
 * What happened, as short parts with the good news first. A part that counts nothing is left out,
 * and a night with nothing at all says so.
 */
export function summary(record: AwayRecord): string[] {
  const of = (ok: (event: WebhookEventKind) => boolean) =>
    record.events.filter(({ event }) => ok(event)).length;
  const done = of((event) => event === 'finished');
  const ended = of((event) => event !== 'finished');
  const refused = refusals(record);
  const parts = [
    done && `${done} finished`,
    ended && `${ended} ${ended === 1 ? 'needs' : 'need'} a look`,
    refused && `${some(refused, 'question')} refused`,
    record.restarts &&
      `CrewKite started again ${record.restarts === 1 ? 'once' : some(record.restarts, 'time')}`,
  ].filter((part) => typeof part === 'string');
  return parts.length ? parts : ['nothing ended'];
}

/** Whether a time away is over and the person has not closed its summary yet. */
export const unread = (read: AwayRead, seen: string | null): AwayRecord | null =>
  !read.active && read.record && read.record.since !== seen ? read.record : null;
