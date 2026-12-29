import type { Sandbox } from '../host/sandbox.ts';

export { missing } from '../host/sandbox-test-support.ts';

/** A sandbox that lets everything through and keeps what it was asked. */
export function openSandbox(problems: (string | null)[] = []) {
  const calls: { program: string; argv: readonly string[]; sites: readonly string[] }[] = [];
  let tests = 0;
  let done = 0;
  const test = async () => problems[tests++] ?? null;
  const sandbox: Sandbox = {
    test,
    problem: test,
    confine: async (program, argv, { sites }) => {
      calls.push({ program, argv, sites });
      return {
        executable: '/usr/bin/env',
        argv: ['THROUGH=1', program, ...argv],
        refused: () => ['blocked.example.com'],
        done: () => {
          done += 1;
        },
      };
    },
    reader: () => () => false,
    close: async () => {},
  };
  return { sandbox, calls, tests: () => tests, done: () => done };
}

/** A sandbox a test makes once it knows the folder it stands in. */
export function laterSandbox() {
  let real: Sandbox | undefined;
  const made = () => {
    if (!real) throw Error('The sandbox is not made yet.');
    return real;
  };
  const sandbox: Sandbox = {
    test: () => made().test(),
    problem: () => made().problem(),
    confine: (...args) => made().confine(...args),
    reader: (path) => made().reader(path),
    close: async () => real?.close(),
  };
  return {
    sandbox,
    make: (value: Sandbox) => {
      real = value;
    },
  };
}
