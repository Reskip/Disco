import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readGitState } from './index';

const getGitState = async (dir: string) => (await readGitState(dir)).sha;
const getCurrentBranch = async (dir: string) => (await readGitState(dir)).ref;

async function createTestRepo(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
  const git = simpleGit(dirPath);

  // Initialize repo with explicit "main" default branch so tests are
  // agnostic to the host's init.defaultBranch config (older systems still
  // default to "master").
  await git.init(['--initial-branch=main']);
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');

  // Create initial commit
  await fs.writeFile(path.join(dirPath, 'README.md'), '# Test Repo', 'utf-8');
  await git.add('README.md');
  await git.commit('Initial commit');
}

/**
 * Helper: Create a test repo with multiple branches
 */
async function createTestRepoWithBranches(dirPath: string): Promise<void> {
  await createTestRepo(dirPath);
  const git = simpleGit(dirPath);

  // Create and commit on feature branch
  await git.checkoutLocalBranch('feature-branch');
  await fs.writeFile(path.join(dirPath, 'feature.txt'), 'feature', 'utf-8');
  await git.add('feature.txt');
  await git.commit('Add feature');

  // Return to main
  await git.checkout('main');
}

/**
 * Helper: Create a bare repository (simulates remote)
 */
describe('getCurrentBranch', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'disco-git-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('should return current branch name', async () => {
    await createTestRepo(tempDir);
    const branch = await getCurrentBranch(tempDir);
    expect(branch).toBe('main');
  });

  it('should return correct branch after checkout', async () => {
    await createTestRepoWithBranches(tempDir);
    const git = simpleGit(tempDir);

    await git.checkout('feature-branch');
    const branch = await getCurrentBranch(tempDir);
    expect(branch).toBe('feature-branch');
  });

  it('reports HEAD for a detached commit', async () => {
    await createTestRepo(tempDir);
    const git = simpleGit(tempDir);

    // Get first commit SHA
    const log = await git.log({ maxCount: 1 });
    const sha = log.latest?.hash;

    if (sha) {
      await git.checkout(sha);
      const branch = await getCurrentBranch(tempDir);
      expect(branch).toBe('HEAD');
    }
  });
});

describe('getGitState', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'disco-git-test-'));
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors (racing with git operations)
    }
  });

  it('should return SHA for clean working directory', async () => {
    await createTestRepo(tempDir);
    const state = await getGitState(tempDir);

    expect(state).toMatch(/^[0-9a-f]{40}$/);
    expect(state).not.toContain('-dirty');
  });

  it('should return SHA-dirty for uncommitted changes', async () => {
    await createTestRepo(tempDir);

    // Add uncommitted change
    await fs.writeFile(path.join(tempDir, 'README.md'), '# Modified', 'utf-8');

    const state = await getGitState(tempDir);

    expect(state).toMatch(/^[0-9a-f]{40}-dirty$/);
    expect(state).toContain('-dirty');
  });

  it('should return SHA-dirty for untracked files', async () => {
    await createTestRepo(tempDir);

    // Add untracked file
    await fs.writeFile(path.join(tempDir, 'untracked.txt'), 'content', 'utf-8');

    const state = await getGitState(tempDir);
    expect(state).toContain('-dirty');
  });

  it('should return SHA-dirty for staged but uncommitted changes', async () => {
    await createTestRepo(tempDir);
    const git = simpleGit(tempDir);

    await fs.writeFile(path.join(tempDir, 'staged.txt'), 'content', 'utf-8');
    await git.add('staged.txt');

    const state = await getGitState(tempDir);
    expect(state).toContain('-dirty');
  });

  it('should return unknown for non-git directory', async () => {
    await fs.mkdir(path.join(tempDir, 'not-a-repo'), { recursive: true });
    const state = await getGitState(path.join(tempDir, 'not-a-repo'));

    expect(state).toBe('unknown');
  });

  it('should return unknown for non-existent directory', async () => {
    const state = await getGitState(path.join(tempDir, 'does-not-exist'));
    expect(state).toBe('unknown');
  });

  it('should return unknown for repo with no commits', async () => {
    await fs.mkdir(tempDir, { recursive: true });
    const git = simpleGit(tempDir);
    await git.init();

    const state = await getGitState(tempDir);
    expect(state).toBe('unknown');
  });

  it('should update state after cleaning working directory', async () => {
    await createTestRepo(tempDir);
    const git = simpleGit(tempDir);

    // Add dirty change
    await fs.writeFile(path.join(tempDir, 'dirty.txt'), 'content', 'utf-8');

    let state = await getGitState(tempDir);
    expect(state).toContain('-dirty');

    // Clean up by committing
    await git.add('dirty.txt');
    await git.commit('Add dirty file');

    state = await getGitState(tempDir);
    expect(state).not.toContain('-dirty');
    expect(state).toMatch(/^[0-9a-f]{40}$/);
  });
});
