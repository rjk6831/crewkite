import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatCatalogRead } from '@crewkite/contracts';
import { XAI_PLAN_MISSING } from '../usage-presentation.ts';
import { stopNoteId, xaiStopNotes } from './usage-stop-notes.ts';

type Entry = ChatCatalogRead['families'][number];
const entry = (family: Entry['family'], extra: Partial<Entry> = {}): Entry =>
  ({
    family,
    connected: true,
    reason: null,
    models: [],
    defaultModel: null,
    remaining: [],
    accepts: null,
    ...extra,
  }) as Entry;
const reported = {
  windowId: 'week',
  label: 'Week',
  percent: 40,
  resetsAt: null,
  observedAt: null,
};
const read = (...families: Entry[]) => ({ families }) as ChatCatalogRead;

test('the Crew tab explains a Grok stop when the enabled preview reports no window', () => {
  const notes = xaiStopNotes(read(entry('xai', { enabled: true })));
  assert.equal(notes.xai, XAI_PLAN_MISSING);
  assert.deepEqual(Object.keys(notes), ['xai']);
});

test('a reported Grok window, a disabled preview and other families get no note', () => {
  assert.deepEqual(xaiStopNotes(read(entry('xai', { enabled: true, remaining: [reported] }))), {});
  assert.deepEqual(xaiStopNotes(read(entry('xai', { enabled: false }))), {});
  assert.deepEqual(xaiStopNotes(read(entry('xai'))), {});
  assert.deepEqual(
    xaiStopNotes(read(entry('google', { enabled: true }), entry('openai'), entry('anthropic'))),
    {},
  );
  assert.deepEqual(xaiStopNotes(null), {});
});

test('the note has an id the stop row can point to', () => {
  assert.equal(stopNoteId('crew-xai'), 'crew-xai-unreported');
});

test('a Grok stop offers a retry without assuming a read is in progress', () => {
  const notes = xaiStopNotes(read(entry('xai', { enabled: true })));
  assert.match(notes.xai ?? '', /No current Grok plan reading/);
  assert.match(notes.xai ?? '', /When connected, use Check again in Settings/);
  assert.doesNotMatch(notes.xai ?? '', /pending|waiting|does not hand|not reported by the client/i);
});
