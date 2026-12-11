import { test } from 'node:test';
import { runCombinedScenarios } from './combined-scenarios.ts';

test('combined tasks share seven real dispatches and require a separate full barrier: provider quota', (t) =>
  runCombinedScenarios(t, [['quota', 'quota-both', 'quota-stop']]));
