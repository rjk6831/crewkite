import { apiKeySignInBlock, type ChatFamily } from '@crewkite/contracts';

/**
 * The browser preview shows the sign-in command for each profile.
 * Only an API connection asks for a key.
 */
export function previewLoginLine(
  family: ChatFamily,
  profileId: string,
  subscription = false,
): string {
  const root = '/Users/you/.crewkite/providers';
  // A second subscription account names no sign-in method, so the client offers its own choices.
  if (family === 'anthropic')
    return `CLAUDE_CONFIG_DIR='${root}/anthropic/claude-profiles/${profileId}' claude auth login${subscription ? '' : ' --console'}`;
  const login = `CODEX_HOME='${root}/openai/codex-profiles/${profileId}' codex login`;
  return subscription ? login : apiKeySignInBlock('OpenAI API key', `${login} --with-api-key`);
}
