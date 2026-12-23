import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compiles the Windows helper with the installed Visual Studio build tools. It never runs it.
if (process.platform !== 'win32') throw new Error('The Windows helper builds on Windows only.');
if (process.arch !== 'x64') throw new Error('The Windows helper builds on x64 only.');

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const source = join(root, 'packages/client/src/windows/host-helper.c');
const output = join(root, 'out', 'crewkite-host.exe');
const programs = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
const found = spawnSync(
  join(programs, 'Microsoft Visual Studio/Installer/vswhere.exe'),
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
    `cl /nologo /W4 /WX /O2 /MT /guard:cf /utf-8 "/Fo${objects}\\\\" "/Fe${output}" "${source}" /link advapi32.lib /CETCOMPAT /DYNAMICBASE`,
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
console.log(`Built ${output}`);
