import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FetchOutcome } from '../providers/managed-client.ts';
import { ConnectLog, connectLine, fetchLine } from './connect-log.ts';

test('a connect line names the family, the mode and either the time or a reason code only', () => {
  const rows = [
    { line: connectLine('openai', 'auto', { ms: 1234.6 }), want: 'connect openai auto ok ms=1235' },
    {
      line: connectLine('google', 'manual', { reason: 'authentication-required' }),
      want: 'connect google manual failed reason=authentication-required',
    },
    // Provider words or a path never pass as a reason.
    {
      line: connectLine('anthropic', 'auto', { reason: 'Not signed in: /Users/me/.config/client' }),
      want: 'connect anthropic auto failed reason=unknown',
    },
    {
      line: connectLine('local', 'auto', { reason: null }),
      want: 'connect local auto failed reason=unknown',
    },
  ];
  for (const row of rows) assert.equal(row.line, row.want);
});

test('a fetch line names the family, the host and the outcome, and never a URL, a query or a reply', () => {
  const both = ['cdn.agentclientprotocol.com', 'dl.google.com'];
  const refused: FetchOutcome = {
    outcome: 'refused',
    version: '0.170.0',
    reason: 'Its signature does not name the OpenAI Developer ID team 2DC432GLL2.',
    code: 'signature',
    hosts: ['registry.npmjs.org'],
  };
  const rows = [
    {
      line: fetchLine('google', { outcome: 'current', hosts: both.slice(0, 1) }, 411.6),
      want: 'fetch google current host=cdn.agentclientprotocol.com ms=412',
    },
    // A newer build refused before is skipped, and the line says which and why.
    {
      line: fetchLine(
        'anthropic',
        {
          outcome: 'current',
          version: '2.1.400',
          code: 'refused-before',
          hosts: ['downloads.example'],
        },
        96,
      ),
      want: 'fetch anthropic current host=downloads.example version=2.1.400 reason=refused-before ms=96',
    },
    {
      line: fetchLine('google', { outcome: 'fetched', version: '1.5.6', hosts: both }, 48210),
      want: 'fetch google fetched host=cdn.agentclientprotocol.com,dl.google.com version=1.5.6 ms=48210',
    },
    // The card's sentence stays on the card. The line carries its code.
    {
      line: fetchLine('openai', refused, 61022),
      want: 'fetch openai refused host=registry.npmjs.org version=0.170.0 reason=signature ms=61022',
    },
    {
      line: fetchLine('anthropic', { outcome: 'unavailable', code: 'platform', hosts: [] }, 0.2),
      want: 'fetch anthropic failed host=none reason=platform ms=0',
    },
    // A reply's words, a URL with a query or a version that does not parse never reach the log.
    {
      line: fetchLine(
        'openai',
        {
          outcome: 'refused',
          version: 'Not Found',
          code: 'Not Found: https://registry.npmjs.org/x?token=abc',
          hosts: ['registry.npmjs.org/x?token=abc'],
        },
        5,
      ),
      want: 'fetch openai refused host=unknown version=unknown reason=unknown ms=5',
    },
  ];
  for (const row of rows) assert.equal(row.line, row.want);
});

test('each connect writes one line when it connects or fails, and a kept retry fails once then connects', () => {
  let now = 0;
  const lines: string[] = [];
  const log = new ConnectLog(
    () => now,
    (line) => lines.push(line),
  );
  log.ok('openai');
  assert.deepEqual(lines, [], 'nothing is written for a connect that never began');
  log.begin('openai', 'auto');
  now = 40;
  log.ok('openai');
  log.ok('openai');
  log.begin('google', 'manual');
  log.failed('google', 'google-terms-not-acknowledged');
  log.failed('google', 'blocked');
  // Local's launch reconnect tries every few seconds while the runtime is down.
  log.begin('local', 'auto');
  log.failed('local', 'connection-failed', true);
  now = 50;
  log.begin('local', 'auto');
  log.failed('local', 'connection-failed', true);
  now = 90;
  log.ok('local');
  assert.deepEqual(lines, [
    'connect openai auto ok ms=40',
    'connect google manual failed reason=google-terms-not-acknowledged',
    'connect local auto failed reason=connection-failed',
    'connect local auto ok ms=50',
  ]);
});
