import { test } from 'node:test';
import { runCombinedScenarios } from './combined-scenarios.ts';

test('combined tasks share seven real dispatches and require a separate full barrier: paused', (t) =>
  runCombinedScenarios(t, [['paused']]));
