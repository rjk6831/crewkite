import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compiles the Windows helper and the test shim with the installed Visual Studio build tools. It never runs them.
if (process.platform !== 'win32') throw new Error('The Windows helper builds on Windows only.');
if (process.arch !== 'x64') throw new Error('The Windows helper builds on x64 only.');

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const programs = [
  ['packages/client/src/windows/host-helper.c', 'crewkite-host.exe'],
  // Tests only. Packaging copies the helper by name and never this.
  ['packages/testkit/src/windows/script-shim.c', 'crewkite-test-shim.exe'],
  // Packaging only. It names the app's own program.
  ...(process.argv.includes('--package') ? [['packaging/windows/brand.c', 'brand.exe']] : []),
].map(([source, output]) => ({ source: join(root, source), output: join(root, 'out', output) }));
const programFiles = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
const found = spawnSync(
  join(programFiles, 'Microsoft Visual Studio/Installer/vswhere.exe'),
  [
    '-latest',
    '-products',
    '*',
    '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property',
    'installationPath',
  ],
  { encoding: 'utf8' },
);
const studio = found.stdout?.trim();
if (found.status !== 0 || !studio)
  throw new Error('Install the Visual Studio C++ build tools, then run this again.');

mkdirSync(join(root, 'out'), { recursive: true });
const objects = mkdtempSync(join(tmpdir(), 'crewkite-helper-'));
try {
  // cmd.exe is the only way to load the compiler's own environment file.
  const compile = [
    `"${join(studio, 'VC/Auxiliary/Build/vcvars64.bat')}" >nul`,
    ...programs.map(
      ({ source, output }) =>
        `cl /nologo /W4 /WX /O2 /MT /guard:cf /utf-8 "/Fo${objects}\\\\" "/Fe${output}" "${source}" /link advapi32.lib /CETCOMPAT /DYNAMICBASE`,
    ),
  ].join(' && ');
  const built = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${compile}"`], {
    cwd: root,
    stdio: 'inherit',
    windowsVerbatimArguments: true,
  });
  if (built.status !== 0) throw new Error('The Windows helper did not compile.');
} finally {
  rmSync(objects, { recursive: true, force: true });
}
for (const { output } of programs) console.log(`Built ${output}`);
