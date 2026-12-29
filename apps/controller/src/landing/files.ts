/** A change of the project that is not over. Null files mean it has named none, so it holds all. */
export type Unfinished = {
  taskId: string;
  title: string;
  /** When its work began. The earlier of two changes goes first. */
  since: string;
  files: readonly string[] | null;
};

/** The change that has to end first, and the file both want. Null when one of them names none. */
export type FileWait = { taskId: string; title: string; path: string | null };

// Two names that differ only in case or in how an accent is stored are one file on most Macs.
const key = (path: string) => path.normalize('NFC').toLowerCase().replace(/\/+$/, '');

/** The first of `files` that is one of `named`, or a file in a folder of it. */
export function sharedFile(files: readonly string[], named: readonly string[]): string | null {
  const names = named.map(key);
  return (
    files.find((file) => {
      const one = key(file);
      return names.some(
        (name) => one === name || one.startsWith(`${name}/`) || name.startsWith(`${one}/`),
      );
    }) ?? null
  );
}

/** The first of `others` that holds one of `files`, or any file when either side named none. */
export function firstHold(
  others: readonly Unfinished[],
  files: readonly string[] | null,
): FileWait | null {
  for (const { taskId, title, files: held } of others) {
    const path = files && held && sharedFile(files, held);
    if (path || !files || !held) return { taskId, title, path: path || null };
  }
  return null;
}

/** Whether `one` began before `two`. The order is total, so two changes never wait for each other. */
export const began = (
  one: Pick<Unfinished, 'since' | 'taskId'>,
  two: Pick<Unfinished, 'since' | 'taskId'>,
): boolean => `${one.since} ${one.taskId}` < `${two.since} ${two.taskId}`;

export const waitLine = ({ title, path }: FileWait): string =>
  path ? `“${title}” works on ${path} and goes first.` : `“${title}” goes first.`;
