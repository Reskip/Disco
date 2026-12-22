import type { AuthCheckResult, DiscoClient } from '@disco-live/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { MissingCredentialPanel } from './MissingCredentialPanel';

function makeClient(result: Promise<AuthCheckResult> | AuthCheckResult) {
  const create = vi.fn().mockReturnValue(Promise.resolve(result));
  const client = {
    service(name: string) {
      if (name !== 'check-auth') throw new Error(`unexpected service ${name}`);
      return { create };
    },
  } as never as DiscoClient;
  return { client, create };
}

function renderPanel(client: DiscoClient, onOpenAgenticToolSettings = vi.fn()) {
  return render(
    <AntApp>
      <MissingCredentialPanel
        tool="codex"
        client={client}
        onOpenAgenticToolSettings={onOpenAgenticToolSettings}
      />
    </AntApp>
  );
}

describe('MissingCredentialPanel', () => {
  it('fails safe when auth could not be verified', async () => {
    const { client } = makeClient({
      status: 'unknown',
      authenticated: false,
      method: 'none',
    });

    renderPanel(client);

    expect(await screen.findByText(/暂时无法验证 Codex 连接/i)).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /打开 Codex 设置/i })).toBeEnabled();
  });

  it('fails safe when the auth check request fails', async () => {
    const create = vi.fn().mockRejectedValue(new Error('network unavailable'));
    const client = {
      service: () => ({ create }),
    } as never as DiscoClient;

    renderPanel(client);

    expect(await screen.findByText(/暂时无法验证 Codex 连接/i)).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('offers the settings deep-link only after a definitive unauthenticated result', async () => {
    const onOpen = vi.fn();
    const { client } = makeClient({
      status: 'unauthenticated',
      authenticated: false,
      method: 'none',
    });

    renderPanel(client, onOpen);
    fireEvent.click(await screen.findByRole('button', { name: /^打开 Codex 设置$/i }));

    expect(onOpen).toHaveBeenCalledWith('codex');
  });

  it('does not show configuration actions without administrative access', async () => {
    const { client } = makeClient({
      status: 'unauthenticated',
      authenticated: false,
      method: 'none',
    });
    render(
      <AntApp>
        <MissingCredentialPanel tool="codex" client={client} />
      </AntApp>
    );
    expect(await screen.findByText(/请联系超级管理员/)).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('deduplicates concurrent checks for the same client and tool', async () => {
    let resolveCheck!: (result: AuthCheckResult) => void;
    const pending = new Promise<AuthCheckResult>((resolve) => {
      resolveCheck = resolve;
    });
    const { client, create } = makeClient(pending);

    render(
      <AntApp>
        <MissingCredentialPanel tool="codex" client={client} />
        <MissingCredentialPanel tool="codex" client={client} />
      </AntApp>
    );

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    resolveCheck({ status: 'authenticated', authenticated: true, method: 'oauth' });
    expect(await screen.findAllByText(/连接已恢复/i)).toHaveLength(2);
  });
});
