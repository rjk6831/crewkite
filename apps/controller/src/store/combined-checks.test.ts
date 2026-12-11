import { test } from 'node:test';
import { runCombinedScenarios } from './combined-scenarios.ts';

test('combined tasks share seven real dispatches and require a separate full barrier: a failed interaction, a stop or close before the check, an empty journal, a stop and an unknown owner', (t) =>
  runCombinedScenarios(t, [
    [
      'interaction-failed',
      'stopped-before-check',
      'closed-before-check',
      'empty-journal',
      'stopped',
      'unknown',
    ],
  ]));
