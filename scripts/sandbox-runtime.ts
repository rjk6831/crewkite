import type { CopyBudget } from '../apps/controller/src/host/toolchain.ts';
import { copyRuntimeStore, type StorePackage } from './runtime-packages.ts';

// The sandbox the controller runs the project's checks in, in a private store in the package. It is
// JavaScript that the packaged Node runs, and small helpers it starts inside the sandbox.

export const SANDBOX_RUNTIME = '@anthropic-ai/sandbox-runtime';

/**
 * The sandbox runtime and its closure, pinned by version, edges and license file. CrewKite has no
 * sandbox on Windows yet, so the Windows programs stay behind. The system call filter is for Linux.
 */
export const sandboxRuntimePackages = (platform: NodeJS.Platform): StorePackage[] => [
  {
    name: SANDBOX_RUNTIME,
    version: '0.0.84',
    edges: ['@pondwader/socks5-server', 'commander', 'node-forge', 'zod'],
    optionalPeers: ['@microsoft/mxc-sdk'],
    license: 'LICENSE',
    without: ['vendor/srt-win', ...(platform === 'linux' ? [] : ['vendor/seccomp'])],
  },
  { name: '@pondwader/socks5-server', version: '1.0.10', edges: [], license: 'LICENSE' },
  { name: 'commander', version: '12.1.0', edges: [], license: 'LICENSE' },
  { name: 'node-forge', version: '1.4.5', edges: [], license: 'LICENSE' },
  { name: 'zod', version: '3.25.76', edges: [], license: 'LICENSE' },
];

export const stageSandboxRuntime = (options: {
  source: string;
  runtime: string;
  platform: NodeJS.Platform;
  budget: CopyBudget;
}) =>
  copyRuntimeStore({
    source: options.source,
    from: 'apps/controller/package.json',
    destination: options.runtime,
    // The longest file in this store needs 175 characters in the Windows layout. NSIS gets 170.
    realm: options.platform === 'win32' ? '.srt' : '.sandbox-store',
    roots: [SANDBOX_RUNTIME],
    packages: sandboxRuntimePackages(options.platform),
    budget: options.budget,
  });
