import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatCatalogRead } from '@crewkite/contracts';
import { XAI_USAGE_UNREPORTED } from '../usage-presentation.ts';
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
  assert.equal(notes.xai, XAI_USAGE_UNREPORTED);
  assert.ok(XAI_USAGE_UNREPORTED.includes('/usage'));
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

test('a Grok stop with Read plan usage off says the switch is off', () => {
  const notes = xaiStopNotes(read(entry('xai', { enabled: true, planReading: false })));
  assert.match(notes.xai ?? '', /Read plan usage is off in Settings/);
  assert.doesNotMatch(notes.xai ?? '', /does not hand/);
  assert.match(notes.xai ?? '', /\/usage/);
});
