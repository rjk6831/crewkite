import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// These are the seven public tests at the source revision listed in primary/source.txt.
const originalNames = [
  'the task format accepts a complete task and refuses each malformed one',
  'the repository field defaults to the checkout the harness runs from',
  'a task folder loads only when every file matches its id and no id repeats',
  'every task shipped with the harness carries a verification record and a solution commit',
  'a task verifies only when its checks fail on the base commit and pass on the solution',
  'a scripted run of two tasks writes one JSON file and a table that disclose every task asked for',
  'the work folder sits outside the checkout and a repository lookup in a scratch copy finds none',
];

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function gradeResult(log, status) {
  const counts = Object.fromEntries(
    [...log.matchAll(/^ℹ (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)].map(
      ([, key, value]) => [key, Number(value)],
    ),
  );
  const passed = new Set([...log.matchAll(/^✔ (.+) \([0-9.]+ms\)$/gm)].map((match) => match[1]));
  const originalsPassed = originalNames.every((name) => passed.has(name));
  return {
    tests: counts.tests ?? null,
    passed: counts.pass ?? null,
    failed: counts.fail ?? null,
    skipped: counts.skipped ?? null,
    originalNames,
    originalsPassed,
    passedGate:
      status === 0 && counts.tests >= 9 && counts.pass === counts.tests && originalsPassed,
  };
}

export function receipt(trial, details = {}) {
  const from = (name) => read(join(trial, name));
  const json = (name) => JSON.parse(from(name) || 'null');
  const runner = json('runtime-exit.json');
  if (!details.arm) return { runner };

  const state = json('thread.json');
  const messages = (state?.messages ?? []).filter(({ author }) => author.kind === 'system');
  const merge = messages.find(({ text }) =>
    /^Slice \d+ finished: [1-9]\d* files? merged\.$/.test(text),
  );
  const modelCalls = [];
  for (const line of from('model-log.jsonl').split('\n').filter(Boolean)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // The stream can be interrupted in the middle of its last record.
      continue;
    }
    if (entry.data?.type === 'llm.prediction.input') modelCalls.push(entry.timestamp);
  }
  const start = Date.parse(runner?.startedAt);
  const milestone = (at) => {
    if (!at || !Number.isFinite(start)) return null;
    const end = Date.parse(at);
    return {
      at,
      seconds: (end - start) / 1000,
      calls: modelCalls.filter((call) => call >= start && call <= end).length,
    };
  };
  return {
    ...details,
    runner,
    milestones: {
      admittedPlan: milestone(runner?.admittedAt),
      firstMergedEdit: milestone(merge?.at),
      finished: milestone(runner?.finishedAt),
      stopped: runner?.finishedAt ? null : milestone(runner?.exitedAt),
    },
    modelCallsObserved: modelCalls.length,
    phase: state?.thread.plan?.phase ?? null,
    slices: (state?.thread.plan?.slices ?? []).map(
      ({ id, status, assignment, lane, doneWhen, replan }) => {
        const related = new RegExp(`\\bslice ${id}\\b`, 'i');
        return {
          id,
          status,
          assignment,
          lane,
          doneWhen,
          replan,
          checks: (state.thread.checks?.runs ?? [])
            .filter(({ slice }) => slice === id)
            .map(({ checkId, trigger, status, reason }) => ({ checkId, trigger, status, reason })),
          turnFailures: state.turns
            .filter(({ slice, failure, stopCause }) => slice === id && (failure || stopCause))
            .map(({ role, failure, stopCause }) => ({ role, failure, stopCause })),
          systemLines: messages
            .filter(({ text }) => related.test(text))
            .map(({ at, text }) => ({ at, text })),
        };
      },
    ),
    stopLines: messages
      .filter(({ text }) => /\b(?:stopped|halted)\b/i.test(text))
      .map(({ text }) => text),
    grade: gradeResult(from('grade.log'), details.gradeStatus),
  };
}
