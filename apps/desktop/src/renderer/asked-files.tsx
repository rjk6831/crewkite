import type { ChatAskedFiles } from '@crewkite/contracts';

/** Every file an answer covers, and apart from that what is in them, or the start of it. */
export function AskedFiles({ files, detail }: { files: ChatAskedFiles; detail: string | null }) {
  const { paths, whole } = files;
  return (
    <>
      <details>
        <summary>
          {paths.length === 1 ? 'The file' : `All ${paths.length} files`} this answer covers
        </summary>
        <pre>{paths.join('\n')}</pre>
      </details>
      {detail && (
        <details>
          <summary>
            {whole ? 'What is in them' : 'The start of what is in them, cut because it is long'}
          </summary>
          <pre>{detail}</pre>
          {!whole && <p>The rest is not shown here. Read it in the files before you answer.</p>}
        </details>
      )}
    </>
  );
}
