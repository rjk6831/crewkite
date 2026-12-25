import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntimeIntegrity } from '../packages/client/src/runtime-integrity.ts';

/** node.exe from node-v24.22.0-win-x64.zip, as the Node project's SHASUMS256.txt lists it. */
export const windowsNodeSha256 = 'ba93f9a70bd86fce3ebbb39ec758501458453467aa92a34a0a3602d1e3fc2b9c';
export const windowsInstallerName = 'CrewKite-windows-x64-setup.exe';

const assets = fileURLToPath(new URL('../packaging/windows/', import.meta.url));
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const run = (executable, argv, options = {}) => {
  const ran = spawnSync(executable, argv, { stdio: 'inherit', timeout: 600_000, ...options });
  if (ran.error) throw ran.error;
  if (ran.status !== 0) throw new Error(`${basename(executable)} failed with ${ran.status}.`);
};

/** The checkout's own packages, from the lockfile and with no package's scripts run. */
export function installWindowsDependencies(checkout) {
  // pnpm is a .cmd file on Windows, and only a shell starts one. Every word here is fixed.
  run('pnpm install --frozen-lockfile --ignore-scripts --prefer-offline', [], {
    cwd: checkout,
    shell: true,
  });
}

/** Compiles the programs from the committed source and names what the runtime manifest proves. */
export function buildWindowsHost(checkout, node) {
  run(node, [join(checkout, 'scripts/build-windows-helper.mjs'), '--package'], { cwd: checkout });
  const path = join(checkout, 'out/crewkite-host.exe');
  sign([path]);
  return {
    path,
    brand: join(checkout, 'out/brand.exe'),
    identity: {
      sha256: digest(path),
      sourceHash: digest(join(checkout, 'packages/client/src/windows/host-helper.c')),
    },
  };
}

/**
 * Signing is off until CREWKITE_WINDOWS_SIGN names a program that signs the file it is given, and
 * CREWKITE_WINDOWS_PUBLISHER the name its certificate must carry. Everything else about a build
 * is the same either way, so the first signed release updates an unsigned one in place.
 */
export function signing(environment = process.env) {
  const command = environment.CREWKITE_WINDOWS_SIGN;
  const publisher = environment.CREWKITE_WINDOWS_PUBLISHER;
  if (!command && !publisher) return null;
  if (!command || !isAbsolute(command) || /["$`%\r\n]/.test(command) || !existsSync(command))
    throw new Error(
      'CREWKITE_WINDOWS_SIGN must name an existing signing program by its full path.',
    );
  if (!publisher)
    throw new Error('CREWKITE_WINDOWS_PUBLISHER must name the publisher the certificate carries.');
  return { command, publisher };
}

function sign(paths) {
  const signer = signing();
  if (!signer) return false;
  for (const path of paths) {
    run(signer.command, [path]);
    // The path goes in as data, so nothing in it is read as a command.
    const [status, subject] = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$s = Get-AuthenticodeSignature -LiteralPath $env:CREWKITE_SIGNED; $s.Status; $s.SignerCertificate.Subject; [bool]$s.TimeStamperCertificate',
      ],
      { encoding: 'utf8', env: { ...process.env, CREWKITE_SIGNED: path } },
    ).split(/\r?\n/);
    if (status !== 'Valid' || !subject.includes(`CN=${signer.publisher}`))
      throw new Error(`${basename(path)} did not get a valid signature from the publisher.`);
  }
  return true;
}

/**
 * Takes every folder link out of the staged app and lists it, because an installer carries plain
 * files. links.mjs makes them again where the app is installed.
 */
export function collectLinks(root) {
  const links = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const state = lstatSync(path);
      if (state.isSymbolicLink()) {
        const target = realpathSync(path);
        const part = relative(realpathSync(root), target);
        if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part))
          throw new Error(`A packaged link leaves the app: ${relative(root, path)}.`);
        if (!statSync(path).isDirectory())
          throw new Error(`A packaged link must name a folder: ${relative(root, path)}.`);
        links.push({ path, target: part });
      } else if (state.isDirectory()) walk(path);
    }
  };
  walk(root);
  for (const { path } of links) unlinkSync(path);
  const slashes = (path) => path.split(sep).join('/');
  return links.map(({ path, target }) => ({
    path: slashes(relative(root, path)),
    target: slashes(target),
  }));
}

/** The common stage becomes the folder the installer copies, in Electron's Windows layout. */
export async function assembleWindowsPackage({ stage, version, icon, brand }) {
  stage = realpathSync(stage);
  if (!/^\d+\.\d+\.\d+$/.test(version ?? ''))
    throw new Error('The Windows package needs its release version.');
  if (existsSync(join(stage, 'state')) || existsSync(join(stage, 'resources/app')))
    throw new Error('The Windows stage already holds state or an app.');
  const app = join(stage, 'resources/app');
  const runtime = join(app, 'runtime');
  const manifestPath = join(stage, 'app/runtime/manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.node?.platform !== 'win32' || !manifest.windowsHost)
    throw new Error('The Windows runtime manifest has an unsupported native identity.');
  manifest.layout = 'installed';
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const packagePath = join(stage, 'app/package.json');
  const desktop = JSON.parse(readFileSync(packagePath, 'utf8'));
  Object.assign(desktop, { name: 'crewkite', productName: 'CrewKite', version });
  writeFileSync(packagePath, `${JSON.stringify(desktop, null, 2)}\n`);
  renameSync(join(stage, 'app'), app);
  const executable = join(stage, 'CrewKite.exe');
  renameSync(join(stage, 'electron.exe'), executable);
  run(brand, [executable, icon, version]);
  sign([executable]);

  const distribution = join(stage, 'resources/distribution');
  mkdirSync(distribution);
  for (const entry of ['NOTICE', 'README.md', 'notices', 'docs'])
    renameSync(join(stage, entry), join(distribution, entry));
  copyFileSync(join(distribution, 'notices/LICENSE'), join(distribution, 'LICENSE'));
  mkdirSync(join(stage, 'resources/bin'));
  writeFileSync(
    join(stage, 'resources/bin/crewkite.cmd'),
    '@"%~dp0..\\app\\runtime\\bin\\node.exe" "%~dp0..\\app\\runtime\\apps\\cli\\src\\installed.ts" %*\r\n',
  );
  const links = collectLinks(join(stage, 'resources'));
  writeFileSync(join(stage, 'resources/links.json'), `${JSON.stringify(links, null, 2)}\n`);
  copyFileSync(join(assets, 'links.mjs'), join(stage, 'resources/links.mjs'));
  verifyRuntimeIntegrity(runtime);
  return { app, runtime, executable };
}

/** The checksum file is part of every build, signed or not. */
export function buildWindowsInstaller({ stage, output, version }) {
  const makensis = process.env.CREWKITE_MAKENSIS;
  if (!makensis || !isAbsolute(makensis)) throw new Error('CREWKITE_MAKENSIS must name makensis.');
  const longest = Math.max(
    ...readdirSync(stage, { recursive: true }).map((path) => String(path).length),
  );
  // Windows programs, NSIS among them, stop at 259 characters. This leaves room for the folder.
  if (longest > 170) throw new Error(`A packaged path is too long to install: ${longest}.`);
  mkdirSync(output, { recursive: true });
  const installer = join(output, windowsInstallerName);
  const signer = signing();
  run(makensis, [
    '-V2',
    '-WX',
    '-INPUTCHARSET',
    'UTF8',
    `-DVERSION=${version}`,
    `-DPAYLOAD=${stage}`,
    `-DOUTPUT=${installer}`,
    ...(signer ? [`-DSIGN="${signer.command}"`] : []),
    join(assets, 'crewkite.nsi'),
  ]);
  const signed = sign([installer]);
  writeFileSync(join(output, 'SHA256SUMS'), `${digest(installer)}  ${windowsInstallerName}\n`);
  return { installer, signed };
}
