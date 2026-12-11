import { test } from 'node:test';
import { runCombinedScenarios } from './combined-scenarios.ts';

test('combined tasks share seven real dispatches and require a separate full barrier: a ref receipt interruption', (t) =>
  runCombinedScenarios(t, [['recovered']]));
