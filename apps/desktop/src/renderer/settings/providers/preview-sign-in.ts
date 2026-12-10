import { apiKeySignInBlock, type ChatFamily } from '@crewkite/contracts';

/**
 * The sign-in line the controller returns for an API connection, as the browser preview shows it.
 * Each client signs in to the connection's own profile folder and takes the key in the terminal.
 */
export function previewLoginLine(
  family: ChatFamily,
  profileId: string,
  subscription = false,
): string {
  const root = '/Users/you/.crewkite/providers';
  // A second subscription account names no sign-in method, so the client offers its own choices.
  return family === 'anthropic'
    ? `CLAUDE_CONFIG_DIR='${root}/anthropic/claude-profiles/${profileId}' claude auth login${subscription ? '' : ' --console'}`
    : apiKeySignInBlock(
        'OpenAI API key',
        `CODEX_HOME='${root}/openai/codex-profiles/${profileId}' codex login --with-api-key`,
      );
}
