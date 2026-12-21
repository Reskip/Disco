import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProviderBillingRecoveryPanel } from './ProviderBillingRecoveryPanel';

describe('ProviderBillingRecoveryPanel', () => {
  it('renders recovery actions without exposing provider text', () => {
    const onOpenSettings = vi.fn();

    render(
      <ProviderBillingRecoveryPanel tool="codex" onOpenAgenticToolSettings={onOpenSettings} />
    );

    expect(screen.getByText(/可用额度不足/i)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /打开 Codex 设置/i }));
    expect(onOpenSettings).toHaveBeenCalledWith('codex');

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(/credit balance is too low/i)).not.toBeInTheDocument();
  });
});
