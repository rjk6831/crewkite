import { spawnSync } from 'node:child_process';
import { neutralFolder } from '@crewkite/client/windows-host';
import { ConnectionIdSchema, GoogleApiKeySchema } from '@crewkite/contracts';
import { type LocalInputHelper, resolveLocalInputHelper } from '../local/secure-input.ts';

export type ProjectKeys = {
  available(): boolean;
  save(id: string, key: string): void;
  read(id: string): string;
  forget(id: string): void;
};

export function projectKeys(helper?: LocalInputHelper): ProjectKeys {
  function run(projectKey: 'save' | 'read' | 'forget', id: string, key?: string) {
    if (!helper || process.platform !== 'darwin' || process.arch !== 'arm64')
      throw Error('Keychain unavailable.');
    const account = ConnectionIdSchema.parse(id);
    const body = Buffer.from(JSON.stringify({ projectKey, account, key }));
    const frame = Buffer.alloc(body.length + 4);
    frame.writeUInt32BE(body.length);
    body.copy(frame, 4);
    body.fill(0);
    try {
      const result = spawnSync(resolveLocalInputHelper(helper), [], {
        env: {},
        cwd: neutralFolder(),
        input: frame,
        stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
        timeout: 3000,
        killSignal: 'SIGKILL',
        maxBuffer: 512,
      });
      const output = result.output?.[3];
      try {
        if (result.error || result.status !== 0) throw Error('Keychain unavailable.');
        if (projectKey !== 'read') return '';
        const parsed = GoogleApiKeySchema.safeParse(output?.toString());
        if (!parsed.success) throw Error('Keychain unavailable.');
        return parsed.data;
      } finally {
        output?.fill(0);
      }
    } finally {
      frame.fill(0);
    }
  }
  return {
    available: () => {
      if (!helper || process.platform !== 'darwin' || process.arch !== 'arm64') return false;
      try {
        return !!resolveLocalInputHelper(helper);
      } catch {
        return false;
      }
    },
    save: (id, key) => run('save', id, key),
    read: (id) => run('read', id),
    forget: (id) => run('forget', id),
  };
}
