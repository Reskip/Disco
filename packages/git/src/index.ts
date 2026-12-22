import { simpleGit } from 'simple-git';
import { resolveGitBinary } from './git-binary';

export { resolveGitBinary } from './git-binary';

export interface GitDiagnostic {
  status: 'ready' | 'missing';
  binary?: string;
  version?: string;
  detail?: string;
}

export interface GitDiagnosticOptions {
  resolveBinary?: () => string;
  version?: () => Promise<{
    installed: boolean;
    major: number;
    minor: number;
    patch: number;
  }>;
}
export async function diagnoseGit(options: GitDiagnosticOptions = {}): Promise<GitDiagnostic> {
  try {
    const binary = (options.resolveBinary ?? resolveGitBinary)();
    const result = await (options.version ?? (() => createGit().git.version()))();
    if (!result.installed) {
      return {
        status: 'missing',
        detail:
          'Git executable is unavailable. Install Git, ensure it is executable on PATH, ' +
          'and verify `git --version` before retrying.',
      };
    }
    return {
      status: 'ready',
      binary,
      version: `${result.major}.${result.minor}.${result.patch}`,
    };
  } catch (error) {
    return {
      status: 'missing',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

let binary: string | undefined;

/** Only the executor inspects session worktrees. Git commands have no interactive prompts. */
export function createGit(baseDir?: string) {
  binary ??= resolveGitBinary();
  const git = simpleGit({
    baseDir,
    binary,
    unsafe: {
      // The binary comes from the local resolver, including Windows Program Files.
      allowUnsafeCustomBinary: true,
      allowUnsafeEditor: true,
      allowUnsafeConfigEnvCount: true,
      allowUnsafeConfigPaths: true,
    },
  });
  return { git };
}

/** Read branch, commit and dirty flag together so they describe the same checkout. */
export async function readGitState(directory: string) {
  try {
    const { git } = createGit(directory);
    const status = await git.raw([
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=normal',
    ]);
    const oid = status.match(/^# branch\.oid ([0-9a-f]+)$/m)?.[1];
    const head = status.match(/^# branch\.head (.+)$/m)?.[1]?.trim();
    const dirty = /^(?:1|2|u|\?) /m.test(status);
    return {
      ref: head === '(detached)' ? 'HEAD' : head || 'unknown',
      sha: oid ? oid + (dirty ? '-dirty' : '') : 'unknown',
    };
  } catch {
    return { ref: 'unknown', sha: 'unknown' };
  }
}
