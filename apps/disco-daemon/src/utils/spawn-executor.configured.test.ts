import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { containMock, spawnMock, trackMock, untrackMock } = vi.hoisted(() => ({
  containMock: vi.fn(),
  spawnMock: vi.fn(),
  trackMock: vi.fn(),
  untrackMock: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

vi.mock('../executor-tracking.js', () => ({
  containExecutorProcess: containMock,
  markExecutorProcessExited: vi.fn(),
  trackExecutorProcess: trackMock,
  untrackExecutorProcess: untrackMock,
}));

vi.mock('@disco/core/unix', () => ({
  isValidExecutionHomeKey: (username: string) => /^[a-z_][a-z0-9_-]{0,31}$/.test(username),
}));

vi.mock('./build-resolved-config-slice.js', () => ({
  withResolvedConfig: (payload: Record<string, unknown>) => ({
    ...payload,
    resolvedConfig: {},
  }),
}));

function createMockProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: Writable;
    stdout: EventEmitter;
    stderr: EventEmitter;
    written: string;
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.pid = 4242;
  proc.written = '';
  proc.stdin = new Writable({
    write(chunk, _encoding, callback) {
      proc.written += chunk.toString();
      callback();
    },
  });
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();
  return proc;
}

function installMockExecutor(prefix: string, proc = createMockProcess()) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const executorPath = path.join(dir, 'disco-executor');
  const previousPath = process.env.DISCO_EXECUTOR_PATH;
  writeFileSync(executorPath, '#!/usr/bin/env node\n');
  process.env.DISCO_EXECUTOR_PATH = executorPath;
  spawnMock.mockReturnValue(proc);
  return {
    proc,
    restore() {
      if (previousPath === undefined) delete process.env.DISCO_EXECUTOR_PATH;
      else process.env.DISCO_EXECUTOR_PATH = previousPath;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('configured executor spawning', () => {
  beforeEach(async () => {
    vi.resetModules();
    spawnMock.mockReset();
    containMock.mockReset();
    containMock.mockResolvedValue({ status: 'verified_absent' });
    trackMock.mockReset();
    untrackMock.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { configureExecutor } = await import('./spawn-executor');
    configureExecutor(null);
  });

  it('uses execution.executor_command_template configured at startup', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { configureExecutor, spawnExecutor } = await import('./spawn-executor');

    configureExecutor({
      executor_command_template: 'kubectl run executor-{task_id} --user {unix_user} -- {command}',
    });

    spawnExecutor({ command: 'prompt' }, { logPrefix: '[test]', delegatedHomeKey: 'disco-exec' });

    expect(spawnMock).toHaveBeenCalledOnce();
    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      [
        '-c',
        expect.stringMatching(/^kubectl run executor-[0-9a-f]{8} --user disco-exec -- prompt$/),
      ],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
    expect(JSON.parse(proc.written)).toMatchObject({
      command: 'prompt',
      resolvedConfig: expect.any(Object),
    });
  });

  it('lets explicit spawn options override configured defaults', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { configureExecutor, spawnExecutor } = await import('./spawn-executor');

    configureExecutor({
      executor_command_template: 'configured {unix_user} {command}',
    });

    spawnExecutor(
      { command: 'git.clone' },
      {
        executorCommandTemplate: 'explicit {unix_user} {command}',
        delegatedHomeKey: 'explicit-user',
      }
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', 'explicit explicit-user git.clone'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
  });

  it('forwards a delegated read identity through a configured command template', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runExecutorCommand } = await import('./spawn-executor');
    const promise = runExecutorCommand(
      { command: 'branch.files.browse' },
      {
        executorCommandTemplate: 'launch --user {unix_user} -- {command}',
        delegatedHomeKey: 'alice',
      }
    );

    proc.stdout.emit(
      'data',
      Buffer.from('DISCO_EXECUTOR_RESULT {"success":true,"data":{"files":[]}}\n')
    );
    proc.emit('exit', 0);

    await expect(promise).resolves.toEqual({
      success: true,
      data: { files: [] },
    });
    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', 'launch --user alice -- branch.files.browse'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
  });

  it('calls onExit for templated spawns', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const onExit = vi.fn();
    const { configureExecutor, spawnExecutor } = await import('./spawn-executor');

    configureExecutor({ executor_command_template: 'echo {command}' });
    spawnExecutor({ command: 'git.clone' }, { onExit });

    proc.emit('exit', 17);

    expect(onExit).toHaveBeenCalledWith(17, { mode: 'templated' });
  });

  it('observes async onExit rejection without logging sensitive error details', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const onExit = vi.fn(async () => {
      throw new Error('bound token fingerprint must not be logged');
    });
    const { configureExecutor, spawnExecutor } = await import('./spawn-executor');

    configureExecutor({ executor_command_template: 'echo {command}' });
    spawnExecutor({ command: 'git.clone' }, { onExit, logPrefix: '[test]' });

    proc.emit('exit', 17);
    await vi.waitFor(() => {
      expect(console.error).toHaveBeenCalledWith('[test] Executor exit callback failed');
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      'bound token fingerprint'
    );
  });

  it('keeps createConfiguredSpawner isolated from module-level defaults', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { configureExecutor, createConfiguredSpawner } = await import('./spawn-executor');

    configureExecutor({
      executor_command_template: 'global {command}',
    });
    const injectedSpawner = createConfiguredSpawner({
      executor_command_template: 'injected {unix_user} {command}',
    });

    injectedSpawner({ command: 'prompt' }, { delegatedHomeKey: 'injected-user' });

    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', 'injected injected-user prompt'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
  });

  it('passes LOG_LEVEL to templated executor processes and exposes a template variable', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { spawnExecutor } = await import('./spawn-executor');

    spawnExecutor(
      { command: 'prompt' },
      {
        executorCommandTemplate: 'run --log-level={log_level} -- {command}',
        env: { LOG_LEVEL: 'warn' },
      }
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', 'run --log-level=warn -- prompt'],
      expect.objectContaining({
        env: expect.objectContaining({ LOG_LEVEL: 'warn' }),
      })
    );
  });

  it('substitutes a shell-safe {tenant_id} from the ambient tenant context', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runWithTenantContext } = await import('@disco/core/db');
    const { spawnExecutor } = await import('./spawn-executor');

    runWithTenantContext("tenant-'abc", () =>
      spawnExecutor(
        { command: 'git.clone' },
        {
          executorCommandTemplate: 'launch --tenant-id {tenant_id} -- {command}',
        }
      )
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', "launch --tenant-id 'tenant-'\\''abc' -- git.clone"],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
  });

  it('refuses a tenant-dependent template without ambient tenant context', async () => {
    const { spawnExecutor } = await import('./spawn-executor');

    expect(() =>
      spawnExecutor(
        { command: 'git.clone' },
        { executorCommandTemplate: 'launch --tenant-id {tenant_id} -- {command}' }
      )
    ).toThrow(
      'executor_command_template requires {tenant_id}, but no active tenant context is available'
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not let caller template overrides replace the ambient tenant', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runWithTenantContext } = await import('@disco/core/db');
    const { spawnExecutor } = await import('./spawn-executor');

    runWithTenantContext('trusted-tenant', () =>
      spawnExecutor(
        { command: 'git.clone' },
        {
          executorCommandTemplate: 'launch --tenant-id {tenant_id} -- {command}',
          templateVariables: { tenant_id: 'spoofed-tenant' } as never,
        }
      )
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', "launch --tenant-id 'trusted-tenant' -- git.clone"],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
  });

  it('preserves Chinese and Unicode line separators across executor pipe chunks', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runWithTenantContext } = await import('@disco/core/db');
    const { runExecutorCommand } = await import('./spawn-executor');
    const pending = runWithTenantContext('tenant-run', () =>
      runExecutorCommand(
        { command: 'codex.review-memory' },
        {
          executorCommandTemplate: 'launch --tenant-id {tenant_id} -- {command}',
          sensitiveOutput: true,
        }
      )
    );
    const body = '常用\u2028记忆\u2029例外';
    for (const b of Buffer.from(JSON.stringify({ success: true, data: { body } }) + '\n'))
      proc.stdout.emit('data', Buffer.of(b));
    proc.emit('exit', 0);
    await expect(pending).resolves.toMatchObject({ success: true, data: { body } });
  });

  it('uses ambient tenant context for short-lived templated commands', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runWithTenantContext } = await import('@disco/core/db');
    const { runExecutorCommand } = await import('./spawn-executor');

    const resultPromise = runWithTenantContext('tenant-run', () =>
      runExecutorCommand(
        { command: 'git.repo.inspect' },
        {
          executorCommandTemplate: 'launch --tenant-id {tenant_id} -- {command}',
        }
      )
    );
    proc.stdout.emit('data', Buffer.from('{"success":true,"data":{"ok":true}}\n'));
    proc.emit('exit', 0);

    await expect(resultPromise).resolves.toMatchObject({
      success: true,
      data: { ok: true },
    });
    expect(spawnMock).toHaveBeenCalledWith(
      'sh',
      ['-c', "launch --tenant-id 'tenant-run' -- git.repo.inspect"],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );
  });

  it.each([
    ['local', undefined],
    ['configured-template', 'launch {command}'],
  ])('suppresses sensitive stdout and stderr for %s commands', async (_name, template) => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runExecutorCommand } = await import('./spawn-executor');
    const promise = runExecutorCommand(
      { command: 'codex.auth-file' },
      {
        ...(template ? { executorCommandTemplate: template } : {}),
        sensitiveOutput: true,
      }
    );
    const secret = 'credential-material-must-not-be-logged';
    proc.stdout.emit(
      'data',
      Buffer.from(JSON.stringify({ success: true, data: { content: secret } }))
    );
    proc.stderr.emit('data', Buffer.from(secret));
    proc.emit('exit', 0);
    await expect(promise).resolves.toMatchObject({ success: true });
    expect(vi.mocked(console.log).mock.calls.flat().join(' ')).not.toContain(secret);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain(secret);
  });

  it('launches a local executor from its operator-owned package directory, not payload cwd', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { spawnExecutor } = await import('./spawn-executor');
    const tenantBranchPath = '/tenant-a/users/repo/feature';

    spawnExecutor({ command: 'prompt', params: { cwd: tenantBranchPath } });

    expect(spawnMock).toHaveBeenCalledOnce();
    const spawnOptions = spawnMock.mock.calls[0]?.[2] as { cwd?: string };
    expect(spawnOptions.cwd).toBeTruthy();
    expect(spawnOptions.cwd).not.toBe(tenantBranchPath);
    expect(spawnOptions.cwd.replaceAll('\\', '/')).toMatch(/\/packages\/executor$/);
    expect(JSON.parse(proc.written)).toMatchObject({ params: { cwd: tenantBranchPath } });
  });

  it('waits for asynchronous spawn readiness before sending the executor payload', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const { spawnExecutor } = await import('./spawn-executor');

    spawnExecutor({ command: 'prompt' }, { onSpawn: () => ready });

    expect(proc.written).toBe('');
    markReady();
    await vi.waitFor(() => expect(proc.written).not.toBe(''));
    expect(JSON.parse(proc.written)).toMatchObject({ command: 'prompt' });
  });

  it('contains the executor when asynchronous spawn readiness fails', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const onExit = vi.fn();
    const { spawnExecutor } = await import('./spawn-executor');

    spawnExecutor(
      { command: 'prompt' },
      { onSpawn: () => Promise.reject(new Error('identity not durable')), onExit }
    );

    await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(127, { mode: 'local' }));
    expect(proc.written).toBe('');
    expect(proc.kill).toHaveBeenCalledOnce();
  });

  it('preserves the exit-0/no-result protocol failure diagnostic', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runExecutorCommand } = await import('./spawn-executor');
    const promise = runExecutorCommand(
      { command: 'branch.files.browse' },
      { executorCommandTemplate: 'launch --user {unix_user} -- {command}' }
    );

    proc.emit('exit', 0);
    proc.emit('close', 0);

    await expect(promise).resolves.toEqual({
      success: false,
      error: {
        code: 'EXECUTOR_RESULT_MISSING',
        message: 'Executor exited with code 0 but did not emit a JSON result',
        details: {
          command: 'branch.files.browse',
          exitCode: 0,
          stderr: '',
        },
      },
    });
  });

  // Regression: https://github.com/preset-io/disco/issues/2222 — a large browse
  // result can outrun the child's `exit`, so parsing only there dropped whatever
  // was still unread in the pipe and reported EXECUTOR_RESULT_MISSING.
  it.each([
    ['local', undefined],
    ['configured-template', 'launch {command}'],
  ])('waits for stdio close before parsing a large %s browse result', async (_name, template) => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runExecutorCommand } = await import('./spawn-executor');
    const promise = runExecutorCommand(
      { command: 'branch.files.browse' },
      template ? { executorCommandTemplate: template } : {}
    );

    const files = Array.from({ length: 20_000 }, (_, i) => ({ path: `src/file-${i}.ts` }));
    const line = `DISCO_EXECUTOR_RESULT ${JSON.stringify({ success: true, data: { files } })}\n`;
    const split = Math.floor(line.length / 2);

    // Only the first pipe-buffer's worth has been read when the child is reaped.
    proc.stdout.emit('data', Buffer.from(line.slice(0, split)));
    proc.emit('exit', 0);

    let settled = false;
    void promise.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    proc.stdout.emit('data', Buffer.from(line.slice(split)));
    proc.emit('close', 0);

    await expect(promise).resolves.toEqual({ success: true, data: { files } });
  });

  it('settles at exit without waiting for close when the result is already complete', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { runExecutorCommand } = await import('./spawn-executor');

    const promise = runExecutorCommand({ command: 'branch.files.browse' }, {});
    proc.stdout.emit(
      'data',
      Buffer.from('DISCO_EXECUTOR_RESULT {"success":true,"data":{"files":[]}}\n')
    );
    // 'close' never arrives — a descendant that inherited stdout outlives the
    // executor. A complete result must not wait on it.
    proc.emit('exit', 0);

    await expect(promise).resolves.toEqual({ success: true, data: { files: [] } });
  });

  it.each([
    ['local', undefined],
    ['configured-template', 'launch {command}'],
  ])('keeps the timeout active for an incomplete %s result', async (_name, template) => {
    vi.useFakeTimers();
    try {
      const proc = createMockProcess();
      spawnMock.mockReturnValue(proc);
      const { runExecutorCommand } = await import('./spawn-executor');
      const promise = runExecutorCommand(
        { command: 'branch.files.browse' },
        {
          ...(template ? { executorCommandTemplate: template } : {}),
          timeoutMs: 25,
        }
      );

      proc.stdout.emit('data', Buffer.from('DISCO_EXECUTOR_RESULT {"success":true'));
      proc.emit('exit', 0);
      await vi.advanceTimersByTimeAsync(25);

      await expect(promise).resolves.toMatchObject({
        success: false,
        error: { code: 'EXECUTOR_TIMEOUT' },
      });
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses every unscoped executor launch when tenant context is required', async () => {
    const { configureExecutor, spawnExecutor } = await import('./spawn-executor');
    configureExecutor(null, { requireTenantContext: true });

    expect(() => spawnExecutor({ command: 'prompt' })).toThrow(
      'Missing active tenant context for executor launch'
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('propagates an explicit LOG_LEVEL to local executor processes at startup', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const { spawnExecutor } = await import('./spawn-executor');

    spawnExecutor(
      { command: 'prompt' },
      {
        env: { PATH: '/usr/bin', LOG_LEVEL: 'warn' },
      }
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'node',
      [expect.any(String), '--stdin'],
      expect.objectContaining({
        env: expect.objectContaining({
          DAEMON_URL: expect.any(String),
          LOG_LEVEL: 'warn',
        }),
      })
    );
  });

  it('derives LOG_LEVEL for executor processes when only NODE_ENV is set', async () => {
    const proc = createMockProcess();
    spawnMock.mockReturnValue(proc);
    const previousNodeEnv = process.env.NODE_ENV;
    const previousLogLevel = process.env.LOG_LEVEL;
    process.env.NODE_ENV = 'production';
    delete process.env.LOG_LEVEL;

    try {
      const { spawnExecutor } = await import('./spawn-executor');
      spawnExecutor({ command: 'prompt' }, { env: { PATH: '/usr/bin' } });
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousLogLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previousLogLevel;
    }

    expect(spawnMock).toHaveBeenCalledWith(
      'node',
      [expect.any(String), '--stdin'],
      expect.objectContaining({
        env: expect.objectContaining({
          LOG_LEVEL: 'info',
        }),
      })
    );
  });
  it('honors DISCO_EXECUTOR_PATH for local executor discovery', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'disco-executor-path-'));
    const executorPath = path.join(dir, 'disco-executor');
    const previous = process.env.DISCO_EXECUTOR_PATH;

    try {
      writeFileSync(executorPath, '#!/usr/bin/env node\n');
      process.env.DISCO_EXECUTOR_PATH = executorPath;

      const { findExecutorPath } = await import('./spawn-executor');

      expect(findExecutorPath()).toBe(executorPath);
    } finally {
      if (previous === undefined) {
        delete process.env.DISCO_EXECUTOR_PATH;
      } else {
        process.env.DISCO_EXECUTOR_PATH = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails fast when DISCO_EXECUTOR_PATH points at a missing file', async () => {
    const previous = process.env.DISCO_EXECUTOR_PATH;
    process.env.DISCO_EXECUTOR_PATH = '/tmp/disco-missing-executor-for-test';

    try {
      const { findExecutorPath } = await import('./spawn-executor');

      expect(() => findExecutorPath()).toThrow(
        'Configured DISCO_EXECUTOR_PATH does not exist: /tmp/disco-missing-executor-for-test'
      );
    } finally {
      if (previous === undefined) {
        delete process.env.DISCO_EXECUTOR_PATH;
      } else {
        process.env.DISCO_EXECUTOR_PATH = previous;
      }
    }
  });

  it('rejects a missing generic cwd before spawning', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'disco-executor-cwd-'));
    const executorPath = path.join(dir, 'disco-executor');
    const missingCwd = path.join(dir, 'missing');
    const previous = process.env.DISCO_EXECUTOR_PATH;
    writeFileSync(executorPath, '#!/usr/bin/env node\n');
    process.env.DISCO_EXECUTOR_PATH = executorPath;

    try {
      const { runExecutorCommand } = await import('./spawn-executor');
      const result = await runExecutorCommand(
        { command: 'test.inspect', params: {} },
        {
          cwd: missingCwd,
          delegatedHomeKey: 'alice',
          env: { PATH: '/usr/bin', OPENAI_API_KEY: 'must-not-write' },
        }
      );

      expect(result).toEqual({
        success: false,
        error: {
          code: 'EXECUTOR_CWD_MISSING',
          message: `Refusing to spawn: cwd does not exist on disk: ${missingCwd}`,
        },
      });
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.DISCO_EXECUTOR_PATH;
      else process.env.DISCO_EXECUTOR_PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases a contained short command only after process-group absence', async () => {
    const fixture = installMockExecutor('disco-contained-executor-');
    const { proc } = fixture;
    try {
      const { startContainedExecutorCommand } = await import('./spawn-executor');
      const handle = startContainedExecutorCommand({ command: 'test.inspect', params: {} });

      expect(spawnMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ detached: true })
      );
      expect(trackMock).toHaveBeenCalledWith(expect.objectContaining({ pid: proc.pid }));

      proc.stdout.emit('data', Buffer.from('{"success":true,"data":{"ok":true}}\n'));
      proc.emit('exit', 0);
      proc.emit('close', 0);

      await expect(handle.result).resolves.toEqual({ success: true, data: { ok: true } });
      expect(containMock).toHaveBeenCalledOnce();
      expect(untrackMock).toHaveBeenCalledOnce();
    } finally {
      fixture.restore();
    }
  });

  it('retains a verifier when short-command cleanup is not yet proven', async () => {
    containMock
      .mockResolvedValueOnce({ status: 'unverified', reason: 'still present' })
      .mockResolvedValueOnce({ status: 'verified_absent' });
    const fixture = installMockExecutor('disco-contained-unverified-');
    const { proc } = fixture;
    try {
      const { startContainedExecutorCommand } = await import('./spawn-executor');
      const handle = startContainedExecutorCommand({ command: 'test.inspect', params: {} });
      proc.emit('exit', 0);
      proc.emit('close', 0);

      await expect(handle.result).resolves.toMatchObject({
        success: false,
        error: { code: 'EXECUTOR_CLEANUP_UNVERIFIED' },
      });
      expect(untrackMock).not.toHaveBeenCalled();
      await expect(handle.verifyAbsence()).resolves.toBe(true);
      expect(containMock).toHaveBeenCalledTimes(2);
      expect(untrackMock).toHaveBeenCalledOnce();
    } finally {
      fixture.restore();
    }
  });

  it('rejects templated short commands that lack a remote cleanup contract', async () => {
    const { configureExecutor, startContainedExecutorCommand } = await import('./spawn-executor');
    configureExecutor({ executor_command_template: 'remote {command}' });

    await expect(
      startContainedExecutorCommand({ command: 'test.inspect', params: {} }).result
    ).resolves.toMatchObject({
      success: false,
      error: { code: 'EXECUTOR_LOCAL_PROCESS_REQUIRED' },
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('substituteTemplateVariables', () => {
  it('substitutes a {tenant_id} placeholder with the provided tenant', async () => {
    const { substituteTemplateVariables } = await import('./spawn-executor');

    const result = substituteTemplateVariables('launch --tenant-id {tenant_id} -- {command}', {
      tenant_id: 'tenant-xyz',
      command: 'git.clone',
    });

    expect(result).toBe("launch --tenant-id 'tenant-xyz' -- git.clone");
  });

  it('throws when {tenant_id} is required but no tenant is provided', async () => {
    const { substituteTemplateVariables } = await import('./spawn-executor');

    expect(() =>
      substituteTemplateVariables('launch --tenant-id {tenant_id} -- {command}', {
        command: 'git.clone',
      })
    ).toThrow(
      'executor_command_template requires {tenant_id}, but no active tenant context is available'
    );
  });

  it('substitutes a valid {unix_user} value', async () => {
    const { substituteTemplateVariables } = await import('./spawn-executor');

    const result = substituteTemplateVariables('launch --user {unix_user}', {
      unix_user: 'disco_alice',
    });

    expect(result).toBe('launch --user disco_alice');
  });

  it('substitutes a trusted {user_id} used for identity-scoped storage', async () => {
    const { substituteTemplateVariables } = await import('./spawn-executor');
    const userId = '019fda98-8206-7eb5-8e77-f95d6c8cd6c1';

    expect(substituteTemplateVariables('launch --user-id {user_id}', { user_id: userId })).toBe(
      `launch --user-id ${userId}`
    );
  });

  it('refuses a path-shaped {user_id}', async () => {
    const { substituteTemplateVariables } = await import('./spawn-executor');
    expect(() =>
      substituteTemplateVariables('launch --user-id {user_id}', { user_id: '../other-user' })
    ).toThrow('{user_id} value is not a valid Disco user UUID');
  });

  it.each([
    { name: 'shell metacharacters', value: 'alice; rm -rf /' },
    { name: 'path traversal', value: '../other-tenant' },
    { name: 'command substitution', value: '$(whoami)' },
    { name: 'uppercase (outside the execution home-key charset)', value: 'Alice' },
  ])('refuses a malformed {unix_user} value: $name', async ({ value }) => {
    const { substituteTemplateVariables } = await import('./spawn-executor');

    // The template runs via `sh -c` and launchers use {unix_user} as a path
    // segment for per-user home mounts, so format validation (not escaping)
    // is the control — it must reject both shell and path-traversal shapes.
    expect(() =>
      substituteTemplateVariables('launch --user {unix_user}', { unix_user: value })
    ).toThrow('{unix_user} value is not a valid execution home key');
  });
});
