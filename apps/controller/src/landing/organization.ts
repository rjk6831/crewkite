import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { type OrganizationRead, OrganizationRulesSchema } from '@crewkite/contracts';
import { clean } from './gate.ts';

// The rules an organization signed for this computer (Proposed ADR 0102). They lie in a folder that
// only an administrator can write, with the key they are signed for. Once any of the three files is
// there, all of them have to check out, and nothing lands until they do.

const RULES = 'organization.json';
const SIGNATURE = 'organization.sig';
const KEY = 'organization.pub';
const FILES = [RULES, SIGNATURE, KEY] as const;
const MAX_BYTES = 64 * 1024;

/** The folder of the system CrewKite reads. Landing is off on Windows, so none is read there. */
const FOLDERS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/Library/Application Support/CrewKite',
  linux: '/etc/crewkite',
};

type Place = {
  folder: string | undefined;
  /** The account that has to own the files, and the folder above which nobody looks. For tests. */
  owner?: number;
  top?: string;
};

/** What the file is, or null when there is none. */
const look = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

class Refused extends Error {}

export class Organization {
  private readonly place: Required<Place>;

  constructor({ folder, owner = 0, top = '/' }: Place = { folder: FOLDERS[process.platform] }) {
    this.place = { folder: folder as string, owner, top };
  }

  /** Null on a computer that no organization set up. Each call reads and checks the files again. */
  read(): OrganizationRead | null {
    const { folder } = this.place;
    if (!folder) return null;
    try {
      const files = FILES.map((name) => ({ name, stats: look(join(folder, name)) }));
      if (files.every(({ stats }) => !stats)) return null;
      const missing = files.find(({ stats }) => !stats);
      if (missing) throw new Refused(`${missing.name} is missing.`);
      this.onlyFor(folder);
      return checked(folder);
    } catch (error) {
      const problem = error instanceof Refused ? error.message : 'They could not be read.';
      return {
        rules: null,
        digest: null,
        problem: clean(
          `The rules of your organization in ${folder} do not check out, so nothing lands on this computer. ${problem}`,
          300,
        ),
      };
    }
  }

  /** Every file and folder on the way has to belong to the administrator alone. */
  private onlyFor(folder: string) {
    const { owner, top } = this.place;
    const above: string[] = [];
    for (let path = folder; ; path = dirname(path)) {
      above.push(path);
      if (path === top || path === dirname(path)) break;
    }
    for (const path of [...above, ...FILES.map((name) => join(folder, name))]) {
      const stats = look(path);
      const right = above.includes(path) ? stats?.isDirectory() : stats?.isFile();
      if (!stats || !right) throw new Refused(`${path} is a link or no plain file.`);
      if (stats.uid !== owner || stats.mode & 0o022)
        throw new Refused(`An account that is no administrator can change ${path}.`);
    }
  }
}

/** The rules in the folder, once the signature fits every byte of them. */
function checked(folder: string): OrganizationRead {
  const [rules, signature, key] = FILES.map((name) => {
    const bytes = readFileSync(join(folder, name));
    if (bytes.length > MAX_BYTES) throw new Refused(`${name} is too large.`);
    return bytes;
  }) as [Buffer, Buffer, Buffer];
  let signer: ReturnType<typeof createPublicKey>;
  try {
    signer = createPublicKey(key);
  } catch {
    throw new Refused(`${KEY} holds no public key.`);
  }
  if (signer.asymmetricKeyType !== 'ed25519') throw new Refused(`${KEY} is no Ed25519 key.`);
  if (!verify(null, rules, signer, signature))
    throw new Refused(`${SIGNATURE} is not the signature of these rules by that key.`);
  let value: unknown;
  try {
    value = JSON.parse(rules.toString('utf8'));
  } catch {
    throw new Refused(`${RULES} is no JSON.`);
  }
  const parsed = OrganizationRulesSchema.safeParse(value);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const names = issue?.code === 'unrecognized_keys' ? issue.keys.slice(0, 1) : [];
    const where = [...(issue?.path ?? []), ...names].join('.') || 'the file';
    throw new Refused(`This version of CrewKite cannot read ${where} in ${RULES}.`);
  }
  const digest = createHash('sha256').update(rules).digest('hex');
  return { rules: parsed.data, digest, problem: null };
}
