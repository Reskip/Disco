function escapeShellArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Loose shape check for GitHub / GitLab personal access tokens we will put
 * into a git-credentials file.
 */
export function isLikelyGitToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{20,255}$/.test(token);
}

/**
 * Encode pairs into the GIT_CONFIG_PARAMETERS single-quote protocol.
 */
export function buildGitConfigParameters(pairs: readonly string[]): string {
  return pairs
    .map((pair) => pair.trim())
    .filter((pair) => pair.length > 0)
    .map((pair) => escapeShellArg(pair))
    .join(' ');
}
